// 分析调度：把「解析、祛瑕、补光拟合」这些 CPU 重活交给 Worker，按优先级一次跑一个，结果按张缓存。
//
// 优先级（数字小的先跑；正在跑的任务遇到更急的会在下一个检查点被取消、稍后重跑）：
//   0 当前张的预览档 → 1 当前张的精修档 → 2 导出 → 3 其它张的预览档（空闲预处理）→ 4 预热
// 缓存：每张照片的预览档、精修档分析结果（原片与祛瑕图的 RGBA8、补光增益小图、统计、斑点）。
//   总量上限 CACHE_LIMIT，超了按最近最少使用淘汰：先淘汰精修档，预览档尽量留着（切回来至少能立刻出预览）；
//   当前张永远不淘汰。
// 执行端的三层回退（每层失败的原因记进 workerHistory，诊断信息里能看到）：
//   1. 模块 Worker：vite 构建是 new Worker(new URL('./analyze.worker.ts', import.meta.url), { type: 'module' })；
//      esbuild 构建（单文件、build-static）用注入的源码建 Blob URL，以模块方式加载。
//   2. 经典 Worker：同一份注入的源码按经典脚本加载（vite 构建没有内联源码，跳过这一层）。
//   3. 主线程分段执行（各段之间让出主线程，功能不变，只是会卡一些）。?worker=0 直接用这一层。
// 每个 Worker 建好后要在 READY_TIMEOUT_MS 内回「ready」握手，否则（构造抛错、onerror、超时不回）换下一层；
// 握手里带着 Worker 自己能不能解码缩放（OffscreenCanvas 2D、createImageBitmap 的选项），不能就由主线程解码后把像素交给它。
import { analysisBytes, EngineError, type Analysis, type EngineErrorKind, type Tier } from '@xinghui/engine';
import { Aborted, predecode, runJob, type BitmapHolder, type JobRequest, type JobResult } from './analyzeJob';
import type { FromWorker, ToWorker, WorkerCaps } from './analyze.worker';

export const PRIO = { current: 0, currentFull: 1, export: 2, background: 3, warmup: 4 } as const;
/** Worker 启动握手的等待上限（毫秒） */
export const READY_TIMEOUT_MS = 2000;
type Prio = (typeof PRIO)[keyof typeof PRIO];

/** 分析结果缓存的总量上限（字节）。按张估算：预览档约 宽×高×8，精修档同理 */
export const CACHE_LIMIT = 256 * 1024 * 1024;
/** 预热轮数：在合成人像上把两档分析跑几遍，让 JIT 先编译好热点 */
export const WARMUP_ROUNDS = 3;

// esbuild（scripts/build-preview.cjs）把 Worker 的打包结果以字符串注入这里；vite 下不存在
declare const __XH_WORKER_SRC__: string | undefined;

interface Waiter { tier: Tier; resolve(a: Analysis): void; reject(e: unknown): void }
interface Job {
  id: number;
  key: number;
  blob: Blob;
  tier: Tier;
  prio: Prio;
  waiters: Waiter[];
  onStage: ((stage: string) => void) | null;
  queuedAt: number;
  startedAt: number;
  /** 在 Worker 失败后改到主线程重跑过 */
  retried: boolean;
  /** 导出档的长边 */
  exportEdge?: number;
}
interface Entry { preview?: Analysis; full?: Analysis; single: boolean; srcW: number; srcH: number; bytes: number }

/** 一次任务的记录（调试句柄与性能测试读） */
export interface JobLog { key: number; tier: Tier; prio: number; mode: 'worker' | 'main'; waitMs: number; runMs: number; aborted: boolean; timings: Analysis['timings'][] }

let previewEdge = 1024;
let fullEdge = 2048;
let focusKey = 0;
let nextId = 1;
const queue: Job[] = [];
let running: Job | null = null;
const cache = new Map<number, Entry>();   // 插入顺序 = 最近使用顺序（取用时删了再放回末尾）
let cacheBytes = 0;
const log: JobLog[] = [];
let warmState: { ms: number; done: boolean } = { ms: 0, done: false };

/** 有新的预览档进缓存（空闲预处理完一张）/ 被淘汰时通知界面（改胶片条状态点） */
export const hooks = {
  onCached: (_key: number, _tier: Tier) => {},
  onEvicted: (_key: number) => {},
};

// ———— 执行端：Worker 或主线程 ————

type WorkerKind = 'module' | 'classic';
let mode: 'worker' | 'main' = 'worker';
let worker: Worker | null = null;
/** 当前 Worker 的状态：starting 等握手；ready 可以派活 */
let wstate: 'none' | 'starting' | 'ready' = 'none';
let wkind: WorkerKind | null = null;
let caps: WorkerCaps | null = null;
/** Worker 自己解不了码：主线程解码后把像素交给它 */
let pixelMode = false;
let readyTimer = 0;
/** 还没试过的层 */
let candidates: WorkerKind[] | null = null;
/** 每一层的尝试记录（诊断信息） */
const workerHistory: { kind: WorkerKind | 'main'; ok: boolean; reason: string; at: number }[] = [];

function forceMain(): boolean {
  try {
    return new URLSearchParams(location.search).get('worker') === '0';
  } catch {
    return false;
  }
}

function construct(kind: WorkerKind): Worker {
  if (typeof __XH_WORKER_SRC__ === 'string') {
    const url = URL.createObjectURL(new Blob([__XH_WORKER_SRC__], { type: 'text/javascript' }));
    try {
      return new Worker(url, kind === 'module' ? { type: 'module', name: '星绘分析' } : { name: '星绘分析' });
    } finally {
      // Worker 构造时已经开始取脚本；稍后再撤销 URL（立刻撤销在个别浏览器上会取不到）
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  }
  // vite：开发与正式构建都识别这个写法，把 Worker 单独打包成同源文件（本仓库的验收环境没有 vite，未实测这一支）
  return new Worker(new URL('./analyze.worker.ts', import.meta.url), { type: 'module', name: '星绘分析' });
}

/** 换下一层（失败原因记下）；没有了就转主线程 */
function nextLayer(reason: string): void {
  if (wkind) workerHistory.push({ kind: wkind, ok: false, reason, at: Date.now() });
  window.clearTimeout(readyTimer);
  if (worker) { worker.onmessage = null; worker.onerror = null; worker.terminate(); }
  worker = null; wstate = 'none'; wkind = null;
  // 正在 Worker 里跑的任务放回队列（换了执行端重跑）
  const r = running;
  running = null;
  if (r) { r.prio = Math.min(r.prio, PRIO.currentFull) as Prio; queue.push(r); }
  if (warmJob) warmJob = null;
  pump();
}

function ensureWorker(): void {
  if (mode === 'main' || wstate !== 'none') return;
  if (candidates === null) {
    candidates = typeof Worker === 'undefined' || forceMain() ? [] : typeof __XH_WORKER_SRC__ === 'string' ? ['module', 'classic'] : ['module'];
    if (typeof Worker === 'undefined') workerHistory.push({ kind: 'main', ok: true, reason: '浏览器没有 Worker', at: Date.now() });
    else if (forceMain()) workerHistory.push({ kind: 'main', ok: true, reason: '?worker=0 强制', at: Date.now() });
  }
  for (;;) {
    const kind = candidates.shift();
    if (!kind) {
      mode = 'main';
      if (workerHistory.length && workerHistory[workerHistory.length - 1]!.kind !== 'main') workerHistory.push({ kind: 'main', ok: true, reason: '各层 Worker 都不可用，改在主线程分段执行', at: Date.now() });
      console.warn('[星绘] 分析 Worker 不可用，改在主线程分段执行');
      return;
    }
    let w: Worker;
    try {
      w = construct(kind);
    } catch (e) {
      workerHistory.push({ kind, ok: false, reason: `构造失败：${e instanceof Error ? e.message : String(e)}`, at: Date.now() });
      continue;
    }
    worker = w; wkind = kind; wstate = 'starting';
    w.onmessage = (e: MessageEvent<FromWorker>) => onMessage(e.data);
    w.onerror = (e) => {
      // Worker 脚本本身出错（加载失败、语法、CSP 拦截、不支持的特性）：换下一层
      e.preventDefault();
      if (worker === w) nextLayer(`onerror：${e.message || '脚本加载或执行失败'}`);
    };
    readyTimer = window.setTimeout(() => {
      if (worker === w && wstate === 'starting') nextLayer(`${READY_TIMEOUT_MS} ms 内没有回握手`);
    }, READY_TIMEOUT_MS);
    return;
  }
}

function onReady(c: WorkerCaps): void {
  window.clearTimeout(readyTimer);
  wstate = 'ready';
  caps = c;
  pixelMode = !c.offscreen2d || !c.bitmapOptions;
  workerHistory.push({ kind: wkind!, ok: true, reason: pixelMode ? `可用；Worker 里${!c.offscreen2d ? '没有 OffscreenCanvas 2D' : 'createImageBitmap 不支持选项'}，由主线程解码` : '可用', at: Date.now() });
  pump();
}

const post = (m: ToWorker, transfer: Transferable[] = []) => worker!.postMessage(m, transfer);

// 主线程模式的取消标记与位图
const mainCancel = new Set<number>();
const mainBitmap: BitmapHolder = { cur: null };
const mainCores = new Map();

/** 主线程分段执行：每段之间让出（setTimeout 0），并检查取消 */
const mainCheckpoint = (job: Job) => async (stage: string) => {
  job.onStage?.(stage);
  await new Promise<void>((r) => setTimeout(r, 0));
  if (mainCancel.has(job.id)) throw new Aborted();
};

function runOnMain(job: Job): void {
  const req = request(job);
  runJob(req, mainCores, mainBitmap, mainCheckpoint(job), (r) => onResult(job, r), true)
    .then(() => finish(job, false))
    .catch((e) => {
      if (e instanceof Aborted) return finish(job, true);
      fail(job, e);
    })
    .finally(() => mainCancel.delete(job.id));
}

function request(job: Job): JobRequest {
  // 解码好的整张位图只为当前张的「预览档 → 精修档」留着；其它情况用完就关，免得大照片的位图常驻内存
  return { id: job.id, key: job.key, blob: job.blob, tier: job.tier, previewEdge, fullEdge, exportEdge: job.exportEdge, close: job.tier !== 'preview' || job.prio >= PRIO.export };
}

// ———— 消息 ————

function onMessage(m: FromWorker): void {
  if (m.type === 'ready') return onReady(m.caps);
  if (warmJob && m.id === warmJob.id) {
    if (m.type === 'warm') warmState = { ms: m.ms, done: true };
    if (m.type === 'warm' || m.type === 'aborted' || m.type === 'error') { warmJob = null; pump(); }
    return;
  }
  const job = running && running.id === m.id ? running : null;
  if (!job) return;
  if (m.type === 'stage') job.onStage?.(m.stage);
  else if (m.type === 'result') onResult(job, m.result);
  else if (m.type === 'done') finish(job, false);
  else if (m.type === 'aborted') finish(job, true);
  else if (m.type === 'error') fail(job, new EngineError(m.kind as EngineErrorKind, m.code, m.message));
}

function onResult(job: Job, r: JobResult): void {
  const a = r.analysis;
  if (a.tier === 'export') {
    // 导出档只给等它的人，不进缓存（太大，用一次就扔）
    logJob(job, a);
    job.waiters = job.waiters.filter((w) => (w.tier === 'export' ? (w.resolve(a), false) : true));
    return;
  }
  put(r.key, a, r.single, r.srcW, r.srcH);
  logJob(job, a);
  // 同一张的其它等待者（排队中的预览档请求）也一并满足
  for (const j of [job, ...queue.filter((q) => q.key === r.key)]) {
    j.waiters = j.waiters.filter((w) => {
      const got = w.tier === a.tier || (r.single && w.tier !== 'export') ? a : null;
      if (got) w.resolve(got);
      return !got;
    });
  }
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.key === r.key && !queue[i]!.waiters.length && covered(queue[i]!)) queue.splice(i, 1);
  hooks.onCached(r.key, a.tier);
}

function logJob(job: Job, a: Analysis | null, aborted = false): void {
  const last = log[log.length - 1];
  if (last && last.key === job.key && last.tier === job.tier && !last.aborted && a) { last.timings.push(a.timings); return; }
  log.push({ key: job.key, tier: job.tier, prio: job.prio, mode, waitMs: job.startedAt - job.queuedAt, runMs: performance.now() - job.startedAt, aborted, timings: a ? [a.timings] : [] });
  while (log.length > 40) log.shift();
}

function finish(job: Job, aborted: boolean): void {
  if (running !== job) return;
  running = null;
  const last = log[log.length - 1];
  if (last && last.key === job.key && last.tier === job.tier) last.runMs = performance.now() - job.startedAt;
  if (aborted) {
    logJob(job, null, true);
    // 被更急的任务挤掉：还有人等就放回队列
    if (job.waiters.length || job.prio === PRIO.background) queue.push(job);
  } else {
    warmState.done = true;   // 跑完过一个真任务，JIT 已经热了，不用再预热
    // 正常结束：还没拿到结果的等待者从缓存里取
    for (const w of job.waiters) {
      const a = cached(job.key, w.tier);
      if (a) w.resolve(a);
      else w.reject(new Error('分析结果已被淘汰'));
    }
    job.waiters = [];
  }
  pump();
}

function fail(job: Job, e: unknown): void {
  if (running !== job) return;
  running = null;
  if (mode === 'worker' && e instanceof EngineError && (e.code === 'worker-no-offscreen' || e.code === 'worker-bitmap-options') && !pixelMode) {
    // Worker 自己解不了码：以后由主线程解码、Worker 只做分析
    pixelMode = true;
    workerHistory.push({ kind: wkind ?? 'module', ok: true, reason: `Worker 解码失败（${e.code}），改由主线程解码`, at: Date.now() });
    queue.push(job);
    pump();
    return;
  }
  if (e instanceof EngineError && e.kind === 'decode') {
    // 照片本身坏了：换执行端也没用
    for (const w of job.waiters) w.reject(e);
    pump();
    return;
  }
  if (mode === 'worker' && !job.retried) {
    // Worker 里失败（可能是这个浏览器的 Worker 缺 OffscreenCanvas 之类）：在主线程上再试一次
    job.retried = true;
    job.startedAt = performance.now();
    running = job;
    const req = request(job);
    runJob(req, mainCores, mainBitmap, mainCheckpoint(job), (r) => onResult(job, r), true)
      .then(() => {
        // 主线程能做、Worker 做不了：以后都在主线程做
        console.warn('[星绘] 分析 Worker 不可用，改在主线程分段执行：', e);
        workerHistory.push({ kind: wkind ?? 'module', ok: false, reason: `任务在 Worker 里失败、主线程成功：${e instanceof Error ? e.message : String(e)}`, at: Date.now() });
        mode = 'main'; worker?.terminate(); worker = null; wstate = 'none';
        finish(job, false);
      })
      .catch((e2) => {
        running = null;
        for (const w of job.waiters) w.reject(e2);
        pump();
      });
    return;
  }
  for (const w of job.waiters) w.reject(e);
  pump();
}

// ———— 调度 ————

/** 这个任务要的东西是否已经在缓存里 */
function covered(job: Job): boolean {
  return !!cached(job.key, job.tier);
}

let warmJob: { id: number } | null = null;

function pump(): void {
  ensureWorker();
  // 过期的后台任务（缓存里已经有了）直接丢掉
  for (let i = queue.length - 1; i >= 0; i--) if (covered(queue[i]!)) { const j = queue.splice(i, 1)[0]!; finishCovered(j); }
  queue.sort((a, b) => a.prio - b.prio || a.queuedAt - b.queuedAt);
  const next = queue[0];
  if (running) {
    if (next && next.prio < running.prio) cancelRunning();
    return;
  }
  if (warmJob) {
    // 预热正在跑：来了真任务就取消预热
    if (next) { cancelId(warmJob.id); }
    return;
  }
  if (!next) return;
  // Worker 还在握手：等它（超时会换下一层）
  if (mode === 'worker' && wstate !== 'ready') return;
  queue.shift();
  running = next;
  next.startedAt = performance.now();
  if (mode === 'worker' && worker) dispatch(next);
  else runOnMain(next);
}

/** 派给 Worker；pixelMode 时先在主线程解码，像素 transfer 过去 */
function dispatch(job: Job): void {
  const req = request(job);
  if (!pixelMode) return post({ type: 'job', req });
  const w = worker;
  predecode(req).then((pre) => {
    if (running !== job || worker !== w || !w) return;
    post({ type: 'job', req: { ...req, pre } }, pre.images.map((i) => i.rgba.buffer as ArrayBuffer));
  }, (e) => fail(job, e));
}

function finishCovered(job: Job): void {
  for (const w of job.waiters) {
    const a = cached(job.key, w.tier);
    if (a) w.resolve(a);
  }
}

function cancelId(id: number): void {
  if (mode === 'worker' && worker && wstate === 'ready') post({ type: 'cancel', id });
  else mainCancel.add(id);
}

function cancelRunning(): void {
  if (running) cancelId(running.id);
}

/**
 * 要一张照片某一档的分析结果。缓存里有就立刻给；同一张同一档已在排队就合并（并按更急的优先级）。
 * @param onStage 进入某一段时回调（parse / blemish / relight / encode），显影进度用
 */
export function want(key: number, blob: Blob, tier: Tier, prio: Prio, onStage?: (stage: string) => void, exportEdge?: number): Promise<Analysis> {
  const hit = tier === 'export' ? null : cached(key, tier);
  if (hit) { touch(key); return Promise.resolve(hit); }
  return new Promise<Analysis>((resolve, reject) => {
    const w: Waiter = { tier, resolve, reject };
    let job = tier === 'export' ? null : running && running.key === key && (running.tier === tier || tier === 'preview') ? running : queue.find((j) => j.key === key && j.tier === tier) ?? null;
    if (job) {
      job.waiters.push(w);
      if (prio < job.prio) job.prio = prio;
      if (onStage) job.onStage = onStage;
    } else {
      job = { id: nextId++, key, blob, tier, prio, waiters: [w], onStage: onStage ?? null, queuedAt: performance.now(), startedAt: 0, retried: false, exportEdge };
      queue.push(job);
    }
    pump();
  });
}

/** 原图尺寸（解码过才知道） */
export function sourceSize(key: number): { width: number; height: number } | null {
  const e = cache.get(key);
  return e ? { width: e.srcW, height: e.srcH } : null;
}

/** 已缓存的结果（精修档：小图的预览档就是精修档） */
export function cached(key: number, tier: Tier): Analysis | null {
  const e = cache.get(key);
  if (!e || tier === 'export') return null;
  if (tier === 'preview') return e.preview ?? null;
  return e.full ?? (e.single ? e.preview ?? null : null);
}

/** 这张照片精修档的尺寸（知道原图尺寸后才有） */
export function fullSize(key: number): { width: number; height: number } | null {
  const e = cache.get(key);
  if (!e) return null;
  const k = Math.min(1, fullEdge / Math.max(e.srcW, e.srcH));
  return { width: Math.max(1, Math.round(e.srcW * k)), height: Math.max(1, Math.round(e.srcH * k)) };
}

/** 这张已经有最终（精修）结果，或者小到不需要精修档 */
export function isFinal(key: number): boolean {
  const e = cache.get(key);
  return !!e && (!!e.full || e.single);
}

/** 切到某一张：其它张的任务降为后台优先级，进度回调也不再给 */
export function focus(key: number): void {
  focusKey = key;
  for (const j of queue) if (j.key !== key && j.prio < PRIO.background) { j.prio = PRIO.background; j.onStage = null; }
  if (running && running.key !== key && running.prio < PRIO.background) { running.prio = PRIO.background; running.onStage = null; }
  pump();
}

/** 空闲预处理：给这些照片排上预览档（后台优先级、一次一张，用户一操作就让路） */
export function prefetch(items: readonly { key: number; blob: Blob }[]): void {
  for (const it of items) {
    if (cached(it.key, 'preview') || queue.some((j) => j.key === it.key) || running?.key === it.key) continue;
    queue.push({ id: nextId++, key: it.key, blob: it.blob, tier: 'preview', prio: PRIO.background, waiters: [], onStage: null, queuedAt: performance.now(), startedAt: 0, retried: false });
  }
  pump();
}

/** 去掉一张（移出这一批）：缓存、排队中的任务、Worker 里的核心结果 */
export function drop(key: number): void {
  const e = cache.get(key);
  if (e) { cacheBytes -= e.bytes; cache.delete(key); }
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.key === key) queue.splice(i, 1)[0]!.waiters.forEach((w) => w.reject(new Error('照片已移除')));
  if (running?.key === key) cancelRunning();
  if (mode === 'worker' && worker && wstate === 'ready') post({ type: 'forget', key });
  else mainCores.delete(key);
}

/** 清空（开始新的一批） */
export function clear(): void {
  for (const k of [...cache.keys()]) drop(k);
  for (const j of queue.splice(0)) j.waiters.forEach((w) => w.reject(new Error('已清空')));
}

/** 设定两档长边（由设备分档决定）。改了以后旧的精修档结果作废 */
export function configure(preview: number, full: number): void {
  if (preview === previewEdge && full === fullEdge) return;
  previewEdge = preview;
  fullEdge = full;
  clear();
}

/** 在 Worker 里预热（主线程模式下不预热：会卡界面）。有真任务来时预热会被取消。 */
export function warm(): void {
  ensureWorker();
  if (mode !== 'worker' || !worker || wstate !== 'ready' || warmState.done || warmJob || running || queue.length) return;
  warmJob = { id: nextId++ };
  post({ type: 'warmup', id: warmJob.id, rounds: WARMUP_ROUNDS });
}

// ———— 缓存 ————

function touch(key: number): void {
  const e = cache.get(key);
  if (e) { cache.delete(key); cache.set(key, e); }
}

function put(key: number, a: Analysis, single: boolean, srcW: number, srcH: number): void {
  let e = cache.get(key);
  if (!e) { e = { single, srcW, srcH, bytes: 0 }; cache.set(key, e); }
  else touch(key);
  const old = a.tier === 'preview' ? e.preview : e.full;
  if (old) { cacheBytes -= analysisBytes(old); e.bytes -= analysisBytes(old); }
  // 同一张的两档共用 GPU 端算过的东西
  const other = a.tier === 'preview' ? e.full : e.preview;
  if (other?.gpu) a.gpu = { ...other.gpu, ...a.gpu };
  if (a.tier === 'preview') e.preview = a; else e.full = a;
  e.single = single;
  const b = analysisBytes(a);
  e.bytes += b; cacheBytes += b;
  evict();
}

/** 超过上限时淘汰：先按最近最少使用淘汰别的张的精修档，还不够再淘汰预览档。当前张不动。 */
function evict(): void {
  if (cacheBytes <= CACHE_LIMIT) return;
  for (const [k, e] of cache) {
    if (cacheBytes <= CACHE_LIMIT) return;
    if (k === focusKey || !e.full) continue;
    const b = analysisBytes(e.full);
    e.full = undefined; e.bytes -= b; cacheBytes -= b;
  }
  for (const [k, e] of [...cache]) {
    if (cacheBytes <= CACHE_LIMIT) return;
    if (k === focusKey) continue;
    cacheBytes -= e.bytes;
    cache.delete(k);
    hooks.onEvicted(k);
  }
}

/** 调试与性能测试读的状态 */
export function analyzerInfo() {
  return {
    mode,
    workerKind: mode === 'worker' ? wkind : null,
    workerState: wstate,
    workerCaps: caps ? { ...caps } : null,
    pixelMode,
    workerHistory: workerHistory.map((h) => ({ ...h })),
    cacheBytes,
    cacheLimit: CACHE_LIMIT,
    entries: [...cache].map(([k, e]) => ({ key: k, preview: !!e.preview, full: !!e.full, single: e.single, bytes: e.bytes })),
    queue: queue.map((j) => ({ key: j.key, tier: j.tier, prio: j.prio })),
    running: running ? { key: running.key, tier: running.tier, prio: running.prio } : null,
    warm: { ...warmState, running: !!warmJob },
    log: log.map((l) => ({ ...l, timings: l.timings.map((t) => ({ ...t })) })),
  };
}
