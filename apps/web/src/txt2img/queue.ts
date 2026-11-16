// 生成队列。任务只在内存里（关页面就没了，所以有离开提醒）；出来的图立刻写进资产库，刷新不丢。
//
// 规则：
//   - 同时运行数不超过 prefs.concurrency（1–4），暂停时不发新请求，进行中的跑完。
//   - 每个任务一个 AbortController 传给 generateImage；取消时 abort，状态立刻变「已取消」。
//   - 成功后只存「底片」：模型给的原图居中裁到目标画幅、不放大。2K / 4K 在查看和导出时现场做。
//   - 超时、连不上、限流三类自动重试一次（等 2 秒，限流等 8 秒），重试的排在队首。
//   - 每一次真正发出去的请求记一条流水：成功、失败（含将被自动重试的那次）、取消。还在排队就被取消的没有发请求，不记。
//   - 入库失败（空间不足等）时成片留在任务的 orphan 上，弹提示让用户先下载，绝不悄悄丢掉。
//   - t2i.jobs 的顺序：新的一批在前；同一批里按 index 升序。
import { ApiError, explainError, fitToTarget, generateImage, shrinkToJpeg, targetSize } from '../api';
import type { AssetMeta, GenParams, Id, Job } from './types';
import { askConfirm, openDialog, rememberVars, setPrefs, t2i, toast } from './state';
import { draftProblem, expandDraft } from './compose';
import { dbErrorText, getRef, isQuotaError, newId, putAsset, putRef } from './db';
import { makeThumb } from './imaging';
import { nextSeq } from './prefs';
import { UNIT_COST, checkQuota, record } from './usage';
import { refreshStorage, requestPersist } from './assets';
import { releaseOrphanUrl } from './urls';
import { batchCap, concurrencyCap } from '../account/store';
import { batchCost, needCredits } from '../account/gate';

/** 一次要发出的总张数超过这个数先弹确认（写明张数和按张计费）。阈值只在这里定，界面和测试都引用它 */
export const CONFIRM_OVER = 4;
/** 一次最多入队多少张：挡住批量变量粘进几百行的误操作 */
export const BATCH_LIMIT = 200;
/** 参考图存库时的长边 */
const REF_EDGE = 1024;
/** 这几类错误自动重试一次 */
const RETRYABLE = new Set(['upstream_timeout', 'upstream_unreachable', 'rate_limited']);
const MAX_ATTEMPTS = 2;

const controllers = new Map<Id, AbortController>();
/** 等着自动重试的任务：到点之前不发 */
const retryAt = new Map<Id, number>();
const timers = new Set<ReturnType<typeof setTimeout>>();
let persistAsked = false;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
const findJob = (id: Id) => t2i.get().jobs.find((j) => j.id === id);

function patchJob(id: Id, patch: Partial<Job>) {
  t2i.set((s) => ({ jobs: s.jobs.map((j) => (j.id === id ? { ...j, ...patch } : j)) }));
}

const isActive = (j: Job) => j.status === 'queued' || j.status === 'running' || j.status === 'saving';

/** 队列读数：组件里用 t2i.use(s => s.jobs) 后传进来算。「进行」含正在入库的 */
export function countJobs(jobs: Job[]): { running: number; queued: number; failed: number; done: number } {
  const n = { running: 0, queued: 0, failed: 0, done: 0 };
  for (const j of jobs) {
    if (j.status === 'running' || j.status === 'saving') n.running++;
    else if (j.status === 'queued') n.queued++;
    else if (j.status === 'failed') n.failed++;
    else if (j.status === 'done') n.done++;
  }
  return n;
}

/** 任务的预计总耗时（毫秒）：prefs.avgMs */
export function estimateMs(): number {
  return t2i.get().prefs.avgMs;
}

/** 这个任务是不是在等自动重试（卡片上可以写「稍后自动重试」） */
export function isWaitingRetry(id: Id): boolean {
  return (retryAt.get(id) ?? 0) > Date.now();
}

function titleOf(p: GenParams): string {
  const t = p.source?.templateTitle?.trim();
  if (t) return t.slice(0, 40);
  const text = (p.source?.body || p.prompt).replace(/\{[^{}]*\}/g, '').replace(/\s+/g, ' ').trim();
  return text.slice(0, 12) || '未命名';
}

// ---------------------------------------------------------------------------
// 出完一批的提醒：页面在后台时改标题，可选系统通知
// ---------------------------------------------------------------------------
let baseTitle: string | null = null;
let doneWhileHidden = 0;
let visHooked = false;
/** 已经提醒过的批次：最后两张几乎同时出完时，各自的收尾都会来问一次，只算一次 */
const announced = new Set<Id>();

function hookVisibility() {
  if (visHooked || typeof document === 'undefined') return;
  visHooked = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (baseTitle !== null) { document.title = baseTitle; baseTitle = null; }
    doneWhileHidden = 0;
  });
}

function batchFinished(batchId: Id) {
  const jobs = t2i.get().jobs.filter((j) => j.batchId === batchId);
  if (!jobs.length || jobs.some(isActive) || announced.has(batchId)) return;
  announced.add(batchId);
  const ok = jobs.filter((j) => j.status === 'done').length;
  if (typeof document === 'undefined' || document.visibilityState === 'visible' || ok === 0) return;
  hookVisibility();
  doneWhileHidden += ok;
  if (baseTitle === null) baseTitle = document.title;
  document.title = `(${doneWhileHidden}) 出图完成`;
  if (t2i.get().prefs.notify && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      const failed = jobs.filter((j) => j.status === 'failed').length;
      const n = new Notification('星绘 · 出图完成', { body: failed ? `${ok} 张好了，${failed} 张没成功` : `${ok} 张好了`, tag: 'xinghui-t2i' });
      n.onclick = () => { window.focus(); n.close(); };
    } catch { /* 有的浏览器只许在 Service Worker 里发通知，发不了就算了 */ }
  }
}

// ---------------------------------------------------------------------------
// 调度
// ---------------------------------------------------------------------------
function pump() {
  const s = t2i.get();
  if (s.paused) return;
  // 账号系统开着时再按套餐的同时出图上限收一道（me.limits.concurrency）
  const limit = Math.min(4, Math.max(1, s.prefs.concurrency), concurrencyCap());
  let running = s.jobs.filter((j) => j.status === 'running').length;
  if (running >= limit) return;
  const now = Date.now();
  const waiting = s.jobs
    .filter((j) => j.status === 'queued' && (retryAt.get(j.id) ?? 0) <= now)
    // 重试的排队首，其余先来先出，同一批按序号
    .sort((a, b) => (b.attempts > 0 ? 1 : 0) - (a.attempts > 0 ? 1 : 0) || a.queuedAt - b.queuedAt || a.index - b.index);
  for (const job of waiting) {
    if (running >= limit) break;
    running++;
    void run(job.id);
  }
}

/** 让队列看一眼有没有能发的任务（并发数改了、暂停解除后调） */
export function kickQueue(): void { pump(); }

function later(ms: number) {
  const timer = setTimeout(() => { timers.delete(timer); pump(); }, ms);
  timers.add(timer);
}

const log = (job: Job, status: 'ok' | 'failed' | 'cancelled', extra: { model?: string; provider?: string; fallback?: boolean; ms?: number; errorCode?: string | null } = {}) =>
  record({
    jobId: job.id, batchId: job.batchId, status, tier: job.params.tier,
    model: extra.model ?? '', provider: extra.provider ?? job.params.provider ?? '', fallback: extra.fallback ?? false,
    ms: extra.ms ?? 0, errorCode: extra.errorCode ?? null,
  });

function errorCode(e: unknown): string {
  if (e instanceof ApiError) return e.code;
  if (typeof e === 'object' && e !== null && (e as { name?: string }).name === 'AbortError') return 'aborted';
  return 'client_error';
}

async function run(id: Id) {
  const job0 = findJob(id);
  if (!job0 || job0.status !== 'queued') return;
  retryAt.delete(id);
  const ctl = new AbortController();
  controllers.set(id, ctl);
  // 这一次尝试还算不算数：被取消（cancelJob 会摘掉控制器）或任务被重新排队后，迟到的结果不许再改任务状态
  const own = () => controllers.get(id) === ctl;
  const startedAt = Date.now();
  const attempts = job0.attempts + 1;
  patchJob(id, { status: 'running', startedAt, endedAt: 0, attempts, error: null });
  const p = job0.params;
  try {
    const res = await generateImage({
      prompt: p.prompt, negative: p.negative || undefined, ratio: p.ratio, tier: p.tier,
      reference: job0.reference ?? undefined, provider: p.provider ?? undefined, signal: ctl.signal,
    });
    // api.ts 给的 url 这里用不上（界面的地址统一走 urls.ts），马上还掉
    URL.revokeObjectURL(res.url);
    if (!own() || !findJob(id)) {
      // 图回来的那一刻用户点了取消：按取消算，图不留
      await log(job0, 'cancelled', { model: res.model, provider: res.provider, ms: res.ms, errorCode: 'aborted' });
      return;
    }
    controllers.delete(id);
    patchJob(id, { status: 'saving' });
    await save(job0, res, Date.now() - startedAt);
  } catch (e) {
    const mine = own();
    if (mine) controllers.delete(id);
    const code = errorCode(e);
    const still = mine ? findJob(id) : undefined;
    const elapsed = Date.now() - startedAt;
    const acc = e instanceof ApiError ? e : null;
    if (still && acc && acc.accountBlock) {
      // 积分不够、没登录、要先改密码：服务端没调上游、不计费。这张退回排队，整个队列暂停，处理好后点「继续」
      patchJob(id, { status: 'queued', startedAt: 0, attempts: job0.attempts, error: { code, message: explainError(e) } });
      if (!t2i.get().paused) {
        t2i.set({ paused: true });
        toast(code === 'insufficient_credits' ? '积分不够，队列已暂停。补充积分后点「继续」接着出。'
          : code === 'password_change_required' ? '要先改密码，队列已暂停。改完后点「继续」。' : '要先登录，队列已暂停。登录后点「继续」。');
      }
    } else if (still && acc && acc.tooManyRunning) {
      // 同时出图数到了套餐上限：没调上游，过几秒自动再发，不算一次尝试
      retryAt.set(id, Date.now() + 3000);
      patchJob(id, { status: 'queued', startedAt: 0, attempts: job0.attempts, error: { code, message: '同时出图的张数到了套餐上限，前面的出完会自动接着出。' } });
      later(3020);
    } else if (code === 'aborted' || ctl.signal.aborted) {
      if (still && still.status === 'running') patchJob(id, { status: 'cancelled', endedAt: Date.now() });
      await log(job0, 'cancelled', { ms: elapsed, errorCode: 'aborted' });
    } else if (still && RETRYABLE.has(code) && attempts < MAX_ATTEMPTS) {
      const wait = code === 'rate_limited' ? 8000 : 2000;
      retryAt.set(id, Date.now() + wait);
      patchJob(id, { status: 'queued', startedAt: 0, error: { code, message: `${explainError(e)} 稍后自动再试一次。` } });
      later(wait + 20);
      await log(job0, 'failed', { ms: elapsed, errorCode: code });
    } else {
      if (still) patchJob(id, { status: 'failed', endedAt: Date.now(), error: { code, message: explainError(e) } });
      await log(job0, 'failed', { ms: elapsed, errorCode: code });
    }
  } finally {
    batchFinished(job0.batchId);
    pump();
  }
}

/** 成片入库：裁出底片、做缩略图、一个事务写进去。写不进去时把成片留在任务上 */
async function save(job: Job, res: Awaited<ReturnType<typeof generateImage>>, wallMs: number) {
  const p = job.params;
  let master: Blob = res.blob;
  let width = res.width, height = res.height;
  try {
    // 底片 = 模型原图居中裁到目标画幅、不放大。1K 档时 api.ts 整理出的成片就是它；2K / 4K 档从 nativeBlob 重新裁
    if (p.tier !== '1k') {
      const want = targetSize(p.ratio, '1k', res.native);
      master = (await fitToTarget(res.nativeBlob, want.width, want.height)).blob;
      width = want.width; height = want.height;
    }
  } catch {
    // 裁不出来（极少见）：退回 api.ts 给的成片，宁可多占空间也不丢图
    master = res.blob; width = res.width; height = res.height;
  }

  const finish = (patch: Partial<Job>) => { if (findJob(job.id)) patchJob(job.id, { status: 'done', endedAt: Date.now(), ...patch }); };
  const orphan = { blob: master, width, height };
  try {
    const thumb = await makeThumb(master);
    const meta: AssetMeta = {
      id: newId(), seq: nextSeq(), createdAt: Date.now(), batchId: job.batchId, params: p,
      title: titleOf(p), note: '', width, height, native: { width: res.native.width, height: res.native.height },
      model: res.model, provider: res.provider, fallback: res.fallback, ms: res.ms,
      bytes: master.size + thumb.size, hasImage: true, favorite: 0, projectId: job.projectId, tags: [], trashedAt: 0, downloadedAt: 0,
    };
    await putAsset(meta, master, thumb);
    t2i.set((s) => ({ assets: [meta, ...s.assets] }));
    finish({ assetId: meta.id, orphan: null });
    void refreshStorage();
    if (!persistAsked && t2i.get().persistence === 'idb') {
      // 第一张图入库后申请持久存储，降低被浏览器自动清掉的风险
      persistAsked = true;
      void requestPersist();
    }
  } catch (e) {
    finish({ assetId: null, orphan });
    if (isQuotaError(e)) toast('空间不足，这张没存进资产库，请先下载。', '清理空间', () => openDialog({ type: 'storage' }));
    else toast(`这张没存进资产库（${dbErrorText(e)}），请先下载。`);
  }

  // 耗时的滑动平均：新值 = 旧值 × 0.7 + 本次 × 0.3（用用户实际等的时间，进度条按它走）
  const avg = t2i.get().prefs.avgMs;
  setPrefs({ avgMs: Math.round(avg * 0.7 + wallMs * 0.3) });
  await log(job, 'ok', { model: res.model, provider: res.provider, fallback: res.fallback, ms: res.ms });
}

// ---------------------------------------------------------------------------
// 入队
// ---------------------------------------------------------------------------
/** 出图前的两道门：使用须知、额度。通过返回 true */
async function gate(total: number, tierUnits: number, credits: number, retry: () => void): Promise<boolean> {
  if (!t2i.get().prefs.complianceAck) {
    openDialog({ type: 'compliance' });
    return false;
  }
  // 账号系统开着：没登录先登录（登录后自动接着生成），积分明显不够直接弹「积分不够」
  if (!needCredits(credits, retry)) return false;
  const quota = await checkQuota(total * tierUnits);
  if (!quota.ok) { toast(quota.reason); return false; }
  return true;
}

function enqueue(list: { params: GenParams; reference: Blob | null }[], projectId: Id | ''): number {
  if (!list.length) return 0;
  const batchId = newId();
  const now = Date.now();
  const jobs: Job[] = list.map((x, index) => ({
    id: newId(), batchId, index, params: x.params, reference: x.reference, projectId,
    status: 'queued', queuedAt: now, startedAt: 0, endedAt: 0, attempts: 0, error: null, assetId: null, orphan: null,
  }));
  t2i.set((s) => ({ jobs: [...jobs, ...s.jobs] }));
  hookVisibility();
  pump();
  return jobs.length;
}

/**
 * 点「生成」：检查草稿（draftProblem）、使用须知（没看过就开 compliance 弹窗并返回 0）、额度（checkQuota）；
 * 总张数超过 CONFIRM_OVER 先 askConfirm；然后按 expandDraft × count 建任务入队。返回入队张数。
 */
export async function generate(): Promise<number> {
  const draft = t2i.get().draft;
  const problem = draftProblem(draft);
  if (problem) { toast(problem); return 0; }
  const rows = expandDraft(draft);
  const total = rows.length * draft.count;
  const cap = Math.min(BATCH_LIMIT, batchCap());
  if (total > cap) {
    toast(cap < BATCH_LIMIT ? `你的套餐一次最多排 ${cap} 张，这次是 ${total} 张，请分几次，或升级套餐。` : `一次最多排 ${BATCH_LIMIT} 张，这次是 ${total} 张，请分几次。`);
    return 0;
  }
  const credits = batchCost(draft.tier, !!draft.reference, total);
  if (!(await gate(total, UNIT_COST[draft.tier] ?? 1, credits.total, () => { void generate(); }))) return 0;
  if (total > CONFIRM_OVER) {
    const body = `${rows.length > 1 ? `批量变量有 ${rows.length} 行，每行 ${draft.count} 张，` : ''}这次一共会发出 ${total} 张的生成请求，会按张计费。${credits.line}确认后开始排队。`;
    if (!(await askConfirm({ title: `将生成 ${total} 张`, body, ok: `生成 ${total} 张` }))) return 0;
  }

  // 参考图：缩到长边 1024 存一份，这一批共用一个 refId。存不进去不挡出图，只是以后「微调重生成」取不回它
  let refId: Id | null = null;
  const reference = draft.reference?.blob ?? null;
  if (reference) {
    try {
      const small = await shrinkToJpeg(reference, REF_EDGE, 0.9);
      const id = newId();
      await putRef(id, small.blob, small.width, small.height);
      refId = id;
    } catch (e) {
      console.warn('[文生图] 参考图没存进库：', e);
    }
  }

  const list: { params: GenParams; reference: Blob | null }[] = [];
  for (const params of rows) {
    for (let i = 0; i < draft.count; i++) list.push({ params: { ...params, refId }, reference });
    rememberVars(params.source.vars);
  }
  return enqueue(list, t2i.get().prefs.currentProjectId);
}

/** 用一份现成的参数再排 n 张（再来一张、瘦身后重新生成）。参考图按 refId 从库里取 */
export async function again(params: GenParams, n = 1): Promise<number> {
  const count = Math.min(8, Math.max(1, Math.round(n)));
  if (!(await gate(count, UNIT_COST[params.tier] ?? 1, batchCost(params.tier, !!params.refId, count).total, () => { void again(params, n); }))) return 0;
  let reference: Blob | null = null;
  let refId = params.refId;
  if (refId) {
    try { reference = (await getRef(refId))?.blob ?? null; } catch { reference = null; }
    if (!reference) {
      refId = null;
      toast('当时用的参考图已经不在库里了，这次只按提示词生成。');
    }
  }
  const p: GenParams = { ...params, refId };
  return enqueue(Array.from({ length: count }, () => ({ params: p, reference })), t2i.get().prefs.currentProjectId);
}

// ---------------------------------------------------------------------------
// 取消、重试、暂停、清理
// ---------------------------------------------------------------------------
/** 取消一张。已发出的请求上游可能仍然计费；正在入库的不能取消 */
export function cancelJob(id: Id): void {
  const job = findJob(id);
  if (!job) return;
  if (job.status === 'queued') {
    retryAt.delete(id);
    patchJob(id, { status: 'cancelled', endedAt: Date.now() });
    batchFinished(job.batchId);
  } else if (job.status === 'running') {
    const ctl = controllers.get(id);
    controllers.delete(id);                // 摘掉控制器：这次尝试迟到的结果不再改任务状态
    patchJob(id, { status: 'cancelled', endedAt: Date.now() });
    ctl?.abort();                          // run() 的 catch 里记流水、腾出并发位
  }
}

export function cancelAll(): void {
  for (const j of t2i.get().jobs) if (j.status === 'queued' || j.status === 'running') cancelJob(j.id);
}

/** 重试一张失败或已取消的：重新排到队尾 */
export function retryJob(id: Id): void {
  const job = findJob(id);
  if (!job || (job.status !== 'failed' && job.status !== 'cancelled')) return;
  announced.delete(job.batchId);
  patchJob(id, { status: 'queued', queuedAt: Date.now(), startedAt: 0, endedAt: 0, attempts: 0, error: null });
  pump();
}

export function retryFailed(): void {
  const now = Date.now();
  for (const j of t2i.get().jobs) if (j.status === 'failed') announced.delete(j.batchId);
  t2i.set((s) => ({
    jobs: s.jobs.map((j) => (j.status === 'failed' ? { ...j, status: 'queued' as const, queuedAt: now, startedAt: 0, endedAt: 0, attempts: 0, error: null } : j)),
  }));
  pump();
}

/** 暂停后进行中的跑完，排队的不再发；继续后接着发 */
export function setPaused(paused: boolean): void {
  if (t2i.get().paused === paused) return;
  t2i.set({ paused });
  if (!paused) pump();
}

/**
 * 把已完成、已取消的任务从本次会话列表里清掉（资产不动）。
 * 没能入库的成片（orphan）不清：清掉图就没了，要用户下载后自己重试或关页面。
 */
export function clearFinished(): void {
  const drop = t2i.get().jobs.filter((j) => j.status === 'cancelled' || (j.status === 'done' && !j.orphan));
  if (!drop.length) return;
  const ids = new Set(drop.map((j) => j.id));
  for (const id of ids) releaseOrphanUrl(id);
  t2i.set((s) => ({ jobs: s.jobs.filter((j) => !ids.has(j.id)) }));
}

/** 把某个没入库成片的任务从列表里拿掉（用户已经下载，或者确认不要了） */
export function dismissJob(id: Id): void {
  const job = findJob(id);
  if (!job || isActive(job)) return;
  releaseOrphanUrl(id);
  t2i.set((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) }));
}
