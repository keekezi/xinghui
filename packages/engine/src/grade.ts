// 最终合成与调色：一个片元着色器、一遍完成。拖滑杆时只跑这一遍。
//
// 输入纹理（全部在会话创建时准备好）：
//   uOrig  原片，RGBA8 sRGB（strength=0 时直接还原它，保证逐像素一致）
//   uHeal  只祛瑕，RGBA8 sRGB（修补没碰过的像素与原片逐字节相同；a = 皮肤掩膜）
//   uEven  祛瑕 + 匀肤，线性光 RGBA16F，a 通道放皮肤掩膜（没有皮肤时就是 uHeal 本身，uEvenSrgb = 1）
//   uLow   皮肤低频（缩小图，Σ logY·m 与 Σm），补光用
//   uGlow  高光模糊（缩小图，线性光），柔光用
//   uBase  全图 log 亮度模糊（缩小图），清晰度用
//   uMaskSoft 平滑过的皮肤掩膜（缩小图，r 通道），调色里区别对待皮肤时用
//   uRelight  完整补光的 log 增益图（缩小图，x 通道，已在掩膜边缘羽化；见 relight.ts）
//
// 处理顺序（线性光里）：皮肤层（祛瑕/匀肤滑杆）→ 补光 → 按 strength 与原片混合 → 清晰度 → 白平衡/色温
// → 曝光 → 亮度曲线（中间调、S 曲线）→ 饱和度 → 分离色调 → 柔光 → 软裁剪 → 编码 sRGB → 黑白位 → 颗粒 → 肤色保护。
// 每一步在 strength=0 时都退化为恒等变换。
import type { LookId } from '../../recipe/src/index';
import { SHADER_HEAD } from './gl';
import { GLSL_COLOR, LUMA } from './color';
import { GLSL_UPSAMPLE, type UniformValue } from './gpu';
import { codecGlsl } from './codec';
import type { RenderParams } from './types';

/** 一个风格的全部参数。数值都是 strength=1 时的量，实际施加量 = 参数 × strength。 */
export interface LookParams {
  /** 白平衡校正量 0..1：会话估计的「把偏色拉回中性」增益按此比例施加 */
  wb: number;
  /** 色温偏移（log 增益，正 = 暖：R 加、B 减） */
  warm: number;
  /** 绿-品偏移（log 增益，正 = 偏品红、负 = 偏绿），肤色发绿时用 */
  tint: number;
  /** 把皮肤中位亮度拉向目标亮度的比例 0..1（自动曝光，只按皮肤测光） */
  skinExpo: number;
  /** 额外曝光（档） */
  expo: number;
  /** 中间调提亮：亮度曲线 v·(1+m)/(1+m·v)，端点不动，同时让高光过渡更柔 */
  mid: number;
  /** S 曲线强度：中间斜率 1+c/2，两端斜率 1−c，端点不动，所以不会死黑死白 */
  contrast: number;
  /** 黑位（sRGB 编码值）：>0 抬黑，胶片的「褪色」黑 */
  black: number;
  /** 黑位的色偏（乘在 black 上，偏蓝 = 冷黑） */
  blackTint: readonly [number, number, number];
  /** 白位（sRGB 编码值）：<1 压住最亮处，高光更柔 */
  white: number;
  /** 全局饱和度倍数 */
  sat: number;
  /** 自然饱和度：越不饱和的颜色加得越多（不会把肤色推橙） */
  vib: number;
  /** 皮肤内的额外饱和度倍数（<1 让肤色通透、不发黄） */
  skinSat: number;
  /** 分离色调：阴影的 log 增益（RGB），亮度归一后施加 */
  splitLo: readonly [number, number, number];
  /** 分离色调：高光的 log 增益（RGB） */
  splitHi: readonly [number, number, number];
  /** 皮肤内分离色调的削弱比例 0..1（冷阴影落在脸上会发青） */
  splitSkin: number;
  /** 肤色统一 0..1：把皮肤色相往自然肤色中心（19°）拉近的比例，匀开大块的偏黄/偏绿区域（阴影面常见） */
  unify: number;
  /** 局部清晰度：把中小尺度的 log 亮度细节按此比例加回（皮肤内减半） */
  clarity: number;
  /** 颗粒幅度（sRGB 编码值的标准差量级） */
  grain: number;
  /** 柔光倍数（乘在 glow 滑杆上） */
  glow: number;
  /** 补光倍数（乘在 light 滑杆上） */
  light: number;
}

/**
 * 四个风格。原则：克制。每个风格只在两三个维度上有明确性格，其余保持中性。
 */
export const LOOK_TABLE: Readonly<Record<LookId, LookParams>> = {
  // 透光：婚纱、七五三。中间调提亮、肤色通透微暖、高光柔和、轻柔光。不加对比、不加颗粒。
  toukou: {
    wb: 0.85, warm: 0.012, tint: 0.006, skinExpo: 0.6, expo: 0.05,
    mid: 0.24, contrast: 0.04, black: 0, blackTint: [1, 1, 1], white: 0.98,
    sat: 0.97, vib: 0.12, skinSat: 0.8,
    splitLo: [0, 0, 0], splitHi: [0, 0, 0], splitSkin: 0,
    unify: 0.4, clarity: 0, grain: 0, glow: 1.3, light: 1.0,
  },
  // 原色：证件照、就活。只做白平衡（拉回中性）和极轻的对比，颜色忠实，不提亮、不改饱和。
  genshoku: {
    wb: 1.0, warm: 0, tint: 0, skinExpo: 0, expo: 0,
    mid: 0, contrast: 0.08, black: 0, blackTint: [1, 1, 1], white: 1,
    sat: 1.0, vib: 0, skinSat: 1.0,
    splitLo: [0, 0, 0], splitHi: [0, 0, 0], splitSkin: 0,
    unify: 0.15, clarity: 0, grain: 0, glow: 0.3, light: 1.0,
  },
  // 胶片：抬黑位、柔和肩部、暖高光冷阴影、降一点饱和、细颗粒。
  film: {
    wb: 0.5, warm: 0, tint: 0, skinExpo: 0.35, expo: 0,
    mid: 0.1, contrast: 0.12, black: 0.065, blackTint: [0.94, 1.0, 1.08], white: 0.94,
    sat: 0.8, vib: 0, skinSat: 0.97,
    splitLo: [-0.05, 0.0, 0.07], splitHi: [0.05, 0.015, -0.055], splitSkin: 0.6,
    unify: 0.3, clarity: 0, grain: 0.028, glow: 0.8, light: 0.9,
  },
  // 质感：杂志风。对比更强、饱和略降、局部清晰度、极轻颗粒。
  shitsukan: {
    wb: 0.75, warm: 0, tint: 0, skinExpo: 0.3, expo: 0,
    mid: 0, contrast: 0.45, black: 0, blackTint: [1, 1, 1], white: 1,
    sat: 0.9, vib: 0, skinSat: 1.0,
    splitLo: [0, 0, 0], splitHi: [0, 0, 0], splitSkin: 0,
    unify: 0.25, clarity: 0.7, grain: 0.012, glow: 0.25, light: 0.8,
  },
};

/** 会话级统计（创建时算一次），调色要用。 */
export interface GradeStats {
  /** 中性化白平衡增益（亮度归一），完全施加时把偏色拉回中性 */
  wbGain: readonly [number, number, number];
  /** 皮肤中位线性亮度；没有皮肤时为 0 */
  skinY: number;
  /** 皮肤中位 log 亮度（补光的拉近目标） */
  skinLog: number;
  /** 长边像素数（颗粒尺寸按它缩放） */
  longEdge: number;
  /** 是否有完整补光（球谐）的增益图。true 时关掉简化补光的阴影提升，改用增益图；油光压缩两者都用 */
  relight?: boolean;
}

/** 自动曝光的皮肤目标亮度（线性光，约等于 sRGB 175 左右的明亮肤色）。 */
const SKIN_TARGET_Y = 0.42;

/** 补光（简化版，不需要法线）的常数。 */
const LIGHT = {
  /** 阴影提升：低频亮度每比皮肤中位低 1（log 单位）提升多少 */
  liftK: 0.7,
  /** 阴影提升上限（log 单位，0.35 ≈ +42%） */
  liftCap: 0.35,
  /** 油光压缩：比局部低频亮多少（log）开始压 */
  shineT: 0.07,   // 判定用的是 0.05 瞳距尺度模糊后的亮度（见着色器），比单像素平缓，阈值相应放低（原 0.14）
  /** 油光压缩的渐近余量（log），超出部分最多保留这么多 */
  shineC: 0.1,
  /** 油光压缩的整体强度 */
  shine: 0.85,
};

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/** 把一个风格与滑杆参数换算成着色器 uniform。strength=0 时所有量都是恒等值。 */
export function gradeUniforms(params: RenderParams, stats: GradeStats): Record<string, UniformValue> {
  const L = LOOK_TABLE[params.look] ?? LOOK_TABLE.toukou;
  const a = clamp(params.strength, 0, 1);
  const lightAmt = clamp(params.light, 0, 1) * L.light;

  // 白平衡 × 色温 × 绿品，合成一个增益，并按亮度归一（只改颜色不改亮度）
  const g = [0, 1, 2].map((c) => {
    const wb = Math.pow(stats.wbGain[c], L.wb * a);
    const warm = Math.exp(L.warm * a * [1, 0, -1][c]);
    const tint = Math.exp(L.tint * a * [0.5, -1, 0.5][c]);
    return wb * warm * tint;
  });
  const gy = g[0] * LUMA[0] + g[1] * LUMA[1] + g[2] * LUMA[2];

  let ev = L.expo;
  if (stats.skinY > 0) ev += L.skinExpo * clamp(Math.log2(SKIN_TARGET_Y / stats.skinY), -0.3, 0.8);

  return {
    uStrength: a,
    uBlemishAmt: clamp(params.blemish, 0, 1),
    uEvenAmt: clamp(params.even, 0, 1),
    uSkinLog: stats.skinLog,
    // 完整补光可用时简化版的阴影提升归零（保留作回退）；light 滑杆是增益图的幂（log 增益 × lightAmt）
    uLiftK: stats.relight ? 0 : LIGHT.liftK * lightAmt,
    uLiftCap: stats.relight ? 0 : LIGHT.liftCap * lightAmt,
    uRelightAmt: stats.relight ? lightAmt : 0,
    uShine: LIGHT.shine * lightAmt,
    uShineT: LIGHT.shineT,
    uShineC: LIGHT.shineC,
    uWB: [g[0] / gy, g[1] / gy, g[2] / gy],
    uExpo: Math.pow(2, ev * a),
    uClarity: L.clarity * a,
    uMid: L.mid * a,
    uContrast: L.contrast * a,
    uSat: 1 + (L.sat - 1) * a,
    uVib: L.vib * a,
    uSkinSat: 1 + (L.skinSat - 1) * a,
    uSplitLo: L.splitLo.map((v) => v * a),
    uSplitHi: L.splitHi.map((v) => v * a),
    uSplitSkin: L.splitSkin,
    uGlowAmt: clamp(params.glow, 0, 1) * L.glow * a * 0.5,
    uClip: Math.min(1, a * 4),
    uBlack: L.blackTint.map((t) => L.black * a * t),
    uWhite: 1 - (1 - L.white) * a,
    uGrain: L.grain * a,
    uGrainCell: Math.max(1, stats.longEdge / 1400),
    uGuard: Math.min(1, a * 3),
    uUnify: L.unify * a,
  };
}

/**
 * 合成着色器。纹理按行 0 = 图像顶部存放；画到画布时翻转 y。packed：方案 C（浮点小图打包在 RGBA8 里，见 codec.ts）。
 * 分块输出（原尺寸导出）：uOrigin 是这一块左上角在输出图里的位置，uTileH 是这一块的高（整图一次画完时 uOrigin = 0、uTileH = uOutSize.y）。
 */
export function gradeFragment(packed: boolean): string {
  return SHADER_HEAD + codecGlsl(packed) + GLSL_COLOR + GLSL_UPSAMPLE + GRADE_BODY;
}

const GRADE_BODY = `
uniform sampler2D uOrig; uniform sampler2D uHeal; uniform sampler2D uEven;
uniform sampler2D uLow; uniform sampler2D uGlow; uniform sampler2D uBase; uniform sampler2D uMaskSoft; uniform sampler2D uRelight;
uniform float uLowF; uniform float uGlowF; uniform float uBaseF; uniform float uMaskF; uniform float uRelightF; uniform vec2 uSize;
uniform float uEvenSrgb;
// 输出：uOutSize 是这一遍的视口（整图时等于 uSize；风格小样、缩略图时是一个小目标），uOutScale = uSize / uOutSize。
// 小目标的每个像素取它覆盖区域左上角那个原图像素（最近邻），小样只有一百多像素宽，再由 2D 画布缩一次就够平滑。
uniform vec2 uOutSize; uniform vec2 uOutScale; uniform vec2 uOrigin; uniform float uTileH;
uniform float uRelightAmt;
uniform float uStrength; uniform float uBlemishAmt; uniform float uEvenAmt;
uniform float uSkinLog; uniform float uLiftK; uniform float uLiftCap; uniform float uShine; uniform float uShineT; uniform float uShineC;
uniform vec3 uWB; uniform float uExpo; uniform float uClarity; uniform float uMid; uniform float uContrast;
uniform float uSat; uniform float uVib; uniform float uSkinSat;
uniform vec3 uSplitLo; uniform vec3 uSplitHi; uniform float uSplitSkin;
uniform float uGlowAmt; uniform float uClip; uniform vec3 uBlack; uniform float uWhite;
uniform float uGrain; uniform float uGrainCell; uniform float uGuard; uniform float uUnify;

// ---- 颗粒：按像素坐标的整数哈希，同一像素每次结果相同（不闪） ----
uint hashU(uvec3 v){ v = v * 1664525u + 1013904223u; v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u; v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y; return v.x; }
float hash01(ivec2 c, uint k){ return float(hashU(uvec3(uvec2(c + 8192), k)) & 0xffffffu) / 16777215.; }
float valueNoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  ivec2 q = ivec2(i);
  float a = hash01(q, 7u), b = hash01(q + ivec2(1, 0), 7u), c = hash01(q + ivec2(0, 1), 7u), d = hash01(q + ivec2(1, 1), 7u);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y) - 0.5; }
float grainAt(ivec2 c){
  float fine = hash01(c, 1u) + hash01(c, 2u) - 1.;              // 单像素，近似三角分布
  float clump = valueNoise((vec2(c) + 0.5) / uGrainCell) * 1.6;   // 略大的团块，让颗粒不像数码噪点
  return 0.65 * fine + 0.35 * clump; }

// ---- 软裁剪：0.8 以上逐通道 tanh 肩部，最亮处趋近 1 而不硬切 ----
vec3 softClip(vec3 x){ const float k = 0.8;
  vec3 y = k + (1. - k) * tanh(max(x - k, 0.) / (1. - k));
  return mix(x, y, step(k, x)); }

// ---- 肤色统一与保护：在 sRGB 编码值上先把色相往 19° 拉近 unify，再夹在 10°..32°、饱和度不超过 0.55 ----
// 只作用于掩膜内、且色相本来就在肤色附近的像素；防止任何风格把肤色推到洋红、橙或青。
vec3 skinGuard(vec3 e, float w, float unify){
  if (w <= 0.) return e;
  float mx = max(e.r, max(e.g, e.b)), mn = min(e.r, min(e.g, e.b)), d = mx - mn;
  if (d < 1e-4 || mx < 1e-4) return e;
  float H = mx == e.r ? 60. * (e.g - e.b) / d : (mx == e.g ? 60. * (2. + (e.b - e.r) / d) : 60. * (4. + (e.r - e.g) / d));
  if (H > 180.) H -= 360.;
  float wedge = 1. - smoothstep(40., 70., abs(H - 21.));
  if (wedge <= 0.) return e;
  float Hc = clamp(mix(H, 19., unify), 10., 32.); float S = min(d / mx, 0.55);
  float b = mx * (1. - S);
  vec3 r = vec3(mx, b + (mx - b) * Hc / 60., b);
  return mix(e, r, w * wedge); }

void main(){
  vec2 q = floor(vec2(uOrigin.x + gl_FragCoord.x, uOrigin.y + uTileH - gl_FragCoord.y) * uOutScale);
  ivec2 c = ivec2(min(q, uSize - 1.));
  vec2 px = vec2(c) + 0.5;
  vec3 ob = texelFetch(uOrig, c, 0).rgb, hb = texelFetch(uHeal, c, 0).rgb;
  vec3 o0 = srgbDecode(ob);
  // 修补没碰过的像素（绝大多数）与原片逐字节相同，不必再解码一次
  vec3 h = all(equal(hb, ob)) ? o0 : srgbDecode(hb);
  vec4 e4 = uEvenSrgb > 0.5 ? texelFetch(uEven, c, 0) : ldF(uEven, c);
  if (uEvenSrgb > 0.5) e4.rgb = srgbDecode(e4.rgb);
  // 调色里「按皮肤区别对待」的各项（饱和度、分离色调、清晰度、肤色保护、油光）用平滑过的掩膜：
  // 基于颜色的掩膜会沿 JPEG 色度块出现硬台阶，直接用它会把台阶放大成可见的接缝。
  float m = upsample(uMaskSoft, px, uMaskF).r;

  // 1. 皮肤层：blemish 在 原片↔只祛瑕 之间插值；even 再把「匀肤带来的比值」按比例乘上去
  vec3 s = mix(o0, h, uBlemishAmt);
  s *= pow((e4.rgb + 1e-4) / (h + 1e-4), vec3(uEvenAmt));

  // 2. 补光：有球谐增益图时用它（uRelightAmt > 0，light 滑杆为增益的幂）；否则用简化版——
  //    皮肤低频亮度低于中位的地方往中位拉近（带软上限）。两种情况都软压高光油光。
  //    增益是标量、RGB 同乘：只改亮度，不改色度。
  vec4 lo = upsample(uLow, px, uLowF);
  float den = lo.w; float lowLog = lo.x / max(den, 1e-4);
  float wL = smoothstep(0.08, 0.5, den);   // 用模糊后的掩膜做权重：增益场平滑，五官跟着周围皮肤一起亮，不出边界
  float deficit = max(uSkinLog - lowLog, 0.);
  float lift = uLiftCap > 0. ? uLiftCap * (1. - exp(-deficit * uLiftK / uLiftCap)) : 0.;
  // 油光判定用中小尺度模糊后的亮度（uBase，σ≈0.008 长边，约 0.05 瞳距）而不是单个像素：
  // 胡茬、毛孔密的区域里「毛发之间的皮肤」单看像素比低频亮，会被当成油光压暗（鼻下反而更黑）；
  // 模糊后毛发和皮肤平均掉，只剩成片的反光（额头、鼻梁）超过阈值。压暗量平滑，纹理原样保留。
  float ex = max(upsample(uBase, px, uBaseF).x - lowLog - uShineT, 0.);
  float shine = ex - uShineC * ex / (uShineC + ex);   // 超出阈值的部分软压缩后要减掉的量
  float rl = uRelightAmt > 0. ? upsample(uRelight, px, uRelightF).x * uRelightAmt : 0.;
  s *= exp(lift * wL + rl - uShine * shine * m);

  // 3. 强度：线性光里在原片与修后之间混合（修后与原片只在皮肤附近不同）
  vec3 x = mix(o0, s, uStrength);

  // 4. 局部清晰度：log 亮度的中小尺度细节按比例加回；限幅防止强边缘出光晕；皮肤内减半
  float Y = dot(x, W);
  float dl = log(Y + 1e-4) - upsample(uBase, px, uBaseF).x;
  x *= exp(uClarity * (1. - 0.5 * m) * 0.25 * tanh(dl / 0.25));

  // 5. 白平衡 × 色温 × 绿品（亮度归一），曝光
  x *= uWB * uExpo;

  // 6. 亮度曲线（只作用于亮度，按比值缩放 RGB，不改色相）
  float Y0 = max(dot(x, W), 0.);
  float v = srgbEncode1(Y0);
  v = v * (1. + uMid) / (1. + uMid * v);
  v = v + uContrast * (-2. * v * v * v + 3. * v * v - v);
  float Y1 = srgbDecode1(v);
  x = Y0 > 1e-6 ? x * (Y1 / Y0) : vec3(Y1);

  // 7. 饱和度：全局 × 自然饱和度 × 皮肤内额外倍数
  Y = dot(x, W);
  float mx = max(x.r, max(x.g, x.b));
  float satNow = mx > 1e-5 ? (mx - min(x.r, min(x.g, x.b))) / mx : 0.;
  float k = uSat * (1. + uVib * (1. - satNow)) * mix(1., uSkinSat, m);
  x = max(Y + (x - Y) * k, 0.);

  // 8. 分离色调：阴影/高光各一个 log 增益，亮度归一；皮肤内削弱
  float vv = srgbEncode1(dot(x, W));
  vec3 split = (uSplitLo * (1. - smoothstep(0.08, 0.5, vv)) + uSplitHi * smoothstep(0.4, 0.9, vv)) * (1. - uSplitSkin * m);
  vec3 gs = exp(split); x *= gs / dot(gs, W);

  // 9. 柔光：高光模糊以 screen 方式叠加（与画面同样经过白平衡和曝光）
  vec3 gl = upsample(uGlow, px, uGlowF).rgb * uWB * uExpo * uGlowAmt;
  x += gl * max(1. - x, 0.);

  // 10. 软裁剪 → 编码 → 黑白位 → 颗粒 → 肤色保护
  x = mix(x, softClip(x), uClip);
  vec3 e = srgbEncode(clamp(x, 0., 1.));
  e = uBlack + (uWhite - uBlack) * e;
  float l = dot(e, W);
  e += uGrain * grainAt(c) * (0.3 + 2.8 * l * (1. - l));
  e = skinGuard(e, m * uGuard, uUnify);
  o = vec4(clamp(e, 0., 1.), 1.);
}`;
