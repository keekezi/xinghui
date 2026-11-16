// 不依赖模型的人像解析：皮肤软掩膜、人脸外框、瞳距估计、置信度。
// 做法（全部在长边约 320 像素的缩小图上算，最后把掩膜放大回工作分辨率）：
//   1. 色度特征 u=ln(R/G)、v=ln(B/G)（sRGB 值），先用宽松的通用肤色椭圆 × 画面中上部的位置先验加权，
//      迭代拟合「这个人」的肤色高斯模型；再用选中的最大肤色块重新拟合一次（二次迭代）。
//      木色隔板和皮肤的 R/G 相近，但同样 R/G 下 B/G 明显更低，在 (u,v) 平面里落在皮肤主轴的一侧，
//      自适应模型的马氏距离能把它们分开；黑衣服、头发由亮度门限排除；米色领边色度偏灰，也落在模型外。
//   2. 取位置先验加权面积最大的连通块作为「脸 + 颈」，开运算切断细桥，填洞得到实心轮廓。
//   3. 行宽分析得到脸宽；在脸内找「比周围皮肤暗」的成对块作为双眼（取靠下的一对，避开眉毛），
//      两眼暗块的加权中心距离就是瞳距。找不到双眼时 iod = 0.44 × 脸宽。
//      系数依据：成人瞳距约 60–64 mm，颧骨处脸宽（含少量耳廓的皮肤宽度）约 135–150 mm，比值 0.42–0.46，取中间 0.44。
//   4. 眼、眉、鼻孔、唇线（局部偏暗）和嘴唇（局部偏红）从掩膜里挖掉并做保护性膨胀；外边缘内缩一格后羽化，
//      放大回工作分辨率后在羽化带内按逐像素颜色再收一次边。痘、痣大小的暗块/红块不挖（留给祛瑕）。
//   5. 置信度由肤色块面积、肤色模型是否落在人类肤色范围、脸的形状、是否找到双眼综合而来；< 0.3 时 skin 全 0。
//
// 分两步：parseCore 在缩小图上做 1–5（与输出分辨率无关），parseExpand 把掩膜放大到任意输出尺寸并逐像素收边。
// 同一张照片的预览档与精修档共用一次 parseCore（两档的掩膜、瞳距、五官位置一致），精修档只做 parseExpand。
// parseHeuristic = parseExpand(parseCore(...))，结果与拆分前相同。
import type { ParseResult, Parser } from './types';
import { blurFull, blurSpans3, rectSpans, registerFaceZones, resizeAreaRGBA } from './blemish';

const SMALL_LONG_EDGE = 320;
/** 分割阈值：到自适应肤色模型中心的马氏距离（σ） */
const SEG_SIGMA = 3.3;
/** 五官判定：log 亮度比周围皮肤低多少 */
const DARK_FEATURE = 0.33;
/** 找不到双眼时：瞳距 / 脸宽 */
export const IOD_PER_FACE_WIDTH = 0.44;

interface Gauss2 { mu: [number, number]; inv: [number, number, number]; det: number }

/** 加权二维高斯拟合（带最小方差，防止模型过窄）。 */
function fitGauss(u: Float32Array, v: Float32Array, wt: Float32Array, minStd = 0.02): Gauss2 | null {
  let sw = 0, su = 0, sv = 0;
  for (let i = 0; i < u.length; i++) { const a = wt[i]; if (a > 0) { sw += a; su += a * u[i]; sv += a * v[i]; } }
  if (sw < 1e-6) return null;
  const mu: [number, number] = [su / sw, sv / sw];
  let cuu = 0, cuv = 0, cvv = 0;
  for (let i = 0; i < u.length; i++) {
    const a = wt[i];
    if (a <= 0) continue;
    const du = u[i] - mu[0], dv = v[i] - mu[1];
    cuu += a * du * du; cuv += a * du * dv; cvv += a * dv * dv;
  }
  cuu = cuu / sw + minStd * minStd; cvv = cvv / sw + minStd * minStd; cuv /= sw;
  const det = cuu * cvv - cuv * cuv;
  return { mu, inv: [cvv / det, -cuv / det, cuu / det], det };
}

function maha2(g: Gauss2, u: number, v: number): number {
  const du = u - g.mu[0], dv = v - g.mu[1];
  return g.inv[0] * du * du + 2 * g.inv[1] * du * dv + g.inv[2] * dv * dv;
}

/** 通用肤色范围（宽松）：沿皮肤主轴（R/G 升高、B/G 降低）较长，垂直方向较窄。 */
const GENERIC: Gauss2 = (() => {
  const c = [0.36, -0.26];
  const d = [1 / Math.hypot(1, 1.2), -1.2 / Math.hypot(1, 1.2)];
  const sa = 0.15, sp = 0.075;   // 主轴 / 垂直方向标准差
  const cuu = sa * sa * d[0] * d[0] + sp * sp * d[1] * d[1];
  const cvv = sa * sa * d[1] * d[1] + sp * sp * d[0] * d[0];
  const cuv = (sa * sa - sp * sp) * d[0] * d[1];
  const det = cuu * cvv - cuv * cuv;
  return { mu: [c[0], c[1]], inv: [cvv / det, -cuv / det, cuu / det], det };
})();

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};
/** 亮度门限（sRGB 编码值 0..255）：太暗、过曝都不算皮肤 */
const gateAbs = (y: number) => smoothstep(30, 50, y) * (1 - smoothstep(245, 254, y));

// ---------------- 二值形态学（方形结构元，8 连通） ----------------

function dilate(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return m.slice();
  const t = new Uint8Array(w * h), o = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {           // 横向：滑动窗口计数
    let c = 0;
    for (let x = -r; x < w; x++) {
      if (x + r < w) c += m[y * w + x + r];
      if (x - r - 1 >= 0) c -= m[y * w + x - r - 1];
      if (x >= 0) t[y * w + x] = c > 0 ? 1 : 0;
    }
  }
  for (let x = 0; x < w; x++) {
    let c = 0;
    for (let y = -r; y < h; y++) {
      if (y + r < h) c += t[(y + r) * w + x];
      if (y - r - 1 >= 0) c -= t[(y - r - 1) * w + x];
      if (y >= 0) o[y * w + x] = c > 0 ? 1 : 0;
    }
  }
  return o;
}

function erode(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const inv = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) inv[i] = m[i] ? 0 : 1;
  const d = dilate(inv, w, h, r);
  // 图外视为背景
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
    if (x < r || y < r || x >= w - r || y >= h - r) d[y * w + x] = 1;
  for (let i = 0; i < w * h; i++) d[i] = d[i] ? 0 : 1;
  return d;
}

/** 8 连通标记 */
function label8(m: Uint8Array, w: number, h: number): { lab: Int32Array; n: number } {
  const lab = new Int32Array(w * h), stack = new Int32Array(w * h);
  let n = 0;
  for (let s = 0; s < w * h; s++) {
    if (!m[s] || lab[s]) continue;
    lab[s] = ++n;
    let top = 0;
    stack[top++] = s;
    while (top) {
      const p = stack[--top], x = p % w, y = (p / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (m[q] && !lab[q]) { lab[q] = n; stack[top++] = q; }
      }
    }
  }
  return { lab, n };
}

/** 填洞：从边界出发洪泛背景（4 连通），没被淹到的背景就是洞。 */
function fillHoles(m: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h).fill(1);
  const stack = new Int32Array(w * h);
  let top = 0;
  const push = (p: number) => { if (!m[p] && out[p]) { out[p] = 0; stack[top++] = p; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (top) {
    const p = stack[--top], x = p % w;
    if (x > 0) push(p - 1);
    if (x < w - 1) push(p + 1);
    if (p >= w) push(p - w);
    if (p < w * (h - 1)) push(p + w);
  }
  return out;
}

/** 归一化卷积（只用 mask 内像素的高斯平均）。几个平面共用同一个分母（掩膜的模糊只算一次）。 */
function maskedBlur(xs: [Float32Array, Float32Array], mask: Uint8Array, w: number, h: number, sigma: number): [Float32Array, Float32Array] {
  const N = w * h;
  const den = new Float32Array(N), n0 = new Float32Array(N), n1 = new Float32Array(N);
  for (let i = 0; i < N; i++) if (mask[i]) { den[i] = 1; n0[i] = xs[0][i]; n1[i] = xs[1][i]; }
  // 三个平面一起模糊（与分别 blurFull 逐位相同）
  const b = new Float32Array(N), a0 = new Float32Array(N), a1 = new Float32Array(N);
  blurSpans3(den, n0, n1, w, h, sigma, rectSpans({ x0: 0, y0: 0, x1: w, y1: h }), b, a0, a1);
  for (let i = 0; i < N; i++) {
    a0[i] = b[i] > 1e-3 ? a0[i] / b[i] : xs[0][i];
    a1[i] = b[i] > 1e-3 ? a1[i] / b[i] : xs[1][i];
  }
  return [a0, a1];
}

/**
 * 眼睛位置细化：在原图上以粗定位为中心、±0.25 瞳距的窗口里，把亮度缩小并模糊（σ≈0.05 瞳距，约虹膜半径的一半），
 * 取「模糊亮度 + 离中心距离惩罚」最小的点。虹膜是窗口里最大的圆形暗区，睫毛、眼角细而短，模糊后不如虹膜暗。
 */
function refineEye(rgba: Uint8ClampedArray, width: number, height: number, cx: number, cy: number, iod: number): { x: number; y: number } {
  const q = Math.max(1, Math.round(iod / 120));          // 窗口内降采样，控制计算量
  const r = Math.max(4, Math.round((0.25 * iod) / q));
  const n = 2 * r + 1;
  const lum = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    let acc = 0, c = 0;
    for (let b = 0; b < q; b++) for (let a = 0; a < q; a++) {
      const x = Math.round(cx + (i - r) * q + a), y = Math.round(cy + (j - r) * q + b);
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      const p = 4 * (y * width + x);
      acc += 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]; c++;
    }
    lum[j * n + i] = c ? acc / c : 255;
  }
  const bl = blurFull(lum, n, n, Math.max(1, (0.05 * iod) / q));
  let lo = Infinity, hi = -Infinity;
  for (const v of bl) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  let best = 0, bestS = Infinity;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const s = (bl[j * n + i] - lo) / Math.max(1, hi - lo) + 0.25 * (((i - r) ** 2 + (j - r) ** 2) / (r * r));
    if (s < bestS) { bestS = s; best = j * n + i; }
  }
  return { x: cx + ((best % n) - r) * q + (q - 1) / 2, y: cy + (Math.floor(best / n) - r) * q + (q - 1) / 2 };
}

export interface ParseDebug {
  sw: number; sh: number; scale: number;
  /** 缩小图上的中间结果，供检查图使用 */
  prob: Float32Array; component: Uint8Array; features: Uint8Array; eyes: { x: number; y: number }[] | null;
  model: Gauss2 | null; faceWidth: number; reason: string;
}

function emptyResult(width: number, height: number, confidence: number): ParseResult {
  return { width, height, skin: new Float32Array(width * height), iod: 0.12 * Math.min(width, height), face: null, confidence };
}

/** 缩小图上的解析结果（与输出分辨率无关）。坐标、瞳距、外框都以解析时的图（width×height）为准。 */
export interface ParseCore {
  /** false：没找到可信的人脸（置信度 < 0.3 或中途失败），展开时 skin 全 0 */
  ok: boolean;
  width: number; height: number;
  sw: number; sh: number;
  /** 缩小图上的最终软掩膜（已去五官、内缩、羽化），长度 sw*sh */
  soft: Float32Array;
  model: Gauss2;
  yMed: number;
  eyes: [{ x: number; y: number }, { x: number; y: number }] | null;
  iod: number;
  face: { x: number; y: number; w: number; h: number } | null;
  confidence: number;
  /** 失败时的提示：no-eyes = 找到了像脸的肤色块（不算眼睛的置信度够），但没找到成对的眼睛（质检用） */
  hint?: 'no-eyes';
}

function failCore(width: number, height: number, sw: number, sh: number, confidence: number, hint?: 'no-eyes'): ParseCore {
  const c: ParseCore = { ok: false, width, height, sw, sh, soft: new Float32Array(0), model: GENERIC, yMed: 128, eyes: null, iod: 0, face: null, confidence };
  if (hint) c.hint = hint;
  return c;
}

/** 解析主体。debug 不为空时写入中间结果。 */
export function parseHeuristic(rgba: Uint8ClampedArray, width: number, height: number, debug?: Partial<ParseDebug>): ParseResult {
  return parseExpand(parseCore(rgba, width, height, debug), rgba, width, height);
}

/** 第一步：缩小图上的分割、几何、双眼、五官、置信度。 */
export function parseCore(rgba: Uint8ClampedArray, width: number, height: number, debug?: Partial<ParseDebug>): ParseCore {
  const k = Math.max(1, Math.max(width, height) / SMALL_LONG_EDGE);
  const sw = Math.max(8, Math.round(width / k)), sh = Math.max(8, Math.round(height / k));
  const sx = width / sw, sy = height / sh;   // 缩小图一格 = 原图多少像素
  const N = sw * sh;
  if (debug) Object.assign(debug, { sw, sh, scale: sx, eyes: null, model: null, faceWidth: 0, reason: '' });
  const fail = (reason: string, conf = 0) => { if (debug) debug.reason = reason; return failCore(width, height, sw, sh, conf); };
  if (width < 16 || height < 16) return fail('图太小');

  // ---------- 缩小 + 特征 ----------
  const [R, G, B] = resizeAreaRGBA(rgba, width, height, sw, sh);
  const Y = new Float32Array(N), U0 = new Float32Array(N), V0 = new Float32Array(N), P = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    Y[i] = 0.299 * R[i] + 0.587 * G[i] + 0.114 * B[i];
    U0[i] = Math.log((R[i] + 8) / (G[i] + 8));
    V0[i] = Math.log((B[i] + 8) / (G[i] + 8));
    const x = (i % sw + 0.5) / sw, y = (((i / sw) | 0) + 0.5) / sh;
    P[i] = Math.exp(-0.5 * (((x - 0.5) / 0.25) ** 2 + ((y - 0.42) / 0.28) ** 2));   // 人通常在画面中上部
  }
  // 色度轻度平滑：JPEG 的色度是 2×2 抽样再按 8×8 块压缩的，缩小后仍有块状噪声
  const U = blurFull(U0, sw, sh, 0.8), V = blurFull(V0, sw, sh, 0.8);
  // 逐格不变的量先算好：亮度门限、通用肤色模型的马氏距离（迭代里反复用到）
  const gate = new Float64Array(N), mG = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    gate[i] = gateAbs(Y[i]);
    mG[i] = maha2(GENERIC, U[i], V[i]);
  }

  // ---------- 自适应肤色模型 ----------
  const wt = new Float32Array(N);
  for (let i = 0; i < N; i++) wt[i] = Math.exp(-0.5 * mG[i]) * P[i] * gate[i];
  let model = fitGauss(U, V, wt);
  const eG = new Float64Array(N);
  for (let i = 0; i < N; i++) eG[i] = Math.exp(-0.25 * mG[i]);
  for (let it = 0; it < 4 && model; it++) {
    const m = model;
    const [mu0, mu1] = m.mu, [i0, i1, i2] = m.inv;
    for (let i = 0; i < N; i++) {
      const du = U[i] - mu0, dv = V[i] - mu1;
      wt[i] = Math.exp(-0.5 * (i0 * du * du + 2 * i1 * du * dv + i2 * dv * dv)) * eG[i] * P[i] * gate[i];
    }
    model = fitGauss(U, V, wt);
  }
  if (!model) return fail('没有肤色像素');

  // 亮度参考：模型内、位置先验高的像素的亮度中位数
  const ys = new Float32Array(N);
  const yMedOf = (m: Gauss2, sel: (i: number) => boolean) => {
    let n = 0;
    for (let i = 0; i < N; i++) if (sel(i) && maha2(m, U[i], V[i]) < 4) ys[n++] = Y[i];
    if (!n) return 128;
    const v = ys.subarray(0, n).sort();
    return v[n >> 1];
  };

  const prob = new Float32Array(N);
  const bin = new Uint8Array(N);
  const segment = (m: Gauss2, yMed: number, prev: Uint8Array | null) => {
    const [mu0, mu1] = m.mu, [i0, i1, i2] = m.inv;
    const c = SEG_SIGMA * SEG_SIGMA / 4;
    for (let i = 0; i < N; i++) {
      const g = gate[i] * smoothstep(0.3, 0.45, Y[i] / yMed);
      // 自适应模型很窄（拟合自一个人的脸），判定时放宽到约 3.3σ；木色隔板在这个模型下约 4.5σ 以外
      const du = U[i] - mu0, dv = V[i] - mu1;
      prob[i] = Math.exp(-0.5 * (i0 * du * du + 2 * i1 * du * dv + i2 * dv * dv) / c) * g;
      bin[i] = prob[i] > Math.exp(-2) ? 1 : 0;
    }
    const opened = dilate(erode(bin, sw, sh, 1), sw, sh, 1);
    const { lab, n } = label8(opened, sw, sh);
    if (!n) return null;
    const score = new Float64Array(n + 1);
    for (let i = 0; i < N; i++) if (lab[i]) score[lab[i]] += prev ? (prev[i] ? 1 : 0.05) : P[i];
    let best = 1;
    for (let l = 2; l <= n; l++) if (score[l] > score[best]) best = l;
    const comp = new Uint8Array(N);
    for (let i = 0; i < N; i++) comp[i] = lab[i] === best ? 1 : 0;
    return comp;
  };

  let yMed = yMedOf(model, (i) => P[i] > 0.4);
  let comp = segment(model, yMed, null);
  if (!comp) return fail('没有肤色连通块');
  // 二次迭代：只用选中块（内缩一格）重新拟合
  {
    const core = erode(comp, sw, sh, 1);
    const w2 = new Float32Array(N);
    let cnt = 0;
    for (let i = 0; i < N; i++) if (core[i] && maha2(model, U[i], V[i]) < 6.25) { w2[i] = 1; cnt++; }
    const m2 = cnt > 30 ? fitGauss(U, V, w2) : null;
    if (m2) {
      model = m2;
      const c = comp;
      yMed = yMedOf(model, (i) => c[i] === 1);
      comp = segment(model, yMed, dilate(c, sw, sh, 2)) ?? comp;
    }
  }
  if (debug) { debug.prob = prob.slice(); debug.model = model; }

  // ---------- 几何：脸宽、顶部 ----------
  const solid = fillHoles(comp, sw, sh);
  let area = 0;
  for (let i = 0; i < N; i++) area += solid[i];
  const rowL = new Int32Array(sh).fill(-1), rowR = new Int32Array(sh).fill(-1), rowW = new Int32Array(sh);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) if (solid[y * sw + x]) { if (rowL[y] < 0) rowL[y] = x; rowR[y] = x; rowW[y]++; }
  }
  // 自上而下扫描：脸的高度不会超过 1.5 倍脸宽，在这个范围内的最大行宽就是脸宽（避免把肩膀算进来）
  let top = -1, faceW = 0, faceRow = -1;
  for (let y = 0; y < sh; y++) {
    if (top < 0) { if (rowW[y] >= 3) top = y; else continue; }
    if (faceW > 0 && y - top > 1.5 * faceW) break;
    if (rowW[y] > faceW) { faceW = rowW[y]; faceRow = y; }
  }
  if (top < 0 || faceW < 6) return fail('肤色块太小');
  // 顶部：行宽第一次达到脸宽 30% 的位置（去掉头顶零星的肤色像素）
  for (let y = top; y < sh; y++) if (rowW[y] >= 0.3 * faceW) { top = y; break; }

  // ---------- 局部暗度与偏红：五官 ----------
  const L = new Float32Array(N), du = new Float32Array(N);
  for (let i = 0; i < N; i++) L[i] = Math.log(Y[i] + 4);
  const sig = Math.max(2, 0.05 * faceW);
  const [baseL, baseU] = maskedBlur([L, U], comp, sw, sh, sig);
  const dark = new Float32Array(N);
  for (let i = 0; i < N; i++) { dark[i] = baseL[i] - L[i]; du[i] = U[i] - baseU[i]; }
  // ---------- 双眼 ----------
  const eyeBandTop = top, eyeBandBot = Math.min(sh, top + Math.round(0.95 * faceW));
  const darkBin = new Uint8Array(N);
  for (let y = eyeBandTop; y < eyeBandBot; y++) for (let x = 0; x < sw; x++) {
    const i = y * sw + x;
    darkBin[i] = solid[i] && dark[i] > 0.28 ? 1 : 0;
  }
  const { lab: dl, n: dn } = label8(darkBin, sw, sh);
  interface Blob { x: number; y: number; w: number; n: number; x0: number; x1: number; y0: number; y1: number }
  const blobs: Blob[] = [];
  {
    const acc = Array.from({ length: dn + 1 }, () => ({ sx: 0, sy: 0, sw: 0, n: 0, x0: 1e9, x1: -1, y0: 1e9, y1: -1 }));
    for (let i = 0; i < N; i++) {
      const l = dl[i];
      if (!l) continue;
      const x = i % sw, y = (i / sw) | 0, a = acc[l];
      const wv = (dark[i] - 0.2) ** 2;      // 越暗权重越大：中心落在瞳孔附近
      a.sx += wv * (x + 0.5); a.sy += wv * (y + 0.5); a.sw += wv; a.n++;
      a.x0 = Math.min(a.x0, x); a.x1 = Math.max(a.x1, x); a.y0 = Math.min(a.y0, y); a.y1 = Math.max(a.y1, y);
    }
    for (let l = 1; l <= dn; l++) {
      const a = acc[l];
      // 眼睛的暗区约 0.12×0.05 脸宽：太小的是痣、痘，太大的是头发、阴影
      if (a.n < Math.max(3, (0.03 * faceW) ** 2) || a.n > 0.02 * faceW * faceW) continue;
      blobs.push({ x: a.sx / a.sw, y: a.sy / a.sw, w: a.sw, n: a.n, x0: a.x0, x1: a.x1 + 1, y0: a.y0, y1: a.y1 + 1 });
    }
  }
  // 成对：高度相近、间距 0.3–0.6 脸宽、分居脸中线两侧、大小相近
  const midX = (rowL[faceRow] + rowR[faceRow] + 1) / 2;
  interface Pair { a: Blob; b: Blob; y: number; d: number; score: number; aspect: number }
  const pairs: Pair[] = [];
  for (const a of blobs) for (const b of blobs) {
    if (a.x >= b.x) continue;
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    if (d < 0.3 * faceW || d > 0.6 * faceW) continue;
    if (Math.abs(b.y - a.y) > 0.12 * d) continue;
    if (a.x > midX + 0.05 * faceW || b.x < midX - 0.05 * faceW) continue;
    const sym = Math.abs((a.x + b.x) / 2 - midX) / faceW;
    if (sym > 0.12) continue;
    const sizeRatio = Math.min(a.n, b.n) / Math.max(a.n, b.n);
    if (sizeRatio < 0.25) continue;
    // 眼睛比眉毛「圆」：宽高比小的得分高
    const aspect = ((a.x1 - a.x0) / (a.y1 - a.y0) + (b.x1 - b.x0) / (b.y1 - b.y0)) / 2;
    const score = sizeRatio * (1 - sym * 4) / Math.max(1, aspect / 2.5);
    pairs.push({ a, b, y: (a.y + b.y) / 2, d, score, aspect });
  }
  // 上下两对（眉 + 眼）同时存在、且上面那对更细长（眉毛）时，取靠下的一对
  pairs.sort((p, q) => q.score - p.score);
  let eyes: Pair | null = pairs[0] ?? null;
  if (eyes) {
    for (const p of pairs) {
      const dy = p.y - eyes.y;
      if (dy > 0.08 * faceW && dy < 0.3 * faceW && Math.abs(p.d - eyes.d) < 0.3 * eyes.d && p.score > 0.3 * eyes.score
          && eyes.aspect > 1.3 * p.aspect) eyes = p;
    }
  }
  if (eyes && (eyes.d / faceW < 0.3 || eyes.d / faceW > 0.6)) eyes = null;
  // 在原图上细化：暗块的加权中心会被眼角、睫毛拉偏，改找窗口内模糊后最暗的点（虹膜）
  let eyePts: { x: number; y: number }[] | null = null;
  if (eyes) {
    const dFull = eyes.d * sx;
    eyePts = [eyes.a, eyes.b].map((e) => refineEye(rgba, width, height, e.x * sx, e.y * sy, dFull));
  }

  // ---------- 掩膜：去掉五官并保护性膨胀，外缘内缩后羽化 ----------
  // ---------- 瞳距与眼线高度 ----------
  let iodS: number, eyeY: number;
  if (eyePts) {
    iodS = Math.hypot(eyePts[1].x - eyePts[0].x, eyePts[1].y - eyePts[0].y) / sx;
    eyeY = (eyePts[0].y + eyePts[1].y) / 2 / sy;
  }
  else { iodS = IOD_PER_FACE_WIDTH * faceW; eyeY = top + 0.45 * faceW; }
  // 眼周：有双眼时按位置强制排除（眼白、睫毛无论颜色如何都不能进掩膜）；嘴部：不做高光找回（防止把牙齿当皮肤）
  const eyeZone = (x: number, y: number) => !!eyePts && eyePts.some((e) =>
    ((x - e.x / sx) / (0.36 * iodS)) ** 2 + ((y - e.y / sy) / (0.2 * iodS)) ** 2 < 1);
  const mouthCx = eyePts ? (eyePts[0].x + eyePts[1].x) / 2 / sx : sw / 2;
  const mouthZone = (x: number, y: number) =>
    ((x - mouthCx) / (0.5 * iodS)) ** 2 + ((y - (eyeY + 1.05 * iodS)) / (0.28 * iodS)) ** 2 < 1;
  const feat = new Uint8Array(N);
  const closed = erode(dilate(comp, sw, sh, 1), sw, sh, 1);   // 只把成块的洞当五官，单像素的噪点洞不算
  for (let i = 0; i < N; i++) {
    if (!solid[i]) continue;
    const x = (i % sw) + 0.5, y = ((i / sw) | 0) + 0.5;
    // 比周围皮肤暗约 28% 以上：眼、眉、鼻孔、唇线、发际。嘴以下没有五官，那里的暗块是下巴/脖子的阴影，仍算皮肤
    const darkFeat = dark[i] > DARK_FEATURE && !(eyePts && y > eyeY + 1.4 * iodS);
    const lip = du[i] > 0.07 && dark[i] > 0.08 && mouthZone(x, y);   // 嘴部比周围更红且偏暗：嘴唇
    // 肤色模型之外的洞（眼白、嘴唇、眉毛等）；但比周围亮、色度只是偏淡的洞是皮肤高光（鼻尖、额头），找回来
    const highlight = dark[i] < -0.03 && maha2(model, U[i], V[i]) < 49 && !mouthZone(x, y);
    // 嘴以下被肤色块包住的洞是下巴下方的阴影（亮度门限挡掉的），填回皮肤
    const hole = !closed[i] && !highlight && !(eyePts && y > eyeY + 1.4 * iodS);
    if (hole || darkFeat || lip || eyeZone(x, y)) feat[i] = 1;
  }
  // 痘、痣、红印也「偏暗 / 偏红 / 在肤色模型外」，但它们必须留在掩膜里，否则祛瑕根本看不到它们。
  // 所以五官区（眼、鼻下、嘴）以外、面积不超过瑕疵上限（半径约 0.06 瞳距）的小块不算五官。
  const noseZone = (x: number, y: number) =>
    Math.abs(x - mouthCx) < 0.45 * iodS && y > eyeY + 0.45 * iodS && y < eyeY + 0.95 * iodS;
  {
    const { lab: fl, n: fn } = label8(feat, sw, sh);
    const cnt = new Int32Array(fn + 1), keep = new Uint8Array(fn + 1);
    for (let i = 0; i < N; i++) {
      const l = fl[i];
      if (!l) continue;
      cnt[l]++;
      const x = (i % sw) + 0.5, y = ((i / sw) | 0) + 0.5;
      if (eyeZone(x, y) || mouthZone(x, y) || noseZone(x, y)) keep[l] = 1;
    }
    const small = Math.PI * (0.06 * iodS) ** 2;
    for (let i = 0; i < N; i++) if (fl[i] && !keep[fl[i]] && cnt[fl[i]] <= small) feat[i] = 0;
  }
  const protect = Math.max(1, Math.round(0.025 * faceW));
  const featD = dilate(feat, sw, sh, protect);
  const inner = erode(solid, sw, sh, 1);
  const fin = new Float32Array(N);
  for (let i = 0; i < N; i++) fin[i] = inner[i] && !featD[i] ? 1 : 0;
  const soft = blurFull(fin, sw, sh, 1.0);

  // ---------- 外框、置信度 ----------
  // 下巴：两眼连线下方约 1.6 倍瞳距（自拍略俯拍时偏小）；顶部不高于眼上 1.5 倍瞳距
  const boxTop = Math.max(top, eyeY - 1.5 * iodS);
  const boxBot = Math.min(sh, eyeY + 1.6 * iodS);
  let x0 = sw, x1 = 0;
  for (let y = Math.max(0, Math.round(eyeY - 0.5 * iodS)); y < Math.min(sh, Math.round(eyeY + 0.8 * iodS)); y++) {
    if (rowL[y] < 0) continue;
    x0 = Math.min(x0, rowL[y]); x1 = Math.max(x1, rowR[y] + 1);
  }
  if (x1 <= x0) { x0 = rowL[faceRow]; x1 = rowR[faceRow] + 1; }

  const areaFrac = area / N;
  const mu = model.mu;
  const inHuman = Math.exp(-0.5 * maha2(GENERIC, mu[0], mu[1]));
  const aspect = (boxBot - boxTop) / Math.max(1, x1 - x0);
  const shapeOk = smoothstep(0.6, 0.9, aspect) * (1 - smoothstep(2.0, 2.6, aspect));
  let conf = smoothstep(0.004, 0.03, areaFrac) * smoothstep(0.1, 0.5, inHuman) * shapeOk;
  conf *= eyes ? 0.95 : 0.25;   // 没有成对的眼睛：多半不是正脸，只做调色
  if (debug) {
    debug.component = comp; debug.features = featD; debug.faceWidth = faceW;
    debug.eyes = eyePts;
    debug.reason = eyes ? 'ok' : '没找到成对的眼睛';
  }
  if (conf < 0.3) return failCore(width, height, sw, sh, conf, !eyes && conf / 0.25 >= 0.3 ? 'no-eyes' : undefined);
  return {
    ok: true, width, height, sw, sh, soft, model, yMed,
    eyes: eyePts ? [eyePts[0], eyePts[1]] : null,
    iod: iodS * sx,
    face: { x: x0 * sx, y: boxTop * sy, w: (x1 - x0) * sx, h: (boxBot - boxTop) * sy },
    confidence: conf,
  };
}

/**
 * 第二步：把缩小图上的掩膜放大到 W×H（双线性，像素中心对齐），在羽化带内按 W×H 的逐像素颜色再收一次边。
 * rgba 是 W×H 的图（可以与 parseCore 时的尺寸不同，宽高比应相同）。坐标与瞳距按尺寸比例换算。
 */
export function parseExpand(core: ParseCore, rgba: Uint8ClampedArray, width: number, height: number): ParseResult {
  if (!core.ok) return emptyResult(width, height, core.confidence);
  const { sw, sh, soft, model: m, yMed } = core;
  const sx = width / sw, sy = height / sh;
  const kx = width / core.width, ky = height / core.height;
  const skin = new Float32Array(width * height);
  // 横向插值表：每列的两个源格与权重（与逐像素计算完全相同，只是不重复算）
  const xa = new Int32Array(width), xb = new Int32Array(width), txs = new Float64Array(width);
  for (let x = 0; x < width; x++) {
    const fx = Math.min(Math.max((x + 0.5) / sx - 0.5, 0), sw - 1);
    xa[x] = Math.floor(fx); xb[x] = Math.min(xa[x] + 1, sw - 1); txs[x] = fx - xa[x];
  }
  // 每个源行横向插值一次（相邻的输出行共用），逐像素只剩纵向一次插值；数值与逐像素算完全相同
  const rowOf = new Map<number, Float64Array>();
  const hrow = (r: number) => {
    let v = rowOf.get(r);
    if (v) return v;
    v = new Float64Array(width);
    const o = r * sw;
    for (let x = 0; x < width; x++) v[x] = soft[o + xa[x]] * (1 - txs[x]) + soft[o + xb[x]] * txs[x];
    rowOf.set(r, v);
    if (rowOf.size > 4) rowOf.delete(rowOf.keys().next().value!);
    return v;
  };
  for (let y = 0; y < height; y++) {
    const fy = Math.min(Math.max((y + 0.5) / sy - 0.5, 0), sh - 1);
    const y0 = Math.floor(fy), y1 = Math.min(y0 + 1, sh - 1), ty = fy - y0;
    const top_ = hrow(y0), bot = hrow(y1), o = y * width;
    for (let x = 0; x < width; x++) skin[o + x] = top_[x] * (1 - ty) + bot[x] * ty;
  }
  // 羽化带内按工作分辨率的逐像素颜色再收一次边：缩小图一格约 5 px，领口、木板、头发与皮肤的交界不够准。
  // 只动边缘（掩膜 < 1 处），内部不动——否则偏红的痘会被挖掉，祛瑕就看不到它们了
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x;
    const sv = skin[p];
    if (!(sv > 0.001 && sv < 0.999)) continue;
    let r = 0, g = 0, b = 0, c = 0;
    for (let yy = Math.max(0, y - 1); yy <= Math.min(height - 1, y + 1); yy++)
      for (let xx = Math.max(0, x - 1); xx <= Math.min(width - 1, x + 1); xx++) {
        const q = 4 * (yy * width + xx);
        r += rgba[q]; g += rgba[q + 1]; b += rgba[q + 2]; c++;
      }
    r /= c; g /= c; b /= c;
    const Yp = 0.299 * r + 0.587 * g + 0.114 * b;
    const d2 = maha2(m, Math.log((r + 8) / (g + 8)), Math.log((b + 8) / (g + 8)));
    const cg = 1 - smoothstep(SEG_SIGMA ** 2, (SEG_SIGMA + 1.5) ** 2, d2);
    // 亮度门限比分割时宽：深色头发、黑衣服的色度本来就在模型外，这里只需挡住极暗处，保住脖子背光的一侧
    const lg = gateAbs(Yp) * smoothstep(0.18, 0.3, Yp / yMed);
    skin[p] = sv * cg * lg;
  }
  const eyes = core.eyes ? [{ x: core.eyes[0].x * kx, y: core.eyes[0].y * ky }, { x: core.eyes[1].x * kx, y: core.eyes[1].y * ky }] as [{ x: number; y: number }, { x: number; y: number }] : undefined;
  const iod = core.iod * Math.sqrt(kx * ky);
  if (eyes) registerFaceZones(skin, { eyes, iod });   // 供祛瑕的保护规则使用
  const f = core.face!;
  return {
    width, height, skin, iod,
    face: { x: f.x * kx, y: f.y * ky, w: f.w * kx, h: f.h * ky },
    confidence: core.confidence,
    eyes,
  };
}

/** 不依赖模型的解析器（M1）。以后换成人脸关键点模型时只需实现同一个 Parser 接口。 */
export const heuristicParser: Parser = {
  parse: (rgba, width, height) => parseHeuristic(rgba, width, height),
};
