// sRGB 与线性光之间的转换：JS 版（CPU 上取像素、做统计）与 GLSL 版（着色器里用）。
// 约定：引擎内部的一切计算都在线性光里做，只有输入解码和最后输出时才碰 sRGB。

/** sRGB 编码值 0..1 → 线性光。 */
export function srgbToLinear(v: number): number {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** 线性光 → sRGB 编码值 0..1（负数按 0 处理）。 */
export function linearToSrgb(v: number): number {
  if (v <= 0) return 0;
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

let lut: Float32Array | null = null;
/** 8 位 sRGB → 线性光的查找表（256 项，首次使用时建立）。 */
export function srgbLut(): Float32Array {
  if (!lut) {
    lut = new Float32Array(256);
    for (let i = 0; i < 256; i++) lut[i] = srgbToLinear(i / 255);
  }
  return lut;
}

/** RGBA 8 位像素 → 线性光 RGB（3 通道，Float32，长度 width*height*3）。 */
export function rgbaToLinear(rgba: Uint8ClampedArray, width: number, height: number): Float32Array {
  const t = srgbLut();
  const n = width * height;
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    out[3 * i] = t[rgba[4 * i]];
    out[3 * i + 1] = t[rgba[4 * i + 1]];
    out[3 * i + 2] = t[rgba[4 * i + 2]];
  }
  return out;
}

/** Rec.709 亮度系数，与着色器里的 W 一致。 */
export const LUMA: readonly [number, number, number] = [0.2126, 0.7152, 0.0722];

/**
 * GLSL 片段：放在 SHADER_HEAD 之后使用。
 * srgbDecode / srgbEncode 为标准分段公式（不是 2.2 次幂近似），保证 解码→编码 往返误差远小于 1/255。
 */
export const GLSL_COLOR = `
float srgbDecode1(float v){ return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4); }
float srgbEncode1(float v){ v = max(v, 0.); return v <= 0.0031308 ? 12.92 * v : 1.055 * pow(v, 1. / 2.4) - 0.055; }
vec3 srgbDecode(vec3 c){ return vec3(srgbDecode1(c.r), srgbDecode1(c.g), srgbDecode1(c.b)); }
vec3 srgbEncode(vec3 c){ return vec3(srgbEncode1(c.r), srgbEncode1(c.g), srgbEncode1(c.b)); }
`;
