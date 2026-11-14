// 祛瑕：瑕疵检测（多尺度 DoG + 稳健 z 分数，瑕疵 / 痣 / 拿不准 三分类）与保纹理修补。
// 移植自 reference/retouch_core.py 的 detect_blemishes / classify_spot / heal，算法以参考实现为准。
// 全部在 CPU 上用 Float32Array 计算；与参考实现的对照测试见 tests/golden/run-blemish.cjs。
//
// 为了能和 OpenCV 逐像素对照，这里的高斯模糊、INTER_AREA 缩小、INTER_CUBIC 放大都按 OpenCV 的定义实现
// （核长 = round(8σ+1)|1、BORDER_REFLECT 边界、面积表、a=-0.75 的三次卷积、放大时边界取最近像素）。
// 提速手段：只在需要的矩形区域里算（检测只算皮肤外框，修补只算瑕疵附近），大 σ 先缩小再算（与参考一致）。
import type { Spot } from './types';

const EPS = 1e-6;
const WR = 0.2126, WG = 0.7152, WB = 0.0722;

/** 长边超过它时，检测在缩小图上做（尺度按瞳距自动换算），修补仍在原分辨率。 */
export const DETECT_FULL_RES_MAX = 1600;
/** 缩小检测时的目标瞳距（像素）：缩小倍数 = max(2, 瞳距 / 它)。此时最小尺度 σ = 0.01 瞳距 = 1.5 px，仍能分辨 1 mm 左右的痘；
 *  样片（1707 长边、瞳距约 300）缩小 2 倍后正好也在这个尺度上。 */
export const DETECT_TARGET_IOD = 150;

// --------------------------------------------------------------------------
// 基础件（与 OpenCV 对齐）
// --------------------------------------------------------------------------

/** 半开矩形 [x0,x1)×[y0,y1) */
export interface Rect { x0: number; y0: number; x1: number; y1: number }

const fullRect = (w: number, h: number): Rect => ({ x0: 0, y0: 0, x1: w, y1: h });

/** BORDER_REFLECT：fedcba|abcdefgh|hgfedcb（边缘像素重复一次） */
function reflect(i: number, n: number): number {
  if (n === 1) return 0;
  while (i < 0 || i >= n) i = i < 0 ? -i - 1 : 2 * n - i - 1;
  return i;
}

/** 与 cv2.GaussianBlur(float32, ksize=0) 相同的一维核，只存一半（含中心）。 */
export function gaussKernel(sigma: number): Float32Array {
  const n = Math.round(sigma * 8 + 1) | 1;
  const r = (n - 1) >> 1;
  const half = new Float64Array(r + 1);
  let sum = 0;
  for (let i = 0; i <= r; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    half[i] = v;
    sum += i === 0 ? v : 2 * v;
  }
  const k = new Float32Array(r + 1);
  for (let i = 0; i <= r; i++) k[i] = half[i] / sum;
  return k;
}

/**
 * 可分离高斯，只计算 rect 内的输出（写进 dst 的对应位置），rect 外的 dst 不动。
 * 读取时按整张图做反射边界，所以 rect 内的结果与整图模糊完全相同。
 */
export function blurRect(src: Float32Array, w: number, h: number, sigma: number, rect: Rect, dst: Float32Array): void {
  const k = gaussKernel(sigma);
  const r = k.length - 1;
  const { x0, y0, x1, y1 } = rect;
  const rw = x1 - x0, rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return;
  const th = rh + 2 * r;
  const pw = rw + 2 * r;
  // 中间缓冲复用（只增不减）：每次分配几 MB 的临时数组会让垃圾回收占掉可观的时间
  const tmp = growBuf('blurTmp', th * rw);
  const pad = growBuf('blurPad', pw);
  const k0 = k[0];
  // 列下标：中间段直接拷贝，两端按反射取
  const cols = growInt('blurCols', pw);
  for (let i = 0; i < pw; i++) cols[i] = reflect(x0 - r + i, w);
  const ia = Math.max(0, -(x0 - r)), ib = Math.min(pw, w - (x0 - r));   // [ia, ib) 不越界
  // 横向：对需要的每一行（含上下各 r 行，越界的按反射取）。累加在局部变量里（双精度），只在写回时取整到 float32
  for (let t = 0; t < th; t++) {
    const row = reflect(y0 - r + t, h) * w;
    for (let i = 0; i < ia; i++) pad[i] = src[row + cols[i]];
    if (ib > ia) pad.set(src.subarray(row + x0 - r + ia, row + x0 - r + ib), ia);
    for (let i = Math.max(ib, ia); i < pw; i++) pad[i] = src[row + cols[i]];
    const o = t * rw;
    for (let i = 0; i < rw; i++) {
      const c = i + r;
      let acc = k0 * pad[c];
      for (let j = 1; j <= r; j++) acc += k[j] * (pad[c - j] + pad[c + j]);
      tmp[o + i] = acc;
    }
  }
  // 纵向
  for (let y = 0; y < rh; y++) {
    const c = (y + r) * rw, o = (y0 + y) * w + x0;
    for (let i = 0; i < rw; i++) {
      const ci = c + i;
      let acc = k0 * tmp[ci];
      for (let j = 1, s = rw; j <= r; j++, s += rw) acc += k[j] * (tmp[ci - s] + tmp[ci + s]);
      dst[o + i] = acc;
    }
  }
}

/** 只增不减的临时缓冲（按名字），内容不清零。只给不会重入的函数内部用。 */
const growPool = new Map<string, Float32Array>();
function growBuf(name: string, n: number): Float32Array {
  let a = growPool.get(name);
  if (!a || a.length < n) { a = new Float32Array(Math.ceil(n * 1.25)); growPool.set(name, a); }
  return a;
}
const growIntPool = new Map<string, Int32Array>();
function growInt(name: string, n: number): Int32Array {
  let a = growIntPool.get(name);
  if (!a || a.length < n) { a = new Int32Array(Math.ceil(n * 1.25)); growIntPool.set(name, a); }
  return a;
}
/** 释放引擎 CPU 部分缓存的临时缓冲（换到小图、或长时间空闲时调用，交还内存）。 */
export function releaseScratch(): void {
  growPool.clear(); growIntPool.clear(); scratchPool.clear();
}

export function blurFull(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  const dst = new Float32Array(w * h);
  blurRect(src, w, h, sigma, fullRect(w, h), dst);
  return dst;
}

/**
 * 按行的输出范围：第 y 行只需要 [xl, xr) 的结果（y0 ≤ y < y1）。检测时只有皮肤内部的像素要用，
 * 皮肤外框里有将近一半是头发、背景，按行收窄能省掉这部分的模糊。结果在范围内与整框计算逐位相同。
 */
export interface Spans { y0: number; y1: number; xl: Int32Array; xr: Int32Array }

/** 同 blurRect，但只算 spans 内的输出（横向一遍只算纵向窗口里用得到的列）。 */
export function blurSpans(src: Float32Array, w: number, h: number, sigma: number, sp: Spans, dst: Float32Array): void {
  const k = gaussKernel(sigma);
  const r = k.length - 1, k0 = k[0];
  const { y0, y1, xl, xr } = sp;
  let X0 = w, X1 = 0;
  for (let i = 0; i < y1 - y0; i++) if (xl[i] < xr[i]) { if (xl[i] < X0) X0 = xl[i]; if (xr[i] > X1) X1 = xr[i]; }
  if (X1 <= X0) return;
  const rw = X1 - X0, th = y1 - y0 + 2 * r;
  // 横向第 t 行（对应图像行 y0 - r + t）要算的列：纵向窗口 ±r 内各行范围的并集
  const hl = growInt('spanHl', th), hr = growInt('spanHr', th);
  hl.fill(X1, 0, th); hr.fill(X0, 0, th);
  for (let i = 0; i < y1 - y0; i++) {
    if (xl[i] >= xr[i]) continue;
    for (let t = i; t <= i + 2 * r; t++) { if (xl[i] < hl[t]) hl[t] = xl[i]; if (xr[i] > hr[t]) hr[t] = xr[i]; }
  }
  const tmp = growBuf('blurTmp', th * rw);
  const pad = growBuf('blurPad', rw + 2 * r);
  for (let t = 0; t < th; t++) {
    const a = hl[t], b = hr[t];
    if (a >= b) continue;
    const row = reflect(y0 - r + t, h) * w;
    const n = b - a + 2 * r;
    for (let i = 0; i < n; i++) {
      const c = a - r + i;
      pad[i] = src[row + (c >= 0 && c < w ? c : reflect(c, w))];
    }
    const o = t * rw - X0;
    for (let x = a; x < b; x++) {
      const c = x - a + r;
      let acc = k0 * pad[c];
      for (let j = 1; j <= r; j++) acc += k[j] * (pad[c - j] + pad[c + j]);
      tmp[o + x] = acc;
    }
  }
  for (let y = y0; y < y1; y++) {
    const a = xl[y - y0], b = xr[y - y0];
    const c = (y - y0 + r) * rw - X0, o = y * w;
    for (let x = a; x < b; x++) {
      const ci = c + x;
      let acc = k0 * tmp[ci];
      for (let j = 1, s = rw; j <= r; j++, s += rw) acc += k[j] * (tmp[ci - s] + tmp[ci + s]);
      dst[o + x] = acc;
    }
  }
}

/**
 * 三个平面一起做 blurSpans（同一个核、同一组下标，三条累加链交错进行，比分三次快约 1/4）。
 * 每个平面的结果与单独调用 blurSpans / blurRect 逐位相同。
 */
export function blurSpans3(s0: Float32Array, s1: Float32Array, s2: Float32Array, w: number, h: number, sigma: number, sp: Spans,
                           d0: Float32Array, d1: Float32Array, d2: Float32Array): void {
  const k = gaussKernel(sigma);
  const r = k.length - 1, k0 = k[0];
  const { y0, y1, xl, xr } = sp;
  let X0 = w, X1 = 0;
  for (let i = 0; i < y1 - y0; i++) if (xl[i] < xr[i]) { if (xl[i] < X0) X0 = xl[i]; if (xr[i] > X1) X1 = xr[i]; }
  if (X1 <= X0) return;
  const rw = X1 - X0, th = y1 - y0 + 2 * r;
  const hl = growInt('spanHl', th), hr = growInt('spanHr', th);
  hl.fill(X1, 0, th); hr.fill(X0, 0, th);
  for (let i = 0; i < y1 - y0; i++) {
    if (xl[i] >= xr[i]) continue;
    for (let t = i; t <= i + 2 * r; t++) { if (xl[i] < hl[t]) hl[t] = xl[i]; if (xr[i] > hr[t]) hr[t] = xr[i]; }
  }
  const t0 = growBuf('blur3T0', th * rw), t1 = growBuf('blur3T1', th * rw), t2 = growBuf('blur3T2', th * rw);
  const p0 = growBuf('blur3P0', rw + 2 * r), p1 = growBuf('blur3P1', rw + 2 * r), p2 = growBuf('blur3P2', rw + 2 * r);
  for (let t = 0; t < th; t++) {
    const a = hl[t], b = hr[t];
    if (a >= b) continue;
    const row = reflect(y0 - r + t, h) * w;
    const n = b - a + 2 * r;
    for (let i = 0; i < n; i++) {
      const c = a - r + i;
      const q = row + (c >= 0 && c < w ? c : reflect(c, w));
      p0[i] = s0[q]; p1[i] = s1[q]; p2[i] = s2[q];
    }
    const o = t * rw - X0;
    for (let x = a; x < b; x++) {
      const c = x - a + r;
      let a0 = k0 * p0[c], a1 = k0 * p1[c], a2 = k0 * p2[c];
      for (let j = 1; j <= r; j++) {
        const kj = k[j], u = c - j, v = c + j;
        a0 += kj * (p0[u] + p0[v]); a1 += kj * (p1[u] + p1[v]); a2 += kj * (p2[u] + p2[v]);
      }
      t0[o + x] = a0; t1[o + x] = a1; t2[o + x] = a2;
    }
  }
  for (let y = y0; y < y1; y++) {
    const a = xl[y - y0], b = xr[y - y0];
    const c = (y - y0 + r) * rw - X0, o = y * w;
    for (let x = a; x < b; x++) {
      const ci = c + x;
      let a0 = k0 * t0[ci], a1 = k0 * t1[ci], a2 = k0 * t2[ci];
      for (let j = 1, sft = rw; j <= r; j++, sft += rw) {
        const kj = k[j], u = ci - sft, v = ci + sft;
        a0 += kj * (t0[u] + t0[v]); a1 += kj * (t1[u] + t1[v]); a2 += kj * (t2[u] + t2[v]);
      }
      d0[o + x] = a0; d1[o + x] = a1; d2[o + x] = a2;
    }
  }
}

/** 整个矩形的按行范围 */
export function rectSpans(r: Rect): Spans {
  const n = Math.max(0, r.y1 - r.y0);
  return { y0: r.y0, y1: r.y1, xl: new Int32Array(n).fill(r.x0), xr: new Int32Array(n).fill(r.x1) };
}

/** OpenCV computeResizeAreaTab：每个输出格子覆盖的源像素及面积权重。 */
type AreaTab = { di: Int32Array; si: Int32Array; a: Float32Array };
const areaTabCache = new Map<number, AreaTab>();
function areaTab(ssize: number, dsize: number): AreaTab {
  const key = ssize * 65536 + dsize;
  const hit = areaTabCache.get(key);
  if (hit) return hit;
  if (areaTabCache.size > 4096) areaTabCache.clear();
  const t = areaTabCompute(ssize, dsize);
  areaTabCache.set(key, t);
  return t;
}
function areaTabCompute(ssize: number, dsize: number): AreaTab {
  const scale = ssize / dsize;
  const di: number[] = [], si: number[] = [], a: number[] = [];
  for (let dx = 0; dx < dsize; dx++) {
    const fsx1 = dx * scale, fsx2 = fsx1 + scale;
    const cell = Math.min(scale, ssize - fsx1);
    let sx1 = Math.ceil(fsx1);
    let sx2 = Math.floor(fsx2);
    sx2 = Math.min(sx2, ssize - 1);
    sx1 = Math.min(sx1, sx2);
    if (sx1 - fsx1 > 1e-3) { di.push(dx); si.push(sx1 - 1); a.push((sx1 - fsx1) / cell); }
    for (let sx = sx1; sx < sx2; sx++) { di.push(dx); si.push(sx); a.push(1 / cell); }
    if (fsx2 - sx2 > 1e-3) { di.push(dx); si.push(sx2); a.push(Math.min(Math.min(fsx2 - sx2, 1), cell) / cell); }
  }
  return { di: Int32Array.from(di), si: Int32Array.from(si), a: Float32Array.from(a) };
}

/** cv2.resize(INTER_AREA) 缩小。stride/offset 用于直接读交错存放的多通道数据（如 RGB 的第 offset 个通道）。 */
export function resizeArea(src: Float32Array, w: number, h: number, dw: number, dh: number, stride = 1, offset = 0): Float32Array {
  if (w % dw === 0 && h % dh === 0) {
    // 整数倍：块平均（对应 OpenCV 的 resizeAreaFast）
    const fx = w / dw, fy = h / dh, inv = 1 / (fx * fy);
    const out = new Float32Array(dw * dh);
    const row = new Float32Array(dw);
    for (let Y = 0; Y < dh; Y++) {
      row.fill(0);
      for (let y = Y * fy; y < (Y + 1) * fy; y++) {
        const s = y * w;
        for (let X = 0, x = 0; X < dw; X++) {
          let acc = 0;
          for (let e = x + fx; x < e; x++) acc += src[(s + x) * stride + offset];
          row[X] += acc;
        }
      }
      for (let X = 0; X < dw; X++) out[Y * dw + X] = row[X] * inv;
    }
    return out;
  }
  const tx = areaTab(w, dw), ty = areaTab(h, dh);
  const rows = new Float32Array(h * dw);
  for (let y = 0; y < h; y++) {
    const s = y * w, d = y * dw;
    for (let k = 0; k < tx.di.length; k++) rows[d + tx.di[k]] += tx.a[k] * src[(s + tx.si[k]) * stride + offset];
  }
  const out = new Float32Array(dw * dh);
  for (let k = 0; k < ty.di.length; k++) {
    const d = ty.di[k] * dw, s = ty.si[k] * dw, a = ty.a[k];
    for (let x = 0; x < dw; x++) out[d + x] += a * rows[s + x];
  }
  return out;
}

/** 同 resizeArea，但直接读 8 位 RGBA（一次取出 R、G、B 三个平面，数值与先转 Float32 平面再缩小完全相同）。 */
export function resizeAreaRGBA(rgba: Uint8ClampedArray, w: number, h: number, dw: number, dh: number): [Float32Array, Float32Array, Float32Array] {
  const out: [Float32Array, Float32Array, Float32Array] = [new Float32Array(dw * dh), new Float32Array(dw * dh), new Float32Array(dw * dh)];
  if (w % dw === 0 && h % dh === 0) {
    const fx = w / dw, fy = h / dh, inv = 1 / (fx * fy);
    const rows = [new Float32Array(dw), new Float32Array(dw), new Float32Array(dw)];
    for (let Y = 0; Y < dh; Y++) {
      for (const r of rows) r.fill(0);
      for (let y = Y * fy; y < (Y + 1) * fy; y++) {
        const s = y * w;
        for (let X = 0, x = 0; X < dw; X++) {
          let a0 = 0, a1 = 0, a2 = 0;
          for (let e = x + fx; x < e; x++) { const q = 4 * (s + x); a0 += rgba[q]; a1 += rgba[q + 1]; a2 += rgba[q + 2]; }
          rows[0][X] += a0; rows[1][X] += a1; rows[2][X] += a2;
        }
      }
      for (let c = 0; c < 3; c++) for (let X = 0; X < dw; X++) out[c][Y * dw + X] = rows[c][X] * inv;
    }
    return out;
  }
  const tx = areaTab(w, dw), ty = areaTab(h, dh);
  const r0 = new Float32Array(h * dw), r1 = new Float32Array(h * dw), r2 = new Float32Array(h * dw);
  const di = tx.di, si = tx.si, ta = tx.a, nk = di.length;
  for (let y = 0; y < h; y++) {
    const s = y * w, d = y * dw;
    for (let k = 0; k < nk; k++) {
      const q = 4 * (s + si[k]), a = ta[k], o = d + di[k];
      r0[o] += a * rgba[q]; r1[o] += a * rgba[q + 1]; r2[o] += a * rgba[q + 2];
    }
  }
  const rs = [r0, r1, r2];
  for (let k = 0; k < ty.di.length; k++) {
    const d = ty.di[k] * dw, s = ty.si[k] * dw, a = ty.a[k];
    for (let c = 0; c < 3; c++) { const o = out[c], r = rs[c]; for (let x = 0; x < dw; x++) o[d + x] += a * r[s + x]; }
  }
  return out;
}

/** cv2.resize(INTER_AREA) 缩小交错存放的 3 或 4 通道浮点图的前三个通道（一次读完，数值与逐通道调用 resizeArea 相同）。 */
export function resizeArea3(src: Float32Array, w: number, h: number, dw: number, dh: number, stride: number): [Float32Array, Float32Array, Float32Array] {
  if (w % dw === 0 && h % dh === 0) return [resizeArea(src, w, h, dw, dh, stride, 0), resizeArea(src, w, h, dw, dh, stride, 1), resizeArea(src, w, h, dw, dh, stride, 2)];
  const tx = areaTab(w, dw), ty = areaTab(h, dh);
  const r0 = new Float32Array(h * dw), r1 = new Float32Array(h * dw), r2 = new Float32Array(h * dw);
  const di = tx.di, si = tx.si, ta = tx.a, nk = di.length;
  for (let y = 0; y < h; y++) {
    const s = y * w, d = y * dw;
    for (let k = 0; k < nk; k++) {
      const q = (s + si[k]) * stride, a = ta[k], o = d + di[k];
      r0[o] += a * src[q]; r1[o] += a * src[q + 1]; r2[o] += a * src[q + 2];
    }
  }
  const out: [Float32Array, Float32Array, Float32Array] = [new Float32Array(dw * dh), new Float32Array(dw * dh), new Float32Array(dw * dh)];
  const rs = [r0, r1, r2];
  for (let k = 0; k < ty.di.length; k++) {
    const d = ty.di[k] * dw, s = ty.si[k] * dw, a = ty.a[k];
    for (let c = 0; c < 3; c++) { const o = out[c], r = rs[c]; for (let x = 0; x < dw; x++) o[d + x] += a * r[s + x]; }
  }
  return out;
}

/** 同 resizeArea，但只计算缩小图里 rect 内的格子（写进全尺寸的 dst）。结果与整图缩小后取这一块相同。 */
export function resizeAreaRect(src: Float32Array, w: number, h: number, dw: number, dh: number, rect: Rect, dst: Float32Array): void {
  const tx = areaTab(w, dw), ty = areaTab(h, dh);
  const { x0, y0, x1, y1 } = rect;
  const rw = x1 - x0;
  if (rw <= 0 || y1 <= y0) return;
  // 横向表里落在 [x0,x1) 的项（取成定长数组，循环里不再查表、不走迭代器）
  let nk = 0;
  for (let k = 0; k < tx.di.length; k++) if (tx.di[k] >= x0 && tx.di[k] < x1) nk++;
  const kd = new Int32Array(nk), ks = new Int32Array(nk), ka = new Float32Array(nk);
  for (let k = 0, j = 0; k < tx.di.length; k++) if (tx.di[k] >= x0 && tx.di[k] < x1) { kd[j] = tx.di[k] - x0; ks[j] = tx.si[k]; ka[j] = tx.a[k]; j++; }
  const row = new Float32Array(rw);
  for (let k = 0; k < ty.di.length; k++) {
    const Y = ty.di[k];
    if (Y < y0 || Y >= y1) continue;
    row.fill(0);
    const s = ty.si[k] * w;
    for (let j = 0; j < nk; j++) row[kd[j]] += ka[j] * src[s + ks[j]];
    const a = ty.a[k], o = Y * dw + x0;
    for (let i = 0; i < rw; i++) dst[o + i] += a * row[i];
  }
}

/** OpenCV 三次卷积系数（A = -0.75） */
function cubicCoeffs(x: number, out: Float32Array, o: number): void {
  const A = -0.75;
  out[o] = ((A * (x + 1) - 5 * A) * (x + 1) + 8 * A) * (x + 1) - 4 * A;
  out[o + 1] = ((A + 2) * x - (A + 3)) * x * x + 1;
  out[o + 2] = ((A + 2) * (1 - x) - (A + 3)) * (1 - x) * (1 - x) + 1;
  out[o + 3] = 1 - out[o] - out[o + 1] - out[o + 2];
}

function cubicTab(ssize: number, dsize: number, from: number, to: number): { idx: Int32Array; c: Float32Array } {
  const scale = ssize / dsize;
  const n = to - from;
  const idx = new Int32Array(n * 4), c = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const fx = Math.fround((from + i + 0.5) * scale - 0.5);
    const sx = Math.floor(fx);
    cubicCoeffs(Math.fround(fx - sx), c, 4 * i);
    for (let k = 0; k < 4; k++) idx[4 * i + k] = Math.min(Math.max(sx - 1 + k, 0), ssize - 1);
  }
  return { idx, c };
}

/** cv2.resize(INTER_CUBIC) 放大，只算 rect 内，结果写进 dst（全尺寸）。 */
export function resizeCubicRect(small: Float32Array, sw: number, sh: number, w: number, h: number, rect: Rect, dst: Float32Array): void {
  const { x0, y0, x1, y1 } = rect;
  const rw = x1 - x0;
  if (rw <= 0 || y1 <= y0) return;
  const tx = cubicTab(sw, w, x0, x1), ty = cubicTab(sh, h, y0, y1);
  // 先把用到的源行横向插值，缓存起来
  const rowCache = new Map<number, Float32Array>();
  const hrow = (sy: number): Float32Array => {
    let r = rowCache.get(sy);
    if (r) return r;
    r = new Float32Array(rw);
    const s = sy * sw;
    for (let i = 0; i < rw; i++) {
      const b = 4 * i;
      r[i] = tx.c[b] * small[s + tx.idx[b]] + tx.c[b + 1] * small[s + tx.idx[b + 1]]
        + tx.c[b + 2] * small[s + tx.idx[b + 2]] + tx.c[b + 3] * small[s + tx.idx[b + 3]];
    }
    rowCache.set(sy, r);
    return r;
  };
  for (let j = 0; j < y1 - y0; j++) {
    const b = 4 * j;
    const r0 = hrow(ty.idx[b]), r1 = hrow(ty.idx[b + 1]), r2 = hrow(ty.idx[b + 2]), r3 = hrow(ty.idx[b + 3]);
    const c0 = ty.c[b], c1 = ty.c[b + 1], c2 = ty.c[b + 2], c3 = ty.c[b + 3];
    const o = (y0 + j) * w + x0;
    for (let i = 0; i < rw; i++) dst[o + i] = c0 * r0[i] + c1 * r1[i] + c2 * r2[i] + c3 * r3[i];
  }
}

/** 同 resizeCubicRect，但每行只算 spans 内的列。 */
function resizeCubicSpans(small: Float32Array, sw: number, sh: number, w: number, h: number, sp: Spans, dst: Float32Array): void {
  let X0 = w, X1 = 0;
  for (let i = 0; i < sp.y1 - sp.y0; i++) if (sp.xl[i] < sp.xr[i]) { if (sp.xl[i] < X0) X0 = sp.xl[i]; if (sp.xr[i] > X1) X1 = sp.xr[i]; }
  if (X1 <= X0) return;
  const rw = X1 - X0;
  const tx = cubicTab(sw, w, X0, X1), ty = cubicTab(sh, h, sp.y0, sp.y1);
  // 用到的源行先横向插值、缓存成一整块（按源行号直接取，不用 Map）
  let sy0 = sh, sy1 = -1;
  for (let k = 0; k < ty.idx.length; k++) { if (ty.idx[k] < sy0) sy0 = ty.idx[k]; if (ty.idx[k] > sy1) sy1 = ty.idx[k]; }
  const cache = growBuf('cubicRows', (sy1 - sy0 + 1) * rw);
  const done = new Uint8Array(sy1 - sy0 + 1);
  const tc = tx.c, ti = tx.idx;
  const hrow = (sy: number): number => {
    const o = (sy - sy0) * rw;
    if (done[sy - sy0]) return o;
    done[sy - sy0] = 1;
    const s = sy * sw;
    for (let i = 0; i < rw; i++) {
      const b = 4 * i;
      cache[o + i] = tc[b] * small[s + ti[b]] + tc[b + 1] * small[s + ti[b + 1]] + tc[b + 2] * small[s + ti[b + 2]] + tc[b + 3] * small[s + ti[b + 3]];
    }
    return o;
  };
  for (let j = 0; j < sp.y1 - sp.y0; j++) {
    const a = sp.xl[j], e = sp.xr[j];
    if (a >= e) continue;
    const b = 4 * j;
    const r0 = hrow(ty.idx[b]) - X0, r1 = hrow(ty.idx[b + 1]) - X0, r2 = hrow(ty.idx[b + 2]) - X0, r3 = hrow(ty.idx[b + 3]) - X0;
    const c0 = ty.c[b], c1 = ty.c[b + 1], c2 = ty.c[b + 2], c3 = ty.c[b + 3];
    const o = (sp.y0 + j) * w;
    for (let x = a; x < e; x++) dst[o + x] = c0 * cache[r0 + x] + c1 * cache[r1 + x] + c2 * cache[r2 + x] + c3 * cache[r3 + x];
  }
}

/**
 * 归一化卷积（retouch_core.masked_gauss）：只用 mask 内像素做高斯平均。σ ≥ 8 时在缩小 f=⌊σ/4⌋ 倍的图上算再放大。
 * 只保证 rects 内的输出正确；返回与 planes 一一对应的全尺寸数组（rects 外为 0）。
 * downFrom：σ 不小于它时至少缩小 2 倍再算（默认 ∞，即与参考实现相同的规则）。产品路径的检测用一个较小的值提速，
 * 缩小后 σ/f ≥ 1.5，三次插值放大回来的结果与直接模糊的差在检测阈值面前可以忽略（见 tests/perf 的对照）。
 */
/** 缩小 f 倍后的「掩膜、各平面 × 掩膜」整图（同一批平面做几次大 σ 时只缩小一次）。den 对应掩膜，nums 与 planes 一一对应。 */
export interface SmallPlanes { f: number; sw: number; sh: number; den: Float32Array; nums: Float32Array[] }

/** 预先缩小（INTER_AREA）：结果与 maskedGauss 里按矩形缩小的同一格完全相同 */
export function smallPlanes(planes: Float32Array[], mask: Float32Array, w: number, h: number, f: number): SmallPlanes {
  const sw = Math.max(1, Math.floor(w / f)), sh = Math.max(1, Math.floor(h / f));
  const num = new Float32Array(w * h);
  const nums = planes.map((p) => {
    for (let i = 0; i < w * h; i++) num[i] = p[i] * mask[i];
    return resizeArea(num, w, h, sw, sh);
  });
  return { f, sw, sh, den: resizeArea(mask, w, h, sw, sh), nums };
}

export function maskedGauss(planes: Float32Array[], mask: Float32Array, w: number, h: number, sigma: number, rectsIn: Rect[],
                            downFrom = Infinity, spans?: Spans, outsIn?: Float32Array[], pre?: SmallPlanes): Float32Array[] {
  const rects = disjointRects(rectsIn, w, h);   // 互不重叠，保证每个像素只归一化一次
  const f = downOf(sigma, downFrom);
  const outs = outsIn ?? planes.map(() => new Float32Array(w * h));
  const den = scratch('den', w * h);
  // 分子 p·mask 只需在 rects 外扩「影响半径」的范围内算：更远的像素对 rects 内的结果没有贡献，置 0 不改变结果
  const reachPx = reachOf(sigma, downFrom);
  const reach = disjointRects(rects.map((r) => ({ x0: r.x0 - reachPx, y0: r.y0 - reachPx, x1: r.x1 + reachPx, y1: r.y1 + reachPx })), w, h);
  const premul = (p: Float32Array): Float32Array => {
    const num = scratch('num', w * h);
    for (const r of reach) for (let y = r.y0; y < r.y1; y++)
      for (let i = y * w + r.x0, e = y * w + r.x1; i < e; i++) num[i] = p[i] * mask[i];
    return num;
  };
  if (f >= 2) {
    const sw = Math.max(1, Math.floor(w / f)), sh = Math.max(1, Math.floor(h / f));
    const s = sigma / f;
    const rk = gaussKernel(s).length - 1;
    // 缩小图上只算用得到的格子：放大需要 rects 附近 ±3 格的模糊值，模糊又需要再外扩 rk 格的缩小值
    const kx = sw / w, ky = sh / h;
    const needS = disjointRects(rects.map((r) => ({
      x0: Math.floor(r.x0 * kx) - 3, y0: Math.floor(r.y0 * ky) - 3, x1: Math.ceil(r.x1 * kx) + 3, y1: Math.ceil(r.y1 * ky) + 3 })), sw, sh);
    const srcS = disjointRects(needS.map((r) => ({ x0: r.x0 - rk, y0: r.y0 - rk, x1: r.x1 + rk, y1: r.y1 + rk })), sw, sh);
    const small = scratch('mgSmall', sw * sh), blurred = scratch('mgBlur', sw * sh);
    const blurUp = (src: Float32Array, out: Float32Array) => {
      blurred.fill(0);
      for (const r of needS) blurRect(src, sw, sh, s, r, blurred);
      if (spans) resizeCubicSpans(blurred, sw, sh, w, h, spans, out);
      else for (const r of rects) resizeCubicRect(blurred, sw, sh, w, h, r, out);
    };
    if (pre && pre.f === f && pre.sw === sw && pre.sh === sh && planes.length === 2) {
      // 已经缩小好的整图（同一批平面的几次大 σ 共用一次缩小）；三个平面一起模糊
      const b1 = scratch('mgBlur1', sw * sh), b2 = scratch('mgBlur2', sw * sh);
      blurred.fill(0); b1.fill(0); b2.fill(0);
      for (const r of needS) blurSpans3(pre.den, pre.nums[0], pre.nums[1], sw, sh, s, rectSpans(r), blurred, b1, b2);
      const up = (b: Float32Array, out: Float32Array) => {
        if (spans) resizeCubicSpans(b, sw, sh, w, h, spans, out);
        else for (const r of rects) resizeCubicRect(b, sw, sh, w, h, r, out);
      };
      up(blurred, den); up(b1, outs[0]); up(b2, outs[1]);
    } else {
      const smallBlur = (full: Float32Array, out: Float32Array) => {
        small.fill(0);
        for (const r of srcS) resizeAreaRect(full, w, h, sw, sh, r, small);
        blurUp(small, out);
      };
      smallBlur(mask, den);
      for (let c = 0; c < planes.length; c++) smallBlur(premul(planes[c]), outs[c]);
    }
  } else if (spans && planes.length === 2) {
    const n0 = scratch('num', w * h), n1 = scratch('num2', w * h);
    for (const r of reach) for (let y = r.y0; y < r.y1; y++)
      for (let i = y * w + r.x0, e = y * w + r.x1; i < e; i++) { const m = mask[i]; n0[i] = planes[0][i] * m; n1[i] = planes[1][i] * m; }
    blurSpans3(mask, n0, n1, w, h, sigma, spans, den, outs[0], outs[1]);
  } else if (spans) {
    blurSpans(mask, w, h, sigma, spans, den);
    for (let c = 0; c < planes.length; c++) blurSpans(premul(planes[c]), w, h, sigma, spans, outs[c]);
  } else {
    for (const r of rects) blurRect(mask, w, h, sigma, r, den);
    for (let c = 0; c < planes.length; c++) {
      const num = premul(planes[c]);
      for (const r of rects) blurRect(num, w, h, sigma, r, outs[c]);
    }
  }
  const np = outs.length;
  if (spans) {
    for (let y = spans.y0; y < spans.y1; y++) {
      for (let i = y * w + spans.xl[y - spans.y0], e = y * w + spans.xr[y - spans.y0]; i < e; i++) {
        const d = Math.max(den[i], 1e-4);
        for (let c = 0; c < np; c++) outs[c][i] /= d;
      }
    }
    return outs;
  }
  for (const r of rects) {
    for (let y = r.y0; y < r.y1; y++) {
      for (let i = y * w + r.x0, e = y * w + r.x1; i < e; i++) {
        const d = Math.max(den[i], 1e-4);
        for (let c = 0; c < np; c++) outs[c][i] /= d;
      }
    }
  }
  return outs;
}

/** maskedGauss 的缩小倍数 */
function downOf(sigma: number, downFrom: number): number {
  const f = Math.floor(sigma / 4);
  return f >= 2 ? f : sigma >= downFrom ? 2 : 1;
}

/** 复用的临时缓冲（按长度缓存，不清零）：maskedGauss 只在写过的范围内读它们，避免每次分配几十 MB。 */
const scratchPool = new Map<string, Float32Array>();
function scratch(name: string, n: number): Float32Array {
  const key = name + ':' + n;
  let a = scratchPool.get(key);
  if (!a) {
    if (scratchPool.size > 16) scratchPool.clear();
    a = new Float32Array(n);
    scratchPool.set(key, a);
  }
  return a;
}

/** maskedGauss 的影响半径（像素）：输入在这个距离之外的变化不影响输出。 */
function reachOf(sigma: number, downFrom = Infinity): number {
  const f = downOf(sigma, downFrom);
  return f >= 2 ? (gaussKernel(sigma / f).length + 4) * f : gaussKernel(sigma).length;
}

/** 合并重叠的矩形，保证 maskedGauss 里每个像素只归一化一次。 */
function disjointRects(rects: Rect[], w: number, h: number): Rect[] {
  // 按行切成互不重叠的横条：对每一行求被覆盖的区间并集。矩形数量少（几十个），直接做。
  const clamp = rects
    .map((r) => ({ x0: Math.max(0, r.x0), y0: Math.max(0, r.y0), x1: Math.min(w, r.x1), y1: Math.min(h, r.y1) }))
    .filter((r) => r.x1 > r.x0 && r.y1 > r.y0);
  if (clamp.length <= 1) return clamp;
  const ys = Array.from(new Set(clamp.flatMap((r) => [r.y0, r.y1]))).sort((a, b) => a - b);
  const out: Rect[] = [];
  for (let k = 0; k + 1 < ys.length; k++) {
    const ya = ys[k], yb = ys[k + 1];
    const spans = clamp.filter((r) => r.y0 <= ya && r.y1 >= yb).map((r) => [r.x0, r.x1]).sort((a, b) => a[0] - b[0]);
    let cur: number[] | null = null;
    for (const s of spans) {
      if (cur && s[0] <= cur[1]) cur[1] = Math.max(cur[1], s[1]);
      else { if (cur) out.push({ x0: cur[0], y0: ya, x1: cur[1], y1: yb }); cur = [s[0], s[1]]; }
    }
    if (cur) out.push({ x0: cur[0], y0: ya, x1: cur[1], y1: yb });
  }
  return out;
}

/** 中位数（与 np.median 一致：偶数个取中间两个的平均）。会打乱 a。 */
function median(a: Float32Array): number {
  const n = a.length;
  if (n === 0) return 0;
  const sel = (k: number): number => {
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const pivot = a[(lo + hi) >> 1];
      let i = lo, j = hi;
      while (i <= j) {
        while (a[i] < pivot) i++;
        while (a[j] > pivot) j--;
        if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
      }
      if (k <= j) hi = j; else if (k >= i) lo = i; else return a[k];
    }
    return a[k];
  };
  if (n % 2) return sel(n >> 1);
  const hi = sel(n >> 1);
  // 下半部分的最大值即第 n/2-1 小
  let lo = -Infinity;
  for (let i = 0; i < n >> 1; i++) if (a[i] > lo) lo = a[i];
  return (lo + hi) / 2;
}

/** retouch_core.robust_std：1.4826 × MAD */
export function robustStd(x: Float32Array): number {
  const a = Float32Array.from(x);
  const med = median(a);
  for (let i = 0; i < a.length; i++) a[i] = Math.abs(x[i] - med);
  return 1.4826 * median(a) + 1e-8;
}

/** 4 连通标记，标签按光栅扫描首次出现的顺序编号（与 scipy.ndimage.label 一致），0 为背景。 */
export function label4(m: Uint8Array, w: number, h: number, rect?: Rect): { lab: Int32Array; n: number } {
  // rect：m 在它之外全为 0 时，只扫描 rect（结果相同，省时间）
  const R = rect ?? fullRect(w, h);
  const lab = new Int32Array(w * h);
  const stack = new Int32Array((R.x1 - R.x0) * (R.y1 - R.y0));
  let n = 0;
  for (let yy = R.y0; yy < R.y1; yy++) for (let s = yy * w + R.x0, se = yy * w + R.x1; s < se; s++) {
    if (!m[s] || lab[s]) continue;
    n++;
    let top = 0;
    stack[top++] = s;
    lab[s] = n;
    while (top) {
      const p = stack[--top];
      const x = p % w;
      if (x > 0 && m[p - 1] && !lab[p - 1]) { lab[p - 1] = n; stack[top++] = p - 1; }
      if (x < w - 1 && m[p + 1] && !lab[p + 1]) { lab[p + 1] = n; stack[top++] = p + 1; }
      if (p >= w && m[p - w] && !lab[p - w]) { lab[p - w] = n; stack[top++] = p - w; }
      if (p < w * (h - 1) && m[p + w] && !lab[p + w]) { lab[p + w] = n; stack[top++] = p + w; }
    }
  }
  return { lab, n };
}

/** 十字结构元的腐蚀一次（图外按 0），与 scipy binary_erosion 默认一致。R：m 在它之外全为 0 时只算 R 内（结果相同）。 */
function erodeCross(m: Uint8Array, w: number, h: number, R: Rect = fullRect(w, h)): Uint8Array {
  const o = new Uint8Array(w * h);
  for (let y = Math.max(1, R.y0); y < Math.min(h - 1, R.y1); y++) for (let x = Math.max(1, R.x0); x < Math.min(w - 1, R.x1); x++) {
    const p = y * w + x;
    o[p] = m[p] & m[p - 1] & m[p + 1] & m[p - w] & m[p + w];
  }
  return o;
}

/** 十字膨胀一次。R：结果只在 R 内计算（调用方保证 m 的非零点外扩 1 格仍在 R 内）。 */
function dilateCross(m: Uint8Array, w: number, h: number, R: Rect = fullRect(w, h)): Uint8Array {
  const o = new Uint8Array(w * h);
  for (let y = R.y0; y < R.y1; y++) for (let x = R.x0; x < R.x1; x++) {
    const p = y * w + x;
    o[p] = m[p] | (x > 0 ? m[p - 1] : 0) | (x < w - 1 ? m[p + 1] : 0) | (y > 0 ? m[p - w] : 0) | (y < h - 1 ? m[p + w] : 0);
  }
  return o;
}

/** 十字结构元腐蚀 k 次 = 到最近的「假像素或图外」的城市街区距离 > k。两遍扫描算 L1 距离。
 *  R：m 在 R 之外全为假时只算 R 内（R 外按假处理，与整图结果相同）。 */
function erodeCrossIter(m: Uint8Array, w: number, h: number, k: number, R: Rect = fullRect(w, h)): Uint8Array {
  const d = new Int32Array(w * h);
  const BIG = 1 << 29;
  for (let y = R.y0; y < R.y1; y++) for (let x = R.x0; x < R.x1; x++) {
    const p = y * w + x;
    if (!m[p]) { d[p] = 0; continue; }
    const up = y > R.y0 ? d[p - w] : 0, left = x > R.x0 ? d[p - 1] : 0;
    d[p] = Math.min(BIG, up + 1, left + 1);
  }
  for (let y = R.y1 - 1; y >= R.y0; y--) for (let x = R.x1 - 1; x >= R.x0; x--) {
    const p = y * w + x;
    if (!d[p]) continue;
    const dn = y < R.y1 - 1 ? d[p + w] : 0, right = x < R.x1 - 1 ? d[p + 1] : 0;
    d[p] = Math.min(d[p], dn + 1, right + 1);
  }
  const o = new Uint8Array(w * h);
  for (let y = R.y0; y < R.y1; y++) for (let p = y * w + R.x0, e = y * w + R.x1; p < e; p++) o[p] = d[p] > k ? 1 : 0;
  return o;
}

/** 与 Python 端完全相同的伪随机数（mulberry32），保证修补的取样位置可复现、可对照。 */
export function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Python 的 round：四舍六入五成双 */
function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

// --------------------------------------------------------------------------
// 输入整理
// --------------------------------------------------------------------------

function channelsOf(lin: Float32Array, w: number, h: number): 3 | 4 {
  const c = lin.length / (w * h);
  if (c !== 3 && c !== 4) throw new Error(`lin 长度应为 width*height*3 或 *4，实际 ${lin.length}`);
  return c;
}

function splitPlanes(lin: Float32Array, w: number, h: number): [Float32Array, Float32Array, Float32Array] {
  const c = channelsOf(lin, w, h);
  const R = new Float32Array(w * h), G = new Float32Array(w * h), B = new Float32Array(w * h);
  for (let i = 0, j = 0; i < w * h; i++, j += c) { R[i] = lin[j]; G[i] = lin[j + 1]; B[i] = lin[j + 2]; }
  return [R, G, B];
}

// --------------------------------------------------------------------------
// 检测
// --------------------------------------------------------------------------

/** retouch_core.classify_spot：痣很深且不红（保留），发红的是痘/红印（修掉），其余拿不准（默认不动）。 */
export function classifySpot(darkness: number, redness: number): Spot['kind'] {
  if (darkness > 0.3 && redness < 0.35 * darkness) return 'mole';
  if (redness >= 0.04) return 'blemish';
  return 'uncertain';
}

/** 每个斑点的连通域（像素下标），供 healSpots 按原形状修补。w×h 是记录连通域的检测图尺寸，srcW×srcH 是斑点坐标
 *  所在的图（修补时尺寸相同才按连通域展开，否则画等面积圆）；scale = srcW / w（> 1 表示检测图比它小）。 */
interface Footprint { w: number; h: number; scale: number; idx: Int32Array; srcW: number; srcH: number }
const footprints = new WeakMap<Spot, Footprint>();
const stats = new WeakMap<Spot, SpotStats>();

/** 检测时记录的属性。darkness/redness 为连通域内 −ΔlogY 与 Δlog(R/G) 的最大值；area 为检测分辨率下的像素数；
 * elong 为连通域二阶矩的长短轴比（圆 ≈ 1）；texture 为周围环带的细纹理能量相对全脸中位数的倍数；guard 为被真实照片保护规则改成 uncertain 的原因。 */
export interface SpotStats { darkness: number; redness: number; area: number; elong: number; texture: number; guard?: string }

/** 检测时记录的属性（检查图、调试用）。 */
export function spotInfo(s: Spot): SpotStats | undefined {
  return stats.get(s);
}

function bboxOf(m: Uint8Array, w: number, h: number): Rect | null {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[y * w + x]) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

function detectCore(R: Float32Array, G: Float32Array, B: Float32Array, w: number, h: number,
                    skin: Float32Array, iod: number, zThr: number, downFrom: number): { spots: Spot[]; fps: Int32Array[] } {
  const N = w * h;
  // 皮肤内部（掩膜 > 0.5）与它的外框；之后的逐像素工作都只在外框（或外框外扩 1 格）里做，结果与整图做相同
  const inner = new Uint8Array(N);
  let bx0 = w, by0 = h, bx1 = -1, by1 = -1, nIn = 0;
  for (let y = 0; y < h; y++) for (let x = 0, i = y * w; x < w; x++, i++) {
    if (skin[i] > 0.5) {
      inner[i] = 1; nIn++;
      if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
    }
  }
  if (!nIn) return { spots: [], fps: [] };
  const box: Rect = { x0: bx0, y0: by0, x1: bx1 + 1, y1: by1 + 1 };
  const box1: Rect = { x0: Math.max(0, bx0 - 1), y0: Math.max(0, by0 - 1), x1: Math.min(w, bx1 + 2), y1: Math.min(h, by1 + 2) };
  // log 亮度与 log(R/G)：归一化卷积的分子是「值 × 掩膜」，掩膜为 0 处的值不影响结果，所以只在掩膜 > 0 处与外框内取 log
  // 大数组按名字复用（不清零：只在写过的范围里读），免得每张图分配、回收几十 MB
  const logY = growBuf('detLogY', N), red = growBuf('detRed', N);
  const logAt = (i: number) => {
    const r = R[i], g = G[i], b = B[i];
    logY[i] = Math.log(Math.fround(WR * r + WG * g + WB * b) + EPS);
    red[i] = Math.log((r + EPS) / (g + EPS));
  };
  for (let i = 0; i < N; i++) if (skin[i] > 0) logAt(i);
  for (let y = box.y0; y < box.y1; y++) for (let i = y * w + box.x0, e = y * w + box.x1; i < e; i++) if (!(skin[i] > 0)) logAt(i);
  const innerIdx = new Int32Array(nIn);
  for (let y = box.y0, k = 0; y < box.y1; y++) for (let i = y * w + box.x0, e = y * w + box.x1; i < e; i++) if (inner[i]) innerIdx[k++] = i;
  // 稳健标准差的样本：提速模式下隔一个取一个（几万个样本的中位数、MAD 已经很稳），参考规则下取全部
  const zStep = Number.isFinite(downFrom) ? 2 : 1;
  const nZ = Math.ceil(nIn / zStep);

  const score = growBuf('detScore', N), dark = growBuf('detDark', N), redn = growBuf('detRedn', N);
  for (let y = box.y0; y < box.y1; y++) score.fill(0, y * w + box.x0, y * w + box.x1);   // 只有外框内会被读
  const rects = [box];
  const buf = new Float32Array(nIn);
  const hpE = growBuf('detHpE', N);   // 最细尺度的高频能量（毛孔、胡茬、发丝），给保护规则判断「周围纹理有多强」
  // 只有皮肤内部（掩膜 > 0.5）的结果会被用到：模糊按行收窄到每行内部像素的范围（结果在范围内逐位相同）
  const sxl = new Int32Array(box.y1 - box.y0), sxr = new Int32Array(box.y1 - box.y0);
  for (let y = box.y0; y < box.y1; y++) {
    let a = box.x1, b = box.x0;
    for (let x = box.x0, i = y * w + box.x0; x < box.x1; x++, i++) if (inner[i]) { if (x < a) a = x; b = x + 1; }
    sxl[y - box.y0] = a; sxr[y - box.y0] = Math.max(a, b);
  }
  const spans: Spans = { y0: box.y0, y1: box.y1, xl: sxl, xr: sxr };
  // 输出缓冲按名字复用（不清零：只读写 spans 内的像素）
  const pool = (n: string) => growBuf(n, N);
  const P1 = [pool('detA1'), pool('detA2')], P2 = [pool('detB1'), pool('detB2')], P3 = [pool('detC1'), pool('detC2')];
  // 提速模式（downFrom 有限）下，σ 相差不到 5% 的两次模糊共用一次结果：0.026 瞳距与 2.5 × 0.01 瞳距只差 4%。
  // 只在 0.01 那一档的「大 σ」上用（它只作 DoG 的低频参照，差 4% 在稳健 z 分数里可以忽略）；参考规则下不共用。
  const fast = Number.isFinite(downFrom);
  // 提速模式下几次「缩小 2 倍再模糊」共用同一次缩小（结果与各自缩小完全相同）
  const pre = fast ? smallPlanes([logY, red], skin, w, h, 2) : undefined;
  const mg = (sigma: number, outs: Float32Array[]) => maskedGauss([logY, red], skin, w, h, sigma, rects, downFrom, spans, outs, pre);
  for (const s of [0.01, 0.016, 0.026]) {
    const sg = s * iod;
    const reuse = fast && s === 0.026 && Math.abs(2.5 * 0.01 * iod - sg) <= 0.05 * sg;
    const [a1, r1] = reuse ? P3 : mg(sg, P1);
    const [a2, r2] = mg(2.5 * sg, fast && s === 0.01 ? P3 : P2);   // 0.01 档的大 σ 留在 P3 里给 0.026 档用
    if (s === 0.01) for (let y = box.y0; y < box.y1; y++) for (let i = y * w + box.x0, e = y * w + box.x1; i < e; i++) hpE[i] = (logY[i] - a1[i]) ** 2;
    // 原地变成 dY / dR（只在外框内有意义）
    for (let y = box.y0; y < box.y1; y++) for (let i = y * w + box.x0, e = y * w + box.x1; i < e; i++) {
      a1[i] = a1[i] - a2[i];
      r1[i] = r1[i] - r2[i];
    }
    for (let k = 0, j = 0; k < nIn; k += zStep) buf[j++] = a1[innerIdx[k]];
    const sY = robustStd(buf.subarray(0, nZ));
    for (let k = 0, j = 0; k < nIn; k += zStep) buf[j++] = r1[innerIdx[k]];
    const sR = robustStd(buf.subarray(0, nZ));
    for (let y = box.y0; y < box.y1; y++) for (let i = y * w + box.x0, e = y * w + box.x1; i < e; i++) {
      const zY = -a1[i] / sY, zR = r1[i] / sR;
      const sc = Math.max(zY, 0) + 0.5 * Math.max(zR, 0);
      if (sc > score[i]) { score[i] = sc; dark[i] = -a1[i]; redn[i] = r1[i]; }
    }
  }
  const safe = erodeCrossIter(inner, w, h, Math.max(2, Math.floor(0.02 * iod)), box1);  // 掩膜边缘不可靠
  const cand0 = new Uint8Array(N);
  for (let y = box.y0; y < box.y1; y++) for (let i = y * w + box.x0, e = y * w + box.x1; i < e; i++) cand0[i] = score[i] > zThr && safe[i] ? 1 : 0;
  const cand = dilateCross(erodeCross(cand0, w, h, box), w, h, box1);                // 开运算去孤立噪点
  const { lab, n } = label4(cand, w, h, box1);
  const spots: Spot[] = [], fps: Int32Array[] = [];
  if (!n) return { spots, fps };
  const area = new Float64Array(n + 1), sy = new Float64Array(n + 1), sx = new Float64Array(n + 1);
  const dMax = new Float64Array(n + 1).fill(-Infinity), rMax = new Float64Array(n + 1).fill(-Infinity);
  for (let y = box1.y0; y < box1.y1; y++) for (let x = box1.x0, i = y * w + x; x < box1.x1; x++, i++) {
    const l = lab[i];
    if (!l) continue;
    area[l]++; sy[l] += y; sx[l] += x;
    if (dark[i] > dMax[l]) dMax[l] = dark[i];
    if (redn[i] > rMax[l]) rMax[l] = redn[i];
  }
  const maxArea = Math.PI * (0.05 * iod) ** 2;  // 超过约 3 mm 半径的不当作瑕疵
  const hpSample = new Float32Array(Math.ceil(nIn / 7));
  for (let k = 0, j = 0; k < nIn; k += 7) hpSample[j++] = hpE[innerIdx[k]];
  const hpMed = Math.max(median(hpSample), 1e-12);
  const members: number[][] = Array.from({ length: n + 1 }, () => []);
  for (let y = box1.y0; y < box1.y1; y++) for (let i = y * w + box1.x0, e = y * w + box1.x1; i < e; i++) if (lab[i] && area[lab[i]] <= maxArea) members[lab[i]].push(i);
  const ring = new Float32Array(1024);
  let ringBuf = ring;
  for (let l = 1; l <= n; l++) {
    if (area[l] > maxArea) continue;
    const cx = sx[l] / area[l], cy = sy[l] / area[l];
    let mxx = 0, myy = 0, mxy = 0;
    for (const i of members[l]) { const dx = i % w - cx, dy = Math.floor(i / w) - cy; mxx += dx * dx; myy += dy * dy; mxy += dx * dy; }
    const tr = (mxx + myy) / area[l], det = (mxx * myy - mxy * mxy) / (area[l] * area[l]);
    const disc = Math.sqrt(Math.max(tr * tr / 4 - det, 0));
    const elong = Math.sqrt((tr / 2 + disc + 1 / 12) / Math.max(tr / 2 - disc + 1 / 12, 1e-6));
    const spot: Spot = { x: cx, y: cy, r: Math.sqrt(area[l] / Math.PI), kind: classifySpot(dMax[l], rMax[l]) };
    // 环带（2r~4r）内高频能量的中位数 / 全脸皮肤的中位数
    const r = spot.r, rIn = Math.max(2 * r, r + 3), rOut = Math.max(4 * r, r + 10);
    const yA = Math.max(0, Math.floor(cy - rOut)), yB = Math.min(h - 1, Math.ceil(cy + rOut));
    const xA = Math.max(0, Math.floor(cx - rOut)), xB = Math.min(w - 1, Math.ceil(cx + rOut));
    const cap = (yB - yA + 1) * (xB - xA + 1);
    if (ringBuf.length < cap) ringBuf = new Float32Array(cap);
    let nr = 0;
    for (let y = yA; y <= yB; y++)
      for (let x = xA; x <= xB; x++) {
        const d2 = (x - cx) ** 2 + (y - cy) ** 2;
        if (d2 >= rIn * rIn && d2 <= rOut * rOut && inner[y * w + x] && !lab[y * w + x]) ringBuf[nr++] = hpE[y * w + x];
      }
    const texture = nr ? median(ringBuf.subarray(0, nr)) / hpMed : 1;
    stats.set(spot, { darkness: dMax[l], redness: rMax[l], area: area[l], elong, texture });
    spots.push(spot);
    fps.push(Int32Array.from(members[l]));
  }
  return { spots, fps };
}

/** 斑点长短轴比超过它就不当作痘或痣（多半是皱褶、鼻翼/嘴角阴影、发丝） */
export const GUARD_MAX_ELONG = 2.2;
/** 斑点周围 r + 它 × 瞳距 范围内只要有非皮肤（掩膜 < 0.5），就不修（靠近眉、眼、鼻孔、嘴角、发际） */
export const GUARD_EDGE_MARGIN = 0.06;

/**
 * 五官位置（工作分辨率像素），由解析器登记，按皮肤掩膜数组对象查找。
 * 管线只把 skin 传给 detectSpots，所以用 WeakMap 挂在 skin 上传递，不改接口；没登记时只用不依赖位置的规则。
 */
export interface FaceZones { eyes: [{ x: number; y: number }, { x: number; y: number }]; iod: number }
const faceZones = new WeakMap<Float32Array, FaceZones>();
export function registerFaceZones(skin: Float32Array, z: FaceZones): void { faceZones.set(skin, z); }

/**
 * 真实照片的保护规则（参考实现里没有；合成场景上不会触发，对照测试据此断言）。只改分类，不新增、不删除斑点。
 * 1. 痣：形状圆、颜色深而不太红的，按痣保留——参考规则「暗度 > 0.30」是在合成图上定的，真实照片里小痣的 DoG 暗度
 *    只有 0.12–0.30。改为：暗度 ≥ 0.25 且红度 < 0.8×暗度，或暗度 ≥ 0.12 且红度 < 0.3×暗度（合成瑕疵暗度 ≤ 0.17、红/暗 ≥ 0.38，不受影响）。
 *    靠近五官或掩膜边缘的不升级（眉头、发际线、鼻孔会被误当成痣），保持原分类后再走第 2 条。
 * 2. 宁可不修：细长的（皱褶、阴影、发丝）、靠近非皮肤的（眉、眼、鼻孔、嘴角、发际线）、
 *    唇周与鼻翼区、下巴胡茬区（嘴以下且周围细纹理高于全脸中位数）、下巴以下（阴影、颈纹）的 blemish / mole 一律改为 uncertain。
 */
function applyGuards(spots: Spot[], skin: Float32Array, w: number, h: number, iod: number): void {
  const zones = faceZones.get(skin);
  const nearEdge = (s: Spot, margin: number) => {
    const R = s.r + margin * iod, R2 = R * R;
    const step = Math.max(1, Math.floor(R / 12));
    for (let y = Math.max(0, Math.floor(s.y - R)); y <= Math.min(h - 1, Math.ceil(s.y + R)); y += step)
      for (let x = Math.max(0, Math.floor(s.x - R)); x <= Math.min(w - 1, Math.ceil(s.x + R)); x += step)
        if ((x - s.x) ** 2 + (y - s.y) ** 2 <= R2 && skin[y * w + x] < 0.5) return true;
    return false;
  };
  for (const s of spots) {
    const st = stats.get(s);
    if (!st) continue;
    const roundish = st.elong <= GUARD_MAX_ELONG;
    // 1. 真实照片的痣
    if (s.kind !== 'mole' && roundish && !nearEdge(s, GUARD_EDGE_MARGIN)) {
      const d = st.darkness, r = st.redness;
      if ((d >= 0.25 && r < 0.8 * d) || (d >= 0.12 && r < 0.3 * d)) { s.kind = 'mole'; st.guard = '深色圆点按痣保留'; continue; }
    }
    if (s.kind === 'uncertain' || st.guard) continue;
    // 2. 宁可不修
    let why = '';
    if (!roundish) why = '形状细长';
    else if (nearEdge(s, GUARD_EDGE_MARGIN)) why = '靠近五官或掩膜边缘';
    else if (zones) {
      const [a, b] = zones.eyes, I = zones.iod;
      const mx = (a.x + b.x) / 2, ey = (a.y + b.y) / 2;
      const mouthY = ey + 1.1 * I;
      if (((s.x - mx) / (0.7 * I)) ** 2 + ((s.y - mouthY) / (0.42 * I)) ** 2 < 1) why = '唇周';
      else if (Math.abs(s.x - mx) < 0.55 * I && s.y > ey + 0.4 * I && s.y < ey + 1.0 * I) why = '鼻翼';
      else if (s.y > ey + 1.5 * I) why = '下巴下方阴影与颈部褶皱';
      else if (s.y > mouthY && st.texture > 1.0) why = '下巴胡茬区';
    }
    if (why) { s.kind = 'uncertain'; st.guard = why; }
  }
}

/** detectSpots 的可选项（产品路径用；对照测试用默认值，与参考实现的规则一致）。 */
export interface DetectOptions {
  /** 检测图相对输入的缩小倍数（可以不是整数）。不给时按默认规则：长边 ≤ DETECT_FULL_RES_MAX 原图检测，否则 max(2, 瞳距/150) */
  k?: number;
  /** 归一化卷积在 σ 不小于它时缩小 2 倍再算（见 maskedGauss）；默认 ∞ = 参考规则 */
  downFrom?: number;
}

/**
 * 检测瑕疵与痣。
 * @param lin 线性光 RGB，Float32，交错存放；每像素 3 个（RGB）或 4 个（RGBA，A 忽略）分量，按长度自动判断
 * @param skin 皮肤软掩膜 0..1，长度 width*height
 * @param iod 瞳距（像素）
 * @param zThr 稳健 z 分数阈值（参考实现默认 4）
 * @param guards 是否启用真实照片保护规则（见 applyGuards），默认启用
 * @returns 斑点列表，坐标为像素中心坐标（第 i 列像素中心 x=i），r 为等面积圆半径
 */
export function detectSpots(lin: Float32Array, width: number, height: number, skin: Float32Array, iod: number,
                            zThr = 4.0, guards = true, opts: DetectOptions = {}): Spot[] {
  const C = channelsOf(lin, width, height);
  const downFrom = opts.downFrom ?? Infinity;
  const k = opts.k ?? (Math.max(width, height) <= DETECT_FULL_RES_MAX ? 1 : Math.max(2, iod / DETECT_TARGET_IOD));
  if (k <= 1.0001) {
    const [R, G, B] = splitPlanes(lin, width, height);
    const { spots, fps } = detectCore(R, G, B, width, height, skin, iod, zThr, downFrom);
    spots.forEach((s, i) => footprints.set(s, { w: width, h: height, scale: 1, idx: fps[i], srcW: width, srcH: height }));
    if (guards) applyGuards(spots, skin, width, height, iod);
    return spots;
  }
  // 大图：在缩小图上检测（INTER_AREA 缩小；瞳距很大时缩到瞳距约 150 px），坐标换算回原图
  const w2 = Math.max(1, Math.floor(width / k)), h2 = Math.max(1, Math.floor(height / k));
  const [R2, G2, B2] = resizeArea3(lin, width, height, w2, h2, C);
  const sx = width / w2, sy = height / h2;
  const { spots, fps } = detectCore(R2, G2, B2, w2, h2, resizeArea(skin, width, height, w2, h2), iod / Math.sqrt(sx * sy), zThr, downFrom);
  const out = spots.map((s, i) => {
    const t: Spot = { x: (s.x + 0.5) * sx - 0.5, y: (s.y + 0.5) * sy - 0.5, r: s.r * Math.sqrt(sx * sy), kind: s.kind };
    footprints.set(t, { w: w2, h: h2, scale: k, idx: fps[i], srcW: width, srcH: height });
    const st = stats.get(s);
    if (st) stats.set(t, st);
    return t;
  });
  if (guards) applyGuards(out, skin, width, height, iod);
  return out;
}

/**
 * 把在一个尺寸上检测到的斑点换算到另一个尺寸（同一张照片的预览档 → 精修档）。
 * 连通域、分类、检测属性都带过去，修补时在新尺寸上按连通域展开。
 */
export function rescaleSpots(spots: readonly Spot[], fromW: number, fromH: number, toW: number, toH: number): Spot[] {
  const sx = toW / fromW, sy = toH / fromH;
  return spots.map((s) => {
    const t: Spot = { x: (s.x + 0.5) * sx - 0.5, y: (s.y + 0.5) * sy - 0.5, r: s.r * Math.sqrt(sx * sy), kind: s.kind };
    const fp = footprints.get(s);
    if (fp && fp.srcW === fromW && fp.srcH === fromH) footprints.set(t, { ...fp, scale: toW / fp.w, srcW: toW, srcH: toH });
    const st = stats.get(s);
    if (st) stats.set(t, st);
    return t;
  });
}

// --------------------------------------------------------------------------
// 修补
// --------------------------------------------------------------------------

/** 把要修的斑点画成全分辨率二值掩膜：有检测时记录的连通域就用它（缩小图上的按格子覆盖的原图像素展开），否则画等面积圆。 */
function rasterizeSpots(spots: readonly Spot[], w: number, h: number): Uint8Array {
  const m = new Uint8Array(w * h);
  for (const s of spots) {
    const fp = footprints.get(s);
    if (fp && fp.srcW === w && fp.srcH === h && fp.w === w && fp.h === h) {
      for (const i of fp.idx) m[i] = 1;
    } else if (fp && fp.srcW === w && fp.srcH === h) {
      const fx = w / fp.w, fy = h / fp.h;
      for (const i of fp.idx) {
        const x = i % fp.w, y = Math.floor(i / fp.w);
        for (let yy = Math.floor(y * fy); yy < Math.min(h, Math.ceil((y + 1) * fy)); yy++)
          for (let xx = Math.floor(x * fx); xx < Math.min(w, Math.ceil((x + 1) * fx)); xx++) m[yy * w + xx] = 1;
      }
    } else {
      const r = Math.max(1, s.r), r2 = r * r;
      for (let y = Math.max(0, Math.floor(s.y - r)); y <= Math.min(h - 1, Math.ceil(s.y + r)); y++)
        for (let x = Math.max(0, Math.floor(s.x - r)); x <= Math.min(w - 1, Math.ceil(s.x + r)); x++)
          if ((x - s.x) ** 2 + (y - s.y) ** 2 <= r2) m[y * w + x] = 1;
    }
  }
  return m;
}

/** 一维平方距离变换（Felzenszwalb），同时记录最近的源点。f 为 0（源点）或 INF。 */
function edt1d(f: Float64Array, src: Int32Array, n: number, d: Float64Array, idx: Int32Array, v: Int32Array, z: Float64Array): void {
  let k = 0;
  let first = -1;
  for (let q = 0; q < n; q++) if (f[q] < Infinity) { first = q; break; }
  if (first < 0) { for (let q = 0; q < n; q++) { d[q] = Infinity; idx[q] = -1; } return; }
  v[0] = first; z[0] = -Infinity; z[1] = Infinity;
  for (let q = first + 1; q < n; q++) {
    if (f[q] === Infinity) continue;
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
    k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    d[q] = (q - v[k]) ** 2 + f[v[k]];
    idx[q] = src[v[k]];
  }
}

/**
 * 窗口内的归一化卷积 Σ(val·wt)·G / Σwt·G，只输出 rect 内（窗口局部坐标）。窗口只比 rect 大 3σ，截掉的高斯尾部 < 1%，校正场够用。
 * 校正场很平滑：σ 较大时先在缩小 f 倍的格子上算再三次插值放大（与 maskedGauss 同一思路）。
 */
function localNormBlur(vals: Float32Array[], wt: Float32Array, ww: number, wh: number, sigma: number, rect: Rect): Float32Array[] {
  const n = ww * wh;
  const f = Math.floor(sigma / 4);
  const outs = vals.map(() => new Float32Array(n));
  const den = new Float32Array(n);
  const nums = vals.map((v) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = v[i] * wt[i]; return a; });
  if (f >= 2 && ww >= 2 * f && wh >= 2 * f) {
    const dw = Math.floor(ww / f), dh = Math.floor(wh / f);
    const small = (a: Float32Array, o: Float32Array) =>
      resizeCubicRect(blurFull(resizeArea(a, ww, wh, dw, dh), dw, dh, sigma / f), dw, dh, ww, wh, rect, o);
    small(wt, den);
    nums.forEach((a, c) => small(a, outs[c]));
  } else {
    blurRect(wt, ww, wh, sigma, rect, den);
    nums.forEach((a, c) => blurRect(a, ww, wh, sigma, rect, outs[c]));
  }
  for (let y = rect.y0; y < rect.y1; y++) for (let i = y * ww + rect.x0, e = y * ww + rect.x1; i < e; i++) {
    const d = den[i];
    for (const o of outs) o[i] = d > 1e-4 ? o[i] / d : 0;
  }
  return outs;
}

/**
 * 'photo' 模式的修补（逐个连通域）：
 *   修补值 = 来源处的原片（全部细节都来自这张脸自己的皮肤） × 平滑增益 G（逐通道），
 *   G = 目标周围干净皮肤的局部平均 / 来源周围干净皮肤的局部平均（归一化卷积，尺度 0.6r），用来对齐明暗与色调（近似无缝克隆）。
 *   羽化宽度随斑点大小变化（0.25r），不留硬边。找不到干净来源时退化为周围干净皮肤的平滑插值。
 */
function healPhoto(lin: Float32Array, out: Float32Array, C: number, w: number, h: number, skin: Float32Array,
                   lab: Int32Array, n: number, bb: { bx0: Int32Array; by0: Int32Array; bx1: Int32Array; by1: Int32Array },
                   rad: Float64Array, shift: ([number, number] | null)[], iod: number): void {
  for (let l = 1; l <= n; l++) {
    const r = Math.max(2, rad[l]);
    const sC = Math.max(2, 0.6 * r), sA = Math.max(1.5, 0.25 * r, 0.004 * iod);
    const s = shift[l];
    const dx = s ? s[0] : 0, dy = s ? s[1] : 0;
    // 输出区 I：连通域外框外扩羽化半径；输入窗口：再外扩校正场的影响半径。目标与平移后的来源都要在图内
    const pa = Math.ceil(3 * sA) + 1, pc = Math.ceil(3 * sC) + 2;
    const cx0 = Math.max(0, -dx), cy0 = Math.max(0, -dy), cx1 = Math.min(w, w - dx), cy1 = Math.min(h, h - dy);
    const x0 = Math.max(bb.bx0[l] - pa - pc, cx0), y0 = Math.max(bb.by0[l] - pa - pc, cy0);
    const x1 = Math.min(bb.bx1[l] + pa + pc, cx1), y1 = Math.min(bb.by1[l] + pa + pc, cy1);
    const ww = x1 - x0, wh = y1 - y0;
    if (ww <= 0 || wh <= 0) continue;
    const I: Rect = {
      x0: Math.max(bb.bx0[l] - pa, x0) - x0, y0: Math.max(bb.by0[l] - pa, y0) - y0,
      x1: Math.min(bb.bx1[l] + pa, x1) - x0, y1: Math.min(bb.by1[l] + pa, y1) - y0,
    };
    // 羽化权重：本连通域的二值区域做高斯
    const Bl = new Float32Array(ww * wh);
    for (let y = bb.by0[l]; y < bb.by1[l]; y++) for (let x = bb.bx0[l]; x < bb.bx1[l]; x++)
      if (x >= x0 && x < x1 && y >= y0 && y < y1 && lab[y * w + x] === l) Bl[(y - y0) * ww + x - x0] = 1;
    const A = new Float32Array(ww * wh);
    blurRect(Bl, ww, wh, sA, I, A);
    // 校正场：目标周围与来源周围干净皮肤（不在任何瑕疵外扩区内）的局部平均之比，逐通道。线性光里算，不需要逐像素取 log
    const wt = new Float32Array(ww * wh);
    const vals = [0, 1, 2, 3, 4, 5].map(() => new Float32Array(ww * wh));
    for (let y = 0; y < wh; y++) for (let x = 0; x < ww; x++) {
      const k = y * ww + x, p = (y0 + y) * w + x0 + x, q = p + dy * w + dx;
      if (lab[p] || lab[q]) continue;
      const m = Math.min(skin[p], skin[q]);
      if (!(m > 0)) continue;
      wt[k] = m;
      for (let c = 0; c < 3; c++) { vals[c][k] = lin[p * C + c]; vals[c + 3][k] = lin[q * C + c]; }
    }
    const M = localNormBlur(vals, wt, ww, wh, sC, I);
    for (let y = I.y0; y < I.y1; y++) for (let x = I.x0; x < I.x1; x++) {
      const k = y * ww + x, p = (y0 + y) * w + x0 + x;
      const a = Math.min(A[k] * 1.6, 1) * skin[p];
      if (!(a > 0)) continue;
      for (let c = 0; c < 3; c++) {
        const mt = M[c][k], ms = M[c + 3][k];
        const healed = s ? (lin[(p + dy * w + dx) * C + c] + EPS) * ((mt + EPS) / (ms + EPS)) - EPS : mt;
        out[p * C + c] = Math.max(out[p * C + c] * (1 - a) + healed * a, 0);
      }
    }
  }
}

/**
 * 修补模式。
 * - 'reference'：与 retouch_core.heal 完全一致——底层取周围干净皮肤在 s_fill 尺度上的插值，纹理层只拷贝 σ_hi（0.008 瞳距）以下的高频。
 *   参考实现是在合成图上设计的，合成图的纹理只有这一个尺度。
 * - 'photo'（默认）：取样位置与参考实现相同（同一伪随机序列），但补上去的是来源处的完整原片（全部尺度的细节），
 *   再加一个平滑校正场对齐明暗（见 healPhoto）。原因：真实照片的毛孔、胡茬在 σ_hi 到 s_fill 之间也有很多能量，
 *   参考做法会在修补处留下「过于平滑」的圆斑，且 1.2 px 的羽化留下硬边（样片下巴和脸颊上肉眼可见）。
 *   对照测试对两种模式分别断言，见 tests/golden/run-blemish.cjs。
 */
export type HealMode = 'photo' | 'reference';

/**
 * 保纹理修补（retouch_core.heal）：只修 kind==='blemish' 的斑点；痣和拿不准的原样保留。
 * 底层用周围干净皮肤做归一化卷积插值，纹理层从 2.5~5 倍半径外的干净皮肤平移拷贝（固定种子），再羽化合成。
 * @param lin 线性光 RGB(A)，与 detectSpots 相同的布局；返回同布局的新数组（A 通道原样拷贝）
 */
export function healSpots(lin: Float32Array, width: number, height: number, skin: Float32Array,
                          spots: readonly Spot[], iod: number, seed = 0, mode: HealMode = 'photo'): Float32Array {
  const w = width, h = height, N = w * h;
  const C = channelsOf(lin, w, h);
  const out = lin.slice();
  const blem = rasterizeSpots(spots.filter((s) => s.kind === 'blemish'), w, h);
  const bb = bboxOf(blem, w, h);
  if (!bb) return out;
  const sHi = 0.008 * iod;

  // 每个瑕疵连通域的等面积半径与外框
  const { lab: lab0, n: n0 } = label4(blem, w, h, bb);
  const cnt0 = new Float64Array(n0 + 1);
  const qx0 = new Int32Array(n0 + 1).fill(w), qy0 = new Int32Array(n0 + 1).fill(h), qx1 = new Int32Array(n0 + 1), qy1 = new Int32Array(n0 + 1);
  for (let y = bb.y0; y < bb.y1; y++) for (let x = bb.x0; x < bb.x1; x++) {
    const l = lab0[y * w + x];
    if (!l) continue;
    cnt0[l]++;
    if (x < qx0[l]) qx0[l] = x; if (x + 1 > qx1[l]) qx1[l] = x + 1;
    if (y < qy0[l]) qy0[l] = y; if (y + 1 > qy1[l]) qy1[l] = y + 1;
  }
  const r0 = new Float64Array(n0 + 1);
  let r0max = 0;
  for (let l = 1; l <= n0; l++) { r0[l] = Math.sqrt(cnt0[l] / Math.PI); r0max = Math.max(r0max, r0[l]); }

  // 外扩区 B：到最近瑕疵像素的距离 ≤ max(2, 0.012·iod) + 0.9·该瑕疵半径。
  // 逐个连通域在「外框 + 统一外扩量」的窗口里做距离变换，取各连通域距离的最小者（窗口外扩量统一，结果与整图距离变换相同）
  const c0 = Math.max(2, 0.012 * iod);
  const pad = Math.ceil(c0 + 0.9 * r0max) + 2;
  const E: Rect = { x0: Math.max(0, bb.x0 - pad), y0: Math.max(0, bb.y0 - pad), x1: Math.min(w, bb.x1 + pad), y1: Math.min(h, bb.y1 + pad) };
  const ew = E.x1 - E.x0, eh = E.y1 - E.y0;
  const bestD = new Float32Array(ew * eh).fill(Infinity), bestR = new Float32Array(ew * eh);
  for (let l = 1; l <= n0; l++) {
    const X0 = Math.max(0, qx0[l] - pad), Y0 = Math.max(0, qy0[l] - pad), X1 = Math.min(w, qx1[l] + pad), Y1 = Math.min(h, qy1[l] + pad);
    const ww = X1 - X0, wh = Y1 - Y0, L = Math.max(ww, wh);
    const colD = new Float64Array(ww * wh);
    const f = new Float64Array(L), src = new Int32Array(L), d = new Float64Array(L), id = new Int32Array(L);
    const v = new Int32Array(L), z = new Float64Array(L + 1);
    for (let x = 0; x < ww; x++) {        // 纵向：每列到最近源点
      for (let y = 0; y < wh; y++) f[y] = lab0[(Y0 + y) * w + X0 + x] === l ? 0 : Infinity;
      edt1d(f, src, wh, d, id, v, z);
      for (let y = 0; y < wh; y++) colD[y * ww + x] = d[y];
    }
    for (let y = 0; y < wh; y++) {        // 横向
      for (let x = 0; x < ww; x++) f[x] = colD[y * ww + x];
      edt1d(f, src, ww, d, id, v, z);
      for (let x = 0; x < ww; x++) {
        const k = (Y0 + y - E.y0) * ew + X0 + x - E.x0;
        if (d[x] < bestD[k]) { bestD[k] = d[x]; bestR[k] = r0[l]; }
      }
    }
  }
  const Bm = new Uint8Array(N);
  for (let y = 0; y < eh; y++) for (let x = 0; x < ew; x++) {
    const k = y * ew + x;
    if (bestD[k] < Infinity && Math.sqrt(bestD[k]) <= c0 + 0.9 * bestR[k]) Bm[(E.y0 + y) * w + E.x0 + x] = 1;
  }
  const cleanAt = (q: number) => (Bm[q] ? 0 : skin[q]);

  const { lab, n } = label4(Bm, w, h, E);
  const cnt = new Float64Array(n + 1);
  const bx0 = new Int32Array(n + 1).fill(w), by0 = new Int32Array(n + 1).fill(h), bx1 = new Int32Array(n + 1), by1 = new Int32Array(n + 1);
  for (let y = E.y0; y < E.y1; y++) for (let x = E.x0; x < E.x1; x++) {
    const l = lab[y * w + x];
    if (!l) continue;
    cnt[l]++;
    if (x < bx0[l]) bx0[l] = x; if (x + 1 > bx1[l]) bx1[l] = x + 1;
    if (y < by0[l]) by0[l] = y; if (y + 1 > by1[l]) by1[l] = y + 1;
  }
  let radMax = 0;
  const rad = new Float64Array(n + 1);
  for (let l = 1; l <= n; l++) { rad[l] = Math.sqrt(cnt[l] / Math.PI); radMax = Math.max(radMax, rad[l]); }
  const sFill = Math.min(Math.max(1.2 * radMax, 2.0), 0.08 * iod);

  // 纹理来源：在 2.5~5 倍半径的环上找一块完全干净的同形状区域。
  // reference 模式取第一个合格的（与参考实现一致）；photo 模式把 24 次取样里合格的都比一遍，
  // 取「周围一圈」与目标周围最像（log 亮度差的方差 + 0.25×均值²）、且来源块本身不比它周围明显深或浅的，
  // 避免从胡茬、阴影里搬来一块深色。
  const lum = (q: number) => Math.log(WR * lin[q * C] + WG * lin[q * C + 1] + WB * lin[q * C + 2] + EPS);
  const ringScore = (l: number, dx: number, dy: number): number => {
    const rho = Math.ceil(Math.max(3, rad[l]));
    let n1 = 0, s1 = 0, s2 = 0, sq = 0, nI = 0, sI = 0;
    for (let y = Math.max(0, by0[l] - rho); y < Math.min(h, by1[l] + rho); y++)
      for (let x = Math.max(0, bx0[l] - rho); x < Math.min(w, bx1[l] + rho); x++) {
        const p = y * w + x, xs = x + dx, ys = y + dy;
        if (xs < 0 || ys < 0 || xs >= w || ys >= h) continue;
        const q = ys * w + xs;
        if (lab[p] === l) { nI++; sI += lum(q); continue; }          // 来源块内部
        if (lab[p] || skin[p] < 0.5 || lab[q] || skin[q] < 0.5) continue;
        const lq = lum(q), d = lum(p) - lq;
        n1++; s1 += d; s2 += d * d; sq += lq;
      }
    if (n1 < 8 || !nI) return Infinity;
    const m = s1 / n1;
    const contrast = sI / nI - sq / n1;      // 来源块相对它自己周围的明暗：越接近 0，补上去越不像一块斑
    return s2 / n1 - m * m + 0.25 * m * m + contrast * contrast;
  };
  const rng = mulberry32(seed);
  const shift: ([number, number] | null)[] = new Array(n + 1).fill(null);
  for (let l = 1; l <= n; l++) {
    const r = Math.max(3, rad[l]);
    let bestScore = Infinity;
    for (let t = 0; t < 24; t++) {
      const ang = 0 + (2 * Math.PI - 0) * rng();
      const d = (2.5 + (5.0 - 2.5) * rng()) * r;
      const dy = roundHalfEven(d * Math.sin(ang)), dx = roundHalfEven(d * Math.cos(ang));
      if (by0[l] + dy < 0 || bx0[l] + dx < 0 || by1[l] + dy > h || bx1[l] + dx > w) continue;
      let mn = Infinity;
      for (let y = by0[l]; y < by1[l]; y++) for (let x = bx0[l]; x < bx1[l]; x++) {
        if (lab[y * w + x] !== l) continue;
        const v = cleanAt((y + dy) * w + x + dx);
        if (v < mn) mn = v;
      }
      if (!(mn > 0.99)) continue;
      if (mode === 'reference') { shift[l] = [dx, dy]; break; }
      const sc = ringScore(l, dx, dy);
      if (sc < bestScore || !shift[l]) { bestScore = sc; shift[l] = [dx, dy]; }
    }
  }

  if (mode === 'photo') {
    healPhoto(lin, out, C, w, h, skin, lab, n, { bx0, by0, bx1, by1 }, rad, shift, iod);
    return out;
  }
  const clean = skin.slice();
  for (let y = E.y0; y < E.y1; y++) for (let i = y * w + E.x0, e = y * w + E.x1; i < e; i++) if (Bm[i]) clean[i] = 0;

  // 羽化权重与输出区域
  const sA = Math.max(1.0, 0.004 * iod);
  const ra = gaussKernel(sA).length - 1;
  const outRects = disjointRects(
    Array.from({ length: n }, (_, k) => ({ x0: bx0[k + 1] - ra, y0: by0[k + 1] - ra, x1: bx1[k + 1] + ra, y1: by1[k + 1] + ra })), w, h);
  const Bf = new Float32Array(N);
  for (let y = E.y0; y < E.y1; y++) for (let i = y * w + E.x0, e = y * w + E.x1; i < e; i++) Bf[i] = Bm[i];
  const alpha = new Float32Array(N);
  for (const r of outRects) blurRect(Bf, w, h, sA, r, alpha);

  const srcRects = disjointRects(Array.from({ length: n }, (_, k) => {
    const s = shift[k + 1];
    return s ? { x0: bx0[k + 1] + s[0], y0: by0[k + 1] + s[1], x1: bx1[k + 1] + s[0], y1: by1[k + 1] + s[1] } : { x0: 0, y0: 0, x1: 0, y1: 0 };
  }), w, h);
  // log 图：只在干净皮肤（归一化卷积的分子）和纹理来源处需要，且只算会影响结果的范围
  const grow = (rs: Rect[], m: number) => rs.map((r) => ({ x0: r.x0 - m, y0: r.y0 - m, x1: r.x1 + m, y1: r.y1 + m }));
  const need = disjointRects([...grow(outRects, reachOf(sFill)), ...grow(srcRects, reachOf(sHi))], w, h);
  const logs = [0, 1, 2].map(() => new Float32Array(N));
  for (const r of need) for (let y = r.y0; y < r.y1; y++) for (let i = y * w + r.x0, e = y * w + r.x1; i < e; i++)
    if (clean[i] > 0) for (let c = 0; c < 3; c++) logs[c][i] = Math.log(lin[i * C + c] + EPS);
  const base = maskedGauss(logs, clean, w, h, sFill, outRects);
  const hiBase = srcRects.length ? maskedGauss(logs, clean, w, h, sHi, srcRects) : null;
  // 纹理层：瑕疵区内的像素取平移后的干净皮肤高频（log − 归一化高斯），在合成时现算
  const tex = new Float32Array(3);
  for (const r of outRects) for (let y = r.y0; y < r.y1; y++) for (let p = y * w + r.x0, e = y * w + r.x1; p < e; p++) {
    const a = Math.min(Math.max(alpha[p] * 1.6, 0), 1) * skin[p];
    if (!(a > 0)) continue;
    const s = lab[p] ? shift[lab[p]] : null;
    if (s && hiBase) {   // 找不到干净源时纹理为 0：无纹理填充（很少发生）
      const q = p + s[1] * w + s[0];
      for (let c = 0; c < 3; c++) tex[c] = logs[c][q] - hiBase[c][q];
    } else tex.fill(0);
    for (let c = 0; c < 3; c++) {
      const healed = Math.exp(base[c][p] + tex[c]) - EPS;
      out[p * C + c] = Math.max(lin[p * C + c] * (1 - a) + healed * a, 0);
    }
  }
  return out;
}
