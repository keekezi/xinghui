// 三频段匀肤：只衰减中频（色块、暗沉、泛红），高频纹理与低频光影原样保留。
// 与 reference/retouch_core.py 的 even_skin(protect_structure=False) 逐像素对照，见 tests/golden。
import { GLContext, SHADER_HEAD } from './gl';
import { GLSL_UPSAMPLE, type Gpu, type Program, type Tex, type WaitOptions } from './gpu';
import { GLSL_COLOR } from './color';
import { codecGlsl } from './codec';

/** 着色器头：版本、精度、输出 + 浮点纹理的存取函数（packed = 方案 C，见 codec.ts） */
const H = (p: boolean) => SHADER_HEAD + codecGlsl(p);

/** 瞳距 → (纹理/色块分界 σ_hi, 色块/光影分界 σ_lo)，单位像素。 */
export function skinScales(iod: number): { sHi: number; sLo: number } {
  return { sHi: 0.008 * iod, sLo: 0.14 * iod };
}

// uSrgb = 1：输入是 8 位 sRGB（管线的祛瑕图），先解码成线性光；对照测试的 evenSkin 不设它（默认 0，行为不变）
const SIGNAL = (p: boolean) => H(p) + GLSL_COLOR + `uniform sampler2D src; uniform float uSrgb;
void main(){ ivec2 c = FC(); vec4 s = uSrgb > 0.5 ? texelFetch(src, c, 0) : ldF(src, c); if (uSrgb > 0.5) s.rgb = srgbDecode(s.rgb);
  o = stF(vec4(log(dot(s.rgb, W) + EPS), log((s.r + EPS) / (s.g + EPS)), log((s.b + EPS) / (s.g + EPS)), s.a)); }`;

// 可分离高斯。premul=1 时先乘掩膜：归一化卷积的分子与分母（w 通道）一起算。边界为镜像反射。
const BLUR = (p: boolean) => H(p) + `uniform sampler2D img; uniform vec2 dir; uniform float sigma; uniform float premul; uniform vec2 size;
int mirror(int v, int n){ return v < 0 ? -v - 1 : (v >= n ? 2 * n - v - 1 : v); }
void main(){ ivec2 c = FC(); ivec2 n = ivec2(size); int r = int(floor(4.0 * sigma + 0.5));
  vec4 acc = vec4(0.); float wsum = 0.;
  for (int i = -r; i <= r; i++) {
    ivec2 q = c + ivec2(dir) * i; q = ivec2(mirror(q.x, n.x), mirror(q.y, n.y));
    vec4 s = ldF(img, q);
    if (premul > 0.5) s = vec4(s.xyz * s.w, s.w);
    float w = exp(-0.5 * float(i * i) / (sigma * sigma));
    acc += w * s; wsum += w;
  }
  o = stF(acc / wsum); }`;

const COMPOSE = H(false) + `uniform sampler2D src; uniform sampler2D sig; uniform sampler2D hi; uniform sampler2D lo; uniform float k; uniform float kc;
void main(){ ivec2 c = ivec2(gl_FragCoord.xy);
  vec4 s = texelFetch(src, c, 0); vec4 g = texelFetch(sig, c, 0); vec4 h = texelFetch(hi, c, 0); vec4 l = texelFetch(lo, c, 0);
  vec3 mid = h.xyz / max(h.w, 1e-4) - l.xyz / max(l.w, 1e-4);
  float w = s.a;
  float gain = exp(-w * k * mid.x);
  float cr = g.y - w * kc * mid.y; float cb = g.z - w * kc * mid.z;
  float G = dot(s.rgb, W) * gain / (W.r * exp(cr) + W.g + W.b * exp(cb));
  o = vec4(max(vec3(G * exp(cr), G, G * exp(cb)), 0.), 1.); }`;

export interface EvenSkinOptions { iod: number; kLuma?: number; kChroma?: number }

/**
 * @param rgba 线性光 RGB + A 通道放皮肤掩膜，Float32，长度 width*height*4
 * @returns 线性光 RGBA Float32
 */
export function evenSkin(ctx: GLContext, rgba: Float32Array, width: number, height: number, opts: EvenSkinOptions): Float32Array {
  const { sHi, sLo } = skinScales(opts.iod);
  const size: [number, number] = [width, height];
  const tex = () => ctx.texture(width, height);
  const src = ctx.texture(width, height, rgba);
  const sig = tex(), tmp = tex(), hi = tex(), lo = tex(), out = tex();
  const pSignal = ctx.program(SIGNAL(false)), pBlur = ctx.program(BLUR(false)), pCompose = ctx.program(COMPOSE);

  ctx.pass(pSignal, sig, width, height, { src });
  ctx.pass(pBlur, tmp, width, height, { img: sig }, { dir: [1, 0], sigma: sHi, premul: 1, size });
  ctx.pass(pBlur, hi, width, height, { img: tmp }, { dir: [0, 1], sigma: sHi, premul: 0, size });
  ctx.pass(pBlur, tmp, width, height, { img: sig }, { dir: [1, 0], sigma: sLo, premul: 1, size });
  ctx.pass(pBlur, lo, width, height, { img: tmp }, { dir: [0, 1], sigma: sLo, premul: 0, size });
  ctx.pass(pCompose, out, width, height, { src, sig, hi, lo }, { k: opts.kLuma ?? 0.6, kc: opts.kChroma ?? 0.5 });
  const result = ctx.read(width, height);
  for (const t of [src, sig, tmp, hi, lo, out]) ctx.gl.deleteTexture(t);
  return result;
}

// ---------------------------------------------------------------------------
// 快速版（管线用）：结果留在纹理里不读回；色块/光影分界的大核低频在缩小 f 倍的图上算再放大，
// 与 reference 的 masked_gauss 思路一致。上面的 evenSkin 保持原样，供逐像素对照测试使用。
// ---------------------------------------------------------------------------

// 缩小：f×f 方块平均。mode 0 = 乘掩膜（归一化卷积的分子分母），1 = 原样，2 = 取高光（柔光用），3 = 取 log 亮度（清晰度用），
// 4 = 取掩膜（a 通道放到 r，单通道目标用）。uSrgb = 1 时输入是 8 位 sRGB，先解码。
const DOWN = (p: boolean) => H(p) + GLSL_COLOR + `uniform sampler2D img; uniform float f; uniform float mode; uniform vec2 thr; uniform float uSrgb;
void main(){ ivec2 c = FC(); int F = int(f); ivec2 n = uSrgb > 0.5 ? textureSize(img, 0) : szF(img);
  vec4 acc = vec4(0.); float cnt = 0.;
  for (int j = 0; j < 8; j++) { if (j >= F) break;
    for (int i = 0; i < 8; i++) { if (i >= F) break;
      ivec2 q = c * F + ivec2(i, j); if (q.x >= n.x || q.y >= n.y) continue;
      vec4 s = uSrgb > 0.5 ? texelFetch(img, q, 0) : ldF(img, q);
      if (uSrgb > 0.5) s.rgb = srgbDecode(s.rgb);
      if (mode < 0.5) s = vec4(s.xyz * s.w, s.w);
      else if (mode > 3.5) s = vec4(s.a, 0., 0., 1.);
      else if (mode > 2.5) s = vec4(log(dot(s.rgb, W) + 1e-4), 0., 0., 1.);
      else if (mode > 1.5) s = vec4(s.rgb * smoothstep(thr.x, thr.y, dot(s.rgb, W)), 1.);
      acc += s; cnt += 1.; } }
  o = stF(acc / max(cnt, 1.)); }`;

// 合成：与 COMPOSE 同一套公式，区别是低频从小图放大取值，并可选「保护结构」：
// 幅度大的中频（鼻翼、法令纹、五官周围的结构阴影）少压，幅度小的色块多压，对应 reference 的 protect_structure。
const COMPOSE_FAST = (p: boolean) => H(p) + GLSL_COLOR + GLSL_UPSAMPLE + `uniform sampler2D src; uniform sampler2D sig; uniform sampler2D hi; uniform sampler2D lo;
uniform float f; uniform float k; uniform float kc; uniform float tau; uniform float uSrgb;
void main(){ ivec2 c = FC();
  vec4 s = uSrgb > 0.5 ? texelFetch(src, c, 0) : ldF(src, c); if (uSrgb > 0.5) s.rgb = srgbDecode(s.rgb);
  vec4 g = ldF(sig, c); vec4 h = ldF(hi, c); vec4 l = upsample(lo, FCF(), f);
  vec3 mid = h.xyz / max(h.w, 1e-4) - l.xyz / max(l.w, 1e-4);
  float w = s.a;
  float kk = tau > 0. ? k * exp(-(mid.x / tau) * (mid.x / tau)) : k;
  float gain = exp(-w * kk * mid.x);
  float cr = g.y - w * kc * mid.y; float cb = g.z - w * kc * mid.z;
  float G = dot(s.rgb, W) * gain / (W.r * exp(cr) + W.g + W.b * exp(cb));
  o = stF(vec4(max(vec3(G * exp(cr), G, G * exp(cb)), 0.), s.a)); }`;

// 在小图分辨率上取每块中心的亮度中频，读回后在 CPU 上算稳健标准差（保护结构的阈值）。
const MID_SAMPLE = (p: boolean) => H(p) + GLSL_UPSAMPLE + `uniform sampler2D sig; uniform sampler2D hi; uniform sampler2D lo; uniform float f;
void main(){ ivec2 n = szF(sig) - 1;
  ivec2 q = min(FC() * int(f) + int(f) / 2, n);
  vec4 h = ldF(hi, q); vec4 l = upsample(lo, vec2(q) + 0.5, f);
  o = stF(vec4(h.x / max(h.w, 1e-4) - l.x / max(l.w, 1e-4), ldF(sig, q).w, 0., 1.)); }`;

// 修图单的实测：同一套频段分解同时作用于处理前（原片）和处理后（祛瑕+匀肤）的 log 亮度。
// after 是浮点纹理（匀肤结果）；没有匀肤时 after 是 8 位祛瑕图（uAfterSrgb = 1）。
const MEASURE_SIGNAL = (p: boolean) => H(p) + GLSL_COLOR + `uniform sampler2D orig; uniform sampler2D after; uniform float uAfterSrgb;
void main(){ ivec2 c = FC();
  vec3 a = srgbDecode(texelFetch(orig, c, 0).rgb); vec4 b = uAfterSrgb > 0.5 ? texelFetch(after, c, 0) : ldF(after, c);
  if (uAfterSrgb > 0.5) b.rgb = srgbDecode(b.rgb);
  o = stF(vec4(log(dot(a, W) + EPS), log(dot(b.rgb, W) + EPS), 0., b.a)); }`;

// 每像素能量：x/z = 前/后 中频平方，y/w = 前/后 高频平方；只统计掩膜内部（边缘不可靠）。
const ENERGY = (p: boolean) => H(p) + GLSL_UPSAMPLE + `uniform sampler2D sig; uniform sampler2D hi; uniform sampler2D lo; uniform float f;
void main(){ ivec2 c = FC();
  vec4 s = ldF(sig, c); vec4 h = ldF(hi, c); vec4 l = upsample(lo, FCF(), f);
  vec2 base = h.xy / max(h.w, 1e-4); vec2 low = l.xy / max(l.w, 1e-4);
  vec2 mid = base - low; vec2 hf = s.xy - base;
  float w = smoothstep(0.5, 0.9, s.w);
  o = stF(w * vec4(mid.x * mid.x, hf.x * hf.x, mid.y * mid.y, hf.y * hf.y)); }`;

/** 低频层：缩小 f 倍、已乘掩膜并模糊（x/y/z 为 Σ信号·掩膜，w 为 Σ掩膜），用时按 x/w 归一化。 */
export interface LowBand { tex: Tex; f: number }

export interface EvenSkinGPUResult {
  /** 祛瑕+匀肤后的线性光 RGB，a = 皮肤掩膜（RGBA16F，全分辨率） */
  even: Tex;
  /** 皮肤 log 亮度/色度的低频层（补光复用） */
  low: LowBand;
  /** 保护结构用的阈值（log 亮度中频的 3 倍稳健标准差） */
  tau: number;
}

/** 选缩小倍数：σ/4 以下的最大 2 的幂，限制在 1..8（与 reference 的 masked_gauss 同思路）。 */
export function downFactor(sigma: number): number {
  let f = 1;
  while (f * 2 <= Math.min(8, sigma / 4)) f *= 2;
  return f;
}

function robustStd(values: Float32Array, count: number): number {
  if (count < 16) return 0;
  const v = values.slice(0, count).sort();
  const med = v[count >> 1];
  const dev = new Float32Array(count);
  for (let i = 0; i < count; i++) dev[i] = Math.abs(v[i] - med);
  dev.sort();
  return 1.4826 * dev[count >> 1] + 1e-8;
}

/** 能量图读回后求比值：色块（中频）下降、纹理（高频）保留 */
function energyRatios(px: Float32Array): { blotchReduction: number; textureKept: number } {
  let m0 = 0, h0 = 0, m1 = 0, h1 = 0;
  for (let i = 0; i < px.length; i += 4) { m0 += px[i]; h0 += px[i + 1]; m1 += px[i + 2]; h1 += px[i + 3]; }
  if (!(m0 > 0) || !(h0 > 0)) return { blotchReduction: 0, textureKept: 1 };
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  return { blotchReduction: clamp01(1 - m1 / m0), textureKept: clamp01(h1 / h0) };
}

/** 管线用到的全部片元着色器（预编译用）。packed：方案 C 的写法 */
export function evenSkinFragments(packed: boolean): string[] {
  return [SIGNAL, BLUR, DOWN, COMPOSE_FAST, MID_SAMPLE, MEASURE_SIGNAL, ENERGY].map((f) => f(packed));
}

/** 管线用的匀肤与频段工具。程序在构造时取（上下文里已编译过就直接用），中间纹理用完即删。 */
export class EvenSkinGPU {
  private readonly pSignal: Program; private readonly pBlur: Program; private readonly pDown: Program;
  private readonly pCompose: Program; private readonly pMid: Program; private readonly pMSig: Program; private readonly pEnergy: Program;

  /** 中间层（缩小图、模糊）的格式：由显卡方案定（方案 A 16 位、B 32 位、C 打包进 RGBA8） */
  readonly mid: Tex['fmt'];
  /** 全分辨率信号与匀肤结果的格式 */
  readonly work: Tex['fmt'];
  /** 实测（能量统计）用的格式：平方后的小数在 16 位里精度不够，能用 32 位就用 32 位 */
  readonly exact: Tex['fmt'];

  constructor(private readonly gpu: Gpu) {
    const f = gpu.formats, p = gpu.packed;
    this.mid = f.mid; this.work = f.work; this.exact = f.exact;
    this.pSignal = gpu.prog(SIGNAL(p)); this.pBlur = gpu.prog(BLUR(p)); this.pDown = gpu.prog(DOWN(p));
    this.pCompose = gpu.prog(COMPOSE_FAST(p)); this.pMid = gpu.prog(MID_SAMPLE(p));
    this.pMSig = gpu.prog(MEASURE_SIGNAL(p)); this.pEnergy = gpu.prog(ENERGY(p));
  }

  /** 可分离高斯（镜像边界）。premul=true 时第一遍先乘掩膜。 */
  blur(src: Tex, sigma: number, premul: boolean, fmt: Tex['fmt'] = src.fmt): Tex {
    const { gpu } = this;
    const size: [number, number] = [src.w, src.h];
    const tmp = gpu.tex(src.w, src.h, fmt), out = gpu.tex(src.w, src.h, fmt);
    gpu.run(this.pBlur, tmp, { img: src }, { dir: [1, 0], sigma, premul: premul ? 1 : 0, size });
    gpu.run(this.pBlur, out, { img: tmp }, { dir: [0, 1], sigma, premul: 0, size });
    gpu.free(tmp);
    return out;
  }

  /** 方块缩小 f 倍。fmt 默认为中间层格式；输入是 8 位 sRGB 时自动先解码。 */
  down(src: Tex, f: number, mode: 0 | 1 | 2 | 3 | 4, thr: [number, number] = [0, 1], fmt: Tex['fmt'] = this.mid): Tex {
    const out = this.gpu.tex(Math.ceil(src.w / f), Math.ceil(src.h / f), fmt);
    this.gpu.run(this.pDown, out, { img: src }, { f, mode, thr, uSrgb: src.fmt === 'rgba8' ? 1 : 0 });
    return out;
  }

  /** 低频层：先乘掩膜并缩小 f 倍，再在小图上做大核模糊。 */
  private lowBand(sig: Tex, sigma: number, fmt: Tex['fmt'] = this.mid): LowBand {
    const f = downFactor(sigma);
    const small = this.down(sig, f, 0, [0, 1], fmt);
    const tex = this.blur(small, sigma / f, false);
    this.gpu.free(small);
    return { tex, f };
  }

  /**
   * @param src 线性光 RGB + a=皮肤掩膜（通常是祛瑕后的图）
   * @param protect 是否保护结构（大幅度中频少压）
   */
  run(src: Tex, iod: number, kLuma = 0.6, kChroma = 0.5, protect = true, knownTau?: number): EvenSkinGPUResult {
    const { gpu } = this;
    const { sHi, sLo } = skinScales(iod);
    const srgb = src.fmt === 'rgba8' ? 1 : 0;   // 8 位输入是 sRGB 编码的祛瑕图
    const sig = gpu.tex(src.w, src.h, this.work);
    gpu.run(this.pSignal, sig, { src }, { uSrgb: srgb });
    const hi = this.blur(sig, sHi, true);
    const low = this.lowBand(sig, sLo);

    // 保护结构的阈值：同一张照片算过一次就复用（预览档算的直接给精修档用，省一次读回，两档也一致）
    let tau = knownTau ?? 0;
    if (protect && knownTau === undefined) {
      const probe = gpu.tex(low.tex.w, low.tex.h, this.exact);
      gpu.run(this.pMid, probe, { sig, hi, lo: low.tex }, { f: low.f });
      const px = gpu.read(probe);
      gpu.free(probe);
      const vals = new Float32Array(px.length / 4);
      let n = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i + 1] > 0.5) vals[n++] = px[i];
      tau = 3 * robustStd(vals, n);
    }
    const even = gpu.tex(src.w, src.h, this.work);
    gpu.run(this.pCompose, even, { src, sig, hi, lo: low.tex }, { f: low.f, k: kLuma, kc: kChroma, tau, uSrgb: srgb });
    gpu.free(sig, hi);
    return { even, low, tau };
  }

  /**
   * 实测频段能量：皮肤内部 中频（色块）与 高频（毛孔纹理）在处理前后的能量比。
   * @param orig 原片（RGBA8，sRGB）
   * @param after 处理后（线性光，a=掩膜）
   */
  measure(orig: Tex, after: Tex, iod: number): { blotchReduction: number; textureKept: number } {
    const s2 = this.energyTex(orig, after, iod);
    const px = this.gpu.read(s2); this.gpu.free(s2);
    return energyRatios(px);
  }

  /** 同 measure，但读回不阻塞主线程（见 Gpu.readAsync）。纹理在调用时就已提交，之后会话被释放也不影响。 */
  async measureAsync(orig: Tex, after: Tex, iod: number, wait?: WaitOptions): Promise<{ blotchReduction: number; textureKept: number }> {
    const s2 = this.energyTex(orig, after, iod);
    try {
      return energyRatios(await this.gpu.readAsync(s2, { step: '修图单实测读回', ...wait }));
    } finally {
      this.gpu.free(s2);
    }
  }

  /** 能量图（两次 8×8 平均后的小图），读回求和就是实测 */
  private energyTex(orig: Tex, after: Tex, iod: number): Tex {
    const { gpu } = this;
    const { sHi, sLo } = skinScales(iod);
    const X = this.exact;
    const sig = gpu.tex(after.w, after.h, X);
    gpu.run(this.pMSig, sig, { orig, after }, { uAfterSrgb: after.fmt === 'rgba8' ? 1 : 0 });
    const hi = this.blur(sig, sHi, true);
    const low = this.lowBand(sig, sLo, X);
    const energy = gpu.tex(after.w, after.h, X);
    gpu.run(this.pEnergy, energy, { sig, hi, lo: low.tex }, { f: low.f });
    gpu.free(sig, hi, low.tex);
    // 两次 8×8 平均后读回求和（比值与平均方式无关）
    const s1 = this.down(energy, 8, 1, [0, 1], X); gpu.free(energy);
    const s2 = this.down(s1, 8, 1, [0, 1], X); gpu.free(s1);
    return s2;
  }

  /** 程序缓存在上下文里（同一上下文共用），这里不删；上下文丢弃时一起释放。 */
  dispose(): void {}
}
