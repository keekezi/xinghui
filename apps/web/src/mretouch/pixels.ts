// 像素小工具（B 包内部共用）：灰度、缩放、模糊、相关系数、双线性取样。
// 全部是纯函数，不碰 DOM，Node 里也能跑（tests/mretouch/run-guard.cjs 直接测）。
// 图像统一用「宽、高、RGBA8」的结构（浏览器的 ImageData 满足它）；单通道用 Float32Array，按行存。

/** RGBA8 图像。ImageData 满足这个结构 */
export interface Px { width: number; height: number; data: Uint8ClampedArray }

/** 建一张 RGBA8 图：浏览器里是真的 ImageData（能直接 putImageData），Node 里是同结构的普通对象 */
export function makeImage(width: number, height: number, data?: Uint8ClampedArray): ImageData {
  const buf = data ?? new Uint8ClampedArray(width * height * 4);
  if (typeof ImageData !== 'undefined') return new ImageData(buf as Uint8ClampedArray<ArrayBuffer>, width, height);
  return { width, height, data: buf, colorSpace: 'srgb' } as unknown as ImageData;
}

export function cloneImage(img: Px): ImageData {
  return makeImage(img.width, img.height, new Uint8ClampedArray(img.data));
}

export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** sRGB 8 位 → 线性光 */
export const SRGB_TO_LIN: Float32Array = (() => {
  const t = new Float32Array(256);
  for (let i = 0; i < 256; i++) { const v = i / 255; t[i] = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }
  return t;
})();
/** 线性光 0..1 → sRGB 0..255（浮点） */
export function linToSrgb(v: number): number {
  v = v < 0 ? 0 : v > 1 ? 1 : v;
  return 255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
}

/** 同一块像素缓冲的灰度只算一次（比对、配准、构图都要用；结果只读，调用方不要改它） */
const grayCache = new WeakMap<Uint8ClampedArray, Float32Array>();

/** 灰度（sRGB 编码值上的 Rec.709 亮度，0..255）。返回的数组按像素缓冲缓存，只读 */
export function toGray(img: Px): Float32Array {
  const hit = grayCache.get(img.data);
  if (hit && hit.length === img.width * img.height) return hit;
  const n = img.width * img.height, d = img.data, out = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) out[i] = 0.2126 * d[j]! + 0.7152 * d[j + 1]! + 0.0722 * d[j + 2]!;
  grayCache.set(img.data, out);
  return out;
}

/** 某一个通道取成浮点（0..255） */
export function channel(img: Px, c: 0 | 1 | 2 | 3): Float32Array {
  const n = img.width * img.height, d = img.data, out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = d[4 * i + c]!;
  return out;
}

/** 双线性取样（单通道），越界按边缘延伸 */
export function sample(src: Float32Array, w: number, h: number, x: number, y: number): number {
  if (x < 0) x = 0; else if (x > w - 1) x = w - 1;
  if (y < 0) y = 0; else if (y > h - 1) y = h - 1;
  const x0 = x | 0, y0 = y | 0, x1 = x0 < w - 1 ? x0 + 1 : x0, y1 = y0 < h - 1 ? y0 + 1 : y0;
  const fx = x - x0, fy = y - y0;
  const a = src[y0 * w + x0]!, b = src[y0 * w + x1]!, c = src[y1 * w + x0]!, d = src[y1 * w + x1]!;
  return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
}

/**
 * 单通道缩放：缩小时按面积平均（不混叠），放大时双线性。
 * 可以只取源图的一块（sx, sy, sw, sh，浮点也行）缩放到 dw × dh。
 */
export function resizeGray(src: Float32Array, w: number, h: number, dw: number, dh: number, rect?: { x: number; y: number; w: number; h: number }): Float32Array {
  const r = rect ?? { x: 0, y: 0, w, h };
  const out = new Float32Array(dw * dh);
  const kx = r.w / dw, ky = r.h / dh;
  if (kx <= 1.0001 && ky <= 1.0001) {
    for (let y = 0; y < dh; y++) {
      const sy = r.y + (y + 0.5) * ky - 0.5;
      for (let x = 0; x < dw; x++) out[y * dw + x] = sample(src, w, h, r.x + (x + 0.5) * kx - 0.5, sy);
    }
    return out;
  }
  // 面积平均：每个目标像素覆盖源图 kx × ky 的一块，按覆盖比例加权
  for (let y = 0; y < dh; y++) {
    const y0 = r.y + y * ky, y1 = y0 + ky;
    const iy0 = Math.max(0, Math.floor(y0)), iy1 = Math.min(h, Math.ceil(y1));
    for (let x = 0; x < dw; x++) {
      const x0 = r.x + x * kx, x1 = x0 + kx;
      const ix0 = Math.max(0, Math.floor(x0)), ix1 = Math.min(w, Math.ceil(x1));
      let s = 0, a = 0;
      for (let yy = iy0; yy < iy1; yy++) {
        const wy = Math.min(yy + 1, y1) - Math.max(yy, y0);
        if (wy <= 0) continue;
        const row = yy * w;
        for (let xx = ix0; xx < ix1; xx++) {
          const wx = Math.min(xx + 1, x1) - Math.max(xx, x0);
          if (wx <= 0) continue;
          s += src[row + xx]! * wx * wy; a += wx * wy;
        }
      }
      out[y * dw + x] = a > 0 ? s / a : sample(src, w, h, (x0 + x1) / 2, (y0 + y1) / 2);
    }
  }
  return out;
}

/** RGBA8 缩放（RGB 三个通道各自 resizeGray；alpha 统一写 255，这里处理的都是不透明照片） */
export function resizeImage(img: Px, dw: number, dh: number, rect?: { x: number; y: number; w: number; h: number }): ImageData {
  const out = makeImage(dw, dh);
  for (let i = 3; i < out.data.length; i += 4) out.data[i] = 255;
  for (const c of [0, 1, 2] as const) {
    const r = resizeGray(channel(img, c), img.width, img.height, dw, dh, rect);
    for (let i = 0; i < dw * dh; i++) out.data[4 * i + c] = r[i]!;
  }
  return out;
}

/** 单通道（0..255 的 Uint8Array 掩膜）缩放 */
export function resizeMask(m: Uint8Array, w: number, h: number, dw: number, dh: number): Uint8Array {
  const f = new Float32Array(m.length);
  for (let i = 0; i < m.length; i++) f[i] = m[i]!;
  const r = resizeGray(f, w, h, dw, dh);
  const out = new Uint8Array(dw * dh);
  for (let i = 0; i < r.length; i++) out[i] = r[i]! + 0.5;
  return out;
}

/** 一维滑动盒式模糊（半径 r，边缘延伸），原地写进 dst */
function boxLine(src: Float32Array, dst: Float32Array, off: number, stride: number, n: number, r: number): void {
  if (r <= 0) { for (let i = 0; i < n; i++) dst[off + i * stride] = src[off + i * stride]!; return; }
  const inv = 1 / (2 * r + 1);
  const at = (i: number) => src[off + (i < 0 ? 0 : i >= n ? n - 1 : i) * stride]!;
  let acc = 0;
  for (let i = -r; i <= r; i++) acc += at(i);
  for (let i = 0; i < n; i++) {
    dst[off + i * stride] = acc * inv;
    acc += at(i + r + 1) - at(i - r);
  }
}

/** 三次盒式模糊的半径，近似 σ 的高斯（Kovesi 的做法） */
function boxRadii(sigma: number): number[] {
  const n = 3;
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(((i < m ? wl : wu) - 1) / 2);
  return out;
}

/**
 * 高斯模糊（单通道）。σ ≤ 2 时用真高斯核，更大时用三次盒式模糊近似（耗时与 σ 无关）。返回新数组。
 */
export function gaussBlur(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma <= 0.01) return src.slice();
  if (sigma <= 2) {
    const r = Math.ceil(3 * sigma);
    const k = new Float32Array(2 * r + 1);
    let s = 0;
    for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); s += k[i + r]!; }
    for (let i = 0; i < k.length; i++) k[i]! /= s;
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let a = 0;
      for (let i = -r; i <= r; i++) { const xx = x + i < 0 ? 0 : x + i >= w ? w - 1 : x + i; a += src[y * w + xx]! * k[i + r]!; }
      tmp[y * w + x] = a;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let a = 0;
      for (let i = -r; i <= r; i++) { const yy = y + i < 0 ? 0 : y + i >= h ? h - 1 : y + i; a += tmp[yy * w + x]! * k[i + r]!; }
      out[y * w + x] = a;
    }
    return out;
  }
  let a = src.slice(), b = new Float32Array(w * h);
  for (const r0 of boxRadii(sigma)) {
    const r = Math.round(r0);
    for (let y = 0; y < h; y++) boxLine(a, b, y * w, 1, w, r);
    for (let x = 0; x < w; x++) boxLine(b, a, x, w, h, r);
  }
  b = a;
  return b;
}

/** 去掉局部均值：src − 高斯(src, σ) */
export function highPass(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  const lo = gaussBlur(src, w, h, sigma);
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i]! - lo[i]!;
  return out;
}

/**
 * 归一化互相关（皮尔逊相关系数）。mask 给定时只算 mask > 0 的位置（按 mask 加权）。
 * 两边都几乎没有起伏（方差极小）时返回 1（两块都是平的，算一样）；只有一边平时返回 0。
 */
export function ncc(a: ArrayLike<number>, b: ArrayLike<number>, mask?: ArrayLike<number>, flatVar = 1e-6): number {
  let n = 0, sa = 0, sb = 0;
  const len = a.length;
  for (let i = 0; i < len; i++) { const m = mask ? mask[i]! : 1; if (m <= 0) continue; n += m; sa += a[i]! * m; sb += b[i]! * m; }
  if (n <= 0) return 0;
  const ma = sa / n, mb = sb / n;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < len; i++) {
    const m = mask ? mask[i]! : 1; if (m <= 0) continue;
    const da = a[i]! - ma, db = b[i]! - mb;
    ab += da * db * m; aa += da * da * m; bb += db * db * m;
  }
  // flatVar：每像素方差小于它算「平的」（默认几乎为零；整体构图的小块用 4，即标准差 2 级灰度以内）
  const eps = flatVar * n;
  if (aa <= eps && bb <= eps) return 1;
  if (aa <= eps || bb <= eps) return 0;
  return ab / Math.sqrt(aa * bb);
}

/**
 * 整体构图的相关（4.2「整体构图」与 5.6 局部闸门共用）：两图各缩到 48×48 灰度算相关系数，
 * 再切成 4×4 共 16 个 12×12 小块，数相关低于 weakBelow 的块。两边都平（标准差 2 级灰度以内）的小块不算弱块。
 */
export function frameCorrelation(a: Px, b: Px, weakBelow = 0.66): { corr: number; weakTiles: number } {
  const S = 48, T = 12;
  const ga = resizeGray(toGray(a), a.width, a.height, S, S);
  const gb = resizeGray(toGray(b), b.width, b.height, S, S);
  const corr = ncc(ga, gb);
  let weak = 0;
  const ta = new Float32Array(T * T), tb = new Float32Array(T * T);
  for (let ty = 0; ty < S / T; ty++) for (let tx = 0; tx < S / T; tx++) {
    for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) {
      ta[y * T + x] = ga[(ty * T + y) * S + tx * T + x]!;
      tb[y * T + x] = gb[(ty * T + y) * S + tx * T + x]!;
    }
    if (ncc(ta, tb, undefined, 4) < weakBelow) weak++;
  }
  return { corr, weakTiles: weak };
}

/** 两个矩形的交并比 */
export function iou(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): number {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const uni = a.w * a.h + b.w * b.h - inter;
  return uni > 0 ? inter / uni : 0;
}

/** 矩形以中心为准放大 k 倍（k = 1.15 即外扩 15%），可选裁到画面内 */
export function expandBox(b: { x: number; y: number; w: number; h: number }, k: number, bound?: { width: number; height: number }): { x: number; y: number; w: number; h: number } {
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2, w = b.w * k, h = b.h * k;
  let x0 = cx - w / 2, y0 = cy - h / 2, x1 = cx + w / 2, y1 = cy + h / 2;
  if (bound) { x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(bound.width, x1); y1 = Math.min(bound.height, y1); }
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

/** 让出主线程一下（大块运算分段之间调，界面不卡）。Node 里用 setImmediate 等价物 */
export function yieldNow(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}
