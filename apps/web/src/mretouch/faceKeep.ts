// 保脸合成（方案 4.3）：只取模型的光影与肤色，五官和纹理取自原片。纯 CPU，不碰 DOM。
//
//   1. 配准：原片 → 模型成片的相似变换（align.ts），不过关就不合成（返回 null）。
//   2. 按配准把原片（细节来源，通常是祛瑕后的 heal）和皮肤掩膜重采样到成片的像素格子上：O'、S'。
//   3. 脸部遮罩 F：脸框外扩 18% 的椭圆、边缘羽化脸宽的 12%，再与「S' 膨胀脸宽 6% ∪ 脸框内部」相交。
//   4. 皮肤像素：高频取 O'、低频取模型（σ = 脸宽 × 0.035，不小于 2 像素）。
//   5. 非皮肤像素（眼、眉、唇、鼻孔、发际线）：原片像素按模型的光照重新打光（线性光里逐通道乘低频比，σ = 脸宽 × 0.15，比值限在 0.6–1.6）。
//   6. 4、5 按 S' 软混合，再按 F 与模型混合；F 为 0 的像素与模型逐字节相同。
//   7. 黑白风格：脸部区域按亮度转灰度，免得出现一块彩色的脸。
import { alignFace, inverse, mapBox, type Alignment, type FaceBox } from './align';
import { SRGB_TO_LIN, clamp, cloneImage, gaussBlur, linToSrgb, resizeGray, sample } from './pixels';

/** 线性光 → sRGB 的查表（4096 级，比逐像素算幂快得多） */
const LIN2SRGB = (() => { const t = new Float32Array(4097); for (let i = 0; i <= 4096; i++) t[i] = linToSrgb(i / 4096); return t; })();
function lin2srgb8(v: number): number {
  if (v >= 1) return 255;
  if (v <= 0) return 0;
  const x = v * 4096, i = x | 0;
  return LIN2SRGB[i]! + (LIN2SRGB[i + 1]! - LIN2SRGB[i]!) * (x - i);
}

export interface KeepInput { model: ImageData; detail: ImageData; skin: Uint8Array; face: FaceBox; monochrome: boolean }
export interface KeepResult { image: ImageData; alignment: Alignment }

export const KEEP_RULES = {
  ellipse: 1.18,
  feather: 0.12,
  dilate: 0.06,
  /** 遮罩边缘再柔化一点（相对脸宽） */
  soften: 0.02,
  sigmaSkin: 0.035,
  sigmaSkinMin: 2,
  sigmaLight: 0.15,
  ratioMin: 0.6,
  ratioMax: 1.6,
} as const;

/** 二值掩膜的方形膨胀（半径 r）：滑动窗口计数，窗口里有一个就算 */
function dilate(src: Float32Array, w: number, h: number, r: number): Float32Array {
  if (r <= 0) return src.slice();
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let acc = 0;
    const row = y * w;
    for (let x = -r; x <= r; x++) if (x >= 0 && x < w) acc += src[row + x]! > 0.5 ? 1 : 0;
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc > 0 ? 1 : 0;
      const add = x + r + 1, sub = x - r;
      if (add < w) acc += src[row + add]! > 0.5 ? 1 : 0;
      if (sub >= 0) acc -= src[row + sub]! > 0.5 ? 1 : 0;
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) if (y >= 0 && y < h) acc += tmp[y * w + x]!;
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc > 0 ? 1 : 0;
      const add = y + r + 1, sub = y - r;
      if (add < h) acc += tmp[add * w + x]!;
      if (sub >= 0) acc -= tmp[sub * w + x]!;
    }
  }
  return out;
}

/** 遮罩与各中间量（测试读，界面不用） */
export interface KeepDebug { roi: { x: number; y: number; w: number; h: number }; mask: Float32Array; skin: Float32Array; ms: number }

/**
 * 保脸合成。配准不过关时返回 null（不合成）。
 * @param pre 已经算好的配准（比对时算过的），不传就现算
 * @param debug 传一个空对象进来，会写进遮罩等中间量
 */
export function keepFace(input: KeepInput, pre?: Alignment, debug?: Partial<KeepDebug>): KeepResult | null {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const { model: M, detail: O, skin: S, face: B } = input;
  const W = M.width, H = M.height;
  if (O.width !== W || O.height !== H || S.length !== W * H) throw new Error('保脸合成的输入尺寸不一致');
  const al = pre ?? alignFace(O, M, B);
  if (!al.ok) return null;
  const Fb = mapBox(B, al);
  const fw = Fb.w;
  const ax = (Fb.w / 2) * KEEP_RULES.ellipse, ay = (Fb.h / 2) * KEEP_RULES.ellipse;
  const ecx = Fb.x + Fb.w / 2, ecy = Fb.y + Fb.h / 2;
  const feather = Math.max(1, KEEP_RULES.feather * fw);
  const s1 = Math.max(KEEP_RULES.sigmaSkinMin, KEEP_RULES.sigmaSkin * fw);
  const s2 = Math.max(2, KEEP_RULES.sigmaLight * fw);
  // 区域只外扩 3σ₁：皮肤频段分离要的是这么多；光照比在缩小图上算，边缘按延伸处理（低频量，影响可以忽略）
  const margin = Math.ceil(3 * s1) + 2;
  const rx0 = Math.max(0, Math.floor(ecx - ax - margin)), ry0 = Math.max(0, Math.floor(ecy - ay - margin));
  const rx1 = Math.min(W, Math.ceil(ecx + ax + margin)), ry1 = Math.min(H, Math.ceil(ecy + ay + margin));
  const rw = rx1 - rx0, rh = ry1 - ry0;
  if (rw < 4 || rh < 4) return null;
  const n = rw * rh;
  const inv = inverse(B, al);

  // O'、S' 与模型在区域里的浮点拷贝
  const oc = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const mc = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const sp = new Float32Array(n);
  // 逆变换是仿射的：每行起点算一次，之后按步长累加；双线性权重每个像素算一次，三个通道和掩膜共用
  const od = O.data, md = M.data, o0 = oc[0]!, o1 = oc[1]!, o2 = oc[2]!, m0 = mc[0]!, m1 = mc[1]!, m2 = mc[2]!;
  const [ax0, ay0] = inv(rx0, ry0), [ax1] = inv(rx0 + 1, ry0), [, ay1] = inv(rx0, ry0 + 1);
  const stepX = ax1 - ax0, stepY = ay1 - ay0;
  for (let y = 0; y < rh; y++) {
    const gy = ry0 + y;
    let yy = ay0 + y * stepY;
    if (yy < 0) yy = 0; else if (yy > H - 1) yy = H - 1;
    const y0 = yy | 0, y1 = y0 < H - 1 ? y0 + 1 : y0, fy = yy - y0;
    for (let x = 0; x < rw; x++) {
      const i = y * rw + x, gx = rx0 + x;
      let xx = ax0 + x * stepX;
      if (xx < 0) xx = 0; else if (xx > W - 1) xx = W - 1;
      const x0 = xx | 0, x1 = x0 < W - 1 ? x0 + 1 : x0, fx = xx - x0;
      const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy;
      const p00 = y0 * W + x0, p01 = y0 * W + x1, p10 = y1 * W + x0, p11 = y1 * W + x1;
      const q00 = 4 * p00, q01 = 4 * p01, q10 = 4 * p10, q11 = 4 * p11;
      o0[i] = od[q00]! * w00 + od[q01]! * w01 + od[q10]! * w10 + od[q11]! * w11;
      o1[i] = od[q00 + 1]! * w00 + od[q01 + 1]! * w01 + od[q10 + 1]! * w10 + od[q11 + 1]! * w11;
      o2[i] = od[q00 + 2]! * w00 + od[q01 + 2]! * w01 + od[q10 + 2]! * w10 + od[q11 + 2]! * w11;
      sp[i] = (S[p00]! * w00 + S[p01]! * w01 + S[p10]! * w10 + S[p11]! * w11) / 255;
      const g = 4 * (gy * W + gx);
      m0[i] = md[g]!; m1[i] = md[g + 1]!; m2[i] = md[g + 2]!;
    }
  }

  // 脸部遮罩 F
  const skinBin = new Float32Array(n);
  for (let i = 0; i < n; i++) skinBin[i] = sp[i]! > 0.5 ? 1 : 0;
  const g = dilate(skinBin, rw, rh, Math.max(1, Math.round(KEEP_RULES.dilate * fw)));
  const bx0 = Fb.x - rx0, by0 = Fb.y - ry0, bx1 = bx0 + Fb.w, by1 = by0 + Fb.h;
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) if (x >= bx0 && x < bx1 && y >= by0 && y < by1) g[y * rw + x] = 1;
  const gs = gaussBlur(g, rw, rh, Math.max(1, KEEP_RULES.soften * fw));
  const F = new Float32Array(n);
  const rmin = Math.min(ax, ay);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    const ex = (rx0 + x + 0.5 - ecx) / ax, ey = (ry0 + y + 0.5 - ecy) / ay;
    const r = Math.sqrt(ex * ex + ey * ey);
    const dist = (1 - r) * rmin;
    if (dist <= 0) continue;
    let e = dist >= feather ? 1 : dist / feather;
    e = e * e * (3 - 2 * e);
    // 椭圆外 F 恒为 0；椭圆内取两者之积（G 是 0..1 的柔化掩膜）
    F[y * rw + x] = e * clamp(gs[y * rw + x]!, 0, 1);
  }

  // 皮肤：高频取 O'、低频取模型（sRGB 编码值上做频段分离）
  // 非皮肤：线性光里原片 × 模型 / 原片的低频比。低频比很平滑，在缩小 f 倍的图上算再双线性放大（省时，结果看不出差别）
  const f = Math.max(1, Math.floor(s2 / 6));
  const lw = Math.max(2, Math.ceil(rw / f)), lh = Math.max(2, Math.ceil(rh / f));
  const skinOut = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const ratio = [new Float32Array(lw * lh), new Float32Array(lw * lh), new Float32Array(lw * lh)];
  for (let c = 0; c < 3; c++) {
    const lo = gaussBlur(oc[c]!, rw, rh, s1), lm = gaussBlur(mc[c]!, rw, rh, s1);
    const so = skinOut[c]!;
    for (let i = 0; i < n; i++) so[i] = oc[c]![i]! - lo[i]! + lm[i]!;
    const linO = new Float32Array(n), linM = new Float32Array(n);
    for (let i = 0; i < n; i++) { linO[i] = SRGB_TO_LIN[clamp(Math.round(oc[c]![i]!), 0, 255)]!; linM[i] = SRGB_TO_LIN[mc[c]![i]!]!; }
    const sO = resizeGray(linO, rw, rh, lw, lh, { x: 0, y: 0, w: lw * f, h: lh * f });
    const sM = resizeGray(linM, rw, rh, lw, lh, { x: 0, y: 0, w: lw * f, h: lh * f });
    const lo2 = gaussBlur(sO, lw, lh, s2 / f), lm2 = gaussBlur(sM, lw, lh, s2 / f);
    const rt = ratio[c]!;
    for (let i = 0; i < rt.length; i++) rt[i] = clamp(lm2[i]! / Math.max(1e-5, lo2[i]!), KEEP_RULES.ratioMin, KEEP_RULES.ratioMax);
  }

  const out = cloneImage(M);
  const d = out.data;
  const v = [0, 0, 0];
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    const i = y * rw + x;
    const fm = F[i]!;
    if (fm <= 0) continue;
    const s = clamp(sp[i]!, 0, 1);
    const o = 4 * ((ry0 + y) * W + rx0 + x);
    for (let c = 0; c < 3; c++) {
      let val = s * skinOut[c]![i]!;
      if (s < 1) {
        const k = sample(ratio[c]!, lw, lh, (x + 0.5) / f - 0.5, (y + 0.5) / f - 0.5);
        val += (1 - s) * lin2srgb8(SRGB_TO_LIN[clamp(Math.round(oc[c]![i]!), 0, 255)]! * k);
      }
      v[c] = val;
    }
    if (input.monochrome) { const l = 0.2126 * v[0]! + 0.7152 * v[1]! + 0.0722 * v[2]!; v[0] = v[1] = v[2] = l; }
    for (let c = 0; c < 3; c++) d[o + c] = fm * v[c]! + (1 - fm) * mc[c]![i]!;
  }
  if (debug) {
    debug.roi = { x: rx0, y: ry0, w: rw, h: rh };
    debug.mask = F;
    debug.skin = sp;
    debug.ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  }
  return { image: out, alignment: al };
}
