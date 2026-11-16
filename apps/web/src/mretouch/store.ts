// 模型修图的状态与纯状态动作（方案 6.1、7.2）。不发网络请求、不做图像运算。
// 只通过照片 id 与修图台对应；图片本身在 versions.ts 仓库里，这里只记键。
import { createStore } from '../store';
import { loadPrefs, savePrefs, FAVORITES_MAX } from './prefs';
import type { CompareSource, GuardReport, MJob, MRetouchState, ModelSpec, ModelVersion, PhotoModelState, Region, RetouchMode } from './types';

/** 个人写真 · 普修 · 通透原生，强度 30，保留痣，底图原片，1K，保脸开 */
export const DEFAULT_SPEC: ModelSpec = {
  kind: 'recipe', category: 'portrait', tier: 'standard', style: 'clean',
  options: { skin: 30, preserveMoles: true, darkCircles: false, strayHair: false },
  custom: '', base: 'original', out: '1k', keepFace: true, provider: null,
};
export const BATCH_LIMIT = 50;
export const VERSIONS_IN_MEMORY = 6;

/**
 * 追加：store 需要、但自己拿不到的外部信息，由 App（C 包）在启动时接上。
 * localAvailable 接 base.localAvailable；photoOrder 接修图台胶片条的顺序（state.ts 的 photos 的 id）。
 * 没接时：本机成片当作不可用；照片顺序按 id 升序。
 */
export const storeEnv: { localAvailable: () => boolean; photoOrder: () => readonly number[] } = {
  localAvailable: () => false,
  photoOrder: () => Object.keys(mr.get().photos).map(Number).sort((a, b) => a - b),
};

const DEFAULT_COMPARE: MRetouchState['compare'] = { left: 'base', view: 'split', splitX: 0.5, faceZoom: false };

function initialState(): MRetouchState {
  const p = loadPrefs();
  return {
    mode: p.mode,
    modeForced: false,
    consent: false,
    spec: p.spec ?? DEFAULT_SPEC,
    photos: {},
    jobs: [],
    paused: false,
    concurrency: p.concurrency,
    saveToAssets: p.saveToAssets,
    compare: { ...DEFAULT_COMPARE },
    regionDraft: null,
    pendingBatch: null,
    favorites: p.favorites,
    service: null,
    lastStyles: p.lastStyles,
    slowHintOff: p.slowHintOff,
  };
}

/** 与 state.ts 的 store 同一种写法：mr.get() / mr.set() / mr.use(selector) */
export const mr = createStore<MRetouchState>(initialState());

let seq = 0;
/** 本模块用的短 id（版本、常用配方）；时间 + 随机，够区分 */
export function uid(prefix = 'm'): string {
  seq = (seq + 1) % 1e6;
  return `${prefix}${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

const EMPTY_PHOTO: PhotoModelState = { versions: [], currentVersionId: null, approvedVersionId: null };

function photoOf(s: MRetouchState, photoId: number): PhotoModelState {
  return s.photos[photoId] ?? EMPTY_PHOTO;
}

function putPhoto(photoId: number, fn: (p: PhotoModelState) => PhotoModelState) {
  mr.set((s) => ({ photos: { ...s.photos, [photoId]: fn(photoOf(s, photoId)) } }));
}

function keysOf(v: ModelVersion): string[] {
  return [v.rawKey, v.keptKey, v.baseKey, v.thumbKey].filter((k): k is string => !!k);
}

/** 追加：这张照片的模型修图状态；没有时是一个共用的空对象（选择器里可以直接用） */
export function photoState(photoId: number): PhotoModelState {
  return photoOf(mr.get(), photoId);
}

/** 追加：这一版当前展示图对应的把关结论（展示保脸成片且有 kept 报告时取 kept，否则取 raw） */
export function shownGuard(v: ModelVersion): GuardReport {
  return v.show === 'kept' && v.guard.kept ? v.guard.kept : v.guard.raw;
}

/** 追加：这一版要不要特写确认才能通过。非人像的把关结论是 na，不需要 */
export function needsFaceCheck(v: ModelVersion): boolean {
  return v.guard.raw.level !== 'na' && !v.faceChecked;
}

// ───────────── 修图方式与栏里的要求 ─────────────

export function setMode(mode: RetouchMode, opts?: { forced?: boolean }): void {
  const forced = !!opts?.forced;
  mr.set({ mode, modeForced: forced && mode === 'model' });
  // 系统切过去的不记，下次引擎好了照常回到用户自己选的方式
  if (!forced) savePrefs({ mode });
}

/** 顶栏「模型精修」：切到模型修图，档次精修，底图本机成片（引擎可用时） */
export function enterRefine(): void {
  const s = mr.get();
  if (s.mode !== 'model') setMode('model');
  const cur = s.spec;
  const base = storeEnv.localAvailable() ? 'local' : 'original';
  if (cur.kind === 'recipe') {
    setSpec({ ...cur, tier: 'refined', base });
  } else {
    const category = DEFAULT_SPEC.kind === 'recipe' ? DEFAULT_SPEC.category : 'portrait';
    const style = s.lastStyles[category] ?? (DEFAULT_SPEC.kind === 'recipe' ? DEFAULT_SPEC.style : 'clean');
    setSpec({ kind: 'recipe', category, tier: 'refined', style, options: cur.options, custom: cur.custom, base, out: cur.out, keepFace: cur.keepFace, provider: cur.provider });
  }
}

export function setSpec(next: ModelSpec): void {
  const s = mr.get();
  const lastStyles = next.kind === 'recipe' && s.lastStyles[next.category] !== next.style ? { ...s.lastStyles, [next.category]: next.style } : s.lastStyles;
  mr.set({ spec: next, lastStyles });
  savePrefs(lastStyles === s.lastStyles ? { spec: next } : { spec: next, lastStyles });
}

export function setConsent(v: boolean): void {
  mr.set({ consent: v });
}

export function setCompare(patch: Partial<MRetouchState['compare']>): void {
  mr.set((s) => ({ compare: { ...s.compare, ...patch } }));
}

export function setConcurrency(n: 1 | 2 | 3): void {
  mr.set({ concurrency: n });
  savePrefs({ concurrency: n });
}

export function setSaveToAssets(v: boolean): void {
  mr.set({ saveToAssets: v });
  savePrefs({ saveToAssets: v });
}

export function setService(s: MRetouchState['service']): void {
  mr.set({ service: s });
}

/** 追加：关掉「很慢」提示并记在本机（capability.dismissSlowHint 调它） */
export function setSlowHintOff(v: boolean): void {
  mr.set({ slowHintOff: v });
  savePrefs({ slowHintOff: v });
}

// ───────────── 任务（runner.ts 调用） ─────────────

const OPEN: ReadonlySet<MJob['status']> = new Set(['queued', 'preparing', 'running', 'checking', 'unconfirmed']);

export function addJobs(jobs: MJob[]): void {
  if (!jobs.length) return;
  mr.set((s) => ({ jobs: [...s.jobs, ...jobs] }));
}

/** 任务不存在时什么也不做（照片被移走后 runner 晚到的回调） */
export function patchJob(id: string, patch: Partial<MJob>): void {
  const s = mr.get();
  const i = s.jobs.findIndex((j) => j.id === id);
  if (i < 0) return;
  const jobs = s.jobs.slice();
  jobs[i] = { ...jobs[i], ...patch, id };
  mr.set({ jobs });
}

export function removeJob(id: string): void {
  mr.set((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) }));
}

/** 这张照片最新的未结束任务（排队、准备、进行、比对、待确认） */
export function jobOf(photoId: number): MJob | undefined {
  const jobs = mr.get().jobs;
  for (let i = jobs.length - 1; i >= 0; i--) if (jobs[i].photoId === photoId && OPEN.has(jobs[i].status)) return jobs[i];
  return undefined;
}

export function countJobs(jobs: readonly MJob[]): { running: number; queued: number; unconfirmed: number; failed: number } {
  const n = { running: 0, queued: 0, unconfirmed: 0, failed: 0 };
  for (const j of jobs) {
    if (j.status === 'queued') n.queued++;
    else if (j.status === 'preparing' || j.status === 'running' || j.status === 'checking') n.running++;
    else if (j.status === 'unconfirmed') n.unconfirmed++;
    else if (j.status === 'failed') n.failed++;
  }
  return n;
}

// ───────────── 版本 ─────────────

/** 追加并设为当前版本。超出 VERSIONS_IN_MEMORY 时返回被挤掉的版本（调用方负责释放它的图片），否则返回 null */
export function addVersion(v: ModelVersion): ModelVersion | null {
  let evicted: ModelVersion | null = null;
  putPhoto(v.photoId, (p) => {
    let versions = [...p.versions, v];
    if (versions.length > VERSIONS_IN_MEMORY) {
      // 最早的、不是已通过的那一版，也不挤掉刚加进来的这一版
      const i = versions.findIndex((x) => x.id !== v.id && x.id !== p.approvedVersionId && x.review !== 'approved');
      if (i >= 0) {
        evicted = versions[i];
        versions = versions.filter((_, k) => k !== i);
      }
    }
    return { ...p, versions, currentVersionId: v.id };
  });
  return evicted;
}

function findVersion(s: MRetouchState, id: string): ModelVersion | null {
  for (const p of Object.values(s.photos)) {
    const v = p.versions.find((x) => x.id === id);
    if (v) return v;
  }
  return null;
}

function replaceVersion(v: ModelVersion, patch: Partial<ModelVersion>) {
  putPhoto(v.photoId, (p) => ({ ...p, versions: p.versions.map((x) => (x.id === v.id ? { ...x, ...patch, id: v.id, photoId: v.photoId } : x)) }));
}

/** 改审片状态请用 approve / reject / unreject，这里不维护 approvedVersionId */
export function patchVersion(id: string, patch: Partial<ModelVersion>): void {
  const v = findVersion(mr.get(), id);
  if (v) replaceVersion(v, patch);
}

export function selectVersion(photoId: number, versionId: string): void {
  const p = photoOf(mr.get(), photoId);
  if (!p.versions.some((x) => x.id === versionId) || p.currentVersionId === versionId) return;
  putPhoto(photoId, (q) => ({ ...q, currentVersionId: versionId }));
}

export function stepVersion(photoId: number, dir: 1 | -1): void {
  const p = photoOf(mr.get(), photoId);
  if (!p.versions.length) return;
  const i = p.versions.findIndex((x) => x.id === p.currentVersionId);
  const at = i < 0 ? p.versions.length - 1 : Math.min(p.versions.length - 1, Math.max(0, i + dir));
  selectVersion(photoId, p.versions[at].id);
}

export function currentVersion(photoId: number): ModelVersion | null {
  const p = photoOf(mr.get(), photoId);
  return p.versions.find((x) => x.id === p.currentVersionId) ?? null;
}

export function approvedVersion(photoId: number): ModelVersion | null {
  const p = photoOf(mr.get(), photoId);
  return p.approvedVersionId ? p.versions.find((x) => x.id === p.approvedVersionId) ?? null : null;
}

export function versionById(id: string): ModelVersion | null {
  return findVersion(mr.get(), id);
}

/**
 * 通过。人像且没做过特写确认时返回 'need-face-check'，不改状态。
 * 同一张照片原先通过的版本改回待审。
 * 追加可选参数 skipFaceCheck：「全部通过」带过 bulkApprovable() 里的版本时用（4.4 节：一致的版本可以批量通过）。
 */
export function approve(versionId: string, opts?: { skipFaceCheck?: boolean }): 'ok' | 'need-face-check' {
  const v = versionById(versionId);
  if (!v) return 'ok';
  if (!opts?.skipFaceCheck && needsFaceCheck(v)) return 'need-face-check';
  putPhoto(v.photoId, (p) => ({
    ...p,
    approvedVersionId: v.id,
    versions: p.versions.map((x) => (x.id === v.id ? { ...x, review: 'approved' } : x.review === 'approved' ? { ...x, review: 'pending' } : x)),
  }));
  return 'ok';
}

export function confirmFaceChecked(versionId: string): void {
  patchVersion(versionId, { faceChecked: true });
}

export function reject(versionId: string): void {
  const v = versionById(versionId);
  if (!v) return;
  putPhoto(v.photoId, (p) => ({
    ...p,
    approvedVersionId: p.approvedVersionId === v.id ? null : p.approvedVersionId,
    versions: p.versions.map((x) => (x.id === v.id ? { ...x, review: 'rejected' } : x)),
  }));
}

export function unreject(versionId: string): void {
  const v = versionById(versionId);
  if (v && v.review === 'rejected') replaceVersion(v, { review: 'pending' });
}

export function setShow(versionId: string, show: 'kept' | 'raw'): void {
  const v = versionById(versionId);
  if (!v || v.show === show) return;
  if (show === 'kept' && !v.keptKey) return;
  replaceVersion(v, { show });
}

function hasPending(p: PhotoModelState | undefined): boolean {
  return !!p && !p.approvedVersionId && p.versions.some((x) => x.review === 'pending');
}

/** 下一张有待审版本的照片 id（按胶片条顺序往后找，到头绕回；不含 afterPhotoId 本身）；没有返回 null */
export function nextPending(afterPhotoId: number): number | null {
  const s = mr.get();
  const order = storeEnv.photoOrder();
  const i = order.indexOf(afterPhotoId);
  for (let k = 1; k <= order.length; k++) {
    const id = order[(Math.max(i, -1) + k + order.length) % order.length];
    if (id !== afterPhotoId && hasPending(s.photos[id])) return id;
  }
  return null;
}

/**
 * 可以被「全部通过」带过的版本：各自照片的当前版本、状态待审、照片还没有已通过版本，
 * 展示图的把关结论为 consistent 或 na。
 * 改脸型的版本（reshape）按定稿第 2 条不因 review / mismatch 拦下，但脸部特写必须先确认过一次。
 */
export function bulkApprovable(): ModelVersion[] {
  const out: ModelVersion[] = [];
  const s = mr.get();
  for (const id of storeEnv.photoOrder()) {
    const p = s.photos[id];
    if (!p || p.approvedVersionId) continue;
    const v = p.versions.find((x) => x.id === p.currentVersionId);
    if (!v || v.review !== 'pending') continue;
    const level = shownGuard(v).level;
    if (level === 'consistent' || level === 'na') out.push(v);
    else if (v.reshape && v.faceChecked && (level === 'review' || level === 'mismatch')) out.push(v);
  }
  return out;
}

// ───────────── 局部重做 ─────────────

export function startRegion(photoId: number, baseVersionId: string | null): void {
  mr.set({ regionDraft: { photoId, baseVersionId, region: null } });
}

export function setRegion(region: Region | null): void {
  const d = mr.get().regionDraft;
  if (d) mr.set({ regionDraft: { ...d, region } });
}

export function cancelRegion(): void {
  mr.set({ regionDraft: null });
}

// ───────────── 批量确认 ─────────────

export function askBatch(photoIds: number[], spec: ModelSpec): void {
  mr.set({ pendingBatch: { photoIds: photoIds.slice(), spec } });
}

export function clearBatch(): void {
  mr.set({ pendingBatch: null });
}

// ───────────── 常用配方 ─────────────

/** 把栏里当前的整套要求存为常用（含补充要求）。名字空时叫「常用配方」；超过 12 条时挤掉最早的一条 */
export function saveFavorite(name: string): void {
  const s = mr.get();
  const fav = { id: uid('f'), name: name.trim().slice(0, 40) || '常用配方', spec: s.spec };
  const favorites = [...s.favorites, fav].slice(-FAVORITES_MAX);
  mr.set({ favorites });
  savePrefs({ favorites });
}

export function removeFavorite(id: string): void {
  const favorites = mr.get().favorites.filter((f) => f.id !== id);
  mr.set({ favorites });
  savePrefs({ favorites });
}

export function applyFavorite(id: string): void {
  const f = mr.get().favorites.find((x) => x.id === id);
  if (f) setSpec(f.spec);
}

// ───────────── 照片生命周期（由 state.ts 的 photoHooks 触发） ─────────────

/**
 * 忘掉一张照片：删掉它的版本、任务、选区草稿和批量确认里的这一张。返回要释放的图片键。
 * 进行中的任务由调用方先交给 runner.cancelJob 中断，这里只清状态。
 */
export function forgetPhoto(photoId: number): string[] {
  const s = mr.get();
  const p = s.photos[photoId];
  const keys = p ? p.versions.flatMap(keysOf) : [];
  const photos = { ...s.photos };
  delete photos[photoId];
  const pb = s.pendingBatch;
  const left = pb ? pb.photoIds.filter((id) => id !== photoId) : [];
  mr.set({
    photos,
    jobs: s.jobs.filter((j) => j.photoId !== photoId),
    regionDraft: s.regionDraft?.photoId === photoId ? null : s.regionDraft,
    pendingBatch: pb && left.length ? { ...pb, photoIds: left } : null,
  });
  return keys;
}

/** 换一批：清空版本、任务、同意、选区、批量确认和暂停。修图方式、栏里的要求、本机偏好保留。返回要释放的图片键 */
export function resetAll(): string[] {
  const s = mr.get();
  const keys = Object.values(s.photos).flatMap((p) => p.versions.flatMap(keysOf));
  mr.set({
    photos: {}, jobs: [], consent: false, paused: false, regionDraft: null, pendingBatch: null,
    compare: { ...DEFAULT_COMPARE },
  });
  return keys;
}

/** 对比左侧对象的类型守卫：是不是「某一版」 */
export function isVersionSource(c: CompareSource): c is { versionId: string } {
  return typeof c === 'object' && c !== null;
}
