// 修图引擎与界面之间的桥：会话对象只放在这里的模块级变量里（不进 store，store 只放可序列化的状态）。
// 只有 state.ts（和批量导出）会创建和释放会话；组件通过 getSession() 取用，用 store 里的 engineId 判断会话是否换过、
// 用 store.rev 判断同一个会话是否换了档（预览档 → 精修档）。
//
// CPU 重活（解析、祛瑕、补光拟合）不在这里：analyzer.ts 把它们交给 Worker，这里只拿分析结果建 GPU 会话。
import {
  classifyError,
  createSessionFromAnalysis,
  deviceProfile,
  downgradePlan,
  EngineAborted,
  EngineError,
  GpuError,
  GpuLostError,
  gpuDiagnostics,
  compositePatch,
  computeStats,
  jpegWithSrgbExif,
  rgbaToLinear,
  pngWithSrgb,
  renderAnalysisPixels,
  type Analysis,
  type DeviceProfile,
  type PipelineSessionApi,
  type RenderParams,
  type Report,
  type SessionTimings,
  type WaitOptions,
} from '@xinghui/engine';
import type { LookId } from '@xinghui/recipe';
import * as analyzer from './analyzer';
import { decode as decodeImage } from './analyzeJob';
import { analyzerInfo, PRIO } from './analyzer';
import type { Adjust } from './state';

export type FullSession = PipelineSessionApi;

let current: { id: number; session: FullSession } | null = null;

// 存活会话登记：每个会话都占一批大纹理，批量模式下必须保证同一时间最多一个。
// 创建成功时登记，releaseSession 时注销；peak 记历史最大值，只给调试句柄读。
const living = new Set<FullSession>();
let peak = 0;

/**
 * 由分析结果建 GPU 会话（共用的 WebGL 上下文，只上传纹理、准备几张小图）。
 * 当前显卡方案在真实会话上出显卡错误（帧缓冲不完整、GL 报错、试画不对）时降一级方案重建，降到底仍不行抛 EngineError('gpu')。
 * 上下文丢失（GpuLostError）不在这里处理：往上抛，由 state.ts 重建。
 */
export function openSession(a0: Analysis, key?: number): FullSession {
  // 这张照片有补丁：用贴过补丁的分析结果建（缓存里的原分析不动）
  const a = key !== undefined ? patchedFor(key, a0) : a0;
  for (let attempt = 0; ; attempt++) {
    try {
      const session = createSessionFromAnalysis(a);
      if (key !== undefined) sessionKey.set(session, key);
      living.add(session);
      peak = Math.max(peak, living.size);
      return session;
    } catch (e) {
      if (e instanceof GpuLostError || !(e instanceof GpuError)) throw e;
      recordError('建会话', e);
      if (attempt >= 3 || !downgradePlan(`${e.code}：${e.message}`)) {
        throw new EngineError('gpu', 'gpu-all-plans-failed', `显卡方案都不能用（最后一次：${e.message}）`);
      }
      profile = undefined;
    }
  }
}

/**
 * 出片后验证会话（GL 报错、两小块试画；不阻塞主线程）。
 * @returns true 没问题；false 已降一级显卡方案，调用方应重建会话。降到底仍不行抛 EngineError('gpu')；上下文丢失抛 GpuLostError。
 * wait：等 GPU 的取消检查（换了照片就不必等了，取消时抛 EngineAborted，调用方按「已过期」处理）。
 */
export async function verifySession(session: FullSession, wait?: WaitOptions): Promise<boolean> {
  try {
    await session.verify(wait);
    return true;
  } catch (e) {
    if (e instanceof GpuLostError || !(e instanceof GpuError)) throw e;
    recordError('验证会话', e);
    if (!downgradePlan(`${e.code}：${e.message}`)) throw new EngineError('gpu', 'gpu-all-plans-failed', `显卡方案都不能用（最后一次：${e.message}）`);
    profile = undefined;
    return false;
  }
}

/** 释放一个会话（不论是不是当前会话）。所有释放都走这里，存活计数才准。 */
export function releaseSession(session: FullSession) {
  if (!living.delete(session)) return;
  try {
    session.dispose();
  } catch {
    // 释放失败（如上下文已丢失）不影响后续
  }
}

/** 当前会话；id 与 store.engineId 对应，不一致说明已经换过照片。 */
export function getSession(id?: number): FullSession | null {
  if (!current) return null;
  if (id !== undefined && current.id !== id) return null;
  return current.session;
}

export function setSession(id: number, session: FullSession) {
  disposeSession();
  current = { id, session };
}

export function disposeSession() {
  if (!current) return;
  releaseSession(current.session);
  current = null;
}

/** 设备分档（第一次调用时创建共用 WebGL 上下文、选显卡方案并计时）。用不了时返回 null，原因见 deviceError()。 */
let profile: DeviceProfile | null | undefined;
let devError: unknown = null;
export function device(): DeviceProfile | null {
  try {
    // 设备可能因上下文丢失、降级而重建：每次都取当前的（已建好时只是取缓存）
    profile = deviceProfile();
    devError = null;
  } catch (e) {
    if (devError === null) {
      console.warn('[星绘] 图形加速不可用：', e);
      recordError('建设备', e);
    }
    devError = e;
    profile = null;
  }
  return profile;
}
/** device() 返回 null 时的原因（EngineError） */
export function deviceError(): EngineError {
  const c = classifyError(devError);
  return devError instanceof EngineError ? devError : new EngineError('gpu', c.code === 'process' ? 'gpu-unknown' : c.code, c.message);
}

/** 处理过程中「已经过期」时抛出它，调用方静默丢弃 */
export class Stale extends Error {
  constructor() {
    super('任务已过期');
  }
}

const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
/** 等两帧：保证前面 set 的界面状态真的画到了屏幕上 */
export const twoFrames = async () => {
  await frame();
  await frame();
};

/** 成片缩略图的长边（胶片条用） */
export const THUMB_EDGE = 256;

/**
 * 用会话按给定参数渲染一张长边约 256 的成片缩略图：合成着色器直接画到长边 512 的小目标上，再由 2D 画布缩一半（平滑）。
 * 合成是同步的（调用之后立刻释放会话也没关系），编码在会话之外的小画布上异步完成。
 */
export function renderThumb(session: FullSession, params: RenderParams): Promise<Blob | null> {
  const mid = document.createElement('canvas');
  session.render(mid, params, false, THUMB_EDGE * 2);
  const k = Math.min(1, THUMB_EDGE / Math.max(mid.width, mid.height));
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(mid.width * k));
  small.height = Math.max(1, Math.round(mid.height * k));
  const ctx = small.getContext('2d');
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mid, 0, 0, small.width, small.height);
  }
  mid.width = mid.height = 0;
  return new Promise((r) => small.toBlob(r, 'image/jpeg', 0.85));
}

/** 界面状态 → 引擎参数。强度线性交给引擎（不再用示意阶段的缓出曲线）。 */
export function toParams(s: { look: LookId; strength: number; adjust: Adjust }, look: LookId = s.look): RenderParams {
  return {
    look,
    strength: s.strength / 100,
    even: s.adjust.even / 100,
    blemish: s.adjust.blemish / 100,
    light: s.adjust.light / 100,
    glow: s.adjust.glow / 100,
  };
}

/**
 * 各类失败给人看的话（按错误的类别，不按报错文字猜）。
 * 本机引擎用不了时，真实照片不再显示示意效果：看片台放原片，修图交给「模型修图」（mretouch/），所以这里只说原因和去处。
 */
export const FALLBACK_TEXT = {
  gpu: '这台设备不支持图形加速，本机修图用不了，可以用模型修图',
  gpuLost: '显卡连接中断，没能恢复，本机修图暂时用不了，可以用模型修图',
  browser: '浏览器版本太旧，本机修图用不了；请更新浏览器，或先用模型修图',
  decode: '这张照片打不开，换一张试试',
  memory: '照片太大，这台电脑的内存不够本机修图，可以用模型修图',
  process: '本机修图引擎没能处理这张照片，可以用模型修图',
} as const;

/** 失败原因 → 给人看的话 */
export function fallbackReason(e: unknown): string {
  const c = classifyError(e);
  if (c.code === 'gpu-lost') return FALLBACK_TEXT.gpuLost;
  return FALLBACK_TEXT[c.kind];
}
/** 失败原因 → 简短原因码（状态角标的 title、诊断信息） */
export function reasonCode(e: unknown): string {
  return classifyError(e).code;
}

// ———— 诊断信息（window.__xh.diagnostics、命令面板「复制诊断信息」） ————

const errorLog: { at: string; where: string; kind: string; code: string; message: string; stack: string }[] = [];
/** 记一条原始报错（最多留 12 条） */
export function recordError(where: string, e: unknown) {
  const c = classifyError(e);
  errorLog.push({ at: new Date().toISOString(), where, kind: c.kind, code: c.code, message: c.message.slice(0, 600), stack: e instanceof Error ? (e.stack ?? '').slice(0, 800) : '' });
  while (errorLog.length > 12) errorLog.shift();
}
let noteNow: { note: string | null; code: string | null } = { note: null, code: null };
/** 界面当前显示的失败原因（state.ts 设置） */
export function setEngineNote(note: string | null, code: string | null) {
  noteNow = { note, code };
}

/** 诊断信息：不含照片内容，只有浏览器、显卡能力、降级历史、Worker 情况和报错文字 */
export function diagnostics() {
  const a = analyzerInfo();
  let search = '';
  try {
    search = location.search;
  } catch {
    search = '';
  }
  return {
    time: new Date().toISOString(),
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    protocol: typeof location !== 'undefined' ? location.protocol : '',
    query: search,
    engine: { ...noteNow, sessionTier: current?.session.tier ?? null, size: current ? `${current.session.width}×${current.session.height}` : null },
    gpu: gpuDiagnostics(),
    tier: profile ? { tier: profile.tier, fullEdge: profile.fullEdge, plan: profile.plan, score: profile.score, reasons: [...profile.reasons], cores: profile.cores, memory: profile.memory } : null,
    worker: { mode: a.mode, kind: a.workerKind, state: a.workerState, caps: a.workerCaps, pixelMode: a.pixelMode, history: a.workerHistory },
    errors: errorLog.map((e) => ({ ...e })),
  };
}

// ———— 导出（原尺寸） ————
//
// 原尺寸导出：在导出分辨率上重新分析与合成。与分辨率无关的量（斑点位置、补光增益小图、白平衡、统计、保护阈值）
// 直接用预览档算好的核心结果换算（analyzeFull 本来就是这么做的），掩膜放大后收边；祛瑕修补与匀肤在导出分辨率上重做；
// 所有空间尺度（匀肤的 σ、柔光、清晰度、平滑掩膜）都按瞳距 / 长边等比换算，所以观感与屏幕上一致
// （tests/e2e/run-export.cjs 断言：原尺寸导出缩到屏幕档尺寸后与屏幕成片平均差 ≤ 3/255）。
// 合成分块画到 RGBA8 纹理上读回（不经过共用画布），块与块之间让出主线程，界面有进度、不卡死。

/** 导出长边的硬上限 */
export const EXPORT_MAX_EDGE = 8192;
/** 每像素大约要多少字节（Worker 里的分析 + 显卡上的纹理，取两者里较大的那一边；方案 B 的 32 位浮点更占地方） */
const EXPORT_BYTES_PER_PX = { a: 48, b: 72, c: 48 } as const;
/** 导出时实际失败过（显存 / 内存不够）后学到的上限（像素数） */
let learnedMaxPx = Infinity;

/** 导出的内存预算（字节）：按设备内存的 1/8，至少 256 MB、至多 1 GB。浏览器不告诉内存时（Safari、Firefox）按 4 GB 算 */
export function exportBudget(): number {
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  const gb = typeof mem === 'number' && mem > 0 ? mem : 4;
  return Math.min(1024, Math.max(256, (gb * 1024) / 8)) * 1024 * 1024;
}

/** 这台电脑能导出的最大尺寸（不放大）。limited：比原图小 */
export function exportLimit(srcW: number, srcH: number): { width: number; height: number; limited: boolean } {
  const p = device();
  const maxEdge = Math.min(EXPORT_MAX_EDGE, p?.maxEdge ?? 4096);
  const maxPx = Math.min(learnedMaxPx, exportBudget() / EXPORT_BYTES_PER_PX[p?.plan ?? 'a']);
  const k = Math.min(1, maxEdge / Math.max(srcW, srcH), Math.sqrt(maxPx / (srcW * srcH)));
  if (k >= 1) return { width: srcW, height: srcH, limited: false };
  return { width: Math.max(1, Math.floor(srcW * k)), height: Math.max(1, Math.floor(srcH * k)), limited: true };
}

/** 等比缩到长边 edge（不放大） */
export function fitSize(w: number, h: number, edge?: number): [number, number] {
  const long = Math.max(w, h);
  if (!edge || edge >= long) return [w, h];
  const s = edge / long;
  return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
}

export interface ExportRequest {
  key: number;
  file: Blob;
  params: RenderParams;
  /** 长边上限；空 = 原尺寸（受 exportLimit 限制） */
  maxEdge?: number;
  type: 'image/jpeg' | 'image/png';
  quality: number;
  /** 当前张的会话（尺寸正好时直接用它合成，省一次重建） */
  session?: FullSession | null;
  onProgress?: (f: number) => void;
  cancelled?: () => boolean;
}
export interface ExportResult { blob: Blob; width: number; height: number; srcWidth: number; srcHeight: number; limited: boolean; notes: string[] }

export class ExportCancelled extends Error {}

/** 取消检查的间隔（毫秒）：等 Worker 分析、等编码这类不在 GPU 等待循环里的地方，按这个间隔查取消标记 */
const CANCEL_POLL_MS = 100;

/**
 * 等一个 Promise，同时每 CANCEL_POLL_MS 查一次取消标记：取消了立刻抛 ExportCancelled，不再等它
 * （在途的活照常做完，结果留在各自的缓存里，只是这次导出不要了）。
 */
export function untilCancelled<T>(p: Promise<T>, cancelled?: () => boolean): Promise<T> {
  if (!cancelled) return p;
  if (cancelled()) {
    p.catch(() => {});
    return Promise.reject(new ExportCancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const timer = window.setInterval(() => {
      if (!cancelled()) return;
      window.clearInterval(timer);
      reject(new ExportCancelled());
    }, CANCEL_POLL_MS);
    p.then(
      (v) => { window.clearInterval(timer); resolve(v); },
      (e) => { window.clearInterval(timer); reject(e); },
    );
  });
}

/** 导出失败时给人看的话（按错误类别） */
export function exportFailText(e: unknown): string {
  const c = classifyError(e);
  if (c.code === 'gpu-lost') return '显卡连接中断了，导出失败，稍等一下再试';
  if (c.kind === 'gpu') return '这台电脑的显卡没响应，导出失败';
  if (c.kind === 'memory') return '照片太大，这台电脑的内存不够，导出失败';
  return '导出失败，再试一次';
}

/** 像素 → 编码好的文件（带只含方向与 sRGB 的元数据）。outW/outH 小于像素尺寸时先高质量缩小。 */
async function encodePixels(px: { data: Uint8ClampedArray; width: number; height: number }, outW: number, outH: number, type: ExportRequest['type'], quality: number): Promise<Blob> {
  let c = document.createElement('canvas');
  c.width = px.width; c.height = px.height;
  // willReadFrequently：这张画布只是「放像素 → 编码」，放在内存里就行。不加时浏览器可能把它放到显卡上，
  // toBlob 要同步从 GPU 进程读回整张图：软件渲染（SwiftShader）上 2560×3414 实测卡住主线程 83–114 秒。
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new EngineError('memory', 'export-canvas', `取不到 ${px.width}×${px.height} 的画布（内存不够）`);
  ctx.putImageData(new ImageData(new Uint8ClampedArray(px.data.buffer as ArrayBuffer, px.data.byteOffset, px.data.length), px.width, px.height), 0, 0);
  if (outW !== px.width || outH !== px.height) {
    const small = document.createElement('canvas');
    small.width = outW; small.height = outH;
    const sc = small.getContext('2d', { willReadFrequently: true });
    if (!sc) throw new EngineError('memory', 'export-canvas', '取不到画布（内存不够）');
    sc.imageSmoothingEnabled = true; sc.imageSmoothingQuality = 'high';
    sc.drawImage(c, 0, 0, outW, outH);
    c.width = c.height = 0;
    c = small;
  }
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, type, quality));
  c.width = c.height = 0;
  if (!blob) throw new EngineError('memory', 'export-encode', `编码 ${outW}×${outH} 失败（内存不够）`);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const out = type === 'image/jpeg' ? jpegWithSrgbExif(bytes) : pngWithSrgb(bytes);
  return new Blob([out.buffer as ArrayBuffer], { type });
}

/** 导出用的分析结果贴上这张的补丁（见下面的「补丁」一节） */
export const exportHooks = {
  patch: (key: number, a: Analysis): { analysis: Analysis; notes: string[] } => ({ analysis: patchedFor(key, a), notes: patchNotes(key, a) }),
};

// ———— 补丁（给「去杂物」用）————
//
// 坐标：region 一律用「工作分辨率」= 这张照片精修档的像素坐标（store 的 fullSize；小图时就是原图尺寸），整数。
//   内部存成相对坐标（0..1），所以贴到预览档、精修档、原尺寸导出时都按比例换算，同一块补丁。
// 补丁存在这张照片自己的记录里（按照片，不按会话）：切走再切回、批量导出、原尺寸导出都带着它。
// 「按住看原片」看到的是没有补丁的真原片（会话的原片画布用 Analysis.trueOrig）；成片、强度 0、导出都是贴过补丁的。
//   理由：「原片」这个按钮的意义是让店员对照拍到的是什么；补丁是生成的内容，不该冒充原片。
// 区域与人脸框（向外扩 25%）或皮肤掩膜相交时 applyPatch 直接拒绝（PatchError，code = 'contains-face'）：前端这一侧的硬闸，
//   保证补丁不碰人脸——所以贴补丁不需要重做解析、祛瑕、补光，只重算统计（白平衡、亮度分位数）并重建纹理。

export interface PatchRegion { x: number; y: number; w: number; h: number }
interface PatchRecord {
  /** 相对坐标 0..1 */
  nx: number; ny: number; nw: number; nh: number;
  image: ImageBitmap | HTMLCanvasElement;
  mask: ImageBitmap | HTMLCanvasElement | null;
  /** 均值匹配的增益（工作分辨率上算一次，各档共用） */
  gain: [number, number, number];
}
/** 每张照片的补丁栈与贴过补丁后重算的统计 */
const patches = new Map<number, { list: PatchRecord[]; stats: Analysis['stats'] | null }>();
const sessionKey = new WeakMap<FullSession, number>();
/** 贴过补丁的分析结果 → 原分析结果（撤回时回到它） */
const baseOf = new WeakMap<Analysis, Analysis>();

export class PatchError extends Error {
  constructor(readonly code: 'contains-face' | 'no-session' | 'bad-region' | 'decode' | 'nothing-to-undo', message: string) {
    super(message);
    this.name = 'PatchError';
  }
}

/** 由 state.ts 注册：等当前张换成精修档（补丁坐标以精修档为准） */
export const engineHooks = { ensureFull: async (): Promise<FullSession | null> => null };

function sessionOf(engineId: number): { session: FullSession; key: number } {
  const session = getSession(engineId);
  const key = session ? sessionKey.get(session) : undefined;
  if (!session || key === undefined || session.lost) throw new PatchError('no-session', '这张照片的修图会话不在了');
  return { session, key };
}

/** 工作分辨率（精修档）的尺寸 */
function workSize(key: number, session: FullSession): { width: number; height: number } {
  return analyzer.fullSize(key) ?? { width: session.width, height: session.height };
}

/** 把补丁记录栅格化到一档图上（W×H），得到区域与缩放好的像素、遮罩 */
function rasterize(r: PatchRecord, W: number, H: number) {
  const x = Math.max(0, Math.round(r.nx * W)), y = Math.max(0, Math.round(r.ny * H));
  const w = Math.max(1, Math.min(W - x, Math.round(r.nw * W))), h = Math.max(1, Math.min(H - y, Math.round(r.nh * H)));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new EngineError('memory', 'canvas-2d', '取不到 2D 画布');
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(r.image, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  let mask: Float32Array | null = null;
  if (r.mask) {
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(r.mask, 0, 0, w, h);
    const m = ctx.getImageData(0, 0, w, h).data;
    // 遮罩有透明度就用透明度，否则用亮度（白 = 贴、黑 = 不贴）
    let anyAlpha = false;
    for (let i = 3; i < m.length; i += 4) if (m[i] < 250) { anyAlpha = true; break; }
    mask = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) mask[i] = anyAlpha ? m[i * 4 + 3] / 255 : (0.299 * m[i * 4] + 0.587 * m[i * 4 + 1] + 0.114 * m[i * 4 + 2]) / 255;
  }
  c.width = c.height = 0;
  return { x, y, w, h, rgba, mask, srcW: r.image.width, srcH: r.image.height };
}

/** 给一档分析结果贴上这张照片的全部补丁（没有补丁时原样返回）。缓存里的原分析不动。 */
export function patchedFor(key: number, a0: Analysis): Analysis {
  const base = baseOf.get(a0) ?? a0;
  const st = patches.get(key);
  if (!st || !st.list.length) return base;
  const W = base.width, H = base.height;
  const orig = base.orig.slice(), heal = base.heal.slice();
  for (const r of st.list) {
    const p = rasterize(r, W, H);
    compositePatch(orig, W, p, r.gain);
    // 补丁区域不碰皮肤（贴之前就拦下了），祛瑕图在这里与原片相同：拷过去，皮肤掩膜（a 通道）不动
    for (let j = 0; j < p.h; j++) for (let i = 0; i < p.w; i++) {
      const o = ((p.y + j) * W + p.x + i) * 4;
      heal[o] = orig[o]; heal[o + 1] = orig[o + 1]; heal[o + 2] = orig[o + 2];
    }
  }
  const a: Analysis = { ...base, orig, heal, trueOrig: base.orig, stats: st.stats ?? base.stats };
  baseOf.set(a, base);
  return a;
}

/** 导出说明：补丁区域在这一档被放大了多少（清晰度来自生成的补丁图） */
function patchNotes(key: number, a: Analysis): string[] {
  const st = patches.get(key);
  if (!st || !st.list.length) return [];
  const up = st.list.some((r) => r.nw * a.width > r.image.width * 1.05 || r.nh * a.height > r.image.height * 1.05);
  return up ? ['贴过补丁的区域是由生成的补丁图放大而来，那里的清晰度取决于补丁图本身'] : [];
}

/** 重算贴过补丁后的统计（在工作分辨率上，各档共用，导出与屏幕一致） */
function restat(key: number, base: Analysis) {
  const st = patches.get(key);
  if (!st) return;
  if (!st.list.length) { st.stats = null; return; }
  st.stats = null;
  const a = patchedFor(key, base);
  const skin = new Float32Array(a.width * a.height);
  for (let i = 0; i < skin.length; i++) skin[i] = a.heal[i * 4 + 3] / 255;
  st.stats = computeStats(rgbaToLinear(a.orig, a.width, a.height), base.doSkin ? skin : null, a.width, a.height);
}

/** 区域与人脸框（各向外扩 25%）或皮肤掩膜是否相交。r 为这一档的像素坐标 */
function touchesFace(a: Analysis, r: PatchRegion): boolean {
  const f = a.faceBox;
  if (f) {
    const ex = 0.25 * f.w, ey = 0.25 * f.h;
    if (r.x < f.x + f.w + ex && r.x + r.w > f.x - ex && r.y < f.y + f.h + ey && r.y + r.h > f.y - ey) return true;
  }
  const W = a.width;
  for (let y = Math.max(0, Math.floor(r.y)); y < Math.min(a.height, Math.ceil(r.y + r.h)); y++)
    for (let x = Math.max(0, Math.floor(r.x)); x < Math.min(W, Math.ceil(r.x + r.w)); x++)
      if (a.heal[(y * W + x) * 4 + 3] > 8) return true;   // 掩膜 > 3%：算皮肤
  return false;
}

/** 工作分辨率的区域 → 取整、夹进画面 */
function clampRegion(r: PatchRegion, W: number, H: number): PatchRegion {
  const x = Math.max(0, Math.min(W - 1, Math.round(r.x))), y = Math.max(0, Math.min(H - 1, Math.round(r.y)));
  const w = Math.max(1, Math.min(W - x, Math.round(r.w))), h = Math.max(1, Math.min(H - y, Math.round(r.h)));
  if (!(r.w > 0 && r.h > 0) || ![r.x, r.y, r.w, r.h].every(Number.isFinite)) throw new PatchError('bad-region', '区域无效');
  return { x, y, w, h };
}

/** 补丁原图的边长上限 */
export const PATCH_SOURCE_MAX = 1024;

/**
 * 从当前张的原片（工作分辨率，不含已贴的补丁之外的东西——取的是贴过补丁的当前原片，可以叠着修）裁出一块，交给生图。
 * 边长超过 PATCH_SOURCE_MAX 时按比例缩小，返回实际尺寸。
 */
export async function patchSource(engineId: number, region: PatchRegion): Promise<{ image: Blob; width: number; height: number; region: PatchRegion; containsFace: boolean }> {
  await engineHooks.ensureFull();
  const { session, key } = sessionOf(engineId);
  const ws = workSize(key, session);
  const r = clampRegion(region, ws.width, ws.height);
  const a = session.source;
  const k = a.width / ws.width;   // 会话这一档相对工作分辨率的比例（精修档时为 1）
  const rs = { x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k };
  const containsFace = touchesFace(a, rs);
  const s = Math.min(1, PATCH_SOURCE_MAX / Math.max(r.w, r.h));
  const ow = Math.max(1, Math.round(r.w * s)), oh = Math.max(1, Math.round(r.h * s));
  // 原片字节放进画布再裁（会话的原片是贴过补丁的那一份）
  const full = document.createElement('canvas');
  full.width = a.width; full.height = a.height;
  // 两张画布都只在内存里用（放像素 → 裁 → 编码），不放到显卡上：免得编码时从 GPU 进程同步读回（见 encodePixels 的说明）
  full.getContext('2d', { willReadFrequently: true })!.putImageData(new ImageData(new Uint8ClampedArray(a.orig.buffer as ArrayBuffer, a.orig.byteOffset, a.orig.length), a.width, a.height), 0, 0);
  const c = document.createElement('canvas');
  c.width = ow; c.height = oh;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(full, rs.x, rs.y, rs.w, rs.h, 0, 0, ow, oh);
  full.width = full.height = 0;
  const image = await new Promise<Blob | null>((res) => c.toBlob(res, 'image/png'));
  c.width = c.height = 0;
  if (!image) throw new EngineError('memory', 'canvas-encode', '裁图编码失败');
  return { image, width: ow, height: oh, region: r, containsFace };
}

async function toDrawable(x: Blob | ImageBitmap): Promise<ImageBitmap | HTMLCanvasElement> {
  if (!(x instanceof Blob)) return x;
  try {
    return await createImageBitmap(x);
  } catch {
    // createImageBitmap 不可用时用通用解码（<img>）
    const src = await decodeImage(x, true);
    const c = document.createElement('canvas');
    c.width = src.w; c.height = src.h;
    const px = src.pixels(src.w, src.h);
    c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer, px.byteOffset, px.length), src.w, src.h), 0, 0);
    src.close();
    return c;
  }
}

/**
 * 把补丁贴回这张照片的原片层（羽化边缘、过渡带均值匹配），然后基于新的原片重建纹理（调色等随之重算）。可以多次贴。
 * 区域碰到人脸或皮肤时拒绝（PatchError 'contains-face'）。
 */
export async function applyPatch(engineId: number, region: PatchRegion, patch: Blob | ImageBitmap, mask?: Blob | ImageBitmap): Promise<void> {
  await engineHooks.ensureFull();
  const { session, key } = sessionOf(engineId);
  const ws = workSize(key, session);
  const r = clampRegion(region, ws.width, ws.height);
  const cur = session.source;
  const k = cur.width / ws.width;
  if (touchesFace(cur, { x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k })) throw new PatchError('contains-face', '这块区域碰到了人脸或皮肤，不能贴补丁');
  let image: ImageBitmap | HTMLCanvasElement, m: ImageBitmap | HTMLCanvasElement | null;
  try {
    image = await toDrawable(patch);
    m = mask ? await toDrawable(mask) : null;
  } catch (e) {
    throw new PatchError('decode', `补丁图打不开：${e instanceof Error ? e.message : String(e)}`);
  }
  const rec: PatchRecord = { nx: r.x / ws.width, ny: r.y / ws.height, nw: r.w / ws.width, nh: r.h / ws.height, image, mask: m, gain: [1, 1, 1] };
  // 增益在当前原片（贴过前面几块的）上、工作分辨率里算一次
  const p = rasterize(rec, cur.width, cur.height);
  const probe = cur.orig.slice();
  rec.gain = compositePatch(probe, cur.width, p);
  const st = patches.get(key) ?? { list: [], stats: null };
  st.list.push(rec);
  patches.set(key, st);
  const base = baseOf.get(cur) ?? cur;
  restat(key, base);
  rebuild(session, key, base);
}

/** 撤回这张最近贴的一块。返回是否撤回了 */
export async function undoPatch(engineId: number): Promise<boolean> {
  const { session, key } = sessionOf(engineId);
  const st = patches.get(key);
  if (!st || !st.list.length) return false;
  const rec = st.list.pop()!;
  if ('close' in rec.image) rec.image.close();
  const base = baseOf.get(session.source) ?? session.source;
  restat(key, base);
  rebuild(session, key, base);
  return true;
}

/** 这张照片贴了几块补丁 */
export function patchCount(key: number): number {
  return patches.get(key)?.list.length ?? 0;
}
/** 照片移出这一批时丢掉它的补丁 */
export function forgetPatches(key: number) {
  const st = patches.get(key);
  st?.list.forEach((r) => { if ('close' in r.image) r.image.close(); });
  patches.delete(key);
}

/** 补丁变了：同一个会话换一套纹理（与换档同一个入口），界面按 rev 重画 */
const rebuildHooks = { onRebuilt: (_session: FullSession) => {} };
export { rebuildHooks };
function rebuild(session: FullSession, key: number, base: Analysis) {
  session.upgrade(patchedFor(key, base));
  rebuildHooks.onRebuilt(session);
}

/**
 * 导出一张。长边不超过精修档时用精修档的分析结果（与屏幕上同一套纹理）；更大时让 Worker 在导出分辨率上重新分析，
 * 临时建一套纹理分块合成。显存 / 内存不够时自动缩到 0.75 倍重试（最多 3 次），结果里如实写实际尺寸。
 * 取消（req.cancelled）在 1 秒内生效：等 GPU 时每 8 ms 查一次，等 Worker 分析、等编码时每 100 ms 查一次，抛 ExportCancelled。
 */
export async function exportPhoto(req: ExportRequest): Promise<ExportResult> {
  const { key, file } = req;
  const check = () => { if (req.cancelled?.()) throw new ExportCancelled(); };
  // 等 GPU 的每一轮（8 ms）都查取消；等 Worker 分析、等编码时每 100 ms 查一次
  const wait: WaitOptions = { cancelled: () => !!req.cancelled?.() };
  const race = <T>(p: Promise<T>) => untilCancelled(p, req.cancelled);
  const prog = (f: number) => req.onProgress?.(Math.min(1, Math.max(0, f)));
  prog(0);
  const prof = device();
  if (!prof) throw deviceError();
  analyzer.configure(prof.previewEdge, prof.fullEdge);
  if (!analyzer.sourceSize(key)) await race(analyzer.want(key, file, 'preview', PRIO.export));
  check();
  const src = analyzer.sourceSize(key)!;
  const notes: string[] = [];
  let long = Math.min(req.maxEdge ?? Infinity, Math.max(src.width, src.height));
  const lim = exportLimit(src.width, src.height);
  let limited = false;
  if (long > Math.max(lim.width, lim.height)) { long = Math.max(lim.width, lim.height); limited = true; }
  const fullSz = analyzer.fullSize(key) ?? { width: src.width, height: src.height };
  const fullLong = Math.max(fullSz.width, fullSz.height);
  for (let attempt = 0; ; attempt++) {
    const [outW, outH] = fitSize(src.width, src.height, long);
    try {
      let px: { data: Uint8ClampedArray; width: number; height: number };
      if (long <= fullLong) {
        // 精修档够大：用精修档（当前会话正好是它就直接用会话的纹理）
        const s = req.session && req.session.tier === 'full' && !req.session.lost ? req.session : null;
        if (s && Math.max(s.width, s.height) === fullLong) px = await s.renderPixels(req.params, (f) => prog(0.1 + 0.75 * f), wait);
        else {
          const a = await race(analyzer.want(key, file, 'full', PRIO.export));
          check();
          const p = exportHooks.patch(key, a);
          notes.push(...p.notes);
          px = await renderAnalysisPixels(p.analysis, req.params, (st, f) => prog(st === 'gpu' ? 0.3 + 0.2 * f : 0.5 + 0.35 * f), wait);
        }
      } else {
        // 原尺寸：Worker 在导出分辨率上分析（预览档的核心结果复用），临时纹理分块合成
        const a = await race(analyzer.want(key, file, 'export', PRIO.export, undefined, long));
        check();
        prog(0.35);
        const p = exportHooks.patch(key, a);
        notes.push(...p.notes);
        px = await renderAnalysisPixels(p.analysis, req.params, (st, f) => prog(st === 'gpu' ? 0.35 + 0.15 * f : 0.5 + 0.35 * f), wait);
      }
      check();
      const blob = await race(encodePixels(px, outW, outH, req.type, req.quality));
      check();
      prog(1);
      return { blob, width: outW, height: outH, srcWidth: src.width, srcHeight: src.height, limited, notes };
    } catch (e) {
      // 等 GPU 时被取消（引擎抛 EngineAborted）：与其它取消一样报 ExportCancelled
      if (e instanceof EngineAborted || req.cancelled?.()) throw new ExportCancelled();
      if (e instanceof ExportCancelled || e instanceof GpuLostError) throw e;
      const tooBig = e instanceof RangeError || (e instanceof EngineError && (e.kind === 'memory' || e.kind === 'gpu'));
      if (!tooBig || attempt >= 3 || long <= 512) throw e;
      recordError('导出', e);
      // 这么大做不了：记住这次的上限，缩到 0.75 倍再来
      learnedMaxPx = Math.min(learnedMaxPx, outW * outH * 0.56);
      long = Math.floor(long * 0.75);
      limited = true;
    }
  }
}

// ———— 性能记录（调试句柄与 tests/perf 读） ————

/** 最近一次打开照片的分段计时（毫秒，从开始处理这一张算起） */
export interface OpenMetrics {
  name: string;
  /** 结果是否来自缓存（切回看过的照片） */
  cached: boolean;
  /** 首帧是哪一档 */
  firstTier: 'preview' | 'full';
  /** 分析结果到手（Worker 里的 CPU 时间见 analysisMs） */
  analysisAt: number;
  /** Worker 报告的这一档分析 CPU 时间（含解码；来自缓存时为 0） */
  analysisMs: number;
  /** 主线程上建 GPU 会话的耗时（上传、匀肤、小图；软件渲染时很大） */
  gpuMs: number;
  /** 第一次合成画到看片台 */
  firstFrameAt: number;
  /** 首帧之前主线程上本地 JS 的时间（不含等 GPU） */
  mainMs: number;
  /** 精修档到手并替换完成（没有精修档时为 null） */
  fullAt: number | null;
  fullAnalysisMs: number | null;
  fullGpuMs: number | null;
  /** 修图单实测的耗时 */
  measureMs: number | null;
}
const metrics: { last: OpenMetrics | null; history: OpenMetrics[] } = { last: null, history: [] };
/** 这一张全部做完了（最终一档、修图单实测）：记录计时，调试句柄的 settled 变为 true */
let settledId = -1;
export function recordOpen(id: number, m: OpenMetrics) {
  settledId = id;
  metrics.last = m;
  metrics.history.push(m);
  if (metrics.history.length > 20) metrics.history.shift();
}

// 仅供调试与端到端测试读取的只读句柄（window.__xh）。只暴露数字的拷贝，拿不到会话本身，
// 生产构建保留也无妨：不能借它改任何状态。
interface DebugHandle {
  readonly report: Report | null;
  readonly size: { width: number; height: number } | null;
  /** 当前会话是哪一档：preview / full（精修档或小图的唯一一档） */
  readonly quality: 'preview' | 'full' | null;
  readonly timings: SessionTimings | null;
  /** 存活的会话数与历史最大值（批量模式下应始终 ≤ 1） */
  readonly sessions: { alive: number; peak: number };
  /** 设备分档（?tier= 可强制） */
  readonly tier: (Omit<DeviceProfile, 'reasons'> & { reasons: string[] }) | null;
  /** 当前会话的纹理字节数（估算） */
  readonly gpuBytes: number | null;
  /** 分析调度：模式（worker / main）、缓存、队列、任务记录 */
  readonly analyzer: ReturnType<typeof analyzerInfo>;
  /** 最近几次打开照片的分段计时 */
  readonly metrics: { last: OpenMetrics | null; history: OpenMetrics[] };
  /** 当前张全部做完：已是最终一档（精修档或小图的唯一一档），修图单的实测也有了 */
  readonly settled: boolean;
  /** 诊断信息（显卡方案与降级历史、能力摘要、Worker 各层、原始报错） */
  readonly diagnostics: ReturnType<typeof diagnostics>;
  /** 测速（只读：画到临时画布上，不动界面）：整图合成 n 次，每次读回 1 个像素强制完成，返回各次毫秒 */
  bench(n?: number): number[];
  /** 测速：按风格栏的做法画四张小样（长边 maxEdge），返回总毫秒 */
  benchThumbs(maxEdge?: number): number;
}

const BENCH_PARAMS: RenderParams = { look: 'toukou', strength: 0.7, even: 0.7, blemish: 1, light: 0.6, glow: 0.3 };
const LOOK_IDS: LookId[] = ['toukou', 'genshoku', 'film', 'shitsukan'];
function syncRead(c: HTMLCanvasElement) {
  c.getContext('2d', { willReadFrequently: true })?.getImageData(0, 0, 1, 1);
}
const debug: DebugHandle = Object.freeze({
  get report() {
    return current ? { ...current.session.report } : null;
  },
  get size() {
    return current ? { width: current.session.width, height: current.session.height } : null;
  },
  get quality() {
    return current ? current.session.tier : null;
  },
  get timings() {
    return current ? { ...current.session.timings } : null;
  },
  get sessions() {
    return { alive: living.size, peak };
  },
  get tier() {
    const p = profile ?? null;
    return p ? { ...p, reasons: [...p.reasons] } : null;
  },
  get gpuBytes() {
    return current ? current.session.gpuBytes : null;
  },
  get analyzer() {
    return analyzerInfo();
  },
  get metrics() {
    return { last: metrics.last ? { ...metrics.last } : null, history: metrics.history.map((m) => ({ ...m })) };
  },
  get settled() {
    return !!current && current.id === settledId;
  },
  get diagnostics() {
    return diagnostics();
  },
  bench(n = 5) {
    if (!current) return [];
    const c = document.createElement('canvas');
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const t = performance.now();
      current.session.render(c, { ...BENCH_PARAMS, look: LOOK_IDS[i % 4]!, strength: 0.3 + 0.1 * (i % 5) });
      syncRead(c);
      out.push(performance.now() - t);
    }
    c.width = c.height = 0;
    return out;
  },
  benchThumbs(maxEdge = 256) {
    if (!current) return 0;
    const c = document.createElement('canvas');
    const t = performance.now();
    for (const look of LOOK_IDS) {
      current.session.render(c, { ...BENCH_PARAMS, look }, false, maxEdge);
      syncRead(c);
    }
    return performance.now() - t;
  },
});
if (typeof window !== 'undefined') Object.defineProperty(window, '__xh', { value: debug, configurable: false, writable: false });

// 仅供端到端测试：地址栏带 ?xhtest=1 时把补丁接口挂到 window.__xhTest（正常打开时不存在）。
// 下一位做「去杂物」界面的同事直接 import 上面的函数，不用它。
try {
  if (typeof window !== 'undefined' && new URLSearchParams(location.search).get('xhtest') === '1') {
    Object.defineProperty(window, '__xhTest', {
      value: Object.freeze({ patchSource, applyPatch, undoPatch, patchCount, engineId: () => current?.id ?? 0, currentKey: () => (current ? sessionKey.get(current.session) ?? 0 : 0) }),
    });
  }
} catch {
  // 读不到地址栏就不挂
}
