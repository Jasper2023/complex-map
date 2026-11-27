"use strict";

/* ============ complex expression -> GLSL compiler ============ */

// matched in any case
const FUNCS = {
  sin: "csin", cos: "ccos", tan: "ctan",
  sinh: "csinh", cosh: "ccosh", tanh: "ctanh",
  exp: "cexp", ln: "clog", sqrt: "csqrt",
  conj: "cconj", abs: "cabs", re: "cre", im: "cim",
};
// matched exactly: capitalised = the principal value (one point)
const PRINCIPAL = { Log: "clog", Arg: "carg" };
// lower case (any other casing) = every value, +2πk for all integers k; each use gets its
// own branch index k, and the w-plane draws one copy per k (see branchSpan)
const MULTI = { log: "clogk", arg: "cargk" };
const MAX_MULTI = 3;
// every name, longest first, so "sinh" wins over "sin" and "Log" over "log"
const NAMES = [...Object.keys(PRINCIPAL), ...Object.keys(FUNCS), ...Object.keys(MULTI), "z", "i", "pi", "e"]
  .sort((a, b) => b.length - a.length || (PRINCIPAL[b] ? 1 : 0) - (PRINCIPAL[a] ? 1 : 0));
const CONSTS = {
  z: "z",
  i: "vec2(0.0,1.0)",
  pi: "vec2(3.14159265358979,0.0)",
  e: "vec2(2.71828182845905,0.0)",
};

function tokenize(src) {
  const toks = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9.]/.test(c)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j++;
      const v = src.slice(i, j);
      if (!/^\d*\.?\d*$/.test(v) || v === ".") throw new Error(`bad number "${v}"`);
      toks.push({ t: "num", v });
      i = j;
      continue;
    }
    if (/[a-zA-Z]/.test(c)) {
      let j = i;
      while (j < src.length && /[a-zA-Z]/.test(src[j])) j++;
      const word = src.slice(i, j);
      i = j;
      // split runs into known names, longest first: "iz" -> i z, "Argz" -> Arg z
      for (let p = 0; p < word.length;) {
        const name = NAMES.find((n) => {
          const seg = word.slice(p, p + n.length);
          return PRINCIPAL[n] ? seg === n : seg.toLowerCase() === n;
        });
        if (!name) throw new Error(`unknown name "${word}"`);
        toks.push({ t: "id", v: name });
        p += name.length;
      }
      continue;
    }
    if ("+-*/^()".includes(c)) { toks.push({ t: c }); i++; continue; }
    throw new Error(`unexpected character "${c}"`);
  }
  return toks;
}

function glf(x) {
  const s = String(x);
  return /[.e]/.test(s) ? s : s + ".0";
}

// Parses tokens into a tree and returns { glsl, multi, js }: a GLSL expression in terms of
// `z` (and the branch indices gK.x/y/z), how many multi-valued functions it uses, and a JS
// evaluator js(x, y) -> [re, im] (branch k = 0) for the z-plane vector fields.
function compileExpr(src) {
  const toks = tokenize(src);
  if (!toks.length) throw new Error("empty expression");
  let pos = 0, multi = 0;
  const peek = () => toks[pos];
  const next = () => toks[pos++];
  const expect = (t) => {
    const p = next();
    if (!p || p.t !== t) throw new Error(`expected "${t}"`);
  };

  function expr() {
    let a = term();
    while (peek() && (peek().t === "+" || peek().t === "-")) {
      const op = next().t;
      a = { op, a, b: term() };
    }
    return a;
  }
  function term() {
    let a = unary();
    for (;;) {
      const p = peek();
      if (p && (p.t === "*" || p.t === "/")) {
        next();
        a = { op: p.t, a, b: unary() };
      } else if (p && (p.t === "num" || p.t === "id" || p.t === "(")) {
        a = { op: "*", a, b: unary() }; // implicit multiplication
      } else break;
    }
    return a;
  }
  function unary() {
    const p = peek();
    if (p && p.t === "-") { next(); return { op: "neg", a: unary() }; }
    if (p && p.t === "+") { next(); return unary(); }
    return power();
  }
  function power() {
    const a = atom();
    if (peek() && peek().t === "^") {
      next();
      return { op: "^", a, b: unary() }; // right-associative
    }
    return a;
  }
  function atom() {
    const p = next();
    if (!p) throw new Error("unexpected end of expression");
    if (p.t === "num") return { op: "num", v: parseFloat(p.v) };
    if (p.t === "(") { const e = expr(); expect(")"); return e; }
    if (p.t === "id") {
      const fn = PRINCIPAL[p.v] || FUNCS[p.v] || MULTI[p.v];
      if (!fn) return { op: "const", v: p.v };
      // f(x), or without parentheses f applies to the next power: "log z", "Arg z^2"
      let e;
      if (peek() && peek().t === "(") { next(); e = expr(); expect(")"); } else e = power();
      if (!MULTI[p.v]) return { op: "call", fn, a: e };
      if (multi >= MAX_MULTI)
        throw new Error(`at most ${MAX_MULTI} log/arg — use Log/Arg for the principal value`);
      return { op: "call", fn, a: e, k: multi++ };
    }
    throw new Error("unexpected token");
  }

  const tree = expr();
  if (pos < toks.length) throw new Error("unexpected trailing input");
  return { glsl: toGLSL(tree), multi, js: toJS(tree) };
}

// small non-negative integer exponents: repeated multiplication (exact at 0, no branch cut)
const smallPower = (b) => (b.op === "num" && Number.isInteger(b.v) && b.v <= 8 ? b.v : -1);

function toGLSL(n) {
  switch (n.op) {
    case "num": return `vec2(${glf(n.v)},0.0)`;
    case "const": return CONSTS[n.v];
    case "neg": return `(-${toGLSL(n.a)})`;
    case "+": case "-": return `(${toGLSL(n.a)}${n.op}${toGLSL(n.b)})`;
    case "*": return `cmul(${toGLSL(n.a)},${toGLSL(n.b)})`;
    case "/": return `cdiv(${toGLSL(n.a)},${toGLSL(n.b)})`;
    case "^": {
      const a = toGLSL(n.a), m = smallPower(n.b);
      if (m === 0) return "vec2(1.0,0.0)";
      if (m > 0) {
        let out = a;
        for (let k = 1; k < m; k++) out = `cmul(${out},${a})`;
        return out;
      }
      return `cpow(${a},${toGLSL(n.b)})`;
    }
    case "call":
      return n.k === undefined ? `${n.fn}(${toGLSL(n.a)})` : `${n.fn}(${toGLSL(n.a)},gK.${"xyz"[n.k]})`;
  }
  throw new Error("bad expression");
}

/* ---- the same functions in JS, complex numbers as [re, im] (mirrors GLSL_LIB) ---- */
const C = {
  mul: (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]],
  div: (a, b) => { const d = b[0] * b[0] + b[1] * b[1]; return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d]; },
  cexp: (v) => { const r = Math.exp(v[0]); return [r * Math.cos(v[1]), r * Math.sin(v[1])]; },
  clog: (v) => [Math.log(Math.hypot(v[0], v[1])), Math.atan2(v[1], v[0])],
  csin: (v) => [Math.sin(v[0]) * Math.cosh(v[1]), Math.cos(v[0]) * Math.sinh(v[1])],
  ccos: (v) => [Math.cos(v[0]) * Math.cosh(v[1]), -Math.sin(v[0]) * Math.sinh(v[1])],
  csinh: (v) => [Math.sinh(v[0]) * Math.cos(v[1]), Math.cosh(v[0]) * Math.sin(v[1])],
  ccosh: (v) => [Math.cosh(v[0]) * Math.cos(v[1]), Math.sinh(v[0]) * Math.sin(v[1])],
  csqrt: (v) => {
    const r = Math.hypot(v[0], v[1]);
    return [Math.sqrt(Math.max(0, (r + v[0]) / 2)), Math.sign(v[1] + 1e-30) * Math.sqrt(Math.max(0, (r - v[0]) / 2))];
  },
  cconj: (v) => [v[0], -v[1]],
  cabs: (v) => [Math.hypot(v[0], v[1]), 0],
  carg: (v) => [Math.atan2(v[1], v[0]), 0],
  cre: (v) => [v[0], 0],
  cim: (v) => [v[1], 0],
};
C.cpow = (a, b) => C.cexp(C.mul(b, C.clog(a)));
C.ctan = (v) => C.div(C.csin(v), C.ccos(v));
C.ctanh = (v) => C.div(C.csinh(v), C.ccosh(v));
// branch k (the vector fields pass none: a derivative is the same on every branch)
C.clogk = (v, k) => { const l = C.clog(v); return [l[0], l[1] + 2 * Math.PI * (k || 0)]; };
C.cargk = (v, k) => [Math.atan2(v[1], v[0]) + 2 * Math.PI * (k || 0), 0];
const JS_CONSTS = { i: [0, 1], pi: [Math.PI, 0], e: [Math.E, 0] };

// a closure per node; the root evaluates f at z = [x, y], on branches ks (default all 0)
function toJS(n) {
  let f;
  switch (n.op) {
    case "num": { const c = [n.v, 0]; return () => c; }
    case "const":
      if (n.v === "z") return (z) => z;
      { const c = JS_CONSTS[n.v]; return () => c; }
    case "neg": { const a = toJS(n.a); return (z, ks) => { const v = a(z, ks); return [-v[0], -v[1]]; }; }
    case "+": case "-": {
      const a = toJS(n.a), b = toJS(n.b), s = n.op === "+" ? 1 : -1;
      return (z, ks) => { const u = a(z, ks), v = b(z, ks); return [u[0] + s * v[0], u[1] + s * v[1]]; };
    }
    case "*": f = C.mul; break;
    case "/": f = C.div; break;
    case "^": {
      const a = toJS(n.a), m = smallPower(n.b);
      if (m === 0) return () => [1, 0];
      if (m > 0) return (z, ks) => { const v = a(z, ks); let out = v; for (let k = 1; k < m; k++) out = C.mul(out, v); return out; };
      f = C.cpow;
      break;
    }
    case "call": {
      const a = toJS(n.a), g = C[n.fn], k = n.k;
      return k === undefined ? (z, ks) => g(a(z, ks)) : (z, ks) => g(a(z, ks), ks ? ks[k] : 0);
    }
    default: throw new Error("bad expression");
  }
  const a = toJS(n.a), b = toJS(n.b);
  return (z, ks) => f(a(z, ks), b(z, ks));
}

/* ============ WebGL: mesh of each layer pushed through f ============ */

const GRID = 192; // (GRID+1)^2 vertices, fits in Uint16 indices

const GLSL_LIB = `
vec2 cmul(vec2 a, vec2 b){ return vec2(a.x*b.x-a.y*b.y, a.x*b.y+a.y*b.x); }
vec2 cdiv(vec2 a, vec2 b){ float d=dot(b,b); return vec2(dot(a,b), a.y*b.x-a.x*b.y)/d; }
vec2 cexp(vec2 v){ return exp(v.x)*vec2(cos(v.y), sin(v.y)); }
vec2 clog(vec2 v){ return vec2(log(length(v)), atan(v.y, v.x)); }
vec2 cpow(vec2 a, vec2 b){ return cexp(cmul(b, clog(a))); }
vec2 csin(vec2 v){ return vec2(sin(v.x)*cosh(v.y), cos(v.x)*sinh(v.y)); }
vec2 ccos(vec2 v){ return vec2(cos(v.x)*cosh(v.y), -sin(v.x)*sinh(v.y)); }
vec2 ctan(vec2 v){ return cdiv(csin(v), ccos(v)); }
vec2 csinh(vec2 v){ return vec2(sinh(v.x)*cos(v.y), cosh(v.x)*sin(v.y)); }
vec2 ccosh(vec2 v){ return vec2(cosh(v.x)*cos(v.y), sinh(v.x)*sin(v.y)); }
vec2 ctanh(vec2 v){ return cdiv(csinh(v), ccosh(v)); }
vec2 csqrt(vec2 v){ float r=length(v); return vec2(sqrt(max(0.0,(r+v.x)*0.5)), sign(v.y+1e-30)*sqrt(max(0.0,(r-v.x)*0.5))); }
vec2 cconj(vec2 v){ return vec2(v.x, -v.y); }
vec2 cabs(vec2 v){ return vec2(length(v), 0.0); }
vec2 carg(vec2 v){ return vec2(atan(v.y, v.x), 0.0); }
vec2 clogk(vec2 v, float k){ return clog(v) + vec2(0.0, 6.28318530718 * k); }
vec2 cargk(vec2 v, float k){ return carg(v) + vec2(6.28318530718 * k, 0.0); }
vec2 cre(vec2 v){ return vec2(v.x, 0.0); }
vec2 cim(vec2 v){ return vec2(v.y, 0.0); }
`;

function vertexSrc(fExpr) {
  return `#version 300 es
precision highp float;
in vec2 aUV;
uniform vec4 uRect;   // layer rect in z-plane: x, y (bottom-left), w, h
uniform vec3 uView;   // w-plane view: center x, center y, vertical half-extent
uniform float uAspect; // canvas width / height
uniform int uShape;   // 0 = rect, 1 = circle (ellipse inscribed in uRect), 2 = filled arc
uniform float uSpan;  // filled arcs: uRect = centre x, y, radius, start angle; uSpan = angle swept
uniform int uKR;      // branch indices run -uKR..uKR, one instance per combination
out vec2 vUV;
out vec2 vZ;
${GLSL_LIB}
// branch indices of this instance: gl_InstanceID read in base (2·uKR + 1)
vec3 gK = vec3(0.0);
void setBranch(){
  int span = 2 * uKR + 1, id = gl_InstanceID;
  gK = vec3(float(id % span - uKR), float(id / span % span - uKR), float(id / (span * span) % span - uKR));
}
vec2 f(vec2 z){ return ${fExpr}; }
void main(){
  setBranch();
  vec2 z;
  if (uShape == 1) {
    // polar mesh: aUV.x = radius fraction, aUV.y = angle fraction
    float a = aUV.y * 6.28318530718;
    z = uRect.xy + uRect.zw * 0.5 * (1.0 + aUV.x * vec2(cos(a), sin(a)));
  } else if (uShape == 2) {
    // the region between the arc and its chord: aUV.y runs along both, aUV.x from chord to arc
    float a0 = uRect.w, a1 = uRect.w + uSpan, a = mix(a0, a1, aUV.y);
    vec2 chord = mix(vec2(cos(a0), sin(a0)), vec2(cos(a1), sin(a1)), aUV.y);
    z = uRect.xy + uRect.z * mix(chord, vec2(cos(a), sin(a)), aUV.x);
  } else {
    z = uRect.xy + aUV * uRect.zw;
  }
  vec2 w = f(z);
  vUV = vec2(aUV.x, 1.0 - aUV.y);
  vZ = z;
  if (isnan(w.x) || isnan(w.y) || isinf(w.x) || isinf(w.y)) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0); // behind clip space -> culled
    return;
  }
  w = clamp(w, vec2(-1e5), vec2(1e5));
  vec2 p = (w - uView.xy) / uView.z;
  gl_Position = vec4(p.x / uAspect, p.y, 0.0, 1.0);
}`;
}

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUV;
in vec2 vZ;
uniform sampler2D uTex;
uniform int uIsGrid;
uniform vec3 uFill;
uniform vec3 uLine;
uniform float uSpacing;
uniform float uDpr;
out vec4 outColor;
// coverage of the grid lines (one family per axis) at this fragment, as hairlines of
// constant screen width: distance to the nearest line is measured in device pixels
// via the screen-space gradient of z, so lines never thicken or blur under f
float hairlines(float sp){
  vec2 d = abs(fract(vZ / sp + 0.5) - 0.5) * sp;           // z-distance to nearest line
  vec2 g = vec2(length(vec2(dFdx(vZ.x), dFdy(vZ.x))),
                length(vec2(dFdx(vZ.y), dFdy(vZ.y))));     // z per device pixel
  g = max(g, vec2(1e-12));
  vec2 px = d / g;
  vec2 cov = clamp(1.0 - px, 0.0, 1.0);                     // 1 device px wide, antialiased
  cov *= smoothstep(2.0, 6.0, sp / g * (1.0 / uDpr));      // fade where lines crowd < ~4px apart
  return max(cov.x, cov.y);
}
void main(){
  if (uIsGrid == 1) {
    // world-aligned graph paper: hairlines every uSpacing
    outColor = vec4(mix(uFill, uLine, hairlines(uSpacing)), 1.0);
  } else {
    outColor = texture(uTex, vUV);
  }
}`;

// Outline of a shape pushed through f, drawn as a constant-pixel-width band.
// Each boundary segment is its own quad (6 verts) so a segment that jumps across
// a branch cut or pole can be culled whole.
const LINE_SEGS = 2048;
const LINE_HALF_PX = 1.25; // half line width, CSS px

function lineVertexSrc(fExpr) {
  return `#version 300 es
precision highp float;
in vec3 aSeg;         // segment start t in [0,1), end flag (0/1), side (-1/+1)
uniform vec4 uRect;   // arcs: centre x, y, radius, start angle
uniform float uSpan;  // arcs: angle swept, counter-clockwise
uniform vec3 uView;
uniform float uAspect;
uniform int uShape;   // 0 = rect, 1 = circle, 2 = arc, 3 = line segment
uniform float uStep;  // boundary parameter per segment
uniform float uHalfW; // half line width, clip units
uniform int uKR;      // branch indices run -uKR..uKR, one instance per combination
out vec2 vZ;
${GLSL_LIB}
// branch indices of this instance: gl_InstanceID read in base (2·uKR + 1)
vec3 gK = vec3(0.0);
void setBranch(){
  int span = 2 * uKR + 1, id = gl_InstanceID;
  gK = vec3(float(id % span - uKR), float(id / span % span - uKR), float(id / (span * span) % span - uKR));
}
vec2 f(vec2 z){ return ${fExpr}; }
vec2 boundary(float t){
  // segment from uRect.xy along the signed vector uRect.zw; open, so no wrap-around
  if (uShape == 3) return uRect.xy + clamp(t, 0.0, 1.0) * uRect.zw;
  if (uShape == 2) { float a = uRect.w + clamp(t, 0.0, 1.0) * uSpan; return uRect.xy + uRect.z * vec2(cos(a), sin(a)); }
  t = fract(t);
  if (uShape == 1) {
    float a = t * 6.28318530718;
    return uRect.xy + uRect.zw * 0.5 * (1.0 + vec2(cos(a), sin(a)));
  }
  // rect, counter-clockwise from bottom-left
  float s = t * 4.0, side = floor(s), u = s - side;
  vec2 p0 = uRect.xy, p1 = uRect.xy + vec2(uRect.z, 0.0);
  vec2 p2 = uRect.xy + uRect.zw, p3 = uRect.xy + vec2(0.0, uRect.w);
  if (side < 1.0) return mix(p0, p1, u);
  if (side < 2.0) return mix(p1, p2, u);
  if (side < 3.0) return mix(p2, p3, u);
  return mix(p3, p0, u);
}
bool bad(vec2 w){ return isnan(w.x) || isnan(w.y) || isinf(w.x) || isinf(w.y); }
vec2 toClip(vec2 w){ return (clamp(w, vec2(-1e5), vec2(1e5)) - uView.xy) / uView.z; }
const float JUMP = 0.5; // clip-space segment length treated as a discontinuity
void main(){
  setBranch();
  float t = aSeg.x + aSeg.y * uStep;
  vZ = boundary(t);
  vec2 wa = f(boundary(t - uStep)), wc = f(vZ), wb = f(boundary(t + uStep));
  vec2 pa = toClip(wa), pc = toClip(wc), pb = toClip(wb);
  // the other end of this vertex's own segment
  bool partnerBad = aSeg.y < 0.5 ? bad(wb) : bad(wa);
  vec2 partner = aSeg.y < 0.5 ? pb : pa;
  if (bad(wc) || partnerBad || length(partner - pc) > JUMP) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }
  vec2 da = pc - pa, db = pb - pc;
  float la = length(da), lb = length(db);
  bool okA = !bad(wa) && la > 1e-9 && la < JUMP;
  bool okB = !bad(wb) && lb > 1e-9 && lb < JUMP;
  vec2 na = okA ? vec2(-da.y, da.x) / la : vec2(0.0);
  vec2 nb = okB ? vec2(-db.y, db.x) / lb : vec2(0.0);
  vec2 n = okA ? na : nb;
  if (okA && okB) {
    // miter join
    vec2 m = na + nb;
    float ml = length(m);
    if (ml > 1e-6) { n = m / ml; n /= max(dot(n, na), 0.25); }
  }
  // normals were built in isotropic (y-clip) units; squeeze x into clip space last
  vec2 q = pc + n * aSeg.z * uHalfW;
  gl_Position = vec4(q.x / uAspect, q.y, 0.0, 1.0);
}`;
}

const LINE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vZ;
uniform vec3 uColor;
out vec4 outColor;
void main(){
  outColor = vec4(uColor, 1.0);
}`;

/* ============ app state ============ */

const leftCv = document.getElementById("left");
const rightCv = document.getElementById("right");
const overlayCv = document.getElementById("rightOverlay");

// render at device resolution, lay out / do math in CSS pixels
const DPR = Math.min(3, window.devicePixelRatio || 1);
// both panes share one size (CSS px), filling the window beside the palette
let CW = 520, CH = 520;
const lctx = leftCv.getContext("2d");
const octx = overlayCv.getContext("2d");

function layoutCanvases() {
  const pal = document.getElementById("palette");
  const main = document.querySelector("main");
  const ms = getComputedStyle(main);
  const padX = parseFloat(ms.paddingLeft) + parseFloat(ms.paddingRight);
  const padY = parseFloat(ms.paddingTop) + parseFloat(ms.paddingBottom);
  const gap = parseFloat(ms.columnGap) || 0;
  const vw = document.documentElement.clientWidth, vh = window.innerHeight;
  const headH = document.querySelector("header").offsetHeight;
  CW = Math.max(240, Math.floor((vw - padX - pal.offsetWidth - 2 * gap) / 2));
  CH = Math.max(240, Math.floor(vh - headH - padY));
  pal.style.height = CH + "px";
  for (const cv of [leftCv, rightCv, overlayCv]) {
    cv.width = Math.round(CW * DPR);
    cv.height = Math.round(CH * DPR);
    cv.style.width = CW + "px";
    cv.style.height = CH + "px";
  }
  lctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  octx.setTransform(DPR, 0, 0, DPR, 0, 0);
}
layoutCanvases();
const gl = rightCv.getContext("webgl2", { antialias: true });

let fnInput = document.getElementById("fn");
const errEl = document.getElementById("err");
const photosEl = document.getElementById("photos");
const shapesEl = document.getElementById("shapes");

const state = {
  palette: [],                              // {id, source, aspect, tex}
  layers: [],                               // {item, rect:{x,y,w,h}, filled} in draw order
  selected: null,                           // a layer, or null
  fields: { deriv: false, gradU: false, gradV: false }, // z-plane vector fields shown
  leftView: { cx: 0, cy: 0, half: 3 },
  rightView: { cx: 0, cy: 0, half: 4 },
  program: null,
  uRect: null, uView: null,
};

if (!gl) {
  errEl.textContent = "WebGL2 not available in this browser.";
  throw new Error("no webgl2");
}

/* ---- mesh ---- */
const N = GRID + 1;
const uvs = new Float32Array(N * N * 2);
for (let r = 0; r < N; r++)
  for (let c = 0; c < N; c++) {
    uvs[(r * N + c) * 2] = c / GRID;
    uvs[(r * N + c) * 2 + 1] = r / GRID;
  }
const idx = new Uint16Array(GRID * GRID * 6);
let k = 0;
for (let r = 0; r < GRID; r++)
  for (let c = 0; c < GRID; c++) {
    const a = r * N + c, b = a + 1, d = a + N, e = d + 1;
    idx[k++] = a; idx[k++] = b; idx[k++] = d;
    idx[k++] = b; idx[k++] = e; idx[k++] = d;
  }
const uvBuf = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
const idxBuf = gl.createBuffer();
gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);

// outline band: 6 verts per boundary segment, each (t0, endFlag, side)
const LINE_CORNERS = [[0, -1], [0, 1], [1, -1], [1, -1], [0, 1], [1, 1]];
const lineVerts = new Float32Array(LINE_SEGS * 6 * 3);
k = 0;
for (let sg = 0; sg < LINE_SEGS; sg++)
  for (const [end, side] of LINE_CORNERS) {
    lineVerts[k++] = sg / LINE_SEGS; lineVerts[k++] = end; lineVerts[k++] = side;
  }
const lineBuf = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
gl.bufferData(gl.ARRAY_BUFFER, lineVerts, gl.STATIC_DRAW);

// both programs bind their single attribute to location 0
const vaoFill = gl.createVertexArray();
gl.bindVertexArray(vaoFill);
gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
const vaoLine = gl.createVertexArray();
gl.bindVertexArray(vaoLine);
gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
gl.bindVertexArray(null);

gl.enable(gl.BLEND);
gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

/* ---- palette ---- */
let nextId = 1;

function makeTexture(source) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  gl.generateMipmap(gl.TEXTURE_2D);
  return t;
}

function paletteDom(item, thumbCanvas, label, sectionEl) {
  const isPhoto = item.kind === "photo";
  const div = document.createElement("div");
  div.className = isPhoto ? "pitem photo" : "pitem";
  div.draggable = true;
  div.title = label + " — drag onto the z-plane";
  div.appendChild(thumbCanvas);
  div.addEventListener("dragstart", (ev) => {
    ev.dataTransfer.setData("text/plain", String(item.id));
    ev.dataTransfer.effectAllowed = "copy";
  });
  if (isPhoto) {
    const del = document.createElement("button");
    del.className = "pdel";
    del.textContent = "✕";
    del.title = "remove from palette";
    del.addEventListener("click", (ev) => {
      ev.stopPropagation();
      removePaletteItem(item, div);
    });
    div.appendChild(del);
  } else {
    // color (bottom-left) and filled / outline (bottom-right) toggles: set how this tile lands
    const col = document.createElement("button");
    col.className = "pcolor";
    col.title = "color — click to cycle";
    const tog = document.createElement("button");
    tog.className = "pfill";
    const sync = () => {
      col.style.background = COLORS[item.color].fillCss;
      tog.textContent = item.filled ? "●" : "○";
      tog.title = item.filled ? "filled — click for outline only" : "outline — click for filled";
      drawShapeThumb(thumbCanvas, item);
    };
    col.addEventListener("click", (ev) => {
      ev.stopPropagation();
      item.color = (item.color + 1) % COLORS.length;
      sync();
      scheduleSave();
    });
    tog.addEventListener("click", (ev) => {
      ev.stopPropagation();
      item.filled = !item.filled;
      sync();
      scheduleSave();
    });
    item.syncToggle = sync;
    sync();
    div.appendChild(col);
    if (!CURVES.has(item.shape)) div.appendChild(tog);
  }
  sectionEl.appendChild(div);
}

function addPhotoItem(source, label, dataURL) {
  const item = {
    id: nextId++,
    kind: "photo",
    source,
    aspect: source.height / source.width,
    tex: makeTexture(source),
    dataURL: dataURL || null, // cached serialized form for persistence
  };
  state.palette.push(item);
  const thumb = document.createElement("canvas");
  // fit inside 72x72 preserving aspect (no letterbox box around photos)
  const cssW = item.aspect >= 1 ? Math.max(1, Math.round(72 / item.aspect)) : 72;
  const cssH = item.aspect >= 1 ? 72 : Math.max(1, Math.round(72 * item.aspect));
  thumb.width = Math.round(cssW * DPR);
  thumb.height = Math.round(cssH * DPR);
  thumb.style.width = cssW + "px";
  thumb.style.height = cssH + "px";
  thumb.getContext("2d").drawImage(source, 0, 0, thumb.width, thumb.height);
  paletteDom(item, thumb, label, photosEl);
  return item;
}

function hexToRgb(h) {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// grid colors: fill, line base color, line opacity over the fill
const COLORS = [
  ["#e8eaee", "#000000", 0.35],
  ["#e0483f", "#ffffff", 0.55],
  ["#2e9e58", "#ffffff", 0.55],
  ["#3672e0", "#ffffff", 0.55],
  ["#8b5cf6", "#ffffff", 0.55],
].map(([fillHex, lineHex, lineAlpha]) => {
  const fill = hexToRgb(fillHex);
  const base = hexToRgb(lineHex);
  const line = fill.map((c, i) => Math.round(c * (1 - lineAlpha) + base[i] * lineAlpha));
  return {
    fill: fill.map((c) => c / 255),
    line: line.map((c) => c / 255),
    fillCss: fillHex,
    lineCss: `rgb(${line.join(",")})`,
    thumbLineCss: `rgba(${base.join(",")},${lineAlpha})`,
  };
});

const SHAPE_ASPECT = { rect: 1, circle: 1, arc: 1, line: 0, point: 0 }; // h / w
const SHAPE_ID = { rect: 0, circle: 1, arc: 2, line: 3 };              // uShape in the shaders
const CURVES = new Set(["line", "point"]); // never filled: no fill toggle (arcs fill as segments)
const POINT_R = 4.5; // point dot radius, px

function addShapeItem(shape, color, label) {
  const item = {
    id: nextId++,
    kind: "grid",
    shape,                                  // "rect" | "circle" | "arc" | "line" | "point"
    color,                                  // palette toggles: how new layers land
    filled: shape !== "arc",                // an arc lands as a curve; filled = the segment
    aspect: SHAPE_ASPECT[shape],
  };
  state.palette.push(item);
  const thumb = document.createElement("canvas");
  thumb.width = thumb.height = Math.round(72 * DPR);
  thumb.style.width = thumb.style.height = "72px";
  paletteDom(item, thumb, label, shapesEl);
  return item;
}

function removePaletteItem(item, div) {
  state.layers = state.layers.filter((l) => l.item !== item);
  if (state.selected && state.selected.item === item) state.selected = null;
  const i = state.palette.indexOf(item);
  if (i >= 0) state.palette.splice(i, 1);
  if (item.tex) gl.deleteTexture(item.tex);
  div.remove();
  renderAll();
}

// spacing of the world-aligned "graph paper" grids, in z-plane units
const GRID_SPACING = 0.25;

// 72px (device-resolution) thumbnail drawn at thumb scale so the gridding is visible
function drawShapeThumb(c, item) {
  const S = c.width;
  const g = c.getContext("2d");
  const col = COLORS[item.color];
  g.clearRect(0, 0, S, S);
  const outlinePath = (m) => {
    g.beginPath();
    if (item.shape === "circle") g.arc(S / 2, S / 2, S / 2 - m, 0, 2 * Math.PI);
    else if (item.shape === "arc") {
      g.arc(S / 2, S * 0.75 - m / 2, S / 2 - m, Math.PI, 2 * Math.PI);
      g.closePath();
    } else g.rect(m, m, S - 2 * m, S - 2 * m);
  };
  if (item.shape === "arc" && !item.filled) {
    g.strokeStyle = col.fillCss;
    g.lineWidth = 3 * DPR;
    g.lineCap = "round";
    g.beginPath(); g.arc(S / 2, S * 0.62, S * 0.34, Math.PI, 2 * Math.PI); g.stroke();
    return;
  }
  if (item.shape === "point") {
    g.beginPath(); g.arc(S / 2, S / 2, 7 * DPR, 0, 2 * Math.PI);
    g.fillStyle = col.fillCss; g.fill();
    return;
  }
  if (item.shape === "line") {
    g.strokeStyle = col.fillCss;
    g.lineWidth = 3 * DPR;
    g.lineCap = "round";
    g.beginPath(); g.moveTo(12 * DPR, S - 12 * DPR); g.lineTo(S - 12 * DPR, 12 * DPR); g.stroke();
    return;
  }
  if (!item.filled) {
    g.strokeStyle = col.fillCss;
    g.lineWidth = 3 * DPR;
    outlinePath(8 * DPR);
    g.stroke();
    return;
  }
  g.save();
  if (item.shape !== "rect") {
    outlinePath(DPR);
    g.clip();
  }
  const line = col.thumbLineCss;
  g.fillStyle = col.fillCss;
  g.fillRect(0, 0, S, S);
  g.strokeStyle = line;
  g.lineWidth = DPR;
  for (let t = 0; t <= S; t += S / 4) {
    const p = Math.min(S - g.lineWidth, Math.max(g.lineWidth / 2, t));
    g.beginPath(); g.moveTo(p, 0); g.lineTo(p, S); g.stroke();
    g.beginPath(); g.moveTo(0, p); g.lineTo(S, p); g.stroke();
  }
  g.beginPath(); g.moveTo(S / 2, 0); g.lineTo(S / 2, S); g.stroke();
  g.beginPath(); g.moveTo(0, S / 2); g.lineTo(S, S / 2); g.stroke();
  g.restore();
}


/* ---- layers ---- */
function addLayer(item, cx, cy, width) {
  const w = width || state.leftView.half * 0.66;
  const h = w * item.aspect;
  const layer = { item, rect: { x: cx - w / 2, y: cy - h / 2, w, h }, filled: true, color: 0 };
  if (item.kind === "grid") { layer.filled = item.filled && !CURVES.has(item.shape); layer.color = item.color; }
  if (item.shape === "point") layer.rect = { x: cx, y: cy, w: 0, h: 0 };
  // arcs: centre, radius, start angle and angle swept (counter-clockwise); lands as the
  // upper half of a circle centred where it was dropped
  if (item.shape === "arc") layer.arc = { cx, cy, r: w / 2, a0: 0, span: Math.PI };
  state.layers.push(layer);
  state.selected = layer;
  renderAll();
  return layer;
}

function deleteLayer(layer) {
  const i = state.layers.indexOf(layer);
  if (i >= 0) state.layers.splice(i, 1);
  if (state.selected === layer) state.selected = null;
  renderAll();
}

/* ---- shader ---- */
function compileShader(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(log);
  }
  return s;
}

function linkProgram(vsSrc, fsSrc, attrib) {
  const vs = compileShader(gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.bindAttribLocation(prog, 0, attrib);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(log);
  }
  return prog;
}

function setFunction(src) {
  const { glsl, multi, js } = compileExpr(src); // throws on parse error
  const prog = linkProgram(vertexSrc(glsl), FRAG_SRC, "aUV");
  let lprog;
  try {
    lprog = linkProgram(lineVertexSrc(glsl), LINE_FRAG_SRC, "aSeg");
  } catch (e) {
    gl.deleteProgram(prog);
    throw e;
  }
  if (state.program) gl.deleteProgram(state.program);
  if (state.lineProgram) gl.deleteProgram(state.lineProgram);
  state.program = prog;
  state.multi = multi;
  state.evalF = js;
  state.uKR = gl.getUniformLocation(prog, "uKR");
  state.uRect = gl.getUniformLocation(prog, "uRect");
  state.uView = gl.getUniformLocation(prog, "uView");
  state.uAspect = gl.getUniformLocation(prog, "uAspect");
  state.uShape = gl.getUniformLocation(prog, "uShape");
  state.uSpan = gl.getUniformLocation(prog, "uSpan");
  state.uIsGrid = gl.getUniformLocation(prog, "uIsGrid");
  state.uFill = gl.getUniformLocation(prog, "uFill");
  state.uLine = gl.getUniformLocation(prog, "uLine");
  state.uSpacing = gl.getUniformLocation(prog, "uSpacing");
  state.uDpr = gl.getUniformLocation(prog, "uDpr");
  const u = (n) => gl.getUniformLocation(lprog, n);
  state.lineProgram = lprog;
  state.lu = {
    rect: u("uRect"), view: u("uView"), aspect: u("uAspect"), shape: u("uShape"), span: u("uSpan"),
    step: u("uStep"), halfW: u("uHalfW"), color: u("uColor"),
    kr: u("uKR"),
  };
}

/* ---- rendering ---- */
// How many branches of the multi-valued functions (log, arg) to draw: k runs -K..K for each,
// enough for copies 2πk apart (or πk, e.g. log(z)/2) to cover the w-plane view. Returns
// [K, number of instances]; more functions -> fewer branches each, so the draw stays cheap.
const BRANCH_CAP = [0, 64, 12, 5];
function branchSpan(view, multi) {
  if (!multi) return [0, 1];
  const extent = Math.max(Math.abs(view.cx) + view.half * CW / CH, Math.abs(view.cy) + view.half);
  const K = Math.min(BRANCH_CAP[multi], Math.ceil(extent / Math.PI) + 2);
  return [K, (2 * K + 1) ** multi];
}
function renderRight() {
  gl.viewport(0, 0, rightCv.width, rightCv.height);
  gl.clearColor(0.05, 0.06, 0.07, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  const v = state.rightView;
  const [kr, copies] = branchSpan(v, state.multi);
  if (state.program) {
    const lu = state.lu;
    // rect: x, y, w, h (arcs: centre x, y, radius, start angle; span = angle swept)
    const drawOutline = (rect, shape, rgb, span) => {
      gl.useProgram(state.lineProgram);
      gl.bindVertexArray(vaoLine);
      gl.uniform3f(lu.view, v.cx, v.cy, v.half);
      gl.uniform1f(lu.aspect, CW / CH);
      gl.uniform4f(lu.rect, rect.x, rect.y, rect.w, rect.h);
      gl.uniform1f(lu.span, span || 0);
      gl.uniform1i(lu.shape, shape);
      gl.uniform1f(lu.step, 1 / LINE_SEGS);
      gl.uniform1f(lu.halfW, LINE_HALF_PX * 2 / CH);
      gl.uniform3f(lu.color, rgb[0], rgb[1], rgb[2]);
      gl.uniform1i(lu.kr, kr);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, LINE_SEGS * 6, copies);
    };
    for (const layer of state.layers) {
      const r = layer.rect, it = layer.item;
      const shape = SHAPE_ID[it.shape] || 0;
      const col = COLORS[layer.color];
      if (it.shape === "point") continue; // drawn on the overlay below
      if (it.shape === "arc" && !layer.filled) {
        const a = layer.arc;
        drawOutline({ x: a.cx, y: a.cy, w: a.r, h: a.a0 }, shape, col.fill, a.span);
        continue;
      }
      if (!layer.filled || it.shape === "line") {
        drawOutline(r, shape, col.fill);
        continue;
      }
      gl.useProgram(state.program);
      gl.bindVertexArray(vaoFill);
      gl.uniform3f(state.uView, v.cx, v.cy, v.half);
      gl.uniform1f(state.uAspect, CW / CH);
      if (it.shape === "arc") {
        const a = layer.arc;
        gl.uniform4f(state.uRect, a.cx, a.cy, a.r, a.a0);
        gl.uniform1f(state.uSpan, a.span);
      } else gl.uniform4f(state.uRect, r.x, r.y, r.w, r.h);
      gl.uniform1i(state.uShape, shape);
      gl.uniform1i(state.uKR, kr);
      if (it.kind === "grid") {
        gl.uniform1i(state.uIsGrid, 1);
        gl.uniform3f(state.uFill, col.fill[0], col.fill[1], col.fill[2]);
        gl.uniform3f(state.uLine, col.line[0], col.line[1], col.line[2]);
        gl.uniform1f(state.uSpacing, GRID_SPACING);
        gl.uniform1f(state.uDpr, DPR);
      } else {
        gl.uniform1i(state.uIsGrid, 0);
        gl.bindTexture(gl.TEXTURE_2D, it.tex);
      }
      gl.drawElementsInstanced(gl.TRIANGLES, idx.length, gl.UNSIGNED_SHORT, 0, copies);
    }
    gl.bindVertexArray(null);
  }
  drawAxes(octx, overlayCv, state.rightView, true);
  drawPointImages(kr);
  scheduleSave();
}

// a point layer's dot, in either pane
function drawDot(ctx, x, y, css, selected) {
  ctx.beginPath();
  ctx.arc(x, y, POINT_R, 0, 2 * Math.PI);
  ctx.fillStyle = css;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = "rgba(0,0,0,0.7)";
  ctx.stroke();
  if (selected) {
    ctx.beginPath();
    ctx.arc(x, y, POINT_R + 4, 0, 2 * Math.PI);
    ctx.strokeStyle = "rgba(120,170,255,0.9)";
    ctx.stroke();
  }
}

// w = f(z) for each point layer: one dot per branch (log/arg: every k in view)
function drawPointImages(kr) {
  const f = state.evalF;
  if (!f) return;
  const pts = state.layers.filter((l) => l.item.shape === "point");
  if (!pts.length) return;
  const n = state.multi || 0, span = 2 * kr + 1, total = span ** n;
  for (const l of pts) {
    const css = COLORS[l.color].fillCss;
    for (let id = 0; id < total; id++) {
      const ks = [0, 1, 2].map((j) => (Math.floor(id / span ** j) % span) - kr);
      const w = f([l.rect.x, l.rect.y], ks);
      if (!Number.isFinite(w[0]) || !Number.isFinite(w[1])) continue;
      const [px, py] = worldToPix(state.rightView, rightCv, w[0], w[1]);
      if (px < -10 || py < -10 || px > CW + 10 || py > CH + 10) continue;
      drawDot(octx, px, py, css, false);
    }
  }
}

function worldToPix(view, cv, x, y) {
  const ppu = CH / (2 * view.half);
  return [(x - view.cx) * ppu + CW / 2, CH / 2 - (y - view.cy) * ppu];
}
function pixToWorld(view, cv, px, py) {
  const ppu = CH / (2 * view.half);
  return [(px - CW / 2) / ppu + view.cx, view.cy - (py - CH / 2) / ppu];
}

function drawAxes(ctx, cv, view, overlay) {
  if (overlay) ctx.clearRect(0, 0, CW, CH);
  const step = niceStep(view.half);
  ctx.save();
  ctx.strokeStyle = "rgba(255,255,255,0.08)";
  ctx.fillStyle = "rgba(255,255,255,0.45)";
  ctx.font = "11px sans-serif";
  ctx.lineWidth = 1;
  const x0 = view.cx - view.half * CW / CH, x1 = view.cx + view.half * CW / CH;
  const y0 = view.cy - view.half, y1 = view.cy + view.half;
  for (let x = Math.ceil(x0 / step) * step; x <= x1; x += step) {
    const [px] = worldToPix(view, cv, x, 0);
    ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, CH); ctx.stroke();
    if (Math.abs(x) > step / 2) ctx.fillText(fmt(x), px + 3, worldToPix(view, cv, 0, 0)[1] - 4);
  }
  for (let y = Math.ceil(y0 / step) * step; y <= y1; y += step) {
    const [, py] = worldToPix(view, cv, 0, y);
    ctx.beginPath(); ctx.moveTo(0, py); ctx.lineTo(CW, py); ctx.stroke();
    if (Math.abs(y) > step / 2) ctx.fillText(fmt(y) + "i", worldToPix(view, cv, 0, 0)[0] + 4, py - 3);
  }
  ctx.strokeStyle = "rgba(255,255,255,0.35)";
  const [ax] = worldToPix(view, cv, 0, 0);
  const [, ay] = worldToPix(view, cv, 0, 0);
  ctx.beginPath(); ctx.moveTo(ax, 0); ctx.lineTo(ax, CH); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(0, ay); ctx.lineTo(CW, ay); ctx.stroke();
  ctx.restore();
}
function niceStep(half) {
  const raw = half / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * mag;
}
function fmt(x) {
  return Math.abs(x) >= 1000 || (Math.abs(x) < 0.001 && x !== 0)
    ? x.toExponential(0)
    : +x.toFixed(3) + "";
}

const SNAP_PX = 8;     // axis snapping distance, px (hold ⌥ to disable)
// a dragged line end snaps its angle to vertical/horizontal within ANGLE_SNAP_AXIS,
// and to the 45° diagonals within the tighter ANGLE_SNAP_DIAG (hold ⌥ to disable)
const ANGLE_SNAP_AXIS = 4 * Math.PI / 180;
const ANGLE_SNAP_DIAG = 2.5 * Math.PI / 180;
const HANDLE = 5;      // half-size of corner handle, px
const HANDLE_HIT = 9;  // hit-test radius, px

// corners of a layer in pixel coords, order: BL, BR, TL, TR (world orientation)
// (lines: just the two endpoints)
function layerCornersPix(layer) {
  const r = layer.rect, v = state.leftView;
  // arcs: start, end, then the radius handle at the middle of the arc
  if (layer.item.shape === "arc") return arcHandles(layer.arc).map(([x, y]) => worldToPix(v, leftCv, x, y));
  if (layer.item.shape === "point") return [];
  if (layer.item.shape === "line")
    return [worldToPix(v, leftCv, r.x, r.y), worldToPix(v, leftCv, r.x + r.w, r.y + r.h)];
  return [
    worldToPix(v, leftCv, r.x, r.y),
    worldToPix(v, leftCv, r.x + r.w, r.y),
    worldToPix(v, leftCv, r.x, r.y + r.h),
    worldToPix(v, leftCv, r.x + r.w, r.y + r.h),
  ];
}
function hitCorner(layer, px, py) {
  if (!layer) return -1;
  const cs = layerCornersPix(layer);
  for (let c = 0; c < cs.length; c++) {
    if (Math.abs(px - cs[c][0]) <= HANDLE_HIT && Math.abs(py - cs[c][1]) <= HANDLE_HIT) return c;
  }
  return -1;
}
function arcHandles(a) {
  const at = (t) => [a.cx + a.r * Math.cos(a.a0 + t * a.span), a.cy + a.r * Math.sin(a.a0 + t * a.span)];
  return [at(0), at(1), at(0.5)];
}
// is angle t (radians) on the arc's sweep?
function onSweep(a, t) {
  const d = ((t - a.a0) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
  return d <= a.span + 1e-9;
}
// is (x, y) on the arc's side of its chord? (a full circle has no chord: the whole disk)
function inSegment(a, x, y) {
  if (a.span >= 2 * Math.PI - 1e-6) return true;
  const [[sx, sy], [ex, ey], [mx, my]] = arcHandles(a);
  const side = (px, py) => (px - sx) * (ey - sy) - (py - sy) * (ex - sx);
  return side(x, y) * side(mx, my) >= 0;
}
function layerAt(wx, wy) {
  const tol = 6 * (2 * state.leftView.half) / CH;
  for (let i = state.layers.length - 1; i >= 0; i--) {
    const l = state.layers[i], r = l.rect;
    if (l.item.shape === "point") {
      if (Math.hypot(wx - r.x, wy - r.y) <= tol * 1.5) return l;
    } else if (l.item.shape === "arc") {
      const a = l.arc, d = Math.hypot(wx - a.cx, wy - a.cy);
      if (Math.abs(d - a.r) <= tol && onSweep(a, Math.atan2(wy - a.cy, wx - a.cx))) return l;
      if (l.filled && d <= a.r && inSegment(a, wx, wy)) return l;
    } else if (l.item.shape === "line") {
      const len2 = r.w * r.w + r.h * r.h;
      const t = len2 ? Math.max(0, Math.min(1, ((wx - r.x) * r.w + (wy - r.y) * r.h) / len2)) : 0;
      if (Math.hypot(wx - r.x - t * r.w, wy - r.y - t * r.h) <= tol) return l;
    } else if (l.item.shape === "circle") {
      const dx = (wx - r.x - r.w / 2) / (r.w / 2), dy = (wy - r.y - r.h / 2) / (r.h / 2);
      if (dx * dx + dy * dy <= 1) return l;
    } else if (wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h) return l;
  }
  return null;
}

// adds the layer's outline (rect or inscribed ellipse) to the current path
function shapePath(ctx, layer, px, py, pw, ph) {
  ctx.beginPath();
  if (layer.item.shape === "circle") ctx.ellipse(px + pw / 2, py + ph / 2, pw / 2, ph / 2, 0, 0, 2 * Math.PI);
  else if (layer.item.shape === "arc") {
    // the segment: the arc, then its chord back (screen y points down, so angles flip)
    const a = layer.arc, [ax, ay] = worldToPix(state.leftView, leftCv, a.cx, a.cy);
    ctx.arc(ax, ay, a.r * CH / (2 * state.leftView.half), -a.a0, -(a.a0 + a.span), true);
    ctx.closePath();
  } else ctx.rect(px, py, pw, ph);
}

function renderLeft() {
  const v = state.leftView;
  lctx.clearRect(0, 0, CW, CH);
  drawAxes(lctx, leftCv, v, false);
  const ppu = CH / (2 * v.half);
  for (const layer of state.layers) {
    const r = layer.rect;
    const [px, py] = worldToPix(v, leftCv, r.x, r.y + r.h);
    if (layer.item.shape === "point") {
      const [qx, qy] = worldToPix(v, leftCv, r.x, r.y);
      drawDot(lctx, qx, qy, COLORS[layer.color].fillCss, layer === state.selected);
    } else if (layer.item.shape === "arc" && layer.filled) {
      // graph paper clipped to the segment; rect = the circle's bounding box
      const a = layer.arc;
      layer.rect = { x: a.cx - a.r, y: a.cy - a.r, w: 2 * a.r, h: 2 * a.r };
      const [bx, by] = worldToPix(v, leftCv, a.cx - a.r, a.cy + a.r);
      drawGridWindow(layer, bx, by, 2 * a.r * ppu, 2 * a.r * ppu);
    } else if (layer.item.shape === "arc") {
      const a = layer.arc, [ax, ay] = worldToPix(v, leftCv, a.cx, a.cy);
      lctx.strokeStyle = COLORS[layer.color].fillCss;
      lctx.lineWidth = LINE_HALF_PX * 2;
      lctx.lineCap = "round";
      // screen y points down: angles flip sign, so draw from -a0 clockwise
      lctx.beginPath(); lctx.arc(ax, ay, a.r * ppu, -a.a0, -(a.a0 + a.span), true); lctx.stroke();
    } else if (layer.item.shape === "line") {
      const [ax, ay] = worldToPix(v, leftCv, r.x, r.y);
      const [bx, by] = worldToPix(v, leftCv, r.x + r.w, r.y + r.h);
      lctx.strokeStyle = COLORS[layer.color].fillCss;
      lctx.lineWidth = LINE_HALF_PX * 2;
      lctx.lineCap = "round";
      lctx.beginPath(); lctx.moveTo(ax, ay); lctx.lineTo(bx, by); lctx.stroke();
    } else if (layer.item.kind === "grid" && !layer.filled) {
      shapePath(lctx, layer, px, py, r.w * ppu, r.h * ppu);
      lctx.strokeStyle = COLORS[layer.color].fillCss;
      lctx.lineWidth = LINE_HALF_PX * 2;
      lctx.stroke();
    } else if (layer.item.kind === "grid") {
      drawGridWindow(layer, px, py, r.w * ppu, r.h * ppu);
    } else {
      lctx.drawImage(layer.item.source, px, py, r.w * ppu, r.h * ppu);
    }
  }
  drawFields();
  if (state.selected) {
    const r = state.selected.rect, shape = state.selected.item.shape;
    const [px, py] = worldToPix(v, leftCv, r.x, r.y + r.h);
    lctx.strokeStyle = "rgba(120,170,255,0.9)";
    lctx.lineWidth = 1.5;
    if (shape === "arc") {
      // the centre and the radii to both ends, faintly
      const a = state.selected.arc, [ox, oy] = worldToPix(v, leftCv, a.cx, a.cy);
      const [[sx, sy], [ex, ey]] = layerCornersPix(state.selected);
      lctx.save();
      lctx.setLineDash([3, 4]);
      lctx.strokeStyle = "rgba(120,170,255,0.6)";
      lctx.lineWidth = 1;
      lctx.beginPath(); lctx.moveTo(sx, sy); lctx.lineTo(ox, oy); lctx.lineTo(ex, ey); lctx.stroke();
      lctx.restore();
      lctx.beginPath(); lctx.arc(ox, oy, 2.5, 0, 2 * Math.PI); lctx.fillStyle = "rgba(120,170,255,0.9)"; lctx.fill();
    } else if (shape !== "line" && shape !== "point") lctx.strokeRect(px, py, r.w * ppu, r.h * ppu);
    lctx.fillStyle = "#fff";
    lctx.strokeStyle = "rgba(0,0,0,0.5)";
    lctx.lineWidth = 1;
    layerCornersPix(state.selected).forEach(([cx, cy], i) => {
      lctx.beginPath();
      // an arc's radius handle is round; every other handle square
      if (shape === "arc" && i === 2) lctx.arc(cx, cy, HANDLE, 0, 2 * Math.PI);
      else lctx.rect(cx - HANDLE, cy - HANDLE, HANDLE * 2, HANDLE * 2);
      lctx.fill();
      lctx.stroke();
    });
  }
  scheduleSave();
}

// draw a grid layer in the z-plane as a window onto the fixed world-aligned grid
function drawGridWindow(layer, px, py, pw, ph) {
  const v = state.leftView, r = layer.rect, col = COLORS[layer.color];
  // hairlines: one device pixel wide at any zoom, snapped to pixel centers
  const snap = (p) => (Math.floor(p * DPR) + 0.5) / DPR;
  lctx.save();
  shapePath(lctx, layer, px, py, pw, ph);
  lctx.clip();
  lctx.fillStyle = col.fillCss;
  lctx.fillRect(px, py, pw, ph);
  lctx.strokeStyle = col.lineCss;
  lctx.lineWidth = 1 / DPR;
  const sp = GRID_SPACING;
  if (sp * CH / (2 * v.half) >= 3) { // skip when lines would crowd into a solid wash
    lctx.beginPath();
    for (let x = Math.ceil(r.x / sp) * sp; x <= r.x + r.w; x += sp) {
      const gx = snap(worldToPix(v, leftCv, x, 0)[0]);
      lctx.moveTo(gx, py); lctx.lineTo(gx, py + ph);
    }
    for (let y = Math.ceil(r.y / sp) * sp; y <= r.y + r.h; y += sp) {
      const gy = snap(worldToPix(v, leftCv, 0, y)[1]);
      lctx.moveTo(px, gy); lctx.lineTo(px + pw, gy);
    }
    lctx.stroke();
  }
  lctx.restore();
}

/* ---- vector fields on the z-plane: f′(z), ∇u, ∇v (u = Re f, v = Im f) ---- */
const FIELDS = {
  deriv: { label: "f′", color: "#ffb547", title: "complex derivative f′(z), drawn as the vector (Re f′, Im f′)" },
  gradU: { label: "∇u", color: "#ff6b8a", title: "gradient of u = Re f: (∂u/∂x, ∂u/∂y)" },
  gradV: { label: "∇v", color: "#4fd1c5", title: "gradient of v = Im f: (∂v/∂x, ∂v/∂y)" },
};
const FIELD_PX = 34; // arrow spacing on screen, px

// ∂f/∂x (dx = h) or ∂f/∂y (dy = h) by differences either side of z. Where one side crosses a
// branch cut (log, arg, sqrt…) its difference jumps by ~2π/h, so the smaller side is kept.
function partial(f, x, y, dx, dy, h) {
  const a = f([x + dx, y + dy]), b = f([x, y]), c = f([x - dx, y - dy]);
  const p = [(a[0] - b[0]) / h, (a[1] - b[1]) / h], m = [(b[0] - c[0]) / h, (b[1] - c[1]) / h];
  const np = Math.hypot(p[0], p[1]), nm = Math.hypot(m[0], m[1]);
  if (!(np < Infinity)) return nm < Infinity ? m : null;
  if (!(nm < Infinity)) return p;
  if (Math.max(np, nm) > 20 * Math.min(np, nm) + 1) return np < nm ? p : m;
  return [(p[0] + m[0]) / 2, (p[1] + m[1]) / 2];
}

function drawFields() {
  const on = Object.keys(FIELDS).filter((k) => state.fields[k]);
  if (!on.length || !state.evalF) return;
  const v = state.leftView, f = state.evalF;
  const ppu = CH / (2 * v.half), step = FIELD_PX / ppu, h = step * 1e-4;
  const x0 = v.cx - v.half * CW / CH, x1 = v.cx + v.half * CW / CH;
  const y0 = v.cy - v.half, y1 = v.cy + v.half;
  // samples sit at half-steps of a world-aligned lattice, so panning doesn't make them swim
  const arrows = [];
  for (let x = (Math.floor(x0 / step) + 0.5) * step; x < x1; x += step)
    for (let y = (Math.floor(y0 / step) + 0.5) * step; y < y1; y += step) {
      const fx = partial(f, x, y, h, 0, h), fy = partial(f, x, y, 0, h, h);
      if (!fx || !fy) continue;
      const [ux, vx] = fx, [uy, vy] = fy;
      const vec = {
        // Wirtinger ∂f/∂z = ½(f_x − i f_y): f′ wherever f is holomorphic
        deriv: [(ux + vy) / 2, (vx - uy) / 2],
        gradU: [ux, uy],
        gradV: [vx, vy],
      };
      for (const k of on) {
        const [a, b] = vec[k];
        if (Number.isFinite(a) && Number.isFinite(b)) arrows.push({ k, x, y, a, b, m: Math.hypot(a, b) });
      }
    }
  if (!arrows.length) return;
  // one scale for every field (for holomorphic f all three have length |f′|): the 90th
  // percentile magnitude gets a full-length arrow; longer ones are capped at that length
  const mags = arrows.map((r) => r.m).sort((p, q) => p - q);
  const ref = mags[Math.floor(0.9 * (mags.length - 1))] || mags[mags.length - 1] || 1;
  const full = FIELD_PX * 0.8;
  lctx.save();
  lctx.lineCap = "round";
  lctx.lineJoin = "round";
  for (const pass of [0, 1]) { // dark halo first, so arrows read over photos and fills
    for (const r of arrows) {
      const [cx, cy] = worldToPix(v, leftCv, r.x, r.y);
      const len = full * Math.min(1, r.m / ref);
      lctx.strokeStyle = pass ? FIELDS[r.k].color : "rgba(0,0,0,0.55)";
      lctx.fillStyle = lctx.strokeStyle;
      lctx.lineWidth = pass ? 1.5 : 3.5;
      if (len < 1.5) { // ~zero: a dot
        lctx.beginPath(); lctx.arc(cx, cy, pass ? 1.3 : 2.3, 0, 2 * Math.PI); lctx.fill();
        continue;
      }
      // centred on the sample point; screen y points down
      const ux = r.a / r.m, uy = -r.b / r.m;
      const tx = cx - ux * len / 2, ty = cy - uy * len / 2, hx = cx + ux * len / 2, hy = cy + uy * len / 2;
      const hd = Math.min(6, len * 0.4);
      lctx.beginPath();
      lctx.moveTo(tx, ty); lctx.lineTo(hx, hy);
      lctx.moveTo(hx - hd * (ux - 0.5 * uy), hy - hd * (uy + 0.5 * ux));
      lctx.lineTo(hx, hy);
      lctx.lineTo(hx - hd * (ux + 0.5 * uy), hy - hd * (uy - 0.5 * ux));
      lctx.stroke();
    }
  }
  // key, bottom left: which colour is which, and what a full-length arrow means
  lctx.font = "12px sans-serif";
  lctx.textBaseline = "middle";
  let kx = 10;
  const ky = CH - 14;
  const items = [...on.map((k) => [FIELDS[k].label, FIELDS[k].color]), [`full arrow = ${fmt(+ref.toPrecision(3))}`, "#c9d1dc"]];
  const w = items.reduce((t, [s]) => t + lctx.measureText(s).width + 14, 0) + full + 8;
  lctx.fillStyle = "rgba(20,22,26,0.75)";
  lctx.fillRect(4, ky - 11, w + 8, 22);
  for (const [s, col] of items) {
    if (col === "#c9d1dc") { // the sample arrow
      lctx.strokeStyle = col; lctx.lineWidth = 1.5;
      lctx.beginPath();
      lctx.moveTo(kx, ky); lctx.lineTo(kx + full, ky);
      lctx.moveTo(kx + full - 6, ky - 3); lctx.lineTo(kx + full, ky); lctx.lineTo(kx + full - 6, ky + 3);
      lctx.stroke();
      kx += full + 6;
    }
    lctx.fillStyle = col;
    lctx.fillText(s, kx, ky);
    kx += lctx.measureText(s).width + 14;
  }
  lctx.restore();
}

function renderAll() { renderLeft(); renderRight(); }

/* ---- persistence (localStorage; survives reloads) ---- */
const SAVE_KEY = "complexmap.v1";

function currentLatex() {
  return fnInput.value ?? (fnInput.textContent || "").trim();
}

function shrinkToDataURL(src) {
  const maxD = 1024;
  const scale = Math.min(1, maxD / Math.max(src.width, src.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(src.width * scale));
  c.height = Math.max(1, Math.round(src.height * scale));
  c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85);
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveState, 500);
}

function saveState() {
  try {
    const grids = state.palette.filter((p) => p.kind === "grid");
    const photos = state.palette.filter((p) => p.kind === "photo");
    const data = {
      v: 2,
      fn: currentLatex(),
      fields: state.fields,
      leftView: state.leftView,
      rightView: state.rightView,
      photos: photos.map((p) => ({ url: p.dataURL || (p.dataURL = shrinkToDataURL(p.source)) })),
      tiles: grids.map((g) => ({ shape: g.shape, color: g.color, filled: g.filled })),
      layers: state.layers.map((l) =>
        l.item.kind === "grid"
          ? { kind: "shape", shape: l.item.shape, color: l.color, filled: l.filled, rect: l.rect, arc: l.arc }
          : { kind: "photo", i: photos.indexOf(l.item), rect: l.rect }
      ),
    };
    localStorage.setItem(SAVE_KEY, JSON.stringify(data));
  } catch (e) {
    // best-effort: quota exceeded or storage disabled — keep the app working
  }
}

function loadState() {
  try {
    return JSON.parse(localStorage.getItem(SAVE_KEY));
  } catch (e) {
    return null;
  }
}

/* ---- z-plane interactions ---- */
let drag = null;

// Snap a rect's position along one axis so its low edge, centroid or high edge sits on
// the axis (coordinate 0). Returns the adjusted low coordinate, or null if nothing is close.
function snapSpan(lo, size, enabled) {
  if (!enabled) return null;
  const tol = SNAP_PX * (2 * state.leftView.half) / CH;
  let best = null, bestD = tol;
  for (const off of [0, size / 2, size]) {
    const d = Math.abs(lo + off);
    if (d <= bestD) { bestD = d; best = -off; }
  }
  return best;
}
// Snap a single coordinate (a dragged edge) onto the axis.
function snapCoord(c, enabled) {
  const tol = SNAP_PX * (2 * state.leftView.half) / CH;
  return enabled && Math.abs(c) <= tol ? 0 : null;
}
leftCv.addEventListener("pointerdown", (ev) => {
  const [wx, wy] = pixToWorld(state.leftView, leftCv, ev.offsetX, ev.offsetY);
  const corner = hitCorner(state.selected, ev.offsetX, ev.offsetY);
  if (corner >= 0 && state.selected.item.shape === "arc") {
    // a0: the arc as it was when the drag began; t: the dragged end's unwrapped angle
    const a = state.selected.arc;
    drag = { mode: corner === 2 ? "radius" : "arcEnd", layer: state.selected, end: corner,
             a0: { ...a }, t: corner === 0 ? a.a0 : a.a0 + a.span };
  } else if (corner >= 0 && state.selected.item.shape === "line") {
    // r0: the line as it was when the drag began; every move is computed from it
    drag = { mode: "endpoint", layer: state.selected, end: corner, r0: { ...state.selected.rect } };
  } else if (corner >= 0) {
    const r = state.selected.rect;
    // anchor = opposite corner stays fixed
    const anchorX = corner & 1 ? r.x : r.x + r.w;
    const anchorY = corner & 2 ? r.y : r.y + r.h;
    drag = { mode: "resize", layer: state.selected, anchorX, anchorY, aspect: r.h / r.w,
             cx: r.x + r.w / 2, cy: r.y + r.h / 2,
             lockAspect: state.selected.item.shape === "circle" };
  } else {
    const layer = layerAt(wx, wy);
    if (layer) {
      state.selected = layer;
      // offset from pointer to rect origin, so snapping never accumulates drift
      const o = layer.arc ? { x: layer.arc.cx, y: layer.arc.cy } : layer.rect;
      drag = { mode: "layer", layer, ox: o.x - wx, oy: o.y - wy };
      leftCv.style.cursor = "grabbing";
    } else {
      state.selected = null;
      drag = { mode: "pan", px: ev.offsetX, py: ev.offsetY };
    }
    renderAll();
  }
  leftCv.setPointerCapture(ev.pointerId);
});
leftCv.addEventListener("pointermove", (ev) => {
  if (!drag) {
    const c = hitCorner(state.selected, ev.offsetX, ev.offsetY);
    const [wx, wy] = pixToWorld(state.leftView, leftCv, ev.offsetX, ev.offsetY);
    leftCv.style.cursor = c >= 0
      ? (state.selected.item.shape === "line" || state.selected.item.shape === "arc" ? "move" : c === 0 || c === 3 ? "nesw-resize" : "nwse-resize")
      : (layerAt(wx, wy) ? "grab" : "default");
    return;
  }
  if (drag.mode === "radius") {
    // the radius handle: distance from the centre, nothing else
    const [wx, wy] = pixToWorld(state.leftView, leftCv, ev.offsetX, ev.offsetY);
    const a = drag.layer.arc;
    a.r = Math.max(state.leftView.half * 0.01, Math.hypot(wx - a.cx, wy - a.cy));
    renderAll();
    return;
  }
  if (drag.mode === "arcEnd") {
    // an end handle: its angle around the centre sets the arc's length; the other end stays
    // put (⌘/Ctrl: both ends move, about the arc's middle). Angles snap to the axes and
    // diagonals like line ends (⌥ to free).
    const [wx, wy] = pixToWorld(state.leftView, leftCv, ev.offsetX, ev.offsetY);
    const a = drag.layer.arc, a0 = drag.a0, TAU = 2 * Math.PI;
    let ang = Math.atan2(wy - a.cy, wx - a.cx);
    const k = Math.round(ang / (Math.PI / 4));
    if (!ev.altKey && Math.abs(ang - k * Math.PI / 4) <= (k % 2 === 0 ? ANGLE_SNAP_AXIS : ANGLE_SNAP_DIAG))
      ang = k * Math.PI / 4;
    // unwrap next to the previous angle, so the end can travel all the way round
    drag.t += Math.atan2(Math.sin(ang - drag.t), Math.cos(ang - drag.t));
    const minSpan = 0.02;
    if (ev.metaKey || ev.ctrlKey) {
      const mid = a0.a0 + a0.span / 2;
      a.span = Math.min(TAU, Math.max(minSpan, 2 * (drag.end === 1 ? drag.t - mid : mid - drag.t)));
      a.a0 = mid - a.span / 2;
    } else if (drag.end === 1) {
      a.a0 = a0.a0;
      a.span = Math.min(TAU, Math.max(minSpan, drag.t - a0.a0));
    } else {
      const fixed = a0.a0 + a0.span;
      a.span = Math.min(TAU, Math.max(minSpan, fixed - drag.t));
      a.a0 = fixed - a.span;
    }
    renderAll();
    return;
  }
  if (drag.mode === "endpoint") {
    let [wx, wy] = pixToWorld(state.leftView, leftCv, ev.offsetX, ev.offsetY);
    const r = drag.layer.rect, r0 = drag.r0;
    // ⌘/Ctrl: grow about the midpoint (the other end mirrors this one); otherwise the
    // other end stays put
    const centered = ev.metaKey || ev.ctrlKey;
    const ox = drag.end === 0 ? r0.x + r0.w : r0.x, oy = drag.end === 0 ? r0.y + r0.h : r0.y;
    const fx = centered ? r0.x + r0.w / 2 : ox, fy = centered ? r0.y + r0.h / 2 : oy;
    const snapOn = !ev.altKey;
    const ang = Math.atan2(wy - fy, wx - fx);
    const k = Math.round(ang / (Math.PI / 4));
    const snapAng = k * (Math.PI / 4);
    const angTol = k % 2 === 0 ? ANGLE_SNAP_AXIS : ANGLE_SNAP_DIAG;
    if (snapOn && Math.abs(ang - snapAng) <= angTol) {
      // lock to the 45° direction (projecting the cursor onto it), then slide along it
      // to land on an axis if one is close
      const dx = Math.cos(snapAng), dy = Math.sin(snapAng);
      let t = (wx - fx) * dx + (wy - fy) * dy;
      const tol = SNAP_PX * (2 * state.leftView.half) / CH;
      if (Math.abs(dy) > 1e-9 && Math.abs(fy + t * dy) <= tol) t = -fy / dy;
      else if (Math.abs(dx) > 1e-9 && Math.abs(fx + t * dx) <= tol) t = -fx / dx;
      wx = fx + t * dx; wy = fy + t * dy;
    } else {
      wx = snapCoord(wx, snapOn) ?? wx;
      wy = snapCoord(wy, snapOn) ?? wy;
    }
    // the other end: where it was, or mirrored through the midpoint
    const gx = centered ? 2 * fx - wx : ox, gy = centered ? 2 * fy - wy : oy;
    if (drag.end === 0) { r.x = wx; r.y = wy; r.w = gx - wx; r.h = gy - wy; }
    else { r.x = gx; r.y = gy; r.w = wx - gx; r.h = wy - gy; }
    renderAll();
    return;
  }
  if (drag.mode === "resize") {
    let [wx, wy] = pixToWorld(state.leftView, leftCv, ev.offsetX, ev.offsetY);
    const r = drag.layer.rect;
    const min = state.leftView.half * 0.02;
    // edge snapping: the dragged corner's edges land on the axes
    const sx = snapCoord(wx, !ev.altKey), sy = snapCoord(wy, !ev.altKey);
    if (sx !== null) wx = sx;
    if (sy !== null) wy = sy;
    // ⌘/Ctrl: grow about the centre (the opposite corner mirrors this one); otherwise
    // the opposite corner stays put
    const centered = ev.metaKey || ev.ctrlKey;
    const ax = centered ? drag.cx : drag.anchorX, ay = centered ? drag.cy : drag.anchorY;
    const span = centered ? 2 : 1;
    if (ev.shiftKey || drag.lockAspect) {
      // keep the aspect ratio the rect had when the drag started
      r.w = Math.max(min, span * Math.max(Math.abs(wx - ax), Math.abs(wy - ay) / drag.aspect));
      r.h = r.w * drag.aspect;
    } else {
      r.w = Math.max(min, span * Math.abs(wx - ax));
      r.h = Math.max(min, span * Math.abs(wy - ay));
    }
    if (centered) {
      r.x = ax - r.w / 2;
      r.y = ay - r.h / 2;
    } else {
      r.x = wx < ax ? ax - r.w : ax;
      r.y = wy < ay ? ay - r.h : ay;
    }
    renderAll();
    return;
  }
  if (drag.mode === "layer") {
    const [wx, wy] = pixToWorld(state.leftView, leftCv, ev.offsetX, ev.offsetY);
    if (drag.layer.arc) {
      // arcs move by their centre, which snaps to the axes
      const a = drag.layer.arc, x = wx + drag.ox, y = wy + drag.oy;
      a.cx = snapCoord(x, !ev.altKey) ?? x;
      a.cy = snapCoord(y, !ev.altKey) ?? y;
      renderAll();
      return;
    }
    const r = drag.layer.rect;
    const x = wx + drag.ox, y = wy + drag.oy;
    // edge + centroid snapping to the imaginary (x = 0) and real (y = 0) axes
    const sx = snapSpan(x, r.w, !ev.altKey), sy = snapSpan(y, r.h, !ev.altKey);
    r.x = sx ?? x;
    r.y = sy ?? y;
    renderAll();
    return;
  }
  const ppu = CH / (2 * state.leftView.half);
  state.leftView.cx -= (ev.offsetX - drag.px) / ppu;
  state.leftView.cy += (ev.offsetY - drag.py) / ppu;
  drag.px = ev.offsetX; drag.py = ev.offsetY;
  renderAll();
});
const endDrag = () => { drag = null; leftCv.style.cursor = "default"; };
// a Ctrl-click on macOS opens the context menu, which would cut a Ctrl-resize short
leftCv.addEventListener("contextmenu", (ev) => { if (ev.ctrlKey) ev.preventDefault(); });
leftCv.addEventListener("pointerup", endDrag);
leftCv.addEventListener("pointercancel", endDrag);

// pinch gestures arrive as ctrlKey wheel events with tiny deltas — boost them
const zoomFactor = (ev) => Math.exp(ev.deltaY * (ev.ctrlKey ? 0.012 : 0.0015));

leftCv.addEventListener("wheel", (ev) => {
  ev.preventDefault();
  const v = state.leftView;
  const [wx, wy] = pixToWorld(v, leftCv, ev.offsetX, ev.offsetY);
  const f = zoomFactor(ev);
  v.half = Math.min(1e4, Math.max(1e-4, v.half * f));
  const [wx2, wy2] = pixToWorld(v, leftCv, ev.offsetX, ev.offsetY);
  v.cx += wx - wx2; v.cy += wy - wy2;
  renderLeft();
}, { passive: false });

/* drop from palette */
leftCv.addEventListener("dragover", (ev) => {
  ev.preventDefault();
  ev.dataTransfer.dropEffect = "copy";
});
leftCv.addEventListener("drop", (ev) => {
  ev.preventDefault();
  const id = parseInt(ev.dataTransfer.getData("text/plain"), 10);
  const item = state.palette.find((p) => p.id === id);
  if (!item) return;
  const [wx, wy] = pixToWorld(state.leftView, leftCv, ev.offsetX, ev.offsetY);
  addLayer(item, wx, wy);
});

window.addEventListener("keydown", (ev) => {
  if (document.activeElement === fnInput) return;
  if ((ev.key === "r" || ev.key === "R") && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
    const l = state.selected;
    if (l && l.item.shape === "arc") {
      // a quarter turn counter-clockwise about the centre
      l.arc.a0 = (l.arc.a0 + Math.PI / 2) % (2 * Math.PI);
      renderAll();
    }
    return;
  }
  if ((ev.key === "f" || ev.key === "F") && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
    if (state.selected && state.selected.item.kind === "grid" && !CURVES.has(state.selected.item.shape)) {
      state.selected.filled = !state.selected.filled;
      renderAll();
    }
    return;
  }
  if (ev.key !== "Delete" && ev.key !== "Backspace") return;
  if (state.selected) {
    ev.preventDefault();
    deleteLayer(state.selected);
  }
});

/* ---- w-plane interactions ---- */
let rdrag = null;
rightCv.addEventListener("pointerdown", (ev) => {
  rdrag = { px: ev.offsetX, py: ev.offsetY };
  rightCv.setPointerCapture(ev.pointerId);
});
rightCv.addEventListener("pointermove", (ev) => {
  if (!rdrag) return;
  const ppu = CH / (2 * state.rightView.half);
  state.rightView.cx -= (ev.offsetX - rdrag.px) / ppu;
  state.rightView.cy += (ev.offsetY - rdrag.py) / ppu;
  rdrag.px = ev.offsetX; rdrag.py = ev.offsetY;
  renderRight();
});
rightCv.addEventListener("pointerup", () => { rdrag = null; });
rightCv.addEventListener("pointercancel", () => { rdrag = null; });
rightCv.addEventListener("wheel", (ev) => {
  ev.preventDefault();
  const v = state.rightView;
  const [wx, wy] = pixToWorld(v, rightCv, ev.offsetX, ev.offsetY);
  const f = zoomFactor(ev);
  v.half = Math.min(1e4, Math.max(1e-4, v.half * f));
  const [wx2, wy2] = pixToWorld(v, rightCv, ev.offsetX, ev.offsetY);
  v.cx += wx - wx2; v.cy += wy - wy2;
  renderRight();
}, { passive: false });

/* ---- function input ---- */

// Convert MathLive's LaTeX output to this app's plain expression syntax.
function grabGroup(s, i) {
  if (s[i] !== "{") return [s[i] || "", i + 1]; // bare token, e.g. ^2
  let depth = 0, j = i;
  for (; j < s.length; j++) {
    if (s[j] === "{") depth++;
    else if (s[j] === "}") { depth--; if (!depth) break; }
  }
  return [s.slice(i + 1, j), j + 1];
}
function convStructures(s) {
  let out = "", i = 0;
  while (i < s.length) {
    if (s.startsWith("\\frac", i)) {
      const [a, i2] = grabGroup(s, i + 5);
      const [b, i3] = grabGroup(s, i2);
      out += `((${convStructures(a)})/(${convStructures(b)}))`;
      i = i3;
    } else if (s.startsWith("\\sqrt", i)) {
      const [a, i2] = grabGroup(s, i + 5);
      out += `sqrt(${convStructures(a)})`;
      i = i2;
    } else if (s.startsWith("\\overline", i)) {
      const [a, i2] = grabGroup(s, i + 9);
      out += `conj(${convStructures(a)})`;
      i = i2;
    } else if (s[i] === "^") {
      const [a, i2] = grabGroup(s, i + 1);
      out += `^(${convStructures(a)})`;
      i = i2;
    } else if (s[i] === "{") {
      const [a, i2] = grabGroup(s, i);
      out += `(${convStructures(a)})`;
      i = i2;
    } else {
      out += s[i];
      i++;
    }
  }
  return out;
}
function latexToExpr(latex) {
  let s = latex;
  // an empty subscript, e.g. from a log typed before log stopped adding one
  s = s.replace(/_\{\s*(\\placeholder\{\s*\})?\s*\}/g, " ");
  s = s.replace(/\\left|\\right|\\mleft|\\mright|\\!|\\,|\\;|\\:|\\ /g, "");
  s = s.replace(/\\imaginaryI/g, "i").replace(/\\exponentialE/g, "e");
  s = s.replace(/\\differentialD/g, "d");
  s = s.replace(/\\cdot|\\times|\\ast/g, "*");
  s = s.replace(/\\div/g, "/");
  s = s.replace(/\\pi/g, " pi ");
  // twice: MathLive nests them, e.g. \operatorname{\mathrm{Log}}
  for (let k = 0; k < 2; k++) s = s.replace(/\\(?:operatorname|mathrm|text)\{\s*([a-zA-Z]+)\s*\}/g, " $1 ");
  s = s.replace(/\\(sinh|cosh|tanh|sin|cos|tan|exp|ln|log|arg|Re|Im)\b/g, " $1 ");
  s = convStructures(s);
  return s;
}

function readFnSource() {
  return latexToExpr(currentLatex());
}

function applyFunction() {
  const src = readFnSource();
  try {
    setFunction(src);
    fnInput.classList.remove("bad");
    errEl.textContent = "";
    renderAll();
  } catch (e) {
    fnInput.classList.add("bad");
    errEl.textContent = String(e.message || e).split("\n")[0].slice(0, 120);
  }
}
fnInput.addEventListener("input", applyFunction);

// If the MathLive CDN script fails, swap in a plain text input so the app still works.
window.addEventListener("load", () => {
  if (customElements.get("math-field")) {
    // typing "conj" renders as an overbar
    try {
      // MathLive's own "log" shortcut adds a subscript box (\log_{#?}); here log is plain,
      // and Log/Arg type as upright names (the principal values)
      fnInput.inlineShortcuts = {
        ...fnInput.inlineShortcuts,
        conj: "\\overline{#?}",
        log: "\\log",
        Log: "\\operatorname{Log}",
        Arg: "\\operatorname{Arg}",
      };
    } catch (e) { /* older MathLive without inlineShortcuts setter */ }
    // math-field upgraded after boot: re-read the value it now reports
    applyFunction();
    return;
  }
  const plain = document.createElement("input");
  plain.id = "fn";
  plain.value = "e^z";
  plain.spellcheck = false;
  fnInput.replaceWith(plain);
  fnInput = plain;
  plain.addEventListener("input", applyFunction);
  applyFunction();
});
/* presets dropdown with LaTeX-rendered entries */
const PRESETS = [
  "z^2", "z^3", "\\frac{1}{z}", "e^z", "\\ln(z)", "\\sin(z)",
  "\\sqrt{z}", "\\frac{z-1}{z+1}", "z+\\frac{1}{z}", "\\overline{z}",
];
const presetBtn = document.getElementById("presetBtn");
const presetMenu = document.getElementById("presetMenu");
for (const latex of PRESETS) {
  const row = document.createElement("div");
  row.className = "preset-item";
  const mf = document.createElement("math-field");
  mf.setAttribute("read-only", "");
  mf.textContent = latex;
  row.appendChild(mf);
  row.addEventListener("click", () => {
    fnInput.value = latex;
    applyFunction();
    presetMenu.hidden = true;
  });
  presetMenu.appendChild(row);
}
presetBtn.addEventListener("click", (ev) => {
  ev.stopPropagation();
  presetMenu.hidden = !presetMenu.hidden;
});
document.addEventListener("click", () => { presetMenu.hidden = true; });

document.getElementById("file").addEventListener("change", (ev) => {
  const f = ev.target.files[0];
  if (!f) return;
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(img.src);
    const item = addPhotoItem(img, f.name);
    // also place it on the plane right away
    addLayer(item, state.leftView.cx, state.leftView.cy);
  };
  img.src = URL.createObjectURL(f);
  ev.target.value = "";
});

// re-fit on window resize, and when the header changes height (e.g. MathLive loading)
const relayout = () => { layoutCanvases(); renderAll(); };
window.addEventListener("resize", relayout);
new ResizeObserver(relayout).observe(document.querySelector("header"));

/* dismissable pane instructions (dismissal remembered per pane) */
for (const [id, key] of [["hintLeft", "complexmap.hintL"], ["hintRight", "complexmap.hintR"]]) {
  const el = document.getElementById(id);
  if (!el) continue;
  let hidden = false;
  try { hidden = !!localStorage.getItem(key); } catch (e) {}
  if (hidden) { el.remove(); continue; }
  el.querySelector(".hclose").addEventListener("click", () => {
    el.remove();
    try { localStorage.setItem(key, "1"); } catch (e) {}
  });
}

/* vector-field toggles (any combination) */
const fieldSeg = document.getElementById("fieldSeg");
function syncFieldUI() {
  for (const b of fieldSeg.children) b.classList.toggle("on", !!state.fields[b.dataset.k]);
}
for (const [k, fd] of Object.entries(FIELDS)) {
  const b = document.createElement("button");
  b.dataset.k = k;
  b.title = fd.title;
  b.innerHTML = `<span class="sw" style="background:${fd.color}"></span>${fd.label}`;
  b.addEventListener("click", () => {
    state.fields[k] = !state.fields[k];
    syncFieldUI();
    renderLeft();
  });
  fieldSeg.appendChild(b);
}

/* ---- boot ---- */
const shapeItems = {
  rect: addShapeItem("rect", 4, "rectangle"),
  circle: addShapeItem("circle", 3, "circle"),
  arc: addShapeItem("arc", 2, "arc"),
  line: addShapeItem("line", 1, "line"),
  point: addShapeItem("point", 0, "point"),
};
shapeItems.semicircle = shapeItems.arc; // older saves

// an older save's semicircle (rect + quarter turns) as the arc of its curved side
function semicircleToArc(r, rot) {
  let u = 0.5, v = 0; // middle of the diameter, unrotated
  for (let k = 0; k < rot; k++) [u, v] = [1 - v, u];
  return { cx: r.x + u * r.w, cy: r.y + v * r.h, r: (rot % 2 ? r.h : r.w) / 2, a0: rot * Math.PI / 2, span: Math.PI };
}

const saved = loadState();
if (saved && Array.isArray(saved.layers)) {
  if (saved.leftView) Object.assign(state.leftView, saved.leftView);
  if (saved.rightView) Object.assign(state.rightView, saved.rightView);
  if (saved.fields) for (const k in state.fields) state.fields[k] = !!saved.fields[k];
  if (saved.fn) {
    if (customElements.get("math-field")) fnInput.value = saved.fn;
    else fnInput.textContent = saved.fn; // MathLive reads content when it upgrades
  }
  for (const t of saved.tiles || []) {
    const it = shapeItems[t.shape];
    if (!it) continue;
    if (COLORS[t.color]) it.color = t.color;
    // the arc tile's fill only counts from saves made since it had a toggle (v 2)
    if (it.shape !== "arc" || saved.v >= 2) it.filled = t.filled !== false;
    it.syncToggle();
  }
  Promise.all(
    (saved.photos || []).map(
      (p) =>
        new Promise((res) => {
          const img = new Image();
          img.onload = () => res(addPhotoItem(img, "photo", p.url));
          img.onerror = () => res(null);
          img.src = p.url;
        })
    )
  ).then((photoItems) => {
    for (const l of saved.layers) {
      if (!l.rect) continue;
      if (l.kind === "photo") {
        if (photoItems[l.i]) state.layers.push({ item: photoItems[l.i], rect: l.rect, filled: true, color: 0 });
        continue;
      }
      // "grid" = older saves: index into 5 rect tiles then 5 circle tiles, one per color
      const shape = l.kind === "grid" ? (l.i < 5 ? "rect" : "circle") : l.shape;
      const color = l.kind === "grid" ? l.i % 5 : l.color;
      if (!shapeItems[shape]) continue;
      const layer = {
        item: shapeItems[shape], rect: l.rect, filled: l.filled !== false && !CURVES.has(shapeItems[shape].shape),
        color: COLORS[color] ? color : 0,
      };
      if (layer.item.shape === "arc") layer.arc = l.arc || semicircleToArc(l.rect, l.rot | 0);
      state.layers.push(layer);
    }
    renderAll();
  });
} else {
  addLayer(shapeItems.rect, 0, 0, 2);
  state.selected = null;
}
syncFieldUI();
applyFunction();
renderAll();
