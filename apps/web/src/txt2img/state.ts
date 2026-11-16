// 文生图工作台的状态容器，以及界面、草稿、库偏好这三组动作。
// 队列动作在 queue.ts，资产动作在 assets.ts，导出与备份在 exporter.ts、backup.ts。
// 组件用 t2i.use(s => s.xxx) 取原始值或状态里已有的对象；派生列表在组件里 useMemo，不在选择器里新建对象。
import type { PromptTemplate, ModifierItem } from './library/types';
import type { Tier } from '../api';
import { getHealth } from '../api';
import type { ConfirmAsk, Dialog, Draft, GenParams, LibPrefs, Prefs, T2iState, UiPrefs, UserTemplate } from './types';
import { createStore } from '../store';
import {
  EMPTY_DRAFT, ensureSeqAtLeast, readDraft, readLib, readPrefs, readUi, saneDraft, sanePrefs, saneVarDefs,
  writeDraft, writeLib, writePrefs, writeUi,
} from './prefs';
import { COUNT_MAX, COUNT_MIN, syncVarDefs, varKeys } from './compose';
import { presetOf } from './presets';
import { allAssets, allProjects, allTemplates, dbErrorText, dbInfo, deleteAssets, deleteTemplate, getRef, newId, onDbEvent, openDb, putTemplate } from './db';
import { refreshUsage } from './usage';
import { refreshStorage } from './assets';
import { imageSize } from './imaging';
import { kickQueue } from './queue';

/** 回收站保留几天 */
export const TRASH_DAYS = 7;

const initialDraft = readDraft();

export const t2i = createStore<T2iState>({
  ready: false,
  persistence: 'idb',
  health: undefined,
  tab: 'create',
  dialog: null,
  draft: initialDraft,
  jobs: [],
  paused: false,
  assets: [],
  projects: [],
  userTemplates: [],
  // 与 assets.ts 的 EMPTY_FILTER 内容相同。这里不直接引用：两个文件互相 import，模块初始化时那个常量可能还没就绪
  filter: { scope: 'all', query: '', tags: [], presetId: '', templateId: '', from: 0, to: 0, downloaded: 'any' },
  selection: [],
  prefs: readPrefs(),
  lib: readLib(),
  ui: readUi(),
  storage: { assetBytes: 0, usage: 0, quota: 0, persisted: false },
  // 启动时先放一条全零的，boot() 读完库再换成真的。不在这里调 usage.ts 的函数：互相 import 的模块初始化顺序不保证
  today: { day: '', ok: 0, failed: 0, cancelled: 0, units: 0, byTier: { '1k': 0, '2k': 0, '4k': 0 }, fallback: 0, msTotal: 0 },
  totals: { ok: 0, failed: 0, cancelled: 0, units: 0, byTier: { '1k': 0, '2k': 0, '4k': 0 }, days: 0 },
  toast: null,
  confirm: null,
});

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
let booting: Promise<void> | null = null;

/** 从库里重新读资产、项目、我的模板、用量（启动与导入备份后调） */
export async function reloadFromDb(): Promise<void> {
  const [assets, projects, userTemplates] = await Promise.all([allAssets(), allProjects(), allTemplates()]);
  ensureSeqAtLeast(assets.reduce((n, a) => Math.max(n, a.seq || 0), 0));
  t2i.set({ assets, projects, userTemplates });
  await refreshUsage();
  await refreshStorage();
}

async function purgeExpiredTrash(): Promise<void> {
  const limit = Date.now() - TRASH_DAYS * 86400000;
  const ids = t2i.get().assets.filter((a) => a.trashedAt > 0 && a.trashedAt < limit).map((a) => a.id);
  if (!ids.length) return;
  await deleteAssets(ids);
  const gone = new Set(ids);
  t2i.set((s) => ({ assets: s.assets.filter((a) => !gone.has(a.id)) }));
}

function hookLeaveWarning() {
  window.addEventListener('beforeunload', (e) => {
    const busy = t2i.get().jobs.some((j) => j.status === 'queued' || j.status === 'running' || j.status === 'saving');
    if (!busy) return;
    // 还有没出完的图：让浏览器弹离开确认（文案由浏览器定）
    e.preventDefault();
    e.returnValue = '';
  });
}

/** 工作台挂载时调一次（重复调用无害）：开库、读资产与项目与模板、读用量、问 health、清回收站过期项、登记离开提醒 */
export function boot(): Promise<void> {
  booting ??= (async () => {
    void refreshHealth();
    hookLeaveWarning();
    onDbEvent((e) => {
      if (e.type === 'fallback') t2i.set({ persistence: 'memory' });
      showToast(e.message, undefined, undefined, 20000);
    });
    try {
      const mode = await openDb();
      t2i.set({ persistence: mode });
      await reloadFromDb();
      await purgeExpiredTrash();
      // 当前项目已经不在了（在别的标签页删了）：回到未归档
      const s = t2i.get();
      if (s.prefs.currentProjectId && !s.projects.some((p) => p.id === s.prefs.currentProjectId)) setPrefs({ currentProjectId: '' });
      await refreshStorage();
    } catch (e) {
      // 库开着但读不出来：界面照常能用，把原因告诉用户，不装作没事
      showToast(`读取本机资产库出错：${dbErrorText(e)}`, undefined, undefined, 20000);
    } finally {
      t2i.set({ ready: true, persistence: dbInfo().mode === 'memory' ? 'memory' : t2i.get().persistence });
    }
  })();
  return booting;
}

/** 重新问一次服务端状态（设置窗口关掉后调） */
export async function refreshHealth(): Promise<void> {
  try { t2i.set({ health: await getHealth(true) }); } catch { t2i.set({ health: null }); }
}

// ---------------------------------------------------------------------------
// 界面
// ---------------------------------------------------------------------------
export function setTab(tab: T2iState['tab']): void {
  if (t2i.get().tab !== tab) t2i.set({ tab });
}
export function openDialog(d: Exclude<Dialog, null>): void { t2i.set({ dialog: d }); }
export function closeDialog(): void { if (t2i.get().dialog) t2i.set({ dialog: null }); }

export function setUi(patch: Partial<UiPrefs>): void {
  const ui = { ...t2i.get().ui, ...patch };
  t2i.set({ ui });
  writeUi(ui);
}

export function setPrefs(patch: Partial<Prefs>): void {
  const before = t2i.get().prefs;
  const prefs = sanePrefs({ ...before, ...patch });
  t2i.set({ prefs });
  writePrefs(prefs);
  // 打开系统通知时顺手申请授权（必须由用户的点击触发，所以放在这里）
  if (prefs.notify && !before.notify && typeof Notification !== 'undefined' && Notification.permission === 'default') {
    void Promise.resolve(Notification.requestPermission()).then((perm) => {
      if (perm !== 'granted') {
        setPrefs({ notify: false });
        toast('浏览器没有允许通知，出图完成提醒已关掉。');
      }
    }).catch(() => { /* 老浏览器不返回 Promise */ });
  }
  if (prefs.concurrency !== before.concurrency) kickQueue();
}

let toastSeq = 0;
let toastAction: (() => void) | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function showToast(text: string, action?: string, onAction?: () => void, ms?: number) {
  if (toastTimer) clearTimeout(toastTimer);
  const id = ++toastSeq;
  toastAction = action && onAction ? onAction : null;
  t2i.set({ toast: toastAction ? { id, text, action } : { id, text } });
  // 带按钮的多留一会儿，给人反应的时间
  toastTimer = setTimeout(() => { if (t2i.get().toast?.id === id) dismissToast(); }, ms ?? (toastAction ? 8000 : 4500));
}

/** 底部提示条。action 是按钮文字，onAction 在点按钮时执行。一段时间后自己消失 */
export function toast(text: string, action?: string, onAction?: () => void): void {
  showToast(text, action, onAction);
}
/** 手动关掉提示条 */
export function dismissToast(): void {
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  toastAction = null;
  if (t2i.get().toast) t2i.set({ toast: null });
}
export function runToastAction(): void {
  const fn = toastAction;
  dismissToast();
  fn?.();
}

let confirmResolve: ((ok: boolean) => void) | null = null;

/** 弹确认框，用户点确定时 resolve(true)。上一个还没答就又问时，上一个按「取消」算 */
export function askConfirm(ask: ConfirmAsk): Promise<boolean> {
  confirmResolve?.(false);
  return new Promise<boolean>((resolve) => {
    confirmResolve = resolve;
    t2i.set({ confirm: ask });
  });
}
export function answerConfirm(ok: boolean): void {
  const fn = confirmResolve;
  confirmResolve = null;
  if (t2i.get().confirm) t2i.set({ confirm: null });
  fn?.(ok);
}

// ---------------------------------------------------------------------------
// 草稿
// ---------------------------------------------------------------------------
/** 套用模板成功后在 window 上发的事件名：工作台据此展开输入坞、把编辑器滚回视野 */
export const APPLIED_EVENT = 't2i:template-applied';

/** 最近一次由模板、配方或资产参数填进编辑器的正文：和它不一样就说明用户手改过，套用别的模板前要确认 */
let appliedBody: string | null = initialDraft.templateId ? initialDraft.body : null;
/** 见过的变量定义：用户把 {product} 删了又打回来时，中文名、默认值和快捷项还在 */
const knownDefs = new Map<string, Draft['varDefs'][number]>();
for (const d of initialDraft.varDefs) knownDefs.set(d.key, d);

function patchDraft(patch: Partial<Draft>) {
  const draft = { ...t2i.get().draft, ...patch };
  t2i.set({ draft });
  writeDraft(draft);
}
function replaceDraft(draft: Draft) {
  knownDefs.clear();
  for (const d of draft.varDefs) knownDefs.set(d.key, d);
  t2i.set({ draft });
  writeDraft(draft);
}

/**
 * 改过的正文还算不算出自原模板：和套用时的正文比，开头加结尾还一样的字数占到模板的三成（至少 8 个字）就算。
 * 只改几个词、在中间插一句都还算；全选后重写、清空就不算了。不知道套用时的原文（比如刷新后）时保守地算作还是。
 */
export function stillFromTemplate(body: string, applied: string | null): boolean {
  if (!body.trim()) return false;
  if (applied === null) return true;
  const max = Math.min(body.length, applied.length);
  let head = 0;
  while (head < max && body[head] === applied[head]) head++;
  let tail = 0;
  while (tail < max - head && body[body.length - 1 - tail] === applied[applied.length - 1 - tail]) tail++;
  return head + tail >= Math.min(applied.length, Math.max(8, Math.round(applied.length * 0.3)));
}

export function setBody(body: string): void {
  const d = t2i.get().draft;
  if (body === d.body) return;
  const pool = [...d.varDefs, ...[...knownDefs.values()].filter((k) => !d.varDefs.some((x) => x.key === k.key))];
  const varDefs = syncVarDefs(body, pool);
  for (const def of varDefs) if (!knownDefs.has(def.key) || def.label !== def.key) knownDefs.set(def.key, def);
  const same = varDefs.length === d.varDefs.length && varDefs.every((x, i) => x === d.varDefs[i]);
  const batch = d.batch && !varKeys(body).includes(d.batch.key) ? null : d.batch;
  // 正文已经和套用的模板对不上了（整段重写、清空）：去掉「来自模板」的标记，出的图也不再记到这条模板名下
  const keep = !d.templateId || stillFromTemplate(body, appliedBody);
  patchDraft({ body, varDefs: same ? d.varDefs : varDefs, batch, ...(keep ? {} : { templateId: null, templateTitle: null }) });
}

export function setVar(key: string, value: string): void {
  const vars = { ...t2i.get().draft.vars };
  if (value) vars[key] = value; else delete vars[key];
  patchDraft({ vars });
}

export function setBatch(batch: Draft['batch']): void {
  patchDraft({ batch: batch ? { key: batch.key, values: [...batch.values] } : null });
}

/** 按 text 判断是否已选：选了就去掉，没选就加在最后 */
export function toggleModifier(item: ModifierItem): void {
  const list = t2i.get().draft.modifiers;
  if (list.some((m) => m.text === item.text)) patchDraft({ modifiers: list.filter((m) => m.text !== item.text) });
  else if (item.text.trim()) patchDraft({ modifiers: [...list, { label: item.label, text: item.text }] });
}
export function removeModifier(text: string): void {
  const list = t2i.get().draft.modifiers;
  if (list.some((m) => m.text === text)) patchDraft({ modifiers: list.filter((m) => m.text !== text) });
}
export function setNegative(text: string): void { patchDraft({ negative: text }); }
export function setPreset(presetId: string): void { patchDraft({ presetId: presetOf(presetId).id }); }
export function setTier(tier: Tier): void { if (tier === '1k' || tier === '2k' || tier === '4k') patchDraft({ tier }); }
export function setCount(n: number): void {
  patchDraft({ count: Math.min(COUNT_MAX, Math.max(COUNT_MIN, Math.round(Number.isFinite(n) ? n : 1))) });
}
export function setProvider(id: string | null): void { patchDraft({ provider: id || null }); }

/** 传 File 或 Blob 都行；内部读尺寸。传 null 移除。读不出来时弹提示，参考图保持原样 */
export async function setReference(file: Blob | null, name?: string): Promise<void> {
  if (!file) { patchDraft({ reference: null }); return; }
  try {
    const { width, height } = await imageSize(file);
    const fileName = name ?? (typeof File !== 'undefined' && file instanceof File ? file.name : '') ?? '';
    patchDraft({ reference: { blob: file, name: fileName || '参考图', width, height } });
  } catch (e) {
    toast(e instanceof Error ? e.message : '读不出这张图片。');
  }
}

/** 清空编辑器（正文、变量、修饰词、反向词、模板来源、参考图；画幅、档位、张数、模型不动），提示条带「撤销」 */
export function clearDraft(): void {
  const prev = t2i.get().draft;
  const prevApplied = appliedBody;
  const prevDefs = [...knownDefs.values()];
  replaceDraft({ ...EMPTY_DRAFT, presetId: prev.presetId, tier: prev.tier, count: prev.count, provider: prev.provider });
  appliedBody = null;
  toast('已清空', '撤销', () => {
    replaceDraft(prev);
    for (const d of prevDefs) knownDefs.set(d.key, d);
    appliedBody = prevApplied;
  });
}

function pushRecent(lib: LibPrefs, id: string): LibPrefs {
  return { ...lib, recent: [id, ...lib.recent.filter((x) => x !== id)].slice(0, 20) };
}
function setLib(lib: LibPrefs) {
  t2i.set({ lib });
  writeLib(lib);
}

/**
 * 套用模板：覆盖正文、变量定义、变量值（清空）、反向词、画幅；修饰词、档位、张数、参考图不动。
 * 记入最近使用。编辑器有手写内容时先弹确认，用户取消返回 false。
 */
export async function applyTemplate(tpl: PromptTemplate): Promise<boolean> {
  const d = t2i.get().draft;
  if (d.body.trim() && d.body !== appliedBody) {
    const ok = await askConfirm({ title: '换成这个模板？', body: `编辑器里现有的提示词会被「${tpl.title}」替换。修饰词、清晰度、张数和参考图不动。`, ok: '替换' });
    if (!ok) return false;
  }
  const now = t2i.get().draft;
  replaceDraft({
    ...now,
    templateId: tpl.id,
    templateTitle: tpl.title,
    body: tpl.prompt,
    varDefs: syncVarDefs(tpl.prompt, saneVarDefs(tpl.vars ?? [])),
    vars: {},
    batch: null,
    negative: tpl.negative ?? '',
    presetId: presetOf(tpl.ratio).id,
  });
  appliedBody = tpl.prompt;
  setLib(pushRecent(t2i.get().lib, tpl.id));
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(APPLIED_EVENT));
  return true;
}

/** 把一次生成的参数回填编辑器（微调重生成）。withReference 为真时从库里取回参考图；否则参考图保持现状 */
export async function loadParams(p: GenParams, withReference?: boolean): Promise<void> {
  const now = t2i.get().draft;
  let reference = now.reference;
  if (withReference) {
    reference = null;
    if (p.refId) {
      try {
        const ref = await getRef(p.refId);
        if (ref) reference = { blob: ref.blob, name: '参考图', width: ref.width, height: ref.height };
        else toast('当时用的参考图已经不在库里了，其余参数已回填。');
      } catch (e) {
        toast(`参考图没取回来：${dbErrorText(e)}`);
      }
    }
  }
  const body = p.source?.body ?? p.prompt;
  replaceDraft({
    ...t2i.get().draft,
    templateId: p.source?.templateId ?? null,
    templateTitle: p.source?.templateTitle ?? null,
    body,
    varDefs: syncVarDefs(body, saneVarDefs(p.source?.varDefs ?? [])),
    vars: { ...(p.source?.vars ?? {}) },
    batch: null,
    modifiers: (p.source?.modifiers ?? []).map((m) => ({ ...m })),
    negative: p.negative ?? '',
    presetId: presetOf(p.presetId).id,
    tier: p.tier,
    provider: p.provider ?? null,
    reference,
  });
  appliedBody = body;
}

const RECIPE_KIND = 'xinghui-txt2img-recipe';

/** 当前草稿的配方 JSON 文字（不含参考图） */
export function exportRecipe(): string {
  const { reference: _ref, ...rest } = t2i.get().draft;
  void _ref;
  return JSON.stringify({ kind: RECIPE_KIND, v: 1, draft: rest }, null, 2);
}

/** 从 JSON 文字还原草稿；格式不对返回 false。参考图保持现状 */
export function importRecipe(text: string): boolean {
  let raw: unknown;
  try { raw = JSON.parse(text.trim()); } catch { return false; }
  if (typeof raw !== 'object' || raw === null) return false;
  const obj = raw as { kind?: unknown; draft?: unknown };
  if (obj.kind !== RECIPE_KIND || typeof obj.draft !== 'object' || obj.draft === null) return false;
  if (typeof (obj.draft as { body?: unknown }).body !== 'string') return false;
  const draft = saneDraft(obj.draft);
  draft.varDefs = syncVarDefs(draft.body, draft.varDefs);
  draft.presetId = presetOf(draft.presetId).id;
  if (draft.batch && !varKeys(draft.body).includes(draft.batch.key)) draft.batch = null;
  replaceDraft({ ...draft, reference: t2i.get().draft.reference });
  appliedBody = draft.body;
  return true;
}

// ---------------------------------------------------------------------------
// 库偏好与我的模板
// ---------------------------------------------------------------------------
export function toggleFavTemplate(id: string): void {
  const lib = t2i.get().lib;
  setLib({ ...lib, fav: lib.fav.includes(id) ? lib.fav.filter((x) => x !== id) : [id, ...lib.fav] });
}

/** 存一条「我的常用」修饰词。text 相同的不重复存 */
export function addMyModifier(item: ModifierItem): void {
  const text = item.text.trim();
  if (!text) return;
  const lib = t2i.get().lib;
  if (lib.myModifiers.some((m) => m.text === text)) return;
  setLib({ ...lib, myModifiers: [...lib.myModifiers, { label: item.label.trim() || text.slice(0, 8), text }] });
}
export function removeMyModifier(text: string): void {
  const lib = t2i.get().lib;
  setLib({ ...lib, myModifiers: lib.myModifiers.filter((m) => m.text !== text) });
}

/** 新建（id 传 null）或更新。返回保存后的模板。标题或正文为空、存不进库时抛错（中文说明） */
export async function saveUserTemplate(id: string | null, data: Omit<PromptTemplate, 'id'>): Promise<UserTemplate> {
  const title = data.title.trim();
  if (!title) throw new Error('模板要有一个标题。');
  if (!data.prompt.trim()) throw new Error('模板的提示词不能为空。');
  const now = Date.now();
  const old = id ? t2i.get().userTemplates.find((t) => t.id === id) : undefined;
  const tpl: UserTemplate = {
    ...data,
    title,
    vars: syncVarDefs(data.prompt, saneVarDefs(data.vars ?? [])),
    tags: [...new Set((data.tags ?? []).map((t) => t.trim()).filter(Boolean))],
    id: old?.id ?? `my-${newId()}`,
    custom: true,
    createdAt: old?.createdAt ?? now,
    updatedAt: now,
  };
  try { await putTemplate(tpl); } catch (e) { throw new Error(`模板没存上：${dbErrorText(e)}`); }
  t2i.set((s) => ({ userTemplates: [tpl, ...s.userTemplates.filter((t) => t.id !== tpl.id)] }));
  return tpl;
}

export async function deleteUserTemplate(id: string): Promise<void> {
  try { await deleteTemplate(id); } catch (e) { throw new Error(`模板没删掉：${dbErrorText(e)}`); }
  t2i.set((s) => ({ userTemplates: s.userTemplates.filter((t) => t.id !== id) }));
  const lib = t2i.get().lib;
  if (lib.fav.includes(id) || lib.recent.includes(id)) setLib({ ...lib, fav: lib.fav.filter((x) => x !== id), recent: lib.recent.filter((x) => x !== id) });
}

/** 把成功生成用过的变量值记进 varHistory（队列在入队时调）：每个变量名留最近 5 个，新的在前 */
export function rememberVars(vars: Record<string, string>): void {
  const lib = t2i.get().lib;
  const varHistory = { ...lib.varHistory };
  let changed = false;
  for (const [key, raw] of Object.entries(vars)) {
    const value = raw.trim();
    if (!value || value.length > 200) continue;
    const old = varHistory[key] ?? [];
    if (old[0] === value) continue;
    varHistory[key] = [value, ...old.filter((x) => x !== value)].slice(0, 5);
    changed = true;
  }
  if (changed) setLib({ ...lib, varHistory });
}
