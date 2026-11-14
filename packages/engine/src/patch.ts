// 贴补丁（给「去杂物」用的底层能力）：把一块外部生成的图贴回原片的某个矩形区域。
// 只做像素层面的事（纯函数，不碰 DOM）：羽化边缘 + 在重叠带里做亮度/颜色的均值匹配，避免接缝。
// 补丁的存放、坐标换算、撤回、导出在 apps/web/src/engine.ts。
import { linearToSrgb, srgbLut } from './color';

/** 一块补丁在某一档图上的样子：区域（这一档的像素，整数）、补丁像素（已缩放到区域大小，RGBA8）、可选的遮罩（0..1） */
export interface PatchPixels { x: number; y: number; w: number; h: number; rgba: Uint8ClampedArray; mask: Float32Array | null }

/** 羽化宽度：区域短边的 8%，至少 3 像素 */
export function featherWidth(w: number, h: number): number {
  return Math.max(3, 0.08 * Math.min(w, h));
}

/** 区域内每个像素的贴合权重：遮罩 × 到区域边缘距离的平滑过渡（边缘 0，羽化宽度以内渐变到 1） */
export function patchAlpha(p: Pick<PatchPixels, 'w' | 'h' | 'mask'>): Float32Array {
  const { w, h } = p;
  const F = featherWidth(w, h);
  const a = new Float32Array(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const d = Math.min(i + 0.5, j + 0.5, w - i - 0.5, h - j - 0.5);
    const t = Math.min(1, Math.max(0, d / F));
    const s = t * t * (3 - 2 * t);
    a[j * w + i] = s * (p.mask ? Math.min(1, Math.max(0, p.mask[j * w + i])) : 1);
  }
  return a;
}

/**
 * 均值匹配的增益（线性光，RGB 各一个）：在「过渡带」（0 < 权重 < 1，原片和补丁都看得到的地方）里，
 * 原片的平均颜色 ÷ 补丁的平均颜色。权重 α(1−α)，越靠过渡带中间越重要。限制在 0.25..4。
 */
export function matchGain(orig: Uint8ClampedArray, W: number, p: PatchPixels, alpha: Float32Array): [number, number, number] {
  const lut = srgbLut();
  const so = [0, 0, 0], sp = [0, 0, 0];
  let wsum = 0;
  for (let j = 0; j < p.h; j++) for (let i = 0; i < p.w; i++) {
    const k = j * p.w + i, a = alpha[k];
    const wt = a * (1 - a);
    if (!(wt > 1e-4)) continue;
    const o = ((p.y + j) * W + p.x + i) * 4, q = k * 4;
    for (let c = 0; c < 3; c++) { so[c] += wt * lut[orig[o + c]]; sp[c] += wt * lut[p.rgba[q + c]]; }
    wsum += wt;
  }
  if (wsum < 1e-3) return [1, 1, 1];
  return [0, 1, 2].map((c) => Math.min(4, Math.max(0.25, (so[c] + 1e-5) / (sp[c] + 1e-5)))) as [number, number, number];
}

/** 把补丁按权重贴进 rgba（原地，线性光里混合）。gain 为空时现算。返回用的增益。 */
export function compositePatch(rgba: Uint8ClampedArray, W: number, p: PatchPixels, gain?: readonly [number, number, number]): [number, number, number] {
  const alpha = patchAlpha(p);
  const g: [number, number, number] = gain ? [gain[0], gain[1], gain[2]] : matchGain(rgba, W, p, alpha);
  const lut = srgbLut();
  for (let j = 0; j < p.h; j++) for (let i = 0; i < p.w; i++) {
    const k = j * p.w + i, a = alpha[k];
    if (!(a > 0)) continue;
    const o = ((p.y + j) * W + p.x + i) * 4, q = k * 4;
    for (let c = 0; c < 3; c++) {
      const v = lut[rgba[o + c]] * (1 - a) + Math.min(1, lut[p.rgba[q + c]] * g[c]) * a;
      rgba[o + c] = Math.round(255 * linearToSrgb(v));
    }
  }
  return g;
}
