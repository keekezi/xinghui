// 浮点纹理的「存法」。三套显卡方案（device.ts）共用同一批着色器，只换这里的存取函数：
//
//   native  浮点纹理原样存（方案 A：16 位浮点；方案 B：32 位浮点）。ldF = texelFetch。
//   packed  方案 C：显卡不能渲染任何浮点纹理时，浮点数据存在普通 RGBA8 纹理里。
//           每个逻辑像素的 4 个通道先用 packHalf2x16 打成两个 32 位整数（xy、zw，各两个半浮点），
//           再拆成 8 个字节，放进两个相邻的 RGBA8 纹素（物理宽度 = 逻辑宽度 × 2）。
//           所以精度与方案 A 的 16 位浮点完全相同（不是 8 位量化），匀肤中频不会出台阶。
//           代价：中间纹理的写入要多算一倍片元（每个片元算完整的值再取一半），读要取两个纹素。
//
// 规范依据：packHalf2x16 / unpackHalf2x16 是 GLSL ES 3.00 的内建函数（WebGL2 保证有）；RGBA8 一定能当渲染目标，
// 读回时 RGBA/UNSIGNED_BYTE 是 WebGL2 对 RGBA8 帧缓冲唯一保证的 readPixels 组合。
// 写字节时存 (k + 0.25)/255 而不是 k/255：规范只要求浮点→定点「取最近」，个别实现是截断，偏 0.25 两种都得到 k。

/** 片元着色器里浮点纹理的存取函数。shader 源码 = SHADER_HEAD + codecGlsl(packed) + 正文 */
export function codecGlsl(packed: boolean): string {
  if (!packed) {
    return `
vec4 ldF(sampler2D t, ivec2 c){ return texelFetch(t, c, 0); }
ivec2 szF(sampler2D t){ return textureSize(t, 0); }
ivec2 FC(){ return ivec2(gl_FragCoord.xy); }
vec2 FCF(){ return gl_FragCoord.xy; }
vec4 stF(vec4 v){ return v; }
`;
  }
  return `
uint xhU32(vec4 b){ uvec4 u = uvec4(b * 255. + 0.5); return u.x | (u.y << 8) | (u.z << 16) | (u.w << 24); }
vec4 ldF(sampler2D t, ivec2 c){
  vec4 a = texelFetch(t, ivec2(2 * c.x, c.y), 0), b = texelFetch(t, ivec2(2 * c.x + 1, c.y), 0);
  return vec4(unpackHalf2x16(xhU32(a)), unpackHalf2x16(xhU32(b))); }
ivec2 szF(sampler2D t){ ivec2 s = textureSize(t, 0); return ivec2(s.x / 2, s.y); }
ivec2 FC(){ ivec2 p = ivec2(gl_FragCoord.xy); return ivec2(p.x / 2, p.y); }
vec2 FCF(){ return vec2(floor(gl_FragCoord.x * 0.5) + 0.5, gl_FragCoord.y); }
vec4 stF(vec4 v){
  uint u = (int(gl_FragCoord.x) & 1) == 0 ? packHalf2x16(v.xy) : packHalf2x16(v.zw);
  return (vec4(uvec4(u & 255u, (u >> 8) & 255u, (u >> 16) & 255u, u >> 24)) + 0.25) / 255.; }
`;
}

// ---------------- CPU 一侧：半浮点 ----------------

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** float → IEEE 半浮点位（就近舍入到偶数；溢出为 ±Inf，NaN 保持 NaN），与 GLSL packHalf2x16 一致 */
export function floatToHalf(v: number): number {
  f32[0] = v;
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  let e = exp - 127 + 15;
  if (e >= 0x1f) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant |= 0x800000;
    const shift = 14 - e;
    let h = mant >>> shift;
    const rem = mant & ((1 << shift) - 1), half = 1 << (shift - 1);
    if (rem > half || (rem === half && (h & 1))) h++;
    return sign | h;
  }
  let h = (e << 10) | (mant >>> 13);
  const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (h & 1))) h++;
  return sign | h;
}

export function halfToFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

/**
 * 浮点数据 → packed 纹理的字节（物理 2w×h 的 RGBA8）。data 每像素 ch 个通道（1 或 4），缺的通道补 0。
 * 字节按 (k + 0.25)/255 的写法反推就是 k，这里直接给 k。
 */
export function packHalfTexture(data: ArrayLike<number>, w: number, h: number, ch: number): Uint8Array {
  const out = new Uint8Array(w * h * 8);
  for (let i = 0; i < w * h; i++) {
    for (let c = 0; c < 4; c++) {
      const hv = c < ch ? floatToHalf(data[i * ch + c]) : 0;
      // 通道 c 的半浮点在第 (c>>1) 个纹素、该纹素的第 (c&1)*2 个字节起
      const o = i * 8 + (c >> 1) * 4 + (c & 1) * 2;
      out[o] = hv & 255; out[o + 1] = hv >>> 8;
    }
  }
  return out;
}

/** packed 纹理读回的字节（2w×h×4）→ 每像素 4 个 float */
export function unpackHalfTexture(bytes: Uint8Array, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 4; c++) {
    const o = i * 8 + (c >> 1) * 4 + (c & 1) * 2;
    out[i * 4 + c] = halfToFloat(bytes[o] | (bytes[o + 1] << 8));
  }
  return out;
}

/** readPixels 读回的半浮点（Uint16）→ float */
export function halvesToFloats(half: Uint16Array): Float32Array {
  const out = new Float32Array(half.length);
  for (let i = 0; i < half.length; i++) out[i] = halfToFloat(half[i]);
  return out;
}
