// 修图管线的 GPU 一半：拿 CPU 分析结果（analyze.ts，通常在 Worker 里算好）上传成纹理，做匀肤与几张小图
// （柔光、清晰度参照、平滑掩膜、补光增益），之后每次 render 只跑一遍合成着色器。
//
// 画布：整个页面共用一个 WebGL2 上下文（device.ts）。render 先画到共用画布上，再用 drawImage 拷到 target
// （浏览器里是 GPU 到 GPU 的拷贝）。界面可以有多个 target（看片台、分屏对比、风格小样）共用一个会话。
//
// 预览档 → 精修档：同一个会话对象 upgrade(精修档分析) 换一套纹理（先建新的、再删旧的），尺寸变大，
// 观感不变（两档共用解析、斑点、补光、统计和保护结构阈值）。
//
// createSession（旧接口）保留：在主线程上同步做完 CPU 分析（可注入解析器与祛瑕模块），供管线测试与旧调用方使用。
import { downFactor, type LowBand } from './evenSkin';
import { rgbaToLinear, srgbLut } from './color';
import { evaluateQc, skinShift, type QcResult, type SkinShift } from './qc';
import { gradeUniforms, type GradeStats } from './grade';
import { downsampleForRelight, relightLogGain } from './relight';
import { computeStats, opaque, packHeal, RELIGHT_LONG_EDGE, type Analysis, type AnalysisStats, type RelightMap, type Tier } from './analyze';
import { ensureCanvas, getDevice, shrinkCanvas, type GpuDevice } from './device';
import type { Tex, WaitOptions } from './gpu';
import { EngineAborted, EngineError, GpuError, GpuLostError } from './errors';
import { WORK_LONG_EDGE, type ParseResult, type Parser, type RenderParams, type Report, type Session, type Spot } from './types';

/** 祛瑕模块的接口（由 blemish.ts 提供，依赖注入）。lin 为线性光 RGB 3 通道，长度 width*height*3。 */
export interface BlemishModule {
  detectSpots(lin: Float32Array, width: number, height: number, skin: Float32Array, iod: number): Spot[];
  /** 返回修好的线性光 RGB（3 通道；若返回 4 通道 RGBA 也能识别） */
  healSpots(lin: Float32Array, width: number, height: number, skin: Float32Array, spots: Spot[], iod: number): Float32Array;
}

export interface SessionDeps {
  /** 人脸/皮肤解析器。不提供时视为没找到人，只做调色。 */
  parser?: Parser;
  /** 祛瑕。不提供时跳过祛瑕。 */
  blemish?: BlemishModule;
}

/** 创建会话各步骤的耗时（毫秒），调试与验收用。gpu 为上传与准备纹理（含首次编译着色器）。 */
export interface SessionTimings { decode: number; parse: number; blemish: number; relight: number; gpu: number; total: number }

const now = () => performance.now();

/** 一个会话在 GPU 上的全部输入 */
interface GpuSet {
  width: number;
  height: number;
  tier: Tier;
  inputs: Record<string, Tex>;
  fixed: Record<string, number | [number, number]>;
  even: Tex | null;
  orig: Tex;
  /** 原片的 RGBA8 字节（画「原片」时用，懒建画布） */
  origBytes: Uint8ClampedArray;
  textures: Tex[];
}

function emptyTex(d: GpuDevice): Tex {
  return d.gpu.tex(1, 1, d.gpu.formats.one, new Float32Array(1));
}

/**
 * 上传一档分析结果并准备好合成要用的全部纹理。这里不做任何同步读回（会让主线程干等 GPU）：
 * GL 报错与试画验证在 verifyAsync 里做（出片后、等 GPU 做完再读，见 PipelineSession.verify）。
 */
function buildGpuSet(d: GpuDevice, a: Analysis): GpuSet {
  if (d.dead) throw new GpuLostError();
  return buildGpuSetRaw(d, a);
}

function buildGpuSetRaw(d: GpuDevice, a: Analysis): GpuSet {
  const { gpu } = d;
  const { width, height } = a;
  const maxEdge = d.profile.maxEdge;
  if (Math.max(width, height) > maxEdge) throw new GpuError('gpu-too-big', `图片超过显卡支持的最大纹理 ${maxEdge}`);
  const one: Tex['fmt'] = gpu.formats.one;
  const made: Tex[] = [];
  const keep = <T extends Tex>(t: T): T => { made.push(t); return t; };
  try {
    return fillSet(d, a, keep, made, one);
  } catch (e) {
    gpu.free(...made);
    throw e;
  }
}

function fillSet(d: GpuDevice, a: Analysis, keep: <T extends Tex>(t: T) => T, made: Tex[], one: Tex['fmt']): GpuSet {
  const { gpu, bands } = d;
  const { width, height } = a;
  const orig = keep(gpu.tex(width, height, 'rgba8', a.orig));
  const heal = keep(gpu.tex(width, height, 'rgba8', a.heal));
  const longEdge = Math.max(width, height);
  const g = (a.gpu ??= {});

  let even: Tex | null = null;
  let low: LowBand;
  if (a.doSkin) {
    // 保护结构的阈值：分析端（CPU）已经算好，不在 GPU 上读回（读回会让主线程等 GPU 把前面的活干完）
    const r = bands.run(heal, a.iod, 0.6, 0.5, true, Number.isFinite(a.tau) ? a.tau : g.tau);
    g.tau = r.tau;
    even = keep(r.even);
    low = { tex: keep(r.low.tex), f: r.low.f };
  } else {
    low = { tex: keep(emptyTex(d)), f: longEdge };
  }
  const src = even ?? heal;
  const st = a.stats;
  // 柔光：只取高光（阈值由亮度分位数定，暗片也有自己的「高光」），缩小后模糊
  const gf = d.profile.glowDown;
  const t0g = Math.min(0.8, Math.max(0.3, st.lumP95 * 0.85));
  const t1g = Math.min(1.2, Math.max(t0g + 0.15, st.lumP995 * 1.05));
  const glowSmall = bands.down(src, gf, 2, [t0g, t1g]);
  const glow = keep(bands.blur(glowSmall, (0.018 * longEdge) / gf, false));
  gpu.free(glowSmall);
  // 清晰度的参照：全图 log 亮度的中等尺度模糊（单通道）
  const baseF = downFactor(Math.max(8, 0.008 * longEdge));
  const baseSmall = bands.down(src, baseF, 3, [0, 1], one);
  const base = keep(bands.blur(baseSmall, Math.max(2, 0.008 * longEdge) / baseF, false));
  gpu.free(baseSmall);
  // 平滑掩膜：σ = 0.025 瞳距，至少缩小 2 倍后模糊（单通道）
  let maskSoft: Tex, maskF = 1;
  if (a.doSkin) {
    const sigma = Math.max(2, 0.025 * a.iod);
    maskF = Math.max(2, downFactor(sigma));
    const ms = bands.down(src, maskF, 4, [0, 1], one);
    maskSoft = keep(bands.blur(ms, sigma / maskF, false));
    gpu.free(ms);
  } else {
    maskSoft = keep(emptyTex(d));
    maskF = longEdge;
  }
  // 补光增益小图（单通道）
  let relightTex: Tex, relightF = longEdge;
  if (a.relight) {
    relightTex = keep(gpu.tex(a.relight.w, a.relight.h, one, a.relight.gain));
    relightF = a.relight.f;
  } else relightTex = keep(emptyTex(d));

  return {
    width, height, tier: a.tier, even, orig, origBytes: a.trueOrig ?? a.orig, textures: made,
    inputs: { uOrig: orig, uHeal: heal, uEven: src, uLow: low.tex, uGlow: glow, uBase: base, uMaskSoft: maskSoft, uRelight: relightTex },
    fixed: { uLowF: low.f, uGlowF: gf, uBaseF: baseF, uMaskF: maskF, uRelightF: relightF, uSize: [width, height], uEvenSrgb: even ? 0 : 1 },
  };
}

/** 合成着色器的全部 uniform：整图（或一块）输出 ow×oh 时 */
function gradeInputs(s: GpuSet, params: RenderParams, stats: GradeStats, ow: number, oh: number, origin: [number, number] = [0, 0], tileH = oh) {
  return { ...s.fixed, ...gradeUniforms(params, stats), uOutSize: [ow, oh], uOutScale: [s.width / ow, s.height / oh], uOrigin: origin, uTileH: tileH };
}

/**
 * 会话建好后的试画：在人脸（没有就是画面中心）取一小块，strength=0 时必须和原片逐字节差 ≤ 1（合成的恒等性），
 * strength=0.7 时不能是一片黑或和原片差得离谱（采样不到浮点纹理时 even 读成 0，会把皮肤压成黑色）。
 * 两块都很小（8×8）。先提交、用栅栏等 GPU 做完再读回，主线程不干等。也查积压的 GL 错误。
 * 等待有总超时与兜底、可取消（wait，见 gpu.ts 的 WaitOptions）。
 */
async function verifySet(d: GpuDevice, s: GpuSet, a: Analysis, wait?: WaitOptions): Promise<void> {
  const W = s.width, H = s.height;
  const n = Math.min(8, W, H);
  const f = a.faceBox;
  const cx = f ? f.x + f.w / 2 : W / 2, cy = f ? f.y + f.h / 2 : H / 2;
  const x = Math.max(0, Math.min(W - n, Math.round(cx - n / 2))), y = Math.max(0, Math.min(H - n, Math.round(cy - n / 2)));
  const stats = gradeStatsOf(a.stats, Math.max(W, H), a.relight);
  const base: RenderParams = { look: 'genshoku', strength: 0, even: 1, blemish: 1, light: 1, glow: 1 };
  const { gpu } = d;
  const t0 = gpu.tex(n, n, 'rgba8'), t1 = gpu.tex(n, n, 'rgba8');
  try {
    gpu.run(d.grade(), t0, s.inputs, gradeInputs(s, base, stats, W, H, [x, y], n));
    gpu.run(d.grade(), t1, s.inputs, gradeInputs(s, { ...base, strength: 0.7 }, stats, W, H, [x, y], n));
    await gpu.settle({ step: '试画', size: `${W}×${H}（${a.tier}）`, ...wait });
    if (d.dead) throw new GpuLostError();
    gpu.throwIfError('上传与准备纹理、试画');
    const id = gpu.readBytes(t0), on = gpu.readBytes(t1);
    let maxId = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) {
      // 帧缓冲第 j 行是这一块的第 n-1-j 行；GPU 上的 uOrig 有补丁时是贴过补丁的
      const o = a.orig[((y + n - 1 - j) * W + x + i) * 4 + c];
      maxId = Math.max(maxId, Math.abs(id[(j * n + i) * 4 + c] - o));
    }
    if (maxId > 2) throw new GpuError('gpu-verify', `试画：强度 0 时与原片差 ${maxId}/255（应 ≤ 1）`);
    let diff = 0, lum = 0, lumO = 0;
    for (let i = 0; i < n * n; i++) for (let c = 0; c < 3; c++) {
      diff += Math.abs(on[i * 4 + c] - id[i * 4 + c]); lum += on[i * 4 + c]; lumO += id[i * 4 + c];
    }
    diff /= n * n * 3;
    if (!(diff < 70) || (lumO > 30 * n * n * 3 && lum < 0.25 * lumO)) throw new GpuError('gpu-verify', `试画：成片与原片差 ${diff.toFixed(1)}/255，亮度 ${Math.round(lum / (n * n * 3))}（原片 ${Math.round(lumO / (n * n * 3))}），浮点纹理可能没采样到`);
    gpu.throwIfError('试画读回');
  } finally {
    gpu.free(t0, t1);
  }
}

function gradeStatsOf(st: AnalysisStats, longEdge: number, relight: RelightMap | null): GradeStats {
  return { wbGain: st.wbGain, skinY: st.skinY, skinLog: st.skinLog, longEdge, relight: !!relight };
}

/** 会话：在 Session 接口之外多几样调试与升级用的东西。 */
export interface PipelineSessionApi extends Session {
  readonly timings: SessionTimings;
  readonly stats: GradeStats;
  /** 当前是哪一档（导出档的分析结果不建会话，见 renderAnalysisPixels） */
  readonly tier: 'preview' | 'full';
  /** 每换一次档（尺寸变了）加 1，界面据此重画 */
  readonly rev: number;
  /** 这个会话持有的纹理总字节数（估算） */
  readonly gpuBytes: number;
  /** 换成另一档的分析结果（同一张照片）。先建新纹理再删旧的。返回 GPU 准备耗时（毫秒）。 */
  upgrade(a: Analysis): number;
  /** 修图单的实测（色块下降、纹理保留）。同一张照片只算一次（结果记在分析结果上）。返回耗时（毫秒）。同步读回。 */
  measure(): number;
  /** 同 measure，但读回不阻塞主线程。返回主线程上提交命令的耗时与总耗时（毫秒）。 */
  measureAsync(wait?: WaitOptions): Promise<{ mainMs: number; totalMs: number }>;
  /** 是否已有实测数字 */
  readonly measured: boolean;
  /** 设备（上下文）已作废，纹理都不在了 */
  readonly lost: boolean;
  /** 当前这一档的分析结果（只读：补丁、缩略图等要用原片像素和人脸框；不要改它） */
  readonly source: Analysis;
  /**
   * 按这组参数重算质检里与参数有关的几条（肤色色相 / 饱和度 / 亮度变化）：画一张长边 QC_EDGE 的小图量皮肤。
   * 结果之后也出现在 report.qc 里。同步，几毫秒（软件渲染上几十毫秒），界面在参数停下来以后调用。
   */
  updateQc(params: RenderParams): QcResult;
  /**
   * 验证这一套纹理在这块显卡上真的能用（GL 报错、两小块试画），不阻塞主线程。出片后调用。
   * 失败抛 GpuError（调用方降一级显卡方案重建会话）。同一套纹理只验一次。
   */
  verify(wait?: WaitOptions): Promise<void>;
  /** 整图合成成 RGBA 像素（分块，不经过共用画布）。wait：等 GPU 的超时与取消 */
  renderPixels(params: RenderParams, onProgress?: (f: number) => void, wait?: WaitOptions): Promise<{ data: Uint8ClampedArray; width: number; height: number }>;
}

class PipelineSession implements PipelineSessionApi {
  private set: GpuSet | null;
  private analysis: Analysis;
  private srcCanvas: HTMLCanvasElement | null = null;
  private revN = 0;
  timings: SessionTimings;

  constructor(private readonly dev: GpuDevice, a: Analysis, set: GpuSet, timings: SessionTimings) {
    this.analysis = a;
    this.set = set;
    this.timings = timings;
    live.add(this);
  }

  get width() { return this.set?.width ?? this.analysis.width; }
  get height() { return this.set?.height ?? this.analysis.height; }
  get tier(): 'preview' | 'full' { return this.analysis.tier === 'preview' ? 'preview' : 'full'; }
  get rev() { return this.revN; }
  get spots(): readonly Spot[] { return this.analysis.spots; }
  get stats(): GradeStats { return gradeStatsOf(this.analysis.stats, Math.max(this.width, this.height), this.analysis.relight); }
  get measured() { return !this.analysis.doSkin || this.analysis.gpu?.blotchReduction !== undefined; }
  get gpuBytes() {
    let n = 0;
    for (const t of this.set?.textures ?? []) n += t.w * t.h * ({ rgba8: 4, rgba16f: 8, rgba32f: 16, r16f: 2, r32f: 4 } as const)[t.fmt];
    return n;
  }

  private qcSkin: SkinShift | undefined;

  updateQc(params: RenderParams): QcResult {
    const s = this.set;
    if (!s) return this.report.qc!;
    const a = this.analysis;
    const c = document.createElement('canvas');
    this.render(c, params, false, QC_EDGE);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      const ow = c.width, oh = c.height;
      const after = ctx.getImageData(0, 0, ow, oh).data;
      // 与合成着色器同样的取样：小图第 (i, j) 个像素取原图 floor((i+0.5)·W/ow, (j+0.5)·H/oh) 那个像素
      const before = new Uint8ClampedArray(ow * oh * 4), mask = new Float32Array(ow * oh);
      for (let j = 0; j < oh; j++) for (let i = 0; i < ow; i++) {
        const q = Math.min(s.height - 1, Math.floor(((j + 0.5) * s.height) / oh)) * s.width + Math.min(s.width - 1, Math.floor(((i + 0.5) * s.width) / ow));
        const o = (j * ow + i) * 4;
        before[o] = a.orig[q * 4]; before[o + 1] = a.orig[q * 4 + 1]; before[o + 2] = a.orig[q * 4 + 2];
        mask[j * ow + i] = a.heal[q * 4 + 3] / 255;
      }
      this.qcSkin = skinShift(before, after, mask, ow * oh, srgbLut());
    }
    c.width = c.height = 0;
    return this.report.qc!;
  }

  get report(): Report {
    const a = this.analysis, g = a.gpu ?? {};
    const r: Report = {
      hasFace: a.hasFace,
      blemishesRemoved: a.blemishesRemoved,
      molesKept: a.molesKept,
      blotchReduction: a.doSkin ? g.blotchReduction ?? 0 : 0,
      textureKept: a.doSkin ? g.textureKept ?? 1 : 1,
      lightMode: !a.doSkin ? 'none' : a.relight ? 'sh' : 'simple',
      faceFrac: a.faceFrac,
      faces: a.hasFace ? 1 : 0,
    };
    if (a.relight) r.lightLift = a.relight.liftEv;
    const st = a.stats;
    r.qc = evaluateQc({
      hasFace: a.hasFace, faceNoEyes: !!a.faceNoEyes, iod: a.hasFace ? a.iod : 0,
      textureKept: a.doSkin ? g.textureKept : undefined, blemishesRemoved: a.blemishesRemoved, lightMode: r.lightMode,
      mask: a.maskStats ?? undefined,
      exposure: st.lumP50 !== undefined ? { clipHi: st.clipHi ?? 0, clipLo: st.clipLo ?? 0, median: st.lumP50 } : undefined,
      skin: this.qcSkin,
    });
    return r;
  }

  /** 设备（上下文）已作废：纹理都不在了，只能重建会话 */
  get lost(): boolean { return this.dev.dead; }
  get source(): Analysis { return this.analysis; }

  private verified: GpuSet | null = null;
  async verify(wait?: WaitOptions): Promise<void> {
    const s = this.set;
    if (!s || this.verified === s) return;
    await verifySet(this.dev, s, this.analysis, wait);
    this.verified = s;
  }

  upgrade(a: Analysis): number {
    if (!this.set) throw new Error('会话已释放');
    if (this.dev.dead) throw new GpuLostError();
    const t = now();
    // 同一张照片两档共用 GPU 端算过的东西（保护结构阈值、实测数字）
    a.gpu = { ...this.analysis.gpu, ...a.gpu };
    const next = buildGpuSet(this.dev, a);
    this.dev.gpu.free(...this.set.textures);
    this.set = next;
    this.analysis = a;
    if (this.srcCanvas) { this.srcCanvas.width = this.srcCanvas.height = 0; this.srcCanvas = null; }
    this.revN++;
    return now() - t;
  }

  measure(): number {
    if (this.dev.dead) throw new GpuLostError();
    const a = this.analysis, s = this.set;
    if (!s || this.measured || !s.even) return 0;
    const t = now();
    const m = this.dev.bands.measure(s.orig, s.even, a.iod);
    a.gpu = { ...a.gpu, ...m };
    return now() - t;
  }

  async measureAsync(wait?: WaitOptions): Promise<{ mainMs: number; totalMs: number }> {
    if (this.dev.dead) throw new GpuLostError();
    const a = this.analysis, s = this.set;
    if (!s || this.measured || !s.even) return { mainMs: 0, totalMs: 0 };
    const t = now();
    const p = this.dev.bands.measureAsync(s.orig, s.even, a.iod, wait);
    const mainMs = now() - t;
    const m = await p;
    a.gpu = { ...a.gpu, ...m };
    return { mainMs, totalMs: now() - t };
  }

  /** 原片画布（懒建：第一次要画原片时把字节放进 2D 画布） */
  private sourceCanvas(): HTMLCanvasElement {
    if (this.srcCanvas) return this.srcCanvas;
    const s = this.set!;
    const c = document.createElement('canvas');
    c.width = s.width; c.height = s.height;
    c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(s.origBytes.buffer as ArrayBuffer, s.origBytes.byteOffset, s.width * s.height * 4), s.width, s.height), 0, 0);
    this.srcCanvas = c;
    return c;
  }

  /** 只跑一遍合成，画到共用画布左下角 ow×oh 的区域。 */
  private draw(params: RenderParams, ow: number, oh: number): void {
    const s = this.set;
    if (!s) throw new Error('会话已释放');
    const d = this.dev;
    if (d.dead) throw new GpuLostError();
    ensureCanvas(d, ow, oh);
    d.gpu.run(d.grade(), null, s.inputs, gradeInputs(s, params, this.stats, ow, oh), [ow, oh]);
  }

  render(target: HTMLCanvasElement, params: RenderParams, original = false, maxEdge?: number): void {
    const W = this.width, H = this.height;
    let ow = W, oh = H;
    if (maxEdge && maxEdge < Math.max(W, H)) {
      const k = maxEdge / Math.max(W, H);
      ow = Math.max(1, Math.round(W * k)); oh = Math.max(1, Math.round(H * k));
    }
    if (target.width !== ow) target.width = ow;
    if (target.height !== oh) target.height = oh;
    const ctx = target.getContext('2d');
    // 取不到 2D 画布多半是浏览器的画布总内存超限（Safari 有这个上限），不是显卡问题
    if (!ctx) throw new EngineError('memory', 'canvas-2d', '画布内存不够（取不到 2D 画布）');
    if (original) {
      if (ow === W && oh === H) ctx.drawImage(this.sourceCanvas(), 0, 0);
      else { ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(this.sourceCanvas(), 0, 0, ow, oh); }
      return;
    }
    this.draw(params, ow, oh);
    // 从绘图缓冲的左下角取（画布元素尺寸可能大于绘图缓冲时，以绘图缓冲为准）
    const c = this.dev.canvas;
    ctx.drawImage(c, 0, this.dev.gpu.gl.drawingBufferHeight - oh, ow, oh, 0, 0, ow, oh);
  }

  async exportBlob(params: RenderParams, type: 'image/jpeg' | 'image/png', quality = 0.95, maxLongEdge?: number): Promise<Blob> {
    let out = document.createElement('canvas');
    this.render(out, params);
    const long = Math.max(this.width, this.height);
    if (maxLongEdge && maxLongEdge < long) {
      const s = maxLongEdge / long;
      const small = document.createElement('canvas');
      small.width = Math.max(1, Math.round(this.width * s));
      small.height = Math.max(1, Math.round(this.height * s));
      const c = small.getContext('2d')!;
      c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'high';
      c.drawImage(out, 0, 0, small.width, small.height);
      out = small;
    }
    return new Promise((resolve, reject) => out.toBlob((b) => (b ? resolve(b) : reject(new Error('导出失败'))), type, quality));
  }

  /** 整图合成成 RGBA 像素（分块画到 RGBA8 纹理再读回，不经过共用画布），行 0 = 图像顶部 */
  async renderPixels(params: RenderParams, onProgress?: (f: number) => void, wait?: WaitOptions): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
    if (!this.set) throw new Error('会话已释放');
    return renderSetPixels(this.dev, this.set, params, this.stats, onProgress, wait);
  }

  dispose(): void {
    if (!this.set) return;
    if (!this.dev.dead) this.dev.gpu.free(...this.set.textures);
    this.set = null;
    if (this.srcCanvas) { this.srcCanvas.width = this.srcCanvas.height = 0; this.srcCanvas = null; }
    live.delete(this);
    if (!live.size) shrinkCanvas();
  }
}

const live = new Set<PipelineSession>();

/** 质检小图的长边 */
export const QC_EDGE = 192;

/** 分块合成的块边长 */
export const EXPORT_TILE = 1024;

async function renderSetPixels(d: GpuDevice, s: GpuSet, params: RenderParams, stats: GradeStats, onProgress?: (f: number) => void, wait?: WaitOptions) {
  const W = s.width, H = s.height;
  const data = new Uint8ClampedArray(W * H * 4);
  const tiles: [number, number][] = [];
  for (let y = 0; y < H; y += EXPORT_TILE) for (let x = 0; x < W; x += EXPORT_TILE) tiles.push([x, y]);
  for (let i = 0; i < tiles.length; i++) {
    if (d.dead) throw new GpuLostError();
    const [x, y] = tiles[i]!;
    const w = Math.min(EXPORT_TILE, W - x), h = Math.min(EXPORT_TILE, H - y);
    // 先提交、用栅栏等 GPU 做完再读：readPixels 不再让主线程干等（软件渲染上一块要几百毫秒）
    const t = d.gpu.tex(w, h, 'rgba8');
    try {
      d.gpu.run(d.grade(), t, s.inputs, gradeInputs(s, params, stats, W, H, [x, y], h));
      await d.gpu.settle({ step: `分块合成 ${i + 1}/${tiles.length}`, size: `块 ${w}×${h}，整图 ${W}×${H}`, ...wait });
      if (d.dead) throw new GpuLostError();
      const buf = d.gpu.readBytes(t);
      for (let j = 0; j < h; j++) data.set(buf.subarray((h - 1 - j) * w * 4, (h - j) * w * 4), ((y + j) * W + x) * 4);
    } finally {
      d.gpu.free(t);
    }
    onProgress?.((i + 1) / tiles.length);
    // 每块之间让出主线程：界面能更新进度、不卡死
    if (i < tiles.length - 1) await new Promise<void>((r) => setTimeout(r, 0));
    if (wait?.signal?.aborted || wait?.cancelled?.()) throw new EngineAborted();
  }
  d.gpu.throwIfError('分块合成');
  return { data, width: W, height: H };
}

/**
 * 原尺寸导出：拿一档（通常是导出分辨率的）分析结果临时建一套纹理（匀肤等在这个分辨率上重做），分块合成成像素后立即释放。
 * 与会话共用设备与着色器，不登记为存活会话。显存不够时抛 GpuError（调用方降尺寸重试）。
 * wait：等 GPU 的超时与取消（取消时抛 EngineAborted，临时纹理照常释放）。
 */
export async function renderAnalysisPixels(a: Analysis, params: RenderParams, onProgress?: (stage: 'gpu' | 'tiles', f: number) => void, wait?: WaitOptions):
    Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  const d = getDevice();
  onProgress?.('gpu', 0);
  const set = buildGpuSet(d, a);
  try {
    await verifySet(d, set, a, { step: '导出试画', ...wait });
    onProgress?.('gpu', 1);
    await new Promise<void>((r) => setTimeout(r, 0));
    const stats = gradeStatsOf(a.stats, Math.max(a.width, a.height), a.relight);
    return await renderSetPixels(d, set, params, stats, (f) => onProgress?.('tiles', f), wait);
  } finally {
    if (!d.dead) d.gpu.free(...set.textures);
  }
}

/**
 * 由分析结果创建会话（GPU 部分）。分析结果的缓冲直接上传，不拷贝；之后会话只读它们（画原片时）。
 * @returns 会话；timings.gpu 为上传与准备纹理的耗时
 */
export function createSessionFromAnalysis(a: Analysis): PipelineSessionApi {
  return makeSession(a);
}

function makeSession(a: Analysis): PipelineSession {
  const d = getDevice();
  const t = now();
  const set = buildGpuSet(d, a);
  const at = a.timings;
  const gpuMs = now() - t;
  return new PipelineSession(d, a, set, {
    decode: at.decode, parse: at.parse, blemish: at.detect + at.heal, relight: at.relight, gpu: gpuMs, total: at.total + gpuMs,
  });
}

function sourceSize(src: ImageBitmap | HTMLImageElement | HTMLCanvasElement): [number, number] {
  if (typeof HTMLImageElement !== 'undefined' && src instanceof HTMLImageElement) return [src.naturalWidth, src.naturalHeight];
  return [src.width, src.height];
}

/**
 * 创建修图会话（旧接口：主线程同步做完 CPU 分析，结果与预览/精修两档无关，固定长边 ≤ WORK_LONG_EDGE）。
 * @param source 原图（任意尺寸，内部缩到长边 ≤ WORK_LONG_EDGE）
 * @param deps 解析器与祛瑕模块（依赖注入；缺省时只调色 / 不祛瑕）
 */
export async function createSession(
  source: ImageBitmap | HTMLImageElement | HTMLCanvasElement,
  deps: SessionDeps = {},
): Promise<PipelineSessionApi> {
  const t0 = now();
  // 1. 缩到工作分辨率，取像素，转线性
  const [sw, sh] = sourceSize(source);
  if (!sw || !sh) throw new Error('图片尺寸无效');
  const scale = Math.min(1, WORK_LONG_EDGE / Math.max(sw, sh));
  const width = Math.max(1, Math.round(sw * scale)), height = Math.max(1, Math.round(sh * scale));
  const c = document.createElement('canvas');
  c.width = width; c.height = height;
  const c2d = c.getContext('2d', { willReadFrequently: true })!;
  c2d.imageSmoothingEnabled = true; c2d.imageSmoothingQuality = 'high';
  c2d.drawImage(source, 0, 0, width, height);
  const rgba = c2d.getImageData(0, 0, width, height).data;
  c.width = c.height = 0;
  opaque(rgba);
  const lin = rgbaToLinear(rgba, width, height);
  const t1 = now();

  // 2. 解析
  let parsed: ParseResult | null = null;
  if (deps.parser) {
    const p = await deps.parser.parse(rgba, width, height);
    if (p.width === width && p.height === height && p.skin.length === width * height) parsed = p;
  }
  const doSkin = !!parsed && parsed.confidence >= 0.3 && parsed.iod > 0;
  const skin = doSkin ? parsed!.skin : null;
  const iod = doSkin ? parsed!.iod : 0;
  const t2 = now();

  // 3. 祛瑕（若注入）
  let spots: Spot[] = [];
  let healed: Float32Array = lin;
  if (doSkin && deps.blemish) {
    spots = deps.blemish.detectSpots(lin, width, height, skin!, iod);
    healed = deps.blemish.healSpots(lin, width, height, skin!, spots, iod);
    if (healed.length === width * height * 4) {
      const h3 = new Float32Array(width * height * 3);
      for (let i = 0, n = width * height; i < n; i++) { h3[3 * i] = healed[4 * i]; h3[3 * i + 1] = healed[4 * i + 1]; h3[3 * i + 2] = healed[4 * i + 2]; }
      healed = h3;
    }
  }
  const t3 = now();

  // 4. 完整补光（需要人脸框和双眼定位；拟合不可信时回退简化补光）与统计
  let relight: RelightMap | null = null;
  if (doSkin && parsed!.face && parsed!.eyes) {
    const f = Math.max(1, Math.ceil(Math.max(width, height) / RELIGHT_LONG_EDGE));
    const ds = downsampleForRelight(lin, 3, skin!, width, height, f);
    const fb = parsed!.face, [ea, eb] = parsed!.eyes;
    try {
      const r = relightLogGain(ds.L, ds.mask, ds.w, ds.h, {
        eyes: [{ x: ea.x / f, y: ea.y / f }, { x: eb.x / f, y: eb.y / f }],
        iod: iod / f,
        face: { x: fb.x / f, y: fb.y / f, w: fb.w / f, h: fb.h / f },
      });
      if (r.ok) relight = { gain: r.gain, w: ds.w, h: ds.h, f, liftEv: r.liftEv };
    } catch { relight = null; }
  }
  const stats = computeStats(lin, skin, width, height);
  const heal = packHeal(rgba, lin, healed, skin, width * height);
  const t4 = now();

  const hasFace = doSkin && parsed!.face !== null;
  const a: Analysis = {
    tier: 'full', width, height, orig: rgba, heal, doSkin, iod, hasFace, tau: NaN,   // 旧接口：保护阈值仍在 GPU 上算
    faceFrac: hasFace ? Math.min(1, (parsed!.face!.w * parsed!.face!.h) / (width * height)) : 0,
    faceBox: hasFace ? parsed!.face : null,
    blemishesRemoved: spots.filter((s) => s.kind === 'blemish').length,
    molesKept: spots.filter((s) => s.kind === 'mole').length,
    spots, relight, stats,
    timings: { decode: t1 - t0, lin: 0, parse: t2 - t1, detect: t3 - t2, heal: 0, relight: t4 - t3, stats: 0, encode: 0, total: t4 - t0 },
  };
  const session = makeSession(a);
  session.measure();
  const t5 = now();
  session.timings = { decode: t1 - t0, parse: t2 - t1, blemish: t3 - t2, relight: t4 - t3, gpu: t5 - t4, total: t5 - t0 };
  return session;
}
