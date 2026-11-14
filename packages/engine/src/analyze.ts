// 一张照片的 CPU 分析：解析 → 祛瑕（检测 + 修补）→ 补光拟合 → 会话统计。纯函数，不碰 DOM，
// 可以在 Web Worker 里跑（apps/web 的 analyze.worker.ts），也可以在主线程分段跑（Worker 不可用时）。
//
// 两档：
//   预览档（长边约 1024）：从头做完全部分析，得到「核心结果」——缩小图上的解析、斑点（含连通域）、补光增益小图、统计。
//   精修档（长边按设备定，最大 2048）：复用预览档的核心结果，只做「掩膜放大 + 逐像素收边」与「在精修分辨率上修补」。
// 两档共用同一次解析、同一批斑点、同一张补光增益图、同一组统计，所以观感一致，只是清晰度不同；
// 精修档也因此便宜得多（不再检测、不再拟合补光）。
//
// 输出（Analysis）全是可转移的 ArrayBuffer：原片 RGBA8、祛瑕后 RGBA8（a = 皮肤掩膜），GPU 端直接上传成 8 位纹理。
import type { Spot } from './types';
import { rgbaToLinear, linearToSrgb, LUMA } from './color';
import { parseCore, parseExpand, type ParseCore } from './parse';
import { detectSpots, healSpots, rescaleSpots } from './blemish';
import { downsampleForRelight, gaussCpu, relightLogGain } from './relight';
import { downFactor, skinScales } from './evenSkin';
import { maskStats as computeMaskStats, type MaskStats } from './qc';

/** 预览档、精修档、导出档（原尺寸导出时临时算的一档，不缓存） */
export type Tier = 'preview' | 'full' | 'export';

/** 检测时 σ 不小于它的归一化卷积缩小 2 倍再算（产品路径的提速，见 blemish.ts maskedGauss） */
export const DETECT_DOWN_FROM = 2.2;
/** 产品路径的检测图瞳距（像素）：参考规则是 150；130 时样片上瑕疵与痣的判定与 150 逐个相同（120 开始漏判），计算量约少 30% */
export const DETECT_IOD = 130;
/** 完整补光在多大的缩小图上算（长边格数）。增益是低频量（平滑 σ = 0.14 瞳距），
 *  160 格（平滑 σ 约 4 格）与原来的 256 格画面上看不出差别，计算量约为 40%。 */
export const RELIGHT_LONG_EDGE = 160;

/** 会话统计（调色要用）：皮肤测光、白平衡估计、亮度分位数。 */
export interface AnalysisStats {
  wbGain: readonly [number, number, number];
  skinY: number;
  skinLog: number;
  lumP95: number;
  lumP995: number;
  /** 质检用：亮度中位数（线性）、接近纯白（≥ 0.92）与接近纯黑（≤ 0.004）的像素占比。不参与调色 */
  lumP50?: number;
  clipHi?: number;
  clipLo?: number;
}

/** 补光增益小图（log 增益，已羽化）。f：一格等于这一档的多少像素。 */
export interface RelightMap { gain: Float32Array; w: number; h: number; f: number; liftEv: number }

/** 每段耗时（毫秒）。没做的段为 0。 */
export interface AnalysisTimings {
  decode: number; lin: number; parse: number; detect: number; heal: number; relight: number; stats: number; encode: number; total: number;
}

/** 一档的分析结果。除 gpu 字段外都在 CPU 端产生，可跨线程传递（缓冲可转移）。 */
export interface Analysis {
  tier: Tier;
  width: number;
  height: number;
  /** 原片，RGBA8 sRGB，a = 255 */
  orig: Uint8ClampedArray;
  /** 祛瑕后，RGBA8 sRGB，a = 皮肤掩膜 × 255 */
  heal: Uint8ClampedArray;
  doSkin: boolean;
  /** 瞳距（这一档的像素） */
  iod: number;
  hasFace: boolean;
  faceFrac: number;
  blemishesRemoved: number;
  molesKept: number;
  spots: Spot[];
  relight: RelightMap | null;
  stats: AnalysisStats;
  /** 匀肤「保护结构」的阈值（log 亮度中频的 3 倍稳健标准差），预览档算一次，两档共用 */
  tau: number;
  timings: AnalysisTimings;
  /** 主脸外框（这一档的像素坐标），没有人脸为 null。会话建好后的试画取这一块 */
  faceBox?: { x: number; y: number; w: number; h: number } | null;
  /** 质检用（与分辨率无关，预览档上算）：皮肤掩膜统计、找到脸但没找到眼睛 */
  maskStats?: MaskStats | null;
  faceNoEyes?: boolean;
  /** 有补丁时：没贴补丁的真原片（「按住看原片」画它）；orig 是贴过补丁的 */
  trueOrig?: Uint8ClampedArray;
  /** GPU 端算过一次就记在这里（同一张照片两档共用，切回来不再算）：保护结构阈值、修图单的实测数字 */
  gpu?: { tau?: number; blotchReduction?: number; textureKept?: number };
}

/** 预览档算完后留在分析端（Worker 里）的核心结果，精修档复用它。 */
export interface AnalysisCore {
  width: number;
  height: number;
  parse: ParseCore;
  doSkin: boolean;
  iod: number;
  /** 斑点（带连通域，只在分析端有效） */
  spots: Spot[];
  relight: RelightMap | null;
  stats: AnalysisStats;
  tau: number;
  hasFace: boolean;
  faceFrac: number;
  /** 主脸外框（核心结果的坐标） */
  faceBox: { x: number; y: number; w: number; h: number } | null;
  /** 质检：皮肤掩膜的面积与贴边比例；找到像脸的肤色块但没找到眼睛 */
  maskStats: MaskStats | null;
  faceNoEyes: boolean;
}

/** 分段之间调用：Worker 里用来响应「取消」，主线程分段执行时用来让出。抛错即中止。 */
export type Checkpoint = (stage: 'parse' | 'blemish' | 'relight' | 'encode') => void | Promise<void>;

const now = () => performance.now();
const noop: Checkpoint = () => {};

function zeroTimings(): AnalysisTimings {
  return { decode: 0, lin: 0, parse: 0, detect: 0, heal: 0, relight: 0, stats: 0, encode: 0, total: 0 };
}

/** 第 k 小（0 起）。快速选择，会打乱 a 的前 n 项。结果与全排序后取第 k 项相同。 */
function select(a: Float32Array, n: number, k: number): number {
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
}

/** 分位数（与「排序后取 floor(q·(n−1)) 项」相同，不做全排序）。qs 须从小到大。 */
function quantiles(values: Float32Array, n: number, qs: number[]): number[] {
  if (n === 0) return qs.map(() => 0);
  return qs.map((q) => select(values, n, Math.min(n - 1, Math.floor(q * (n - 1)))));
}

/** 统计用的抽样像素数上限（中位数、分位数在几万个样本上已经很稳定；旧管线取 25 万） */
const STATS_SAMPLES = 60000;

/** 会话统计：皮肤测光、白平衡估计、亮度分位数（等间隔抽样）。 */
export function computeStats(lin: Float32Array, skin: Float32Array | null, width: number, height: number): AnalysisStats {
  const N = width * height;
  const step = Math.max(1, Math.floor(N / STATS_SAMPLES));
  const cap = Math.ceil(N / step) + 1;
  const skinLog = new Float32Array(cap), skinLr = new Float32Array(cap), skinLb = new Float32Array(cap);
  const grayLr = new Float32Array(cap), grayLb = new Float32Array(cap), lum = new Float32Array(cap);
  let ns = 0, ng = 0, nl = 0, nHi = 0, nLo = 0;
  for (let i = 0; i < N; i += step) {
    const r = lin[3 * i], g = lin[3 * i + 1], b = lin[3 * i + 2];
    const Y = LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
    lum[nl++] = Y;
    if (Y >= 0.92) nHi++; else if (Y <= 0.004) nLo++;
    const m = skin ? skin[i] : 0;
    const lr = Math.log((r + 1e-4) / (g + 1e-4)), lb = Math.log((b + 1e-4) / (g + 1e-4));
    if (m > 0.5) {
      if (Y > 0.01) { skinLog[ns] = Math.log(Y + 1e-6); skinLr[ns] = lr; skinLb[ns] = lb; ns++; }
    } else if (m < 0.05 && Y > 0.06 && Y < 0.9 && Math.hypot(lr, lb) < 0.25) {
      // 近中性的非皮肤像素（白墙、灰衣、天花板）：灰世界的稳健版本，只看本来就接近灰的东西
      grayLr[ng] = lr; grayLb[ng] = lb; ng++;
    }
  }
  const [lumP50, lumP95, lumP995] = quantiles(lum, nl, [0.5, 0.95, 0.995]);
  const [sLog] = quantiles(skinLog, ns, [0.5]);

  // 白平衡：灰色候选的中位色偏 → 拉回 0；皮肤中位色度 → 拉向自然肤色目标。
  // 灰色候选可靠时以它为主（皮肤本身颜色因人而异，只作小权重参考）；画面里没有灰色时才主要靠皮肤。限幅。
  const SKIN_LR = 0.6, SKIN_LB = -0.37;   // 中性光下明亮东亚肤色的 log(R/G)、log(B/G)（线性光）
  let cr = 0, cb = 0, wsum = 0;
  const grayFrac = ng / Math.max(1, nl);
  if (grayFrac > 0.02) {
    const w = Math.min(1, grayFrac * 10) * 0.85;
    cr += w * -quantiles(grayLr, ng, [0.5])[0]; cb += w * -quantiles(grayLb, ng, [0.5])[0]; wsum += w;
  }
  if (ns > 500) {
    const w = 0.15;
    cr += w * (SKIN_LR - quantiles(skinLr, ns, [0.5])[0]); cb += w * (SKIN_LB - quantiles(skinLb, ns, [0.5])[0]); wsum += w;
  }
  if (wsum > 0) { cr /= wsum; cb /= wsum; }
  cr = Math.max(-0.25, Math.min(0.25, cr)); cb = Math.max(-0.25, Math.min(0.25, cb));
  const gain = [Math.exp(cr), 1, Math.exp(cb)];
  const gy = LUMA[0] * gain[0] + LUMA[1] * gain[1] + LUMA[2] * gain[2];
  return {
    skinY: ns > 500 ? Math.exp(sLog) : 0,
    skinLog: ns > 500 ? sLog : 0,
    wbGain: [gain[0] / gy, gain[1] / gy, gain[2] / gy],
    lumP95, lumP995,
    lumP50, clipHi: nHi / Math.max(1, nl), clipLo: nLo / Math.max(1, nl),
  };
}

/**
 * 匀肤「保护结构」的阈值，在 CPU 上算（原来在 GPU 上算完要读回，会让主线程等 GPU）。与着色器 MID_SAMPLE 同一做法：
 * 在低频层的每个格子中心取「高频分界（σ_hi）的归一化模糊 − 低频层（σ_lo，缩小 f 倍后模糊再双线性放大）」，
 * 只取皮肤内（掩膜 > 0.5）的格子，阈值 = 3 × 1.4826 × MAD。lin 用祛瑕后的图（与 GPU 的输入一致）。
 * 样片上逐格取样、同样粗细的格子时与 GPU 读回的结果相差 0.04%；现在格子粗一倍、隔格取样，样片上相差约 3%
 * （tests/perf 里实测并记录；阈值的这点差别在画面上看不出来）。
 */
export function skinTau(lin: Float32Array, skin: Float32Array, w: number, h: number, iod: number): number {
  const { sHi, sLo } = skinScales(iod);
  // 低频层的格子比着色器再粗一倍（σ_lo 约 25 px，缩 8 倍后仍有 3 格），模糊的计算量少 3/4
  const f = Math.min(16, 2 * downFactor(sLo));
  const lw = Math.ceil(w / f), lh = Math.ceil(h / f);
  // 低频层：f×f 方块平均（乘掩膜），再在小图上模糊（镜像边界，与着色器一致）
  const num = new Float64Array(lw * lh), den = new Float64Array(lw * lh), cnt = new Float64Array(lw * lh);
  // 掩膜 > 0 处的 log 亮度 × 掩膜（掩膜为 0 处用不到，不取 log）
  const lm = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const m = skin[i];
    if (m > 0) lm[i] = Math.log(LUMA[0] * lin[3 * i] + LUMA[1] * lin[3 * i + 1] + LUMA[2] * lin[3 * i + 2] + 1e-6) * m;
  }
  for (let y = 0; y < h; y++) {
    const row = Math.floor(y / f) * lw;
    for (let x = 0; x < w; x++) {
      const i = y * w + x, j = row + Math.floor(x / f);
      num[j] += lm[i]; den[j] += skin[i];
      cnt[j]++;
    }
  }
  for (let j = 0; j < lw * lh; j++) { num[j] /= cnt[j]; den[j] /= cnt[j]; }
  const lo = gaussCpu(num, lw, lh, sLo / f), loW = gaussCpu(den, lw, lh, sLo / f);
  // 高频分界的模糊只在采样点上算
  const r = Math.floor(4 * sHi + 0.5);
  const k = new Float64Array(2 * r + 1);
  for (let i = -r; i <= r; i++) k[i + r] = Math.exp(-0.5 * i * i / (sHi * sHi));
  const mir = (v: number, n: number) => Math.min(n - 1, Math.max(0, v < 0 ? -v - 1 : v >= n ? 2 * n - v - 1 : v));
  // 隔一格取一个样本（着色器是每格都取）：稳健标准差在几千个样本上已经很稳，实测与逐格取的差 < 0.5%
  const vals = new Float32Array(lw * lh);
  let n = 0;
  for (let cy = 0; cy < lh; cy += 2) for (let cx = 0; cx < lw; cx += 2) {
    const qx = Math.min(cx * f + (f >> 1), w - 1), qy = Math.min(cy * f + (f >> 1), h - 1);
    if (!(skin[qy * w + qx] > 0.5)) continue;
    let hn = 0, hd = 0;
    for (let b = -r; b <= r; b++) {
      const row = mir(qy + b, h) * w, kb = k[b + r];
      let rn = 0, rd = 0;
      for (let a = -r; a <= r; a++) {
        const i = row + mir(qx + a, w), ka = k[a + r];
        rn += ka * lm[i]; rd += ka * skin[i];
      }
      hn += kb * rn; hd += kb * rd;
    }
    // 低频层在采样点的双线性插值（同 GLSL upsample）
    const px = (qx + 0.5) / f - 0.5, py = (qy + 0.5) / f - 0.5;
    const x0 = Math.floor(px), y0 = Math.floor(py), ax = px - x0, ay = py - y0;
    const cxa = Math.min(Math.max(x0, 0), lw - 1), cxb = Math.min(Math.max(x0 + 1, 0), lw - 1);
    const cya = Math.min(Math.max(y0, 0), lh - 1), cyb = Math.min(Math.max(y0 + 1, 0), lh - 1);
    const bil = (t: Float64Array) => (t[cya * lw + cxa] * (1 - ax) + t[cya * lw + cxb] * ax) * (1 - ay) + (t[cyb * lw + cxa] * (1 - ax) + t[cyb * lw + cxb] * ax) * ay;
    vals[n++] = hn / Math.max(hd, 1e-4) - bil(lo) / Math.max(bil(loW), 1e-4);
  }
  if (n < 16) return 0;
  const med = select(vals, n, n >> 1);
  const dev = new Float32Array(n);
  for (let i = 0; i < n; i++) dev[i] = Math.abs(vals[i] - med);
  return 3 * (1.4826 * select(dev, n, n >> 1) + 1e-8);
}

/** 线性光 → sRGB 8 位（只用于修补改过的少量像素，直接算） */
function encode8(v: number): number {
  return Math.round(255 * linearToSrgb(Math.min(1, v)));   // linearToSrgb 已把负数当 0
}

/**
 * 祛瑕后的 RGBA8：修补没碰过的像素原样取原片字节（保证与原片逐字节一致），改过的像素编码回 sRGB；a = 皮肤掩膜。
 */
export function packHeal(orig: Uint8ClampedArray, lin: Float32Array, healed: Float32Array, skin: Float32Array | null, n: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(orig.length);
  out.set(orig);
  const o8 = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  if (healed !== lin) {
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      if (healed[j] !== lin[j] || healed[j + 1] !== lin[j + 1] || healed[j + 2] !== lin[j + 2]) {
        o8[4 * i] = encode8(healed[j]); o8[4 * i + 1] = encode8(healed[j + 1]); o8[4 * i + 2] = encode8(healed[j + 2]);
      }
    }
  }
  if (skin) for (let i = 0, q = 3; i < n; i++, q += 4) o8[q] = (skin[i] * 255 + 0.5) | 0;
  else for (let q = 3; q < 4 * n; q += 4) o8[q] = 0;
  return out;
}

const plain = (spots: readonly Spot[]): Spot[] => spots.map((s) => ({ x: s.x, y: s.y, r: s.r, kind: s.kind }));

/** 透明图按不透明处理（原地） */
export function opaque(rgba: Uint8ClampedArray): void {
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
}

/**
 * 预览档：从头分析。rgba 会被原样放进结果（orig），调用方不要再改它。
 * @param decodeMs 解码与缩放的耗时（只为写进 timings）
 */
export async function analyzePreview(rgba: Uint8ClampedArray, width: number, height: number, cp: Checkpoint = noop, decodeMs = 0):
    Promise<{ core: AnalysisCore; analysis: Analysis }> {
  const T = zeroTimings();
  T.decode = decodeMs;
  const t0 = now();
  opaque(rgba);
  const lin = rgbaToLinear(rgba, width, height);
  let t = now(); T.lin = t - t0;

  await cp('parse');
  t = now();
  const pc = parseCore(rgba, width, height);
  const parsed = parseExpand(pc, rgba, width, height);
  const doSkin = parsed.confidence >= 0.3 && parsed.iod > 0 && pc.ok;
  const skin = doSkin ? parsed.skin : null;
  const iod = doSkin ? parsed.iod : 0;
  T.parse = now() - t;

  await cp('blemish');
  let spots: Spot[] = [];
  let healed = lin;
  if (doSkin) {
    t = now();
    // 检测图：瞳距约 DETECT_IOD px（不放大）。精修档复用这批斑点，所以两档的斑点完全相同
    spots = detectSpots(lin, width, height, skin!, iod, 4.0, true, { k: Math.max(1, iod / DETECT_IOD), downFrom: DETECT_DOWN_FROM });
    T.detect = now() - t;
    t = now();
    healed = healSpots(lin, width, height, skin!, spots, iod);
    T.heal = now() - t;
  }

  await cp('relight');
  t = now();
  let relight: RelightMap | null = null;
  if (doSkin && parsed.face && parsed.eyes) {
    const f = Math.max(1, Math.ceil(Math.max(width, height) / RELIGHT_LONG_EDGE));
    const ds = downsampleForRelight(lin, 3, skin!, width, height, f, 2);
    const fb = parsed.face, [ea, eb] = parsed.eyes;
    try {
      const r = relightLogGain(ds.L, ds.mask, ds.w, ds.h, {
        eyes: [{ x: ea.x / f, y: ea.y / f }, { x: eb.x / f, y: eb.y / f }],
        iod: iod / f,
        face: { x: fb.x / f, y: fb.y / f, w: fb.w / f, h: fb.h / f },
      });
      if (r.ok) relight = { gain: r.gain, w: ds.w, h: ds.h, f, liftEv: r.liftEv };
    } catch {
      relight = null;
    }
  }
  T.relight = now() - t;
  t = now();
  const stats = computeStats(lin, skin, width, height);
  const tau = doSkin ? skinTau(healed, skin!, width, height, iod) : 0;
  T.stats = now() - t;

  await cp('encode');
  t = now();
  const heal = packHeal(rgba, lin, healed, skin, width * height);
  T.encode = now() - t;
  T.total = now() - t0 + decodeMs;

  const hasFace = doSkin && parsed.face !== null;
  const faceFrac = hasFace ? Math.min(1, (parsed.face!.w * parsed.face!.h) / (width * height)) : 0;
  const core: AnalysisCore = {
    width, height, parse: pc, doSkin, iod, spots, relight, stats, tau, hasFace, faceFrac, faceBox: hasFace ? parsed.face : null,
    maskStats: skin ? computeMaskStats(skin, width, height) : null, faceNoEyes: pc.hint === 'no-eyes',
  };
  return { core, analysis: assemble(core, 'preview', width, height, rgba, heal, T) };
}

/**
 * 精修档：复用预览档的核心结果，在 W×H 上放大掩膜、修补。rgba 会被原样放进结果。
 */
export async function analyzeFull(core: AnalysisCore, rgba: Uint8ClampedArray, width: number, height: number, cp: Checkpoint = noop, decodeMs = 0,
    tier: Tier = 'full'): Promise<Analysis> {
  const T = zeroTimings();
  T.decode = decodeMs;
  const t0 = now();
  opaque(rgba);
  const lin = rgbaToLinear(rgba, width, height);
  let t = now(); T.lin = t - t0;

  await cp('parse');
  t = now();
  const parsed = core.doSkin ? parseExpand(core.parse, rgba, width, height) : null;
  const skin = parsed ? parsed.skin : null;
  T.parse = now() - t;

  await cp('blemish');
  let healed = lin;
  if (parsed && core.spots.length) {
    t = now();
    const spots = rescaleSpots(core.spots, core.width, core.height, width, height);
    healed = healSpots(lin, width, height, skin!, spots, parsed.iod);
    T.heal = now() - t;
  }

  await cp('encode');
  t = now();
  const heal = packHeal(rgba, lin, healed, skin, width * height);
  T.encode = now() - t;
  T.total = now() - t0 + decodeMs;
  return assemble(core, tier, width, height, rgba, heal, T);
}

function assemble(core: AnalysisCore, tier: Tier, width: number, height: number, orig: Uint8ClampedArray, heal: Uint8ClampedArray, timings: AnalysisTimings): Analysis {
  const s = width / core.width;
  const spots = core.spots.map((p) => ({ x: (p.x + 0.5) * s - 0.5, y: (p.y + 0.5) * (height / core.height) - 0.5, r: p.r * s, kind: p.kind }));
  return {
    tier, width, height, orig, heal,
    doSkin: core.doSkin,
    iod: core.iod * s,
    hasFace: core.hasFace,
    faceFrac: core.faceFrac,
    maskStats: core.maskStats,
    faceNoEyes: core.faceNoEyes,
    faceBox: core.faceBox ? { x: core.faceBox.x * s, y: core.faceBox.y * (height / core.height), w: core.faceBox.w * s, h: core.faceBox.h * (height / core.height) } : null,
    blemishesRemoved: core.spots.filter((p) => p.kind === 'blemish').length,
    molesKept: core.spots.filter((p) => p.kind === 'mole').length,
    spots: tier === 'preview' ? plain(core.spots) : spots,
        // 增益图拷一份：结果的缓冲会被转移走，核心结果还要留给下一档用
    relight: core.relight ? { ...core.relight, gain: core.relight.gain.slice(), f: core.relight.f * s } : null,
    stats: core.stats,
    tau: core.tau,
    timings,
  };
}

/** 一档分析结果大约占多少字节（缓存记账用） */
export function analysisBytes(a: Analysis): number {
  return a.orig.byteLength + a.heal.byteLength + (a.relight ? a.relight.gain.byteLength : 0) + a.spots.length * 64 + 1024;
}

/** Analysis 里可以转移（不拷贝）的缓冲 */
export function analysisTransfer(a: Analysis): ArrayBuffer[] {
  const out = [a.orig.buffer as ArrayBuffer, a.heal.buffer as ArrayBuffer];
  if (a.relight) out.push(a.relight.gain.buffer as ArrayBuffer);
  return out;
}
