// 整个界面的状态和动作都在这里。组件只读状态、调动作，不自己存业务状态。
//
// 批量模式：照片列表 photos 里每张有自己的配方（风格、强度、滑杆、人物开关）和状态。
// store 顶层的 look / strength / adjust / personOn / past 永远是「当前这张」的，
// 切换照片时先把它们写回列表（stash），再把新一张的恢复出来。
// 内存纪律：同一时间只有当前张有一个引擎会话；切换时先释放旧会话再为新一张重建（GPU 上传）。
// CPU 重活在 Worker 里做（analyzer.ts），结果按张缓存：切回看过的照片只做 GPU 上传。
// 打开一张：先出预览档（长边约 1024），用户立刻看到修好的结果；后台算精修档，算完同一个会话换档，不闪、不跳色。
// 当前张就绪、空闲时，Worker 依次预算其它张的预览档（胶片条状态点：等待 → 已预处理 → 就绪）。
// 原始 File 对象留在模块变量里（不进 store）；其它张只生成长边约 256 的原片缩略图。
//
// 配方的来源（每张各自记在 AutoInfo 里）：
//   1. 规则配方：会话就绪的同一帧按引擎实测的事实（factsFrom → ruleRecipe）定好，第一张成片就按它出（不再是固定的 70）。
//      色块、纹理两个实测数要在首帧之后才有（GPU 读回）；有了以后再按完整事实定一次稿，有变化就平滑过渡过去。
//   2. AI 微调（可选，advisor.ts）：出片后空闲时把缩小预览发给服务端，拿到建议后 mergeAdvice 合并（只在规则附近小幅挪动），
//      用户什么都没动过才平滑应用（约 400 ms），进撤销栈，看片台左上角标「AI 微调」，可撤回。
//   用户动过风格、强度或任一滑杆（touched）以后，规则定稿和 AI 建议都不再改这张的数值。
import { clampRecipe, DEFAULT_RECIPE, ENGINE_VERSION, factsFrom, LOOKS, mergeAdvice, ruleRecipe, type FullRecipe, type LookId, type RecipeFacts } from '@xinghui/recipe';
import { classifyError, GpuLostError, onGpuEvent, warmGpu, type Analysis, type Report } from '@xinghui/engine';
import * as advisor from './advisor';
import * as analyzer from './analyzer';
import { decode as decodeImage } from './analyzeJob';
import { PRIO } from './analyzer';
import { device, deviceError, engineHooks, forgetPatches, patchedFor, rebuildHooks, verifySession, disposeSession, fallbackReason, getSession, openSession, reasonCode, recordError, recordOpen, releaseSession, renderThumb, setEngineNote, setSession, THUMB_EDGE, toParams, twoFrames, type FullSession, type OpenMetrics } from './engine';
import { createStore } from './store';

export type Phase = 'empty' | 'developing' | 'ready';
export type Panel = null | 'drawer' | 'sheet' | 'palette' | 'export';
/** 修图引擎：none 没有用户照片（空状态或手绘示例）、working 正在创建会话、ready 就绪、failed 失败已退回示意效果 */
export type EngineState = 'none' | 'working' | 'ready' | 'failed';

export interface Adjust {
  even: number; // 匀肤
  blemish: number; // 祛瑕
  light: number; // 补光
  glow: number; // 柔光
  shape: number; // 轮廓，默认 0：不动脸型
}
export const DEFAULT_ADJUST: Adjust = { even: 70, blemish: 100, light: 60, glow: 30, shape: 0 };

/** 当前张在看片台上的信息。cover 是缩略图：重建会话期间垫在底下，不闪空白。 */
export interface Photo { url: string; name: string; ratio: number; cover: string | null }

/** 一张照片的配方 */
export interface Recipe { look: LookId; strength: number; adjust: Adjust; personOn: boolean }

/** 胶片条上的状态点：等待（还没处理）、已预处理（后台算好了预览档，切过去即时出片）、处理中、就绪（看过、引擎处理成功）、失败 */
export type PhotoStatus = 'waiting' | 'prepped' | 'working' | 'ready' | 'failed';

/**
 * AI 微调的状态：idle 还没请求；pending 请求中；applied 建议已应用；unchanged 模型认为不用改；
 * kept 拿到建议时用户已经手动调整过，没有应用；reverted 应用后被撤回（不再对这张应用）；failed 没拿到建议（失败、超时）
 */
export type AiStatus = 'idle' | 'pending' | 'applied' | 'unchanged' | 'kept' | 'reverted' | 'failed';

/** 一张照片的「自动配方」信息 */
export interface AutoInfo {
  /** 规则配方（界面刻度）；会话第一次就绪时算出，还没算是 null */
  rule: Snapshot | null;
  /** 规则配方已按完整事实（含色块、纹理实测）定稿 */
  ruleFinal: boolean;
  /** 用户动过风格、强度或任一滑杆（或用了「恢复默认」「应用到全部」） */
  touched: boolean;
  ai: AiStatus;
  /** 模型给的一句理由 */
  reason: string | null;
  model: string | null;
  /** 建议改动了哪几项（中文名），修图单如实列出 */
  changed: string[];
}
const freshAuto = (): AutoInfo => ({ rule: null, ruleFinal: false, touched: false, ai: 'idle', reason: null, model: null, changed: [] });

export interface PhotoItem {
  id: number;
  name: string;
  status: PhotoStatus;
  /** 原片缩略图（object URL，长边约 256），后台逐张生成 */
  thumb: string | null;
  /** 成片缩略图（object URL），处理过才有；配方被「应用到全部」改掉后清空 */
  done: string | null;
  /** 宽高比，来自缩略图 */
  ratio: number | null;
  /** 配方。当前张以 store 顶层为准，离开时写回这里 */
  recipe: Recipe;
  report: Report | null;
  /** 规则配方与 AI 微调的状态。当前张以 store 顶层的 auto 为准，离开时写回这里 */
  auto: AutoInfo;
}

/** 撤销栈的一格。tag 标记「应用 AI 建议」「撤回 AI 建议」这两步，撤销它们时同步 AI 状态 */
export interface Snapshot { look: LookId; strength: number; adjust: Adjust; tag?: 'ai' | 'ai-revert' }

export interface State {
  intro: boolean;
  phase: Phase;
  devStep: number;
  look: LookId;
  strength: number; // 0..100
  adjust: Adjust;
  personOn: boolean;
  comparing: boolean;
  split: boolean;
  splitX: number; // 0..1
  zoomed: boolean;
  dragging: boolean;
  panel: Panel;
  photo: Photo | null;
  toast: { id: number; text: string; action: string | null } | null;
  past: Snapshot[];
  introRun: number;
  engine: EngineState;
  /** 当前会话的编号（与 engine.ts 里的会话对应）；换照片就变 */
  engineId: number;
  /** 引擎失败时给人看的原因 */
  engineNote: string | null;
  /** 引擎失败的简短原因码（如 gpu-no-webgl2、gpu-all-plans-failed、decode），状态角标的 title 里带上 */
  engineCode: string | null;
  /** 修图单用的事实（来自会话，引擎就绪时才有） */
  report: Report | null;
  /** 会话的分辨率（预览档长边约 1024；精修档按设备分档，最大 2048），导出「最大」用精修档 */
  size: { width: number; height: number } | null;
  /** 精修档（导出用的最高一档）的尺寸；预览档会话时也已知道 */
  fullSize: { width: number; height: number } | null;
  /** 当前会话是哪一档；preview 时后台正在算精修档 */
  quality: 'preview' | 'full' | null;
  /** 当前会话换档的次数（预览档 → 精修档时加 1，看片台据此重画） */
  rev: number;
  /** 这一批照片（手绘示例时为空） */
  photos: PhotoItem[];
  /** 当前张的 id；0 表示没有 */
  currentId: number;
  /** 导出面板打开时默认的范围 */
  exportScope: 'one' | 'all';
  /** 正在批量导出（期间当前张的会话已释放） */
  exporting: boolean;
  /** 当前张的自动配方信息（规则配方、AI 微调） */
  auto: AutoInfo;
  /** 服务端可用且配了密钥（页面加载时问一次 /api/health） */
  aiAvailable: boolean;
  /** 用户设置：AI 微调开着（存在本机浏览器里，默认开） */
  aiEnabled: boolean;
}

export const DEV_STEPS = ['看懂这张照片', '匀肤 · 祛瑕', '补光', '上色'] as const;

const defaultRecipe = (): Recipe => ({ look: DEFAULT_RECIPE.look, strength: Math.round(DEFAULT_RECIPE.strength * 100), adjust: DEFAULT_ADJUST, personOn: true });

export const store = createStore<State>({
  intro: true,
  phase: 'empty',
  devStep: 0,
  ...defaultRecipe(),
  comparing: false,
  split: false,
  splitX: 0.5,
  zoomed: false,
  dragging: false,
  panel: null,
  photo: null,
  toast: null,
  past: [],
  introRun: 0,
  engine: 'none',
  engineId: 0,
  engineNote: null,
  engineCode: null,
  report: null,
  size: null,
  fullSize: null,
  quality: null,
  rev: 0,
  photos: [],
  currentId: 0,
  exportScope: 'one',
  exporting: false,
  auto: freshAuto(),
  aiAvailable: false,
  aiEnabled: true,
});

const { get, set } = store;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

let toastTimer = 0;
let toastAction: (() => void) | null = null;
/** 提示条。带 action 时多一个按钮（如「撤销」），停留时间也长一些。 */
export function toast(text: string, action?: { label: string; run: () => void }) {
  window.clearTimeout(toastTimer);
  toastAction = action?.run ?? null;
  set({ toast: { id: Date.now(), text, action: action?.label ?? null } });
  toastTimer = window.setTimeout(() => {
    toastAction = null;
    set({ toast: null });
  }, action ? 4800 : 2400);
}
export function runToastAction() {
  const run = toastAction;
  window.clearTimeout(toastTimer);
  toastAction = null;
  set({ toast: null });
  run?.();
}

/** 改动配方前调用，供 ⌘Z 撤销 */
export function snapshot(tag?: Snapshot['tag']) {
  finishAnim();
  const { look, strength, adjust, past } = get();
  set({ past: [...past.slice(-49), tag ? { look, strength, adjust, tag } : { look, strength, adjust }] });
}
export function undo() {
  finishAnim();
  const { past, auto } = get();
  const last = past[past.length - 1];
  if (!last) return toast('没有可以撤销的操作');
  const { tag, look, strength, adjust } = last;
  // 撤销「应用 AI 建议」= 撤回（以后不再对这张应用）；撤销「撤回」= 建议重新生效
  const ai: AiStatus | null = tag === 'ai' ? 'reverted' : tag === 'ai-revert' ? 'applied' : null;
  set({ look, strength, adjust, past: past.slice(0, -1), ...(ai ? { auto: { ...auto, ai } } : {}) });
  scheduleQc();
  toast(tag === 'ai' ? '已撤销 AI 微调' : '已撤销');
}

// ———— 质检：参数停下来 600 ms 后，按当前参数重算与参数有关的几条（session.updateQc），写回 report ————
const QC_DELAY = 600;
let qcTimer = 0;
export function scheduleQc() {
  window.clearTimeout(qcTimer);
  qcTimer = window.setTimeout(refreshQc, QC_DELAY);
}
/** 立刻按当前参数重算质检（界面要显示质检结果时也可以直接调） */
export function refreshQc() {
  window.clearTimeout(qcTimer);
  const s = get();
  const session = getSession(s.engineId);
  if (!session || s.engine !== 'ready' || session.lost) return;
  try {
    session.updateQc(toParams(s));
  } catch (e) {
    console.warn('[星绘] 质检失败', e);
    return;
  }
  set({ report: session.report });
  patchItem(s.currentId, { report: session.report });
}

/** 用户亲手改了配方：之后规则定稿和 AI 建议都不再动这张的数值 */
function touch() {
  scheduleQc();
  finishAnim();
  const { auto } = get();
  if (!auto.touched) set({ auto: { ...auto, touched: true } });
}

export function setLook(look: LookId) {
  if (get().look === look) return;
  snapshot();
  touch();
  set({ look });
}
export function stepLook(dir: 1 | -1) {
  const i = LOOKS.findIndex((l) => l.id === get().look);
  setLook(LOOKS[(i + dir + LOOKS.length) % LOOKS.length]!.id);
}
export function setStrength(v: number) {
  touch();
  set({ strength: clamp(Math.round(v), 0, 100) });
}
export function nudgeStrength(d: number) {
  snapshot();
  setStrength(get().strength + d);
}
export function setAdjust(key: keyof Adjust, v: number) {
  touch();
  set({ adjust: { ...get().adjust, [key]: clamp(Math.round(v), 0, 100) } });
}
/** 这张照片的「默认」：规则配方算出来以后就是它，否则是界面默认值。双击滑杆、「恢复默认」回到这里 */
export function baseline(): Snapshot {
  const rule = get().auto.rule;
  if (rule) return rule;
  const d = defaultRecipe();
  return { look: d.look, strength: d.strength, adjust: d.adjust };
}
export function resetAll() {
  snapshot();
  touch();
  const b = baseline();
  set({ look: b.look, strength: b.strength, adjust: { ...b.adjust, shape: get().adjust.shape } });
  toast('已恢复默认');
}

export const setComparing = (comparing: boolean) => {
  if (get().comparing !== comparing) set({ comparing });
};
export const toggleSplit = () => set({ split: !get().split, splitX: 0.5, zoomed: false });
export const setSplitX = (x: number) => set({ splitX: clamp(x, 0.02, 0.98) });
export const toggleZoom = () => set({ zoomed: !get().zoomed, split: false });
export const togglePerson = () => set({ personOn: !get().personOn });
export const setDragging = (dragging: boolean) => {
  if (get().dragging !== dragging) set({ dragging });
};

export function openPanel(panel: Panel) {
  set({ panel: get().panel === panel ? null : panel, ...(panel === 'export' ? { exportScope: 'one' as const } : {}) });
}
export const closePanel = () => set({ panel: null });

let devTimers: number[] = [];
const clearDevTimers = () => {
  devTimers.forEach((t) => window.clearTimeout(t));
  devTimers = [];
};
// 不登记到 devTimers：被清掉的话等待的一方永远醒不来（照片也就关不掉）；过期与否由任务号判断
export const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

/** 示意显影（只给手绘示例用）：依次走过四个步骤，然后成片淡入 */
function developDemo() {
  clearDevTimers();
  set({ phase: 'developing', devStep: 0, panel: null, comparing: false, split: false, zoomed: false, past: [] });
  devTimers = DEV_STEPS.map((_, i) => window.setTimeout(() => set({ devStep: i }), i * 520));
  devTimers.push(window.setTimeout(() => set({ phase: 'ready' }), DEV_STEPS.length * 520 + 200));
}

// 每次切换照片都领一个新任务号；异步步骤回来时任务号不是最新的就丢弃结果（连续快速换照片不会串台）
let task = 0;

// ———————————————— 照片列表 ————————————————

/** 原始文件：不进 store，不提前解码 */
const files = new Map<number, File>();
/** 每张自己的撤销栈：切走时存下，切回来恢复 */
const pasts = new Map<number, Snapshot[]>();
let nextId = 1;

const findItem = (id: number) => get().photos.find((p) => p.id === id);
export const getFile = (id: number) => files.get(id);

export function patchItem(id: number, patch: Partial<PhotoItem>) {
  const photos = get().photos;
  if (!photos.some((p) => p.id === id)) return;
  set({ photos: photos.map((p) => (p.id === id ? { ...p, ...patch } : p)) });
}

const revoke = (url: string | null | undefined) => {
  if (!url) return;
  decoded.delete(url);
  URL.revokeObjectURL(url);
};

/** 当前张的配方（store 顶层） */
export function currentRecipe(): Recipe {
  const { look, strength, adjust, personOn } = get();
  return { look, strength, adjust, personOn };
}

/** 用当前会话给当前张重拍一张成片缩略图（胶片条用）。会话没就绪就什么也不做。 */
export function refreshDone() {
  const s = get();
  const id = s.currentId;
  const session = getSession(s.engineId);
  if (!id || !session || s.engine !== 'ready') return;
  let pending: Promise<Blob | null>;
  try {
    pending = renderThumb(session, toParams(s));
  } catch (e) {
    console.warn('[星绘] 成片缩略图渲染失败', e);
    return;
  }
  void pending.then((blob) => {
    const item = findItem(id);
    if (!blob || !item) return;
    const url = URL.createObjectURL(blob);
    void predecode(url).then(() => {
      const now = findItem(id);
      if (!now) return revoke(url);
      revoke(now.done);
      patchItem(id, { done: url });
    });
  });
}

/** 离开当前张前：配方、撤销栈写回列表，顺手拍一张成片缩略图；还没处理完的退回「等待」 */
function stash() {
  const s = get();
  const item = findItem(s.currentId);
  if (!item) return;
  refreshDone();
  finishAnim();
  pasts.set(item.id, s.past);
  const status: PhotoStatus = item.status === 'working' ? (item.report ? 'ready' : analyzer.cached(item.id, 'preview') ? 'prepped' : 'waiting') : item.status;
  // 请求到一半就离开：作废，下次切回来再请求（每张只「成功地」请求一次）
  const auto = s.auto.ai === 'pending' ? { ...s.auto, ai: 'idle' as const } : s.auto;
  patchItem(item.id, { recipe: currentRecipe(), status, auto });
}

// ———— 原片缩略图：逐张生成，让出主线程 ————
const thumbJobs = new Map<number, Promise<void>>();
/**
 * 预先解码好的缩略图（按 object URL 记）。切换照片时看片台和风格栏会新建几个 <img> 指向同一个 URL，
 * blob URL 的加载是异步的，紧接着建会话会把主线程占住几秒，没解码好的 <img> 就一直是空的。
 * 提前 decode 并留住这个 Image，浏览器的内存缓存里就一直有解码好的位图，新 <img> 当帧就能画出来。
 * 每张只有几十 KB 的小图。
 */
const decoded = new Map<string, HTMLImageElement>();
async function predecode(url: string) {
  const img = new Image();
  img.src = url;
  decoded.set(url, img);
  try {
    await img.decode();
  } catch {
    // 解码失败也不要紧：<img> 自己会再试
  }
}

/** 生成一张的原片缩略图（同一张只做一次）。打不开的照片从这一批里移出。 */
function ensureThumb(id: number): Promise<void> {
  let job = thumbJobs.get(id);
  if (!job) {
    job = (async () => {
      const file = files.get(id);
      if (!file) return;
      const c = document.createElement('canvas');
      let ratio: number;
      try {
        const bm = await createImageBitmap(file, { imageOrientation: 'from-image', resizeHeight: THUMB_EDGE, resizeQuality: 'medium' });
        c.width = bm.width;
        c.height = bm.height;
        c.getContext('2d')?.drawImage(bm, 0, 0);
        ratio = bm.width / bm.height;
        bm.close();
      } catch {
        // 浏览器不认识这些选项（老 Safari 等）：改用通用解码（<img>），照片真坏了才移出
        try {
          const src = await decodeImage(file, true);
          const w = Math.max(1, Math.round((THUMB_EDGE * src.w) / src.h));
          c.width = w;
          c.height = THUMB_EDGE;
          const px = src.pixels(w, THUMB_EDGE);
          c.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer, px.byteOffset, px.length), w, THUMB_EDGE), 0, 0);
          ratio = src.w / src.h;
          src.close();
        } catch {
          dropBroken(id);
          return;
        }
      }
      const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', 0.85));
      c.width = c.height = 0;
      if (!files.has(id) || !blob) return; // 生成期间被移除了
      const url = URL.createObjectURL(blob);
      await predecode(url);
      if (!files.has(id)) return URL.revokeObjectURL(url);
      patchItem(id, { thumb: url, ratio });
    })();
    thumbJobs.set(id, job);
  }
  return job;
}

/** 让出主线程：浏览器空闲时再继续 */
const idle = () =>
  new Promise<void>((r) => {
    if ('requestIdleCallback' in window) window.requestIdleCallback(() => r(), { timeout: 300 });
    else setTimeout(r, 16); // 没有空闲回调的浏览器（Safari）退回下一帧左右
  });

let pumping = false;
/** 后台逐张生成原片缩略图。不跑引擎（太重）：其它张要等看到时才处理。 */
async function pumpThumbs() {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const next = get().photos.find((p) => !p.thumb && !thumbJobs.has(p.id));
      if (!next) break;
      await ensureThumb(next.id);
      await idle();
    }
  } finally {
    pumping = false;
  }
}

/** 打不开的照片：移出这一批并提示 */
function dropBroken(id: number) {
  const item = findItem(id);
  if (!item) return;
  forget(item);
  const photos = get().photos.filter((p) => p.id !== id);
  set({ photos });
  toast(photos.length ? `「${item.name}」打不开，已移出这一批` : '这张图片打不开，换一张试试');
}

// ———————————————— 照片生命周期钩子（给模型修图用，方案 7.3） ————————————————

type PhotoHookMap = { removed: (id: number) => void; reset: () => void; opened: (id: number, firstFrameMs: number) => void };
type PhotoHookName = keyof PhotoHookMap;
const hookListeners: { [K in PhotoHookName]: Set<PhotoHookMap[K]> } = { removed: new Set(), reset: new Set(), opened: new Set() };

/**
 * 照片生命周期钩子。别的模块直接给槽位赋值（photoHooks.removed = …），或用 addPhotoHook 多挂几个。
 * removed：一张照片彻底离开这一批（打不开被移出、整批清空、移除后撤销期已过）。移除后还能撤销的那段时间不算。
 * reset：整批清空（换一批、回到空状态、示例）。会先对每张触发 removed，再触发 reset。
 * opened：一张照片在本机引擎里出了首帧，firstFrameMs 是从开始打开到首帧的毫秒数。
 * 钩子里抛的错只打日志，不影响修图台。
 */
export const photoHooks: PhotoHookMap = { removed: () => {}, reset: () => {}, opened: () => {} };

/** 追加挂一个钩子，返回取消函数（与 photoHooks 的槽位同时生效） */
export function addPhotoHook<K extends PhotoHookName>(name: K, fn: PhotoHookMap[K]): () => void {
  (hookListeners[name] as Set<PhotoHookMap[K]>).add(fn);
  return () => {
    (hookListeners[name] as Set<PhotoHookMap[K]>).delete(fn);
  };
}

function emitHook<K extends PhotoHookName>(name: K, ...args: Parameters<PhotoHookMap[K]>) {
  const all = [photoHooks[name], ...hookListeners[name]] as ((...a: Parameters<PhotoHookMap[K]>) => void)[];
  for (const fn of all) {
    try {
      fn(...args);
    } catch (e) {
      console.warn(`[星绘] photoHooks.${name} 出错：`, e);
    }
  }
}

/** 放掉一张占用的文件、缩略图、撤销栈 */
function forget(item: PhotoItem) {
  emitHook('removed', item.id);
  analyzer.drop(item.id);
  forgetPatches(item.id);
  files.delete(item.id);
  pasts.delete(item.id);
  thumbJobs.delete(item.id);
  revoke(item.thumb);
  revoke(item.done);
}

/** 丢掉当前张的会话与看片台上的照片（列表不动） */
function dropPhoto() {
  clearDevTimers();
  abortAdvice();
  finishAnim();
  disposeSession();
  const old = get().photo;
  if (old) URL.revokeObjectURL(old.url);
  set({ photo: null, engine: 'none', engineNote: null, engineCode: null, report: null, size: null, fullSize: null, quality: null });
  setEngineNote(null, null);
}

/** 清空整批 */
function resetBatch() {
  dropPhoto();
  get().photos.forEach(forget);
  analyzer.clear();
  forgetRemoved();
  set({ photos: [], currentId: 0, past: [], auto: freshAuto(), ...defaultRecipe() });
  emitHook('reset');
}

// ———————————————— 规则配方与 AI 微调 ————————————————

/** 会话 → 规则保底要的事实（场景未知：店员还没有选场景的入口） */
function sessionFacts(session: FullSession): RecipeFacts {
  return factsFrom({ width: session.width, height: session.height, report: session.report, stats: session.stats });
}
/** 引擎刻度（0..1）的配方 → 界面刻度（0..100）。轮廓不归配方管，沿用当前值 */
function toSnap(r: FullRecipe, shape: number): Snapshot {
  const p = (v: number) => clamp(Math.round(v * 100), 0, 100);
  return { look: r.look, strength: p(r.strength), adjust: { even: p(r.even), blemish: p(r.blemish), light: p(r.light), glow: p(r.glow), shape } };
}
/** 界面刻度 → 引擎刻度（过范围锁） */
function toFull(s: Snapshot): FullRecipe {
  return clampRecipe({ engine: ENGINE_VERSION, look: s.look, strength: s.strength / 100, even: s.adjust.even / 100, blemish: s.adjust.blemish / 100, light: s.adjust.light / 100, glow: s.adjust.glow / 100, scene: null });
}
function ruleSnap(facts: RecipeFacts, shape: number): Snapshot {
  return toSnap(ruleRecipe(facts), shape);
}
const ADJ_KEYS = ['even', 'blemish', 'light', 'glow'] as const;
const FIELD_NAME: Record<'look' | 'strength' | (typeof ADJ_KEYS)[number], string> = { look: '风格', strength: '强度', even: '匀肤', blemish: '祛瑕', light: '补光', glow: '柔光' };
function sameSnap(a: Snapshot, b: Snapshot) {
  return a.look === b.look && a.strength === b.strength && ADJ_KEYS.every((k) => a.adjust[k] === b.adjust[k]);
}
/** b 相对 a 改了哪几项（中文名） */
function diffNames(a: Snapshot, b: Snapshot): string[] {
  const out: string[] = [];
  if (a.look !== b.look) out.push(FIELD_NAME.look);
  if (a.strength !== b.strength) out.push(FIELD_NAME.strength);
  for (const k of ADJ_KEYS) if (a.adjust[k] !== b.adjust[k]) out.push(FIELD_NAME[k]);
  return out;
}

// —— 数值过渡：约 400 ms 缓出，风格立即切换。用户一动手（或换照片、撤销）就直接落到终点 ——
const ANIM_MS = 400;
let anim: { raf: number; to: Snapshot } | null = null;
function finishAnim() {
  if (!anim) return;
  const { raf, to } = anim;
  anim = null;
  cancelAnimationFrame(raf);
  set({ look: to.look, strength: to.strength, adjust: { ...to.adjust, shape: get().adjust.shape } });
}
function animateTo(to: Snapshot) {
  finishAnim();
  const from = get();
  const f = { strength: from.strength, ...from.adjust };
  const t0 = performance.now();
  const lerp = (a: number, b: number, k: number) => Math.round(a + (b - a) * k);
  set({ look: to.look });
  const step = (now: number) => {
    if (!anim) return;
    const k = Math.min(1, (now - t0) / ANIM_MS);
    const e = 1 - (1 - k) ** 3;   // 缓出（三次）
    const shape = get().adjust.shape;
    set({
      strength: lerp(f.strength, to.strength, e),
      adjust: { even: lerp(f.even, to.adjust.even, e), blemish: lerp(f.blemish, to.adjust.blemish, e), light: lerp(f.light, to.adjust.light, e), glow: lerp(f.glow, to.adjust.glow, e), shape },
    });
    if (k < 1) anim.raf = requestAnimationFrame(step);
    else { anim = null; scheduleQc(); }
  };
  anim = { raf: requestAnimationFrame(step), to };
}

// —— 建议请求：同一时间最多一个，换照片、移除、导出、关掉功能时中断 ——
let adviceCtl: AbortController | null = null;
function abortAdvice() {
  adviceCtl?.abort();
  adviceCtl = null;
}

/**
 * 当前张出片之后调用：服务端可用、设置开着、这张还没请求过，就在空闲时编一张缩小预览，问一次建议。
 * 拿到后 mergeAdvice 合并进规则配方；用户没动过才平滑应用（进撤销栈），否则只记下「有建议但没应用」。
 * 任何失败都静默：维持规则配方，修图单如实写「没拿到建议」。
 */
async function advise(id: number, alive: () => boolean, session: FullSession) {
  if (!get().aiEnabled || get().auto.ai !== 'idle' || !get().auto.rule) return;
  if (!(await advisor.probe())) return;
  if (!alive() || !get().aiEnabled || get().auto.ai !== 'idle' || getSession(get().engineId) !== session) return;
  set({ auto: { ...get().auto, ai: 'pending' } });
  await idle();
  if (!alive() || get().auto.ai !== 'pending') return;
  const rule = get().auto.rule!;
  const base = toFull(rule);
  const facts = sessionFacts(session);
  const preview = await advisor.encodePreview(session);
  if (!alive() || get().auto.ai !== 'pending') return;
  if (!preview) {
    set({ auto: { ...get().auto, ai: 'failed' } });
    return;
  }
  abortAdvice();
  const ctl = new AbortController();
  adviceCtl = ctl;
  const reply = await advisor.requestAdvice(preview, facts, base, ctl.signal);
  if (adviceCtl === ctl) adviceCtl = null;
  if (ctl.signal.aborted || !alive() || get().currentId !== id || get().auto.ai !== 'pending') return;
  const auto = get().auto;
  if (!reply) {
    set({ auto: { ...auto, ai: 'failed' } });
    return;
  }
  const target = toSnap(mergeAdvice(base, reply.advice, facts), get().adjust.shape);
  const info = { reason: reply.reason, model: reply.model };
  if (sameSnap(target, rule)) {
    set({ auto: { ...auto, ...info, ai: 'unchanged', changed: [] } });
  } else if (auto.touched) {
    set({ auto: { ...auto, ...info, ai: 'kept', changed: diffNames(rule, target) } });
  } else {
    snapshot('ai');
    set({ auto: { ...get().auto, ...info, ai: 'applied', changed: diffNames(rule, target) } });
    animateTo(target);
  }
  refreshAfterAnim();
}
/** 过渡结束后重拍胶片条的成片缩略图 */
function refreshAfterAnim() {
  window.setTimeout(refreshDone, ANIM_MS + 50);
}

/** 撤回 AI 微调：回到规则配方（平滑过渡，可 ⌘Z），以后不再对这张应用 */
export function revertAi() {
  const { auto } = get();
  if (auto.ai !== 'applied' || !auto.rule) return;
  snapshot('ai-revert');
  set({ auto: { ...get().auto, ai: 'reverted' } });
  animateTo(auto.rule);
  refreshAfterAnim();
  toast('已撤回 AI 微调，回到规则配方');
}

/** 命令面板的「AI 微调：开/关」。关掉时中断进行中的请求（已应用的建议留着，可撤回） */
export function toggleAi() {
  const on = !get().aiEnabled;
  advisor.saveSetting(on);
  set({ aiEnabled: on });
  if (!on) {
    abortAdvice();
    const { auto } = get();
    if (auto.ai === 'pending') set({ auto: { ...auto, ai: 'idle' } });
  } else {
    const s = get();
    const session = getSession(s.engineId);
    const my = task;
    if (session && s.engine === 'ready' && s.phase === 'ready') void advise(s.currentId, () => my === task, session);
  }
  toast(on ? 'AI 微调已打开' : 'AI 微调已关闭');
}

/** 页面加载后调用一次：读设置、问服务端在不在。不在就什么也不显示 */
export function bootAdvisor() {
  set({ aiEnabled: advisor.settingOn() });
  void advisor.probe().then((ok) => {
    if (ok) set({ aiAvailable: true });
  });
}

/**
 * 批量导出时取某一张的配方：用户动过或已有规则配方的照常用它；从没打开过、也没动过的，
 * 按这次导出会话的实测算规则配方（和打开它时会得到的一样），并记到这张上。
 */
export function recipeForExport(id: number, session: FullSession): Recipe | null {
  const item = findItem(id);
  if (!item) return null;
  if (item.auto.touched || item.auto.rule) return item.recipe;
  const rule = ruleSnap(sessionFacts(session), item.recipe.adjust.shape);
  const recipe: Recipe = { ...item.recipe, look: rule.look, strength: rule.strength, adjust: rule.adjust };
  patchItem(id, { recipe, auto: { ...item.auto, rule, ruleFinal: true } });
  return recipe;
}

/** Worker 报告的分析阶段 → 显影的步骤（0 看懂这张照片、1 匀肤·祛瑕、2 补光；3 上色是 GPU 合成） */
const STAGE_STEP: Record<string, number> = { parse: 0, blemish: 1, relight: 2, encode: 2 };

/**
 * 切换到某一张：等它的缩略图（通常早已生成）→ 写回旧一张的配方、释放旧会话 →
 * 恢复新一张的配方、垫上缩略图进入显影态 → 取分析结果（缓存里有就直接用；没有就让 Worker 算预览档）→
 * 建 GPU 会话、出片 → 后台算精修档并换档 → 空闲时预处理其它张。
 * 显影的步骤跟着 Worker 的真实进度走。
 */
async function activate(id: number, keepPanel = false) {
  const my = ++task;
  const alive = () => my === task;
  await ensureThumb(id);
  if (!alive()) return;
  const item = findItem(id);
  const file = files.get(id);
  if (!item || !file) {
    // 这张打不开、已被移出：留在原来那张；原来那张也没有了就换到第一张或回到空状态
    if (findItem(get().currentId)) return;
    const first = get().photos[0];
    if (first) void activate(first.id);
    else set({ phase: 'empty', currentId: 0 });
    return;
  }

  // —— 同步提交：从这里开始，store 顶层属于新一张 ——
  stash();
  dropPhoto();
  const r = item.recipe;
  set({
    currentId: id,
    look: r.look, strength: r.strength, adjust: r.adjust, personOn: r.personOn,
    past: pasts.get(id) ?? [],
    auto: item.auto,
    photo: { url: URL.createObjectURL(file), name: item.name, ratio: item.ratio ?? 0.8, cover: item.thumb },
    engine: 'working',
    engineId: my,
    phase: 'developing', devStep: 0, comparing: false, split: false, zoomed: false,
    ...(keepPanel ? {} : { panel: null }),
  });
  patchItem(id, { status: 'working' });
  analyzer.focus(id);

  const t0 = performance.now();
  try {
    const prof = device();
    if (!prof) throw deviceError();
    analyzer.configure(prof.previewEdge, prof.fullEdge);
    // 1. 分析结果：缓存里最好的一档；没有就让 Worker 算预览档（进度回调驱动显影步骤）
    let a = analyzer.cached(id, 'full') ?? analyzer.cached(id, 'preview');
    const fromCache = !!a;
    if (!a) a = await analyzer.want(id, file, 'preview', PRIO.current, (stage) => alive() && set({ devStep: STAGE_STEP[stage] ?? 0 }));
    if (!alive()) return;
    const tA = performance.now();
    // 缩略图的比例有取整误差：用真实尺寸校正（差得多才动，免得画框抖一下）
    const ratio = a.width / a.height;
    const ph = get().photo;
    if (ph && Math.abs(ph.ratio - ratio) / ratio > 0.004) set({ photo: { ...ph, ratio } });

    // 2. GPU 会话
    const session = openSession(a, id);
    if (!alive()) return releaseSession(session);
    setSession(my, session);
    const tG = performance.now();
    // 规则配方：和「引擎就绪」在同一次 set 里提交，第一张成片就是按它画的（不先画 70 再跳）
    let ruled: Partial<State> = {};
    const auto0 = get().auto;
    if (!auto0.rule) {
      const rule = ruleSnap(sessionFacts(session), get().adjust.shape);
      ruled = { auto: { ...auto0, rule, ruleFinal: session.measured } };
      if (!auto0.touched) ruled = { ...ruled, look: rule.look, strength: rule.strength, adjust: rule.adjust };
    }
    set({
      engine: 'ready', report: session.report, size: { width: session.width, height: session.height },
      fullSize: analyzer.fullSize(id), quality: session.tier, rev: session.rev, devStep: 3, ...ruled,
    });
    patchItem(id, { status: 'ready', report: session.report });
    recovered();
    await twoFrames();
    if (!alive()) return;
    const tF = performance.now();
    const m: OpenMetrics = {
      name: item.name, cached: fromCache, firstTier: session.tier, analysisAt: tA - t0,
      analysisMs: fromCache ? 0 : a.timings.total, gpuMs: tG - tA, firstFrameAt: tF - t0, mainMs: tG - tA,
      fullAt: null, fullAnalysisMs: null, fullGpuMs: null, measureMs: null,
    };
    emitHook('opened', id, m.firstFrameAt);
    if (!fromCache) {
      await wait(120); // 只留一点让显影收尾，出片要快
      if (!alive()) return;
    }
    set({ phase: 'ready' });
    // 验证这套纹理在这块显卡上真能用（不阻塞主线程）；不行就降一级显卡方案重建
    // 换了照片就不必再等这一张的 GPU（等待循环每轮查一次；取消时抛出，由下面的 catch 按「已过期」丢弃）
    if (!(await verifySession(session, { cancelled: () => !alive() }))) {
      if (alive()) void activate(id, true);
      return;
    }
    if (!alive()) return;
    refreshDone();   // 胶片条的成片缩略图：成片出来以后再拍，不和首帧挤在一起
    // 修图单的实测（GPU 读回，同一张只做一次）：成片出来以后、浏览器空闲时再做，不挡出片
    await idle();
    if (!alive()) return;
    if (!session.measured) {
      const mt = await session.measureAsync({ cancelled: () => !alive() });
      if (!alive()) return;
      m.measureMs = mt.totalMs;
      set({ report: session.report });
      patchItem(id, { report: session.report });
    }
    // 规则配方定稿：色块、纹理有了实测，按完整事实再算一次；变了且用户没动过就平滑过渡过去（不进撤销栈）
    const auto1 = get().auto;
    if (auto1.rule && !auto1.ruleFinal) {
      const rule = ruleSnap(sessionFacts(session), get().adjust.shape);
      set({ auto: { ...auto1, rule, ruleFinal: true } });
      if (!auto1.touched && !sameSnap(rule, get())) animateTo(rule);
    }
    // 质检（按定稿后的参数；有过渡时等过渡结束）
    scheduleQc();
    // AI 微调：不等它，后台去问（不挡精修档）
    void advise(id, alive, session);

    // 3. 精修档（预览档就是最终结果时跳过）
    if (session.tier === 'preview' && !analyzer.isFinal(id)) {
      const full = await analyzer.want(id, file, 'full', PRIO.currentFull);
      if (!alive()) return;
      await upgrade(session, full, m, t0);
      if (!alive()) return;
    } else if (session.tier === 'preview') {
      const full = analyzer.cached(id, 'full');
      if (full && full !== a) await upgrade(session, full, m, t0);
    }
    recordOpen(my, m);
    // 4. 空闲预处理：从当前张往后，依次算其它张的预览档
    schedulePrefetch();
  } catch (e) {
    if (!alive()) return;
    recordError('打开照片', e);
    // 把真实报错留在页面上，方便排查（只含报错文字，不含图片）
    (window as { __xhError?: string }).__xhError = e instanceof Error ? `${e.name}: ${e.message}\n${e.stack ?? ''}`.slice(0, 2000) : String(e);
    const c = classifyError(e);
    if (c.kind === 'decode') {
      // 照片本身打不开
      dropPhoto();
      dropBroken(id);
      const first = get().photos[0];
      if (first) void activate(first.id);
      else set({ phase: 'empty', currentId: 0 });
      return;
    }
    if (e instanceof GpuLostError && lostRetries < LOST_RETRIES) {
      // 显卡上下文在建会话途中丢了：稍后重建（分析结果在缓存里，只重做 GPU 部分）
      scheduleRecover();
      return;
    }
    // 引擎不可用：说清楚原因（按错误类别，不猜报错文字）。
    // 真实照片不再走示意显影（假调色会让人误以为修好了），看片台显示原片，由模型修图接手；手绘示例仍在 loadSample 里走示意效果
    const note = fallbackReason(e);
    const code = reasonCode(e);
    console.warn('[星绘] 修图引擎不可用：', e);
    setEngineNote(note, code);
    set({ engine: 'failed', engineNote: note, engineCode: code });
    patchItem(id, { status: 'failed' });
    clearDevTimers();
    set({ phase: 'ready' });
    // 设备级的原因（没有图形加速、浏览器缺功能）由模型修图看片台的引导卡和修图方式开关下的说明讲清楚，
    // 这里不再弹一条内容相同的提示条；照片本身处理不了这类单张问题仍然提示
    if (c.kind !== 'gpu' && c.kind !== 'browser') toast(note);
  }
}

// ———— 显卡上下文丢失：提示，然后重建设备与当前张的会话 ————

/** 连续重建的次数上限（每次间隔加倍：0.4、0.8、1.6 秒） */
const LOST_RETRIES = 3;
let lostRetries = 0;
let recoverTimer = 0;
function scheduleRecover() {
  window.clearTimeout(recoverTimer);
  const delay = 400 * 2 ** lostRetries;
  lostRetries++;
  recoverTimer = window.setTimeout(() => {
    const { currentId, exporting } = get();
    if (!currentId || exporting || !findItem(currentId)) return;
    void activate(currentId, true);
  }, delay);
}
onGpuEvent((ev) => {
  if (ev.type !== 'lost') return;
  recordError('显卡', new GpuLostError(`webglcontextlost（第 ${ev.generation} 代设备）`));
  const { engine, currentId } = get();
  if (!currentId || (engine !== 'ready' && engine !== 'working')) return;
  toast('显卡连接中断了，正在恢复…');
  // 旧会话的纹理已经随上下文没了：先放掉，再重建
  disposeSession();
  scheduleRecover();
});
/** 恢复成功（当前张又出片了）：重置计数 */
function recovered() {
  if (lostRetries) {
    lostRetries = 0;
    toast('已恢复');
  }
}

/** 同一个会话换成精修档（下一帧看片台按新尺寸重画，观感不变） */
async function upgrade(session: FullSession, full: Analysis, m: OpenMetrics, t0: number) {
  // 先让出一帧：拖滑杆的那一帧不和换档挤在一起
  await new Promise<void>((r) => requestAnimationFrame(() => r()));
  if (getSession(get().engineId) !== session) return;
  const gpuMs = session.upgrade(patchedFor(get().currentId, full));
  set({ size: { width: session.width, height: session.height }, quality: session.tier, rev: session.rev, report: session.report });
  if (!(await verifySession(session))) {
    if (getSession(get().engineId) === session) void activate(get().currentId, true);
    return;
  }
  m.fullAt = performance.now() - t0;
  m.fullAnalysisMs = full.timings.total;
  m.fullGpuMs = gpuMs;
  refreshDone();
}

/** 当前张的精修档（导出前调用）：已经是精修档就直接返回；否则等它算完并换档。 */
export async function ensureFull(): Promise<FullSession | null> {
  const s = get();
  const session = getSession(s.engineId);
  const file = files.get(s.currentId);
  if (!session || !file || session.tier === 'full') return session;
  const fin = analyzer.cached(s.currentId, 'full');
  if (fin && fin.tier === 'preview') return session;   // 小图：预览档就是最终结果
  const full = await analyzer.want(s.currentId, file, 'full', PRIO.current);
  if (getSession(get().engineId) !== session) return null;
  const tierNow: string = session.tier;   // 等待期间 activate 可能已经换过档
  if (tierNow !== 'full' && full.tier === 'full') {
    session.upgrade(patchedFor(s.currentId, full));
    set({ size: { width: session.width, height: session.height }, quality: session.tier, rev: session.rev, report: session.report });
  }
  return session;
}

// 补丁（engine.ts）：坐标以精修档为准，贴之前先等精修档；贴完 / 撤回后会话换了一套纹理，界面按 rev 重画
engineHooks.ensureFull = ensureFull;
rebuildHooks.onRebuilt = (session) => {
  if (getSession(get().engineId) !== session) return;
  set({ rev: session.rev, report: session.report });
  refreshDone();
  scheduleQc();
};

/** 空闲时排上其它张的预览档（当前张之后的先排） */
function schedulePrefetch() {
  const { photos, currentId } = get();
  const i = photos.findIndex((p) => p.id === currentId);
  const order = [...photos.slice(i + 1), ...photos.slice(0, Math.max(0, i))];
  analyzer.prefetch(order.filter((p) => files.has(p.id) && p.status !== 'failed').map((p) => ({ key: p.id, blob: files.get(p.id)! })));
}

// 后台预处理完一张：胶片条状态点从「等待」变「已预处理」；被缓存淘汰时退回「等待」
analyzer.hooks.onCached = (key, tier) => {
  const item = findItem(key);
  if (item && tier === 'preview' && item.status === 'waiting') patchItem(key, { status: 'prepped' });
};
analyzer.hooks.onEvicted = (key) => {
  const item = findItem(key);
  if (item && item.status === 'prepped') patchItem(key, { status: 'waiting' });
};

/** 应用启动后空闲时调用：建图形上下文并分档、提交着色器编译、让 Worker 预热 JIT。都不阻塞界面太久。 */
export function bootEngine() {
  const go = () => {
    const prof = device();
    if (!prof) return;
    analyzer.configure(prof.previewEdge, prof.fullEdge);
    try {
      warmGpu();
    } catch {
      // 预编译失败不要紧：第一次用到时再编译（并报错）
    }
    analyzer.warm();
  };
  if ('requestIdleCallback' in window) window.requestIdleCallback(go, { timeout: 800 });
  else setTimeout(go, 200);
}

/**
 * 加入照片（拖入、选择）。不是图片的文件跳过并提示跳过了几个。
 * 已经有一批时追加到末尾，并切到新加入的第一张；否则开始新的一批。
 */
export function addFiles(list: readonly File[]) {
  const imgs = list.filter((f) => f.type.startsWith('image/'));
  const skipped = list.length - imgs.length;
  if (!imgs.length) return toast(skipped > 1 ? `这 ${skipped} 个文件都不是图片` : '这不是一张图片，换一个文件试试');
  if (!get().photos.length) resetBatch();
  const items: PhotoItem[] = imgs.map((file) => {
    const id = nextId++;
    files.set(id, file);
    return { id, name: file.name, status: 'waiting', thumb: null, done: null, ratio: null, recipe: defaultRecipe(), report: null, auto: freshAuto() };
  });
  const before = get().photos.length;
  set({ photos: [...get().photos, ...items] });
  if (skipped) toast(`跳过了 ${skipped} 个不是图片的文件`);
  else if (before && items.length > 1) toast(`加入了 ${items.length} 张`);
  void activate(items[0]!.id);
  void pumpThumbs();
}

/**
 * 「用示例看看」：内置示例照片（开发阶段用的是用户本人同意提供的自拍，以后会换）走真引擎，文件名显示「示例人像」。
 *   单文件预览（scripts/build-preview.cjs）把照片内联成 data URL 放在 window.__XH_SAMPLE__；构建时没有示例照片则为 null。
 *   vite 下没有这个变量，取 /samples/sample.jpg（apps/web/public/samples/）。
 * 取不到（或不是图片）时退回手绘占位图（只有示意效果）。
 */
export function loadSample() {
  const injected = (window as unknown as { __XH_SAMPLE__?: string | null }).__XH_SAMPLE__;
  const src = typeof injected === 'string' && injected ? injected : injected === undefined ? '/samples/sample.jpg' : null;
  const demo = () => {
    // 手绘占位图：只有示意效果
    task++;
    resetBatch();
    developDemo();
  };
  if (!src) return demo();
  const my = ++task;
  fetch(src)
    .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
    .then((b) => {
      if (my !== task) return;
      if (!b.type.startsWith('image/') && !src.startsWith('data:image/')) return demo();
      resetBatch();
      addFiles([new File([b], '示例人像', { type: b.type.startsWith('image/') ? b.type : 'image/jpeg' })]);
    })
    .catch(() => {
      if (my === task) demo();
    });
}

/** 兼容单张的入口 */
export function loadFile(file: File | undefined | null) {
  if (file) addFiles([file]);
}

/** 选择照片（可多选）。已经有一批时就是「追加照片」。 */
export function pickFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.multiple = true;
  input.onchange = () => addFiles(Array.from(input.files ?? []));
  input.click();
}

// ———— 批量操作 ————

const currentIndex = () => get().photos.findIndex((p) => p.id === get().currentId);

/** 切到指定的一张 */
export function selectPhoto(id: number) {
  if (id === get().currentId || !findItem(id)) return;
  void activate(id);
}
/** 上一张 / 下一张（到头不循环） */
export function stepPhoto(dir: 1 | -1) {
  const { photos } = get();
  const next = photos[currentIndex() + dir];
  if (photos.length > 1 && next) void activate(next.id);
  // 翻到头了说一声，免得以为按键没反应
  else if (photos.length > 1) toast(dir > 0 ? '已经是最后一张' : '已经是第一张');
}

/** 最近一次移除的那张，供提示条上的「撤销」放回（只保留一层） */
let removed: { item: PhotoItem; file: File; past: Snapshot[]; index: number } | null = null;
function forgetRemoved() {
  if (!removed) return;
  emitHook('removed', removed.item.id);
  revoke(removed.item.thumb);
  revoke(removed.item.done);
  removed = null;
}

/** 移除当前张（至少两张时）。不弹确认框：提示条上可以撤销。 */
export function removeCurrent() {
  const { photos } = get();
  const i = currentIndex();
  const item = photos[i];
  if (photos.length < 2 || !item) return;
  stash();
  const kept = findItem(item.id)!; // stash 后带着最新配方
  forgetRemoved();
  removed = { item: { ...kept, status: kept.report ? 'ready' : kept.status === 'failed' ? 'failed' : 'waiting' }, file: files.get(item.id)!, past: pasts.get(item.id) ?? [], index: i };
  files.delete(item.id);
  pasts.delete(item.id);
  thumbJobs.delete(item.id);
  const rest = photos.filter((p) => p.id !== item.id);
  const next = rest[i] ?? rest[i - 1]!;
  set({ photos: rest, currentId: 0 });
  void activate(next.id);
  toast(`已移除「${item.name}」`, { label: '撤销', run: undoRemove });
}

function undoRemove() {
  const r = removed;
  if (!r) return;
  removed = null;
  files.set(r.item.id, r.file);
  pasts.set(r.item.id, r.past);
  if (r.item.thumb) thumbJobs.set(r.item.id, Promise.resolve());
  const photos = [...get().photos];
  photos.splice(Math.min(r.index, photos.length), 0, r.item);
  set({ photos });
  void activate(r.item.id);
}

/** 把当前张的风格、强度、滑杆、人物开关同步到这一批的每一张 */
export function applyToAll() {
  const { photos, currentId } = get();
  if (photos.length < 2) return;
  const recipe = currentRecipe();
  finishAnim();
  // 店员亲手定的配方：每张都记为「动过」，之后规则定稿和 AI 建议都不覆盖它
  const auto = { ...get().auto, touched: true };
  set({
    auto,
    photos: photos.map((p) => {
      if (p.id === currentId) return { ...p, recipe, auto };
      revoke(p.done); // 旧配方的成片缩略图作废，胶片条退回原片缩略图
      return { ...p, recipe, done: null, auto: { ...p.auto, touched: true } };
    }),
  });
  toast(`已应用到 ${photos.length} 张`);
}

/** 打开导出面板并选好范围 */
export function openExport(scope: 'one' | 'all') {
  set({ panel: 'export', exportScope: scope });
}

/** 批量导出开始：写回当前张、作废进行中的切换、释放当前会话（导出时逐张建会话，同一时间只留一个） */
export function suspendForExport() {
  task++;
  abortAdvice();
  stash();
  clearDevTimers();
  disposeSession();
  set({ exporting: true });
}
/** 批量导出结束：回到原来那张，重建它的会话 */
export function resumeAfterExport() {
  set({ exporting: false });
  const id = get().currentId;
  // 导出面板自己会在报告结果后关掉，这里不动它
  if (findItem(id)) void activate(id, true);
}

export function backToEmpty() {
  task++;
  resetBatch();
  set({ phase: 'empty', panel: null, split: false, zoomed: false, comparing: false });
}

/** 应用卸载时调用：释放会话，丢弃进行中的任务 */
export function teardown() {
  task++;
  resetBatch();
}
export function finishIntro() {
  if (get().intro) set({ intro: false });
}
export function replayIntro() {
  set({ intro: true, panel: null, introRun: get().introRun + 1 });
}
