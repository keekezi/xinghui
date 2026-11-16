// 模型修图的队列（方案 5.2–5.4、6.4）：提交、并发、取消、重试、结果待确认与核对；结果回来后裁到原片比例、比对、保脸合成、出版本。
//
// 状态机：queued → preparing → running → checking → done
//   running 时上游报错 / 服务端等满超时 → failed；断线 / 浏览器等满超时 → unconfirmed（只核对、不重发）
//   unconfirmed → 核对到成片 → checking；核对到失败 / 查不到 / 放弃 → failed
//   任何未结束的状态 → 取消 → cancelled（checking 很快结束，不打断）
//   failed / cancelled →「重做」→ 新的 queued（换新的 requestId）
// 用量流水：每一次真正发出的新请求记一条（ok / failed / cancelled，source 'mretouch'）；核对不记；
//   unconfirmed 有结论时才记，被放弃的记 failed、errorCode 'unconfirmed'；排队中就取消的没有发请求，不记。
// 定稿第 2 条：任务的 reshape 为真时，这一版默认不做保脸合成（只出模型原样），比对照常；结论为 mismatch 时理由里放中性的一句。
import { concurrencyCap } from '../account/store';
import { ApiError, type BillOp, cancelRetouch, explainError, fitToTarget, getHealth, newRequestId, resumeRetouch, retouchImage, targetSize, type GenResult, type Ratio } from '../api';
import { getFile, store as studio, toast } from '../state';
import { record } from '../txt2img/usage';
import { makeThumb } from '../txt2img/imaging';
import { REGION_PRESETS } from './catalog';
import { compile, isMonochrome, isMultiFace, isPortrait, normalizeSpec } from './compile';
import { addJobs, addVersion, approvedVersion, BATCH_LIMIT, mr, patchJob, patchVersion, photoState, removeJob, setService, storeEnv, uid, versionById } from './store';
import type { GuardReport, MJob, ModelSpec, ModelVersion, Region } from './types';
import { baseFromVersion, dropPrepared, localAvailable, prepareBase, prepareLocalBases, type BaseImage } from './base';
import { checkIdentity, decodeTo, guardSource, GUARD_REASON, warmGuard } from './guard';
import { keepFace } from './faceKeep';
import { alignFace, type Alignment } from './align';
import { compositeRegion, cropRegion, REGION_RULES, REGION_REJECT_TEXT, regionBox, regionTouchesFace, type RegionReject } from './region';
import { dropImages, getImage, keysFor, noteBatch, putImage, saveToAssets, trimMemory } from './versions';
import { cloneImage, yieldNow } from './pixels';

/** 核对的间隔：进入「结果待确认」后第 5、15、45、90 秒各自动核对一次 */
export const RETRY_DELAYS_MS: readonly number[] = [5000, 15000, 45000, 90000];

/** 可调参数（测试里改小；界面不用） */
export const runnerTuning = {
  retryDelays: RETRY_DELAYS_MS as readonly number[],
  /** 限流时服务端没给等待秒数就等这么久 */
  rateLimitWaitMs: 8000,
  /** 第二段（模型重画）的时间常数初值：带一张图约 22 秒（实测） */
  modelMs: 24000,
  /** 为真时记下每一版整理成片的分段耗时（runnerInfo().trace） */
  trace: false,
};
const traces: { jobId: string; marks: [string, number][] }[] = [];

const OPEN = new Set<MJob['status']>(['queued', 'preparing', 'running', 'checking', 'unconfirmed']);
const BUSY = new Set<MJob['status']>(['preparing', 'running', 'checking']);

/** 每个任务在内存里的运行时信息（不进 store） */
interface Rt {
  ctl: AbortController | null;
  cancelled: boolean;
  rank: number;
  notBefore: number;
  rateRetried: boolean;
  /** 批量本机成片预渲染还没好 */
  prepPending: boolean;
  regionPresetId: string | null;
  consentAt: number;
  base: BaseImage | null;
  /** 局部重做：选区在底图像素上的位置 */
  box: { x: number; y: number; w: number; h: number } | null;
  /** 发给服务端的比例（局部重做是裁块的宽高） */
  sendRatio: Ratio | null;
  checkAt: number;
  /** 轮到它整理成片的时刻 */
  checkStart: number;
  timers: number[];
  autoTries: number;
  reconciling: boolean;
  ledgered: boolean;
}
const rt = new Map<string, Rt>();
let checkChain: Promise<void> = Promise.resolve();
let rankSeq = 0;
/** 批量预渲染进度：批次号 → 已完成 / 总数 */
const prepProgress = new Map<string, { done: number; total: number }>();
/** 最近 5 次成功的模型耗时（毫秒，从发出到拿到结果） */
const recentMs: number[] = [];
/** 每张照片发到第几版了 */
const seqOf = new Map<number, number>();

const now = () => Date.now();
const jobById = (id: string) => mr.get().jobs.find((j) => j.id === id);

function newRt(extra: Partial<Rt> = {}): Rt {
  return {
    ctl: null, cancelled: false, rank: ++rankSeq, notBefore: 0, rateRetried: false, prepPending: false, regionPresetId: null, consentAt: now(),
    base: null, box: null, sendRatio: null, checkAt: 0, checkStart: 0, timers: [], autoTries: 0, reconciling: false, ledgered: false, ...extra,
  };
}

/** 幂等键：沿用 api.ts 的 newRequestId（16 个随机字节转 32 位十六进制）。每次新生成都换新的，核对沿用原来的 */
export { newRequestId };

function clearTimers(r: Rt) {
  for (const t of r.timers) clearTimeout(t);
  r.timers = [];
}

function ledger(job: MJob, status: 'ok' | 'failed' | 'cancelled', extra: { model?: string; provider?: string; fallback?: boolean; ms?: number; errorCode?: string | null } = {}) {
  const r = rt.get(job.id);
  if (r) { if (r.ledgered) return; r.ledgered = true; }
  void record({
    jobId: job.id, batchId: `mretouch-${job.batchId}`, source: 'mretouch', status, tier: job.spec.out,
    model: extra.model ?? '', provider: extra.provider ?? '', fallback: extra.fallback ?? false, ms: Math.max(0, Math.round(extra.ms ?? 0)), errorCode: extra.errorCode ?? null,
  }).catch((e: unknown) => console.warn('[星绘] 模型修图：这次没记进用量流水', e));
}

/** 服务端支持 requestId（断线后可以核对）。还没问过时问一次 /api/health */
async function idempotent(): Promise<boolean> {
  const s = mr.get().service;
  if (s) return s.idempotent;
  const h = await getHealth();
  if (h && !mr.get().service) {
    setService({ configured: h.image.configured, idempotent: !!h.image.idempotent, providers: h.image.providers.map((p) => ({ id: p.id, label: p.label, enabled: p.enabled })) });
  }
  return !!h?.image?.idempotent;
}

// ───────────── 提交 ─────────────

/**
 * 提交。照片 id 的顺序就是排队顺序。返回批次号；没有可提交的返回 null。
 * parentVersionId：「在这一版上继续」或局部重做的底版本；region：局部重做的选区（此时只能有一张照片）。
 * 界面负责先保证：已同意、compile().blockers 为空、生图已配置。函数内再查一遍，不满足时抛错。
 */
export function submit(photoIds: readonly number[], spec: ModelSpec, opts?: { parentVersionId?: string; region?: Region; regionPresetId?: string }): string | null {
  const s = mr.get();
  if (!s.consent) throw new Error('还没有勾选同意，照片不能发给生图服务。');
  if (s.service && !s.service.configured) throw new Error('生图还没有配置。');
  if (new Set(photoIds).size > BATCH_LIMIT) throw new Error(`一次最多 ${BATCH_LIMIT} 张，请分批提交。`);
  if (opts?.region && photoIds.length !== 1) throw new Error('局部重做一次只能做一张。');
  const norm = normalizeSpec(spec, { localAvailable: localAvailable() });
  const c = compile(norm, { region: !!opts?.region });
  if (c.blockers.length) throw new Error(c.blockers[0]);
  const ids = [...new Set(photoIds)].filter((id) => !!getFile(id) && !s.jobs.some((j) => j.photoId === id && OPEN.has(j.status)));
  if (!ids.length) return null;
  if (opts?.parentVersionId && !versionById(opts.parentVersionId)) throw new Error('底版本已经不在了。');
  const batchId = uid('b');
  const t = now();
  const names = new Map(studio.get().photos.map((p) => [p.id, p.name]));
  const jobs: MJob[] = ids.map((photoId) => ({
    id: uid('j'), batchId, photoId, photoName: names.get(photoId) ?? `照片 ${photoId}`,
    spec: norm, prompt: c.prompt, title: c.title, hash: c.hash,
    parentId: opts?.parentVersionId ?? null, region: opts?.region ?? null,
    status: 'queued', requestId: newRequestId(), attempts: 0,
    queuedAt: t, startedAt: 0, sentAt: 0, endedAt: 0, error: null, versionId: null,
    reshape: c.reshape, reshapeTerms: c.reshapeTerms,
  }));
  // 本机成片做底、不止一张（或不是当前张）：先统一预渲染，渲染期间这些任务不开始
  const needPrep = norm.base === 'local' && !opts?.parentVersionId && localAvailable() && (ids.length > 1 || ids[0] !== studio.get().currentId);
  for (const j of jobs) rt.set(j.id, newRt({ regionPresetId: opts?.regionPresetId ?? null, prepPending: needPrep }));
  addJobs(jobs);
  if (mr.get().service === null) void idempotent();
  if (needPrep) {
    prepProgress.set(batchId, { done: 0, total: ids.length });
    const alive = () => jobs.some((j) => jobById(j.id)?.status === 'queued');
    void prepareLocalBases(ids, (done, total) => prepProgress.set(batchId, { done, total }), () => !alive())
      .catch((e) => console.warn('[星绘] 模型修图：本机成片预渲染失败，改发原片', e))
      .finally(() => {
        prepProgress.delete(batchId);
        for (const j of jobs) { const r = rt.get(j.id); if (r) r.prepPending = false; }
        pump();
      });
  }
  pump();
  return batchId;
}

/** 用某一版的整套要求和底图再做一次 */
export function redo(versionId: string): string | null {
  const v = versionById(versionId);
  if (!v) return null;
  return submit([v.photoId], v.spec, { parentVersionId: v.parentId ?? undefined, region: v.region ?? undefined });
}

/** 用某一版的要求做其余还没有已通过版本的照片 */
export function applyToRest(versionId: string): string | null {
  const v = versionById(versionId);
  if (!v) return null;
  const ids = storeEnv.photoOrder().filter((id) => id !== v.photoId && !approvedVersion(id) && !!getFile(id));
  if (!ids.length) return null;
  return submit(ids, v.spec);
}

// ───────────── 调度 ─────────────

let pumpTimer = 0;
function pump(): void {
  const s = mr.get();
  if (s.paused) return;
  // 账号系统开着时，同时出图数不超过套餐上限（me.limits.concurrency）
  let slots = Math.min(s.concurrency, concurrencyCap()) - s.jobs.filter((j) => BUSY.has(j.status)).length;
  if (slots <= 0) return;
  const t = now();
  let wake = Infinity;
  const queued = s.jobs.filter((j) => j.status === 'queued').map((j) => ({ j, r: rt.get(j.id) })).filter((x) => !!x.r).sort((a, b) => a.r!.rank - b.r!.rank);
  for (const { j, r } of queued) {
    if (slots <= 0) break;
    if (r!.prepPending) continue;
    if (r!.notBefore > t) { wake = Math.min(wake, r!.notBefore); continue; }
    slots--;
    void run(j.id);
  }
  if (wake < Infinity) {
    clearTimeout(pumpTimer);
    pumpTimer = setTimeout(pump, Math.max(10, wake - t)) as unknown as number;
  }
}

async function run(id: string): Promise<void> {
  const job0 = jobById(id);
  const r = rt.get(id);
  if (!job0 || !r || job0.status !== 'queued') return;
  const ctl = new AbortController();
  r.ctl = ctl; r.cancelled = false; r.ledgered = false;
  patchJob(id, { status: 'preparing', startedAt: now(), attempts: job0.attempts + 1, error: null });
  const job = jobById(id)!;
  // 比对要用的分析结果在 Worker 里先算着，等模型的这半分钟里就好了
  if (isPortrait(job.spec)) warmGuard(job.photoId);
  // 1. 底图
  let send: Blob;
  let regionPx: { x: number; y: number; w: number; h: number; imageWidth: number; imageHeight: number } | undefined;
  try {
    const base = job.parentId ? await baseFromVersion(job.parentId) : await prepareBase(job.photoId, job.spec.base, ctl.signal);
    if (r.cancelled) return;
    r.base = base;
    if (job.region) {
      const c = await cropRegion(base.exact ?? base.blob, job.region);
      send = c.blob; r.box = c.box; r.sendRatio = { w: c.box.w, h: c.box.h };
      regionPx = { ...c.box, imageWidth: c.imageWidth, imageHeight: c.imageHeight };
    } else {
      send = base.blob; r.sendRatio = { w: base.source.width, h: base.source.height };
    }
  } catch (e) {
    if (r.cancelled) return;
    finishFailed(id, { code: 'base_failed', message: `底图没准备好：${explainError(e)}`, maybeBilled: false });
    return;
  }
  if (r.cancelled || !jobById(id)) return;
  // 2. 交给模型
  patchJob(id, { status: 'running', sentAt: now() });
  const svc = mr.get().service;
  let res: GenResult;
  try {
    res = await retouchImage({
      image: send, sourceRatio: r.sendRatio!, prompt: job.prompt, tier: job.spec.out, provider: job.spec.provider ?? undefined, signal: ctl.signal,
      requestId: svc && !svc.idempotent ? undefined : job.requestId,
      op: billOp(job), region: regionPx,
    });
  } catch (e) {
    if (r.cancelled) return;
    onSendError(id, e);
    return;
  }
  if (r.cancelled || !jobById(id)) { URL.revokeObjectURL(res.url); return; }
  await onResult(id, res);
}

/** 计费操作（方案 5.3）：局部重做按次；其余按档次——一键改造、精修、普修 */
export function billOp(job: Pick<MJob, 'spec' | 'region'>): BillOp {
  if (job.region) return 'region';
  if (job.spec.kind === 'transform') return 'mretouch_transform';
  return job.spec.tier === 'refined' ? 'mretouch_refined' : 'mretouch_standard';
}

/** 限流时服务端说的等待秒数（「请求太频繁，N 秒后再试」） */
function retryAfterMs(e: ApiError): number {
  const m = /(\d+)\s*秒/.exec(e.message) ?? (e.detail ? /(\d+)/.exec(e.detail) : null);
  return m ? Math.max(1, Number(m[1])) * 1000 : runnerTuning.rateLimitWaitMs;
}

/** 错误归类（方案 5.4）。导出给测试用 */
export function classify(e: unknown): { kind: 'retry' | 'unconfirmed' | 'failed' | 'cancelled' | 'hold' | 'busy'; code: string; maybeBilled: boolean; sent: boolean; message: string; pause?: boolean } {
  if (!(e instanceof ApiError)) {
    if (e instanceof DOMException && e.name === 'AbortError') return { kind: 'cancelled', code: 'aborted', maybeBilled: false, sent: false, message: '已取消。' };
    return { kind: 'failed', code: 'error', maybeBilled: false, sent: false, message: explainError(e) };
  }
  const code = e.code;
  if (code === 'aborted') return { kind: 'cancelled', code, maybeBilled: e.sent, sent: e.sent, message: '已取消。' };
  if (code === 'rate_limited') return { kind: 'retry', code, maybeBilled: false, sent: true, message: explainError(e) };
  // 账号拦下（积分不够、没登录、要先改密码）：服务端没冻结也没调上游，不计费。任务退回排队、队列暂停，处理好后点继续
  if (e.accountBlock) return { kind: 'hold', code, maybeBilled: false, sent: true, message: explainError(e) };
  // 同时出图数到了套餐上限：没调上游，稍等自动再发，不算一次尝试
  if (e.tooManyRunning) return { kind: 'busy', code, maybeBilled: false, sent: true, message: explainError(e) };
  if ((code === 'offline' && e.sent) || (code === 'upstream_timeout' && e.status === 0)) {
    return { kind: 'unconfirmed', code, maybeBilled: true, sent: true, message: '结果待确认。正在核对，不会重复生成。' };
  }
  if (code === 'offline') return { kind: 'failed', code, maybeBilled: false, sent: false, message: explainError(e) };
  if (code === 'upstream_timeout') return { kind: 'failed', code, maybeBilled: true, sent: true, message: '模型这次太慢，超时了。这一次有可能已经计费。' };
  if (code === 'upstream_error') {
    const five = /\b5\d\d\b/.test(e.detail ?? '') || /\b5\d\d\b/.test(e.message);
    return { kind: 'failed', code, maybeBilled: five, sent: true, message: explainError(e) + (five ? '这一次有可能已经计费。' : '') };
  }
  // 服务端那头被取消了（别处调了取消接口：499 cancelled），或这个 id 取消过（409 request_cancelled）
  if (code === 'cancelled') return { kind: 'cancelled', code, maybeBilled: true, sent: true, message: '这一张在服务端被取消了。这一次有可能已经计费。' };
  if (code === 'request_cancelled') return { kind: 'cancelled', code, maybeBilled: false, sent: true, message: '这次请求已经取消过，没有再生成。' };
  if (code === 'no_image_key') return { kind: 'failed', code, maybeBilled: false, sent: true, message: explainError(e), pause: true };
  return { kind: 'failed', code, maybeBilled: false, sent: true, message: explainError(e) };
}

function onSendError(id: string, e: unknown): void {
  const job = jobById(id);
  const r = rt.get(id);
  if (!job || !r) return;
  const c = classify(e);
  const ms = job.sentAt ? now() - job.sentAt : 0;
  if (c.kind === 'cancelled') {
    // 不是用户在这里点的取消（页面在卸载、服务端那头被取消）：当作取消处理
    if (c.sent) ledger(job, 'cancelled', { ms, errorCode: c.code });
    patchJob(id, { status: 'cancelled', endedAt: now(), error: { code: c.code, message: c.message, maybeBilled: c.maybeBilled } });
    pump();
    return;
  }
  if (c.kind === 'hold') {
    r.ctl = null;
    patchJob(id, { status: 'queued', requestId: newRequestId(), attempts: Math.max(0, job.attempts - 1), startedAt: 0, sentAt: 0, error: { code: c.code, message: c.message, maybeBilled: false } });
    if (!mr.get().paused) {
      setPaused(true);
      toast(c.code === 'insufficient_credits'
        ? '积分不够，模型修图的队列已暂停。补充积分后点「继续」接着做。'
        : c.code === 'password_change_required' ? '要先改密码，模型修图的队列已暂停。改完后点「继续」。' : '要先登录，模型修图的队列已暂停。登录后点「继续」。');
    }
    return;
  }
  if (c.kind === 'busy') {
    r.ctl = null;
    r.notBefore = now() + 3000;
    patchJob(id, { status: 'queued', requestId: newRequestId(), attempts: Math.max(0, job.attempts - 1), startedAt: 0, sentAt: 0, error: { code: c.code, message: '同时出图的张数到了套餐上限，前面的出完会自动接着做。', maybeBilled: false } });
    pump();
    return;
  }
  if (c.kind === 'retry' && !r.rateRetried) {
    // 本服务限流，确定没到上游：等一等自动重试一次，排到队首，换新的 requestId
    r.rateRetried = true;
    r.notBefore = now() + retryAfterMs(e as ApiError);
    r.rank = Math.min(...[...rt.values()].map((x) => x.rank)) - 1;
    patchJob(id, { status: 'queued', requestId: newRequestId(), startedAt: 0, sentAt: 0, error: { code: c.code, message: '服务端说请求太频繁，稍等一下会自动再试一次。', maybeBilled: false } });
    pump();
    return;
  }
  if (c.kind === 'unconfirmed') {
    patchJob(id, { status: 'unconfirmed', error: { code: 'unconfirmed', message: c.message, maybeBilled: true } });
    void scheduleReconcile(id);
    pump();
    return;
  }
  if (c.sent) ledger(job, 'failed', { ms, errorCode: c.code });
  finishFailed(id, { code: c.code, message: c.message, maybeBilled: c.maybeBilled });
  if (c.pause) {
    setPaused(true);
    toast('还没有配置生图密钥，模型修图的队列已暂停。到「设置 → 模型与密钥」里填上后再继续。');
  }
}

function finishFailed(id: string, error: { code: string; message: string; maybeBilled: boolean }): void {
  const r = rt.get(id);
  if (r) { clearTimers(r); r.ctl = null; }
  patchJob(id, { status: 'failed', endedAt: now(), error });
  pump();
}

async function scheduleReconcile(id: string): Promise<void> {
  const r = rt.get(id);
  if (!r) return;
  if (!(await idempotent())) {
    patchJob(id, { error: { code: 'unconfirmed', message: '连接断了，结果不明。服务端不支持核对，只能重新生成（可能重复计费）或放弃这一张。', maybeBilled: true } });
    return;
  }
  clearTimers(r);
  r.autoTries = 0;
  for (const d of runnerTuning.retryDelays) {
    r.timers.push(setTimeout(() => { void reconcile(id, true); }, d) as unknown as number);
  }
}

/** 待确认的任务：用原 requestId 向服务端核对一次（只取回、不生成） */
export async function reconcile(jobId: string, auto = false): Promise<void> {
  const job = jobById(jobId);
  const r = rt.get(jobId);
  if (!job || !r || job.status !== 'unconfirmed' || r.reconciling || !r.sendRatio) return;
  if (!(await idempotent())) return;
  r.reconciling = true;
  if (auto) r.autoTries++;
  const ctl = new AbortController();
  r.ctl = ctl;
  try {
    const res = await resumeRetouch({ requestId: job.requestId, sourceRatio: r.sendRatio, tier: job.spec.out, signal: ctl.signal });
    if (r.cancelled || jobById(jobId)?.status !== 'unconfirmed') { URL.revokeObjectURL(res.url); return; }
    clearTimers(r);
    await onResult(jobId, res);
  } catch (e) {
    if (r.cancelled || jobById(jobId)?.status !== 'unconfirmed') return;
    const code = e instanceof ApiError ? e.code : 'error';
    if (code === 'request_unknown') {
      clearTimers(r);
      ledger(job, 'failed', { errorCode: 'unconfirmed' });
      finishFailed(jobId, { code, message: '没能确认结果，这一张可能已经计费。要不要重做由你决定。', maybeBilled: true });
      return;
    }
    const c = classify(e);
    if (c.kind === 'unconfirmed' || c.kind === 'retry' || code === 'offline' || code === 'aborted') {
      // 还是连不上：留在待确认，等下一次自动核对或手动「核对结果」
      if (auto && r.autoTries >= runnerTuning.retryDelays.length) {
        patchJob(jobId, { error: { code: 'unconfirmed', message: `自动核对了 ${r.autoTries} 次都没连上。可以稍后点「核对结果」，不会重复生成。`, maybeBilled: true } });
      }
      return;
    }
    // 服务端留存的是失败结果（上游报错、上游超时）或已被取消：有结论了
    clearTimers(r);
    if (c.kind === 'cancelled') {
      ledger(job, 'cancelled', { errorCode: code });
      patchJob(jobId, { status: 'cancelled', endedAt: now(), error: { code, message: c.message, maybeBilled: c.maybeBilled } });
      pump();
      return;
    }
    ledger(job, 'failed', { errorCode: code });
    finishFailed(jobId, { code, message: c.message, maybeBilled: c.maybeBilled });
  } finally {
    r.reconciling = false;
    if (r.ctl === ctl) r.ctl = null;
  }
}

// ───────────── 结果：裁切、比对、保脸、出版本 ─────────────

function toPng(img: ImageData): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  c.getContext('2d')!.putImageData(img, 0, 0);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('图片编码失败'))), 'image/png'));
}

class RegionRejected extends Error {
  constructor(readonly reject: RegionReject) { super(REGION_REJECT_TEXT[reject]); }
}

async function onResult(id: string, res: GenResult): Promise<void> {
  URL.revokeObjectURL(res.url);
  const job = jobById(id);
  const r = rt.get(id);
  if (!job || !r) return;
  const wall = job.sentAt ? now() - job.sentAt : res.ms;
  ledger(job, 'ok', { model: res.model, provider: res.provider, fallback: res.fallback, ms: res.ms });
  if (wall > 0) { recentMs.push(wall); while (recentMs.length > 5) recentMs.shift(); }
  r.checkAt = now();
  r.ctl = null;
  patchJob(id, { status: 'checking', error: null });
  try {
    // 整理成片是主线程上的重活：一次只整理一张（两张同时回来时排一下，界面不至于被两份运算同时占住）
    const turn = checkChain.then(() => { r.checkStart = now(); return buildVersion(job, r, res); });
    checkChain = turn.then(() => {}, () => {});
    const vid = await turn;
    if (!vid) return;   // 照片已经移走
    patchJob(id, { status: 'done', endedAt: now(), versionId: vid });
  } catch (e) {
    if (e instanceof RegionRejected) {
      patchJob(id, { status: 'failed', endedAt: now(), error: { code: `region_${e.reject}`, message: `${e.message}这次调用照常计了一张。可以再试一次，或改选区。`, maybeBilled: true } });
    } else {
      console.warn('[星绘] 模型修图：整理成片时出错', e);
      patchJob(id, { status: 'failed', endedAt: now(), error: { code: 'check_failed', message: `成片已经生成，但整理时出错（${explainError(e)}）。这一次已经计费。`, maybeBilled: true } });
    }
  } finally {
    pump();
  }
}

function emptyReport(level: GuardReport['level'], reason: string, multi: boolean): GuardReport {
  return { level, metrics: { faceIou: null, structure: null, shiftPct: null, scale: null, hueDeg: null, ev: null, satRatio: null, frame: null, weakTiles: null }, reasons: [reason], multiFace: multi };
}

/** 只把 box 里的像素从 src 拷进 dst（局部重做的保脸：选区外一个像素不动） */
function copyBox(dst: ImageData, src: ImageData, box: { x: number; y: number; w: number; h: number }) {
  for (let y = box.y; y < box.y + box.h; y++) {
    const o = 4 * (y * dst.width + box.x);
    dst.data.set(src.data.subarray(o, o + 4 * box.w), o);
  }
}

async function buildVersion(job: MJob, r: Rt, res: GenResult): Promise<string | null> {
  const t0 = performance.now();
  const marks: [string, number][] = [];
  const mark = (name: string) => { if (runnerTuning.trace) marks.push([name, Math.round(performance.now() - t0)]); };
  if (runnerTuning.trace) { traces.push({ jobId: job.id, marks }); while (traces.length > 40) traces.shift(); }
  const base = r.base!;
  const spec = job.spec;
  const portrait = isPortrait(spec), multi = isMultiFace(spec), mono = isMonochrome(spec);
  const sourceRatio = { w: base.source.width, h: base.source.height };
  let raw: ImageData;
  let rawBlob: Blob;
  let W: number, H: number;
  if (job.region && r.box) {
    // 局部：模型原图的画幅先过闸门，再用裁好比例的那张贴回底图
    const box = r.box;
    const aspect = (res.native.width / res.native.height) / (box.w / box.h);
    if (aspect < REGION_RULES.aspectMin || aspect > REGION_RULES.aspectMax) throw new RegionRejected('aspect');
    W = base.width; H = base.height;
    // 贴回到底版本的无损原图上（有的话），框外与底版本逐像素一致
    const baseImg = await decodeTo(base.exact ?? base.blob, W, H);
    const gen = await decodeTo(res.blob, res.width, res.height);
    const relax = !!REGION_PRESETS.find((p) => p.id === r.regionPresetId)?.relaxStructure;
    const comp = compositeRegion(baseImg, box, gen, { relaxStructure: relax });
    if (!comp.ok) throw new RegionRejected(comp.reject);
    raw = comp.image;
    rawBlob = await toPng(raw);
  } else {
    const want = targetSize(sourceRatio, '1k', res.native);
    W = want.width; H = want.height;
    rawBlob = (await fitToTarget(res.nativeBlob, W, H)).blob;
    raw = await decodeTo(rawBlob, W, H);
  }
  mark('裁切解码');
  await yieldNow();
  // 比对素材（原片 + 分析器的人脸框与皮肤掩膜）
  let src: Awaited<ReturnType<typeof guardSource>> | null = null;
  try { src = await guardSource(job.photoId, W, H); } catch (e) { console.warn('[星绘] 模型修图：取不到比对素材', e); }
  mark('比对素材');
  await yieldNow();
  let guardRaw: GuardReport;
  let al: Alignment | null = null;
  if (!src) guardRaw = portrait ? emptyReport('unknown', '原片读不出来，没能比对，请自己核对。', multi) : emptyReport('na', GUARD_REASON.nonPortrait, multi);
  else {
    // 配准只算一次：比对与保脸合成共用（细节来源 heal 与原片只差祛掉的痘印，配准结果一样）
    if (portrait && src.face) al = alignFace(src.heal ?? src.original, raw, src.face);
    guardRaw = checkIdentity({ original: src.original, result: raw, face: src.face, skin: src.skin, portrait, checkFrame: spec.kind === 'recipe' && !job.region, multiFace: multi, monochrome: mono }, al ?? undefined);
  }
  mark('比对');
  await yieldNow();
  // 保脸合成：人像、开关开着、不是改脸型的版本、有分析结果；局部重做时只在选区碰到脸时做，且只改选区里的像素
  let kept: ImageData | null = null;
  let guardKept: GuardReport | null = null;
  const canKeep = portrait && !!src?.heal && !!src.face && !!src.skin;
  const wantKeep = canKeep && spec.keepFace && !job.reshape && (!job.region || regionTouchesFace(job.region, src!.face, src!.skin, W, H));
  if (wantKeep) {
    const kr = keepFace({ model: raw, detail: src!.heal!, skin: src!.skin!, face: src!.face!, monochrome: mono }, al ?? undefined);
    if (kr) {
      if (job.region && r.box) { kept = cloneImage(raw); copyBox(kept, kr.image, regionBox(job.region, W, H)); }
      else kept = kr.image;
      mark('保脸合成');
      await yieldNow();
      guardKept = checkIdentity({ original: src!.original, result: kept, face: src!.face, skin: src!.skin, portrait, checkFrame: spec.kind === 'recipe' && !job.region, multiFace: multi, monochrome: mono }, kr.alignment);
    } else {
      guardRaw = { ...guardRaw, level: 'mismatch', reasons: [GUARD_REASON.keepFailed, ...guardRaw.reasons] };
    }
  }
  if (job.reshape && guardRaw.level === 'mismatch') guardRaw = { ...guardRaw, reasons: [GUARD_REASON.reshape, ...guardRaw.reasons] };
  // 照片在这期间被移走了：什么都不留
  if (!jobById(job.id)) return null;
  if (guardKept) mark('保脸比对');
  const keptBlob = kept ? await toPng(kept) : null;
  const thumb = await makeThumb(keptBlob ?? rawBlob);
  mark('编码与缩略图');
  const vid = uid('v');
  const keys = keysFor(vid);
  putImage(keys.raw, rawBlob);
  if (keptBlob) putImage(keys.kept, keptBlob);
  putImage(keys.base, base.blob);
  putImage(keys.thumb, thumb);
  const last = seqOf.get(job.photoId) ?? Math.max(0, ...photoState(job.photoId).versions.map((v) => v.seq));
  const seq = last + 1;
  seqOf.set(job.photoId, seq);
  const v: ModelVersion = {
    id: vid, photoId: job.photoId, seq, createdAt: now(), spec, prompt: job.prompt, title: job.title, hash: job.hash,
    base: base.kind, baseFellBack: base.fellBack, parentId: job.parentId, region: job.region, sourceRatio,
    width: W, height: H, native: job.region ? { width: W, height: H } : { width: res.native.width, height: res.native.height },
    model: res.model, provider: res.provider, fallback: res.fallback, ms: res.ms,
    rawKey: keys.raw, keptKey: keptBlob ? keys.kept : null, baseKey: keys.base, thumbKey: keys.thumb,
    show: keptBlob ? 'kept' : 'raw', guard: { raw: guardRaw, kept: guardKept }, review: 'pending', faceChecked: false,
    assetId: null, consentAt: r.consentAt, reshape: job.reshape, reshapeTerms: job.reshapeTerms,
  };
  noteBatch(vid, job.batchId);
  if (!jobById(job.id)) { dropImages([keys.raw, keys.kept, keys.base, keys.thumb]); return null; }
  const evicted = addVersion(v);
  if (evicted) dropImages([evicted.rawKey, evicted.keptKey, evicted.baseKey, evicted.thumbKey].filter((k): k is string => !!k));
  if (mr.get().saveToAssets) void saveToAssets(vid);
  trimMemory(studio.get().currentId);
  return vid;
}

/**
 * 对没有保脸成片的一版现做保脸合成（改脸型的版本默认不做、或提交时关了保脸，用户手动打开时调）。
 * 返回 'ok'（已有或做成，并切到保脸成片）、'failed'（配准不过关，做不了）、'na'（非人像或没有人脸 / 分析结果）。
 */
export async function keepFaceFor(versionId: string): Promise<'ok' | 'failed' | 'na'> {
  const v = versionById(versionId);
  if (!v) return 'na';
  if (v.keptKey) { patchVersion(versionId, { show: 'kept' }); return 'ok'; }
  if (!isPortrait(v.spec)) return 'na';
  const rawBlob = await getImage(v.rawKey);
  if (!rawBlob) return 'na';
  const raw = await decodeTo(rawBlob, v.width, v.height);
  let src: Awaited<ReturnType<typeof guardSource>>;
  try { src = await guardSource(v.photoId, v.width, v.height); } catch { return 'na'; }
  if (!src.heal || !src.face || !src.skin) return 'na';
  const mono = isMonochrome(v.spec), multi = isMultiFace(v.spec);
  const kr = keepFace({ model: raw, detail: src.heal, skin: src.skin, face: src.face, monochrome: mono });
  if (!kr) {
    const cur = versionById(versionId);
    if (cur && !cur.guard.raw.reasons.includes(GUARD_REASON.keepFailed)) patchVersion(versionId, { guard: { raw: { ...cur.guard.raw, reasons: [GUARD_REASON.keepFailed, ...cur.guard.raw.reasons] }, kept: null } });
    return 'failed';
  }
  let kept = kr.image;
  if (v.region) { kept = cloneImage(raw); copyBox(kept, kr.image, regionBox(v.region, v.width, v.height)); }
  const guardKept = checkIdentity({ original: src.original, result: kept, face: src.face, skin: src.skin, portrait: true, checkFrame: v.spec.kind === 'recipe' && !v.region, multiFace: multi, monochrome: mono }, kr.alignment);
  const blob = await toPng(kept);
  const cur = versionById(versionId);
  if (!cur) return 'na';
  const key = keysFor(versionId).kept;
  putImage(key, blob);
  patchVersion(versionId, { keptKey: key, show: 'kept', guard: { raw: cur.guard.raw, kept: guardKept } });
  if (mr.get().saveToAssets && cur.assetId) void saveToAssets(versionId);
  return 'ok';
}

// ───────────── 取消、重做、放弃、暂停 ─────────────

export function cancelJob(jobId: string): void {
  const job = jobById(jobId);
  const r = rt.get(jobId);
  if (!job || !OPEN.has(job.status)) return;
  const t = now();
  switch (job.status) {
    case 'queued':
      // 还没发：不发请求、不记流水
      if (r) r.cancelled = true;
      patchJob(jobId, { status: 'cancelled', endedAt: t, error: null });
      break;
    case 'preparing':
      if (r) { r.cancelled = true; r.ctl?.abort(); }
      dropPrepared(job.photoId);
      patchJob(jobId, { status: 'cancelled', endedAt: t, error: null });
      break;
    case 'running':
      if (r) { r.cancelled = true; r.ctl?.abort(); }
      void cancelRetouch(job.requestId);
      ledger(job, 'cancelled', { ms: job.sentAt ? t - job.sentAt : 0, errorCode: 'aborted' });
      patchJob(jobId, { status: 'cancelled', endedAt: t, error: { code: 'aborted', message: '已取消。已经发给模型了，这一张可能仍会计费。', maybeBilled: true } });
      break;
    case 'checking':
      // 结果已经回来、正在比对（一两秒）：不打断，免得丢掉已经付费的成片
      return;
    case 'unconfirmed':
      if (r) { r.cancelled = true; clearTimers(r); r.ctl?.abort(); }
      void cancelRetouch(job.requestId);
      ledger(job, 'failed', { errorCode: 'unconfirmed' });
      patchJob(jobId, { status: 'cancelled', endedAt: t, error: { code: 'unconfirmed', message: '已放弃核对。这一张可能已经计费。', maybeBilled: true } });
      break;
  }
  pump();
}

export function cancelAll(): void {
  for (const j of mr.get().jobs.slice()) if (OPEN.has(j.status)) cancelJob(j.id);
  dropPrepared();
}

/** 失败、已取消的任务重新排队（换新的 requestId）；服务端不支持核对时，待确认的任务也可以这样「重新生成（可能重复计费）」 */
export function retryJob(jobId: string): void {
  const job = jobById(jobId);
  if (!job) return;
  const old = rt.get(jobId);
  if (job.status === 'unconfirmed') {
    if (old) { old.cancelled = true; clearTimers(old); old.ctl?.abort(); }
    ledger(job, 'failed', { errorCode: 'unconfirmed' });
  } else if (job.status !== 'failed' && job.status !== 'cancelled') return;
  const s = mr.get();
  if (s.jobs.some((j) => j.id !== jobId && j.photoId === job.photoId && OPEN.has(j.status))) return;
  removeJob(jobId);
  const t = now();
  const next: MJob = { ...job, status: 'queued', requestId: newRequestId(), queuedAt: t, startedAt: 0, sentAt: 0, endedAt: 0, error: null, versionId: null };
  rt.set(jobId, newRt({ regionPresetId: old?.regionPresetId ?? null, consentAt: old?.consentAt ?? t }));
  addJobs([next]);
  pump();
}

/** 放弃一条待确认的任务（记一条流水，状态改 failed） */
export function giveUp(jobId: string): void {
  const job = jobById(jobId);
  const r = rt.get(jobId);
  if (!job || job.status !== 'unconfirmed') return;
  if (r) { r.cancelled = true; clearTimers(r); r.ctl?.abort(); }
  ledger(job, 'failed', { errorCode: 'unconfirmed' });
  patchJob(jobId, { status: 'failed', endedAt: now(), error: { code: 'unconfirmed', message: '已放弃这一张。这一次可能已经计费。', maybeBilled: true } });
  pump();
}

export function setPaused(paused: boolean): void {
  mr.set({ paused });
  if (!paused) pump();
}

/** 把某张照片排队中的任务提到队首 */
export function prioritize(photoId: number): void {
  const j = mr.get().jobs.find((x) => x.photoId === photoId && x.status === 'queued');
  const r = j ? rt.get(j.id) : undefined;
  if (!r) return;
  r.rank = Math.min(...[...rt.values()].map((x) => x.rank)) - 1;
  pump();
}

/** 并发数改了以后调一下（store.setConcurrency 只改状态） */
export function kick(): void {
  pump();
}

// ───────────── 进度与估时 ─────────────

function modelMs(): number {
  return recentMs.length ? recentMs.reduce((a, b) => a + b, 0) / recentMs.length : runnerTuning.modelMs;
}

/** 预计总时长（毫秒）：按并发数和最近的平均耗时 */
export function estimateMs(count: number): number {
  if (count <= 0) return 0;
  const waves = Math.ceil(count / Math.max(1, Math.min(mr.get().concurrency, concurrencyCap())));
  return waves * (modelMs() + 4000);
}

const ease = (from: number, to: number, t: number, T: number) => from + (to - from) * (Math.max(0, t) / (Math.max(0, t) + T));

/** 单个任务当前的进度（等待界面每 250 毫秒调一次）。三段：准备底图 0–12%、模型重画 12–95%、把关与保脸 95–99%；结果没回来之前到不了 100% */
export function progressOf(jobId: string, at?: number): { stage: 'queue' | 'prepare' | 'model' | 'check'; fraction: number; waitedMs: number; ahead: number } {
  const t = at ?? now();
  const s = mr.get();
  const job = s.jobs.find((j) => j.id === jobId);
  if (!job) return { stage: 'queue', fraction: 0, waitedMs: 0, ahead: 0 };
  const r = rt.get(jobId);
  switch (job.status) {
    case 'queued': {
      const mine = r?.rank ?? 0;
      const ahead = s.jobs.filter((j) => j.status === 'queued' && j.id !== jobId && (rt.get(j.id)?.rank ?? 0) < mine).length;
      const prep = prepProgress.get(job.batchId);
      if (r?.prepPending && prep) return { stage: 'prepare', fraction: 0.12 * (prep.done / Math.max(1, prep.total)), waitedMs: t - job.queuedAt, ahead };
      return { stage: 'queue', fraction: 0, waitedMs: t - job.queuedAt, ahead };
    }
    case 'preparing':
      return { stage: 'prepare', fraction: ease(0, 0.12, t - job.startedAt, 3000), waitedMs: t - job.startedAt, ahead: 0 };
    case 'running':
    case 'unconfirmed':
      return { stage: 'model', fraction: ease(0.12, 0.95, t - (job.sentAt || job.startedAt), modelMs()), waitedMs: t - (job.sentAt || job.startedAt), ahead: 0 };
    case 'checking':
      return { stage: 'check', fraction: ease(0.95, 0.99, t - (r?.checkAt || t), 3000), waitedMs: t - (job.sentAt || job.startedAt), ahead: 0 };
    case 'done':
      return { stage: 'check', fraction: 1, waitedMs: (job.endedAt || t) - (job.sentAt || job.startedAt), ahead: 0 };
    default:
      return { stage: 'queue', fraction: 0, waitedMs: 0, ahead: 0 };
  }
}

/** 有排队或进行中的任务（离开提醒用；待确认的也算） */
export function hasActive(): boolean {
  return mr.get().jobs.some((j) => OPEN.has(j.status));
}

/** 调试与测试读：运行时信息的摘要 */
export function runnerInfo() {
  return {
    recentMs: recentMs.slice(),
    trace: traces.map((t) => ({ jobId: t.jobId, marks: t.marks.slice() })),
    jobs: [...rt.entries()].map(([id, r]) => ({ id, rank: r.rank, prepPending: r.prepPending, rateRetried: r.rateRetried, notBefore: r.notBefore, checkAt: r.checkAt, checkStart: r.checkStart, timers: r.timers.length, autoTries: r.autoTries, cancelled: r.cancelled })),
  };
}
