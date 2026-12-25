// localStorage 读写：草稿、设置、库偏好、界面开合、资产流水号。
// 读取时逐字段校验，缺的用默认值补，读不出就整体用默认值。全部包在 try/catch 里，存不了不影响使用。
import type { Tier } from '../api';
import type { ModifierItem, PromptVar } from './library/types';
import type { Draft, ExportOptions, LibPrefs, Prefs, UiPrefs } from './types';

const K_DRAFT = 'xh.t2i.draft';
const K_PREFS = 'xh.t2i.prefs';
const K_LIB = 'xh.t2i.lib';
const K_UI = 'xh.t2i.ui';
const K_SEQ = 'xh.t2i.seq';
const K_BACKUP = 'xh.t2i.lastBackup';
const K_CONC_V2 = 'xh.t2i.concurrency.v2';

export const DEFAULT_PREFS: Prefs = {
  concurrency: 4,
  currentProjectId: '',
  exportOptions: { format: 'png', quality: 0.92, size: { kind: 'asset' }, embedMeta: true, aiBadge: false, manifest: true, pattern: '{项目}_{标题}_{日期}_{序号}' },
  grid: 'm',
  complianceAck: false,
  onboarded: false,
  notify: false,
  avgMs: 35000,
};
export const DEFAULT_LIB: LibPrefs = { fav: [], recent: [], varHistory: {}, myModifiers: [] };
export const DEFAULT_UI: UiPrefs = { libraryOpen: false, paramsOpen: false, assetSideOpen: true, negativeOpen: false };
export const EMPTY_DRAFT: Draft = {
  templateId: null, templateTitle: null, body: '', varDefs: [], vars: {}, batch: null, modifiers: [], negative: '',
  presetId: '1:1', tier: '1k', count: 1, provider: null, reference: null,
};

// ---------------------------------------------------------------------------
// 底层：读写 JSON
// ---------------------------------------------------------------------------
function load(key: string): unknown {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function save(key: string, value: unknown): boolean {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
    return true;
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// 校验小工具
// ---------------------------------------------------------------------------
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, d: string, max = 20000): string => (typeof v === 'string' ? v.slice(0, max) : d);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);
const numIn = (v: unknown, d: number, min: number, max: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d);
const strList = (v: unknown, max: number): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x !== ''))].slice(0, max) : []);
const isTier = (v: unknown): v is Tier => v === '1k' || v === '2k' || v === '4k';

function saneModifiers(v: unknown, max = 200): ModifierItem[] {
  if (!Array.isArray(v)) return [];
  const out: ModifierItem[] = [];
  for (const x of v) {
    if (!isRec(x) || typeof x.text !== 'string' || !x.text.trim()) continue;
    if (out.some((m) => m.text === x.text)) continue;
    out.push({ label: str(x.label, x.text as string, 200) || (x.text as string), text: (x.text as string).slice(0, 2000) });
    if (out.length >= max) break;
  }
  return out;
}

/** 变量定义的校验（备份导入、配方粘贴也用） */
export function saneVarDefs(v: unknown): PromptVar[] {
  if (!Array.isArray(v)) return [];
  const out: PromptVar[] = [];
  for (const x of v) {
    if (!isRec(x) || typeof x.key !== 'string' || !x.key || out.some((d) => d.key === x.key)) continue;
    const def: PromptVar = { key: x.key.slice(0, 24), label: str(x.label, x.key, 60) || x.key, default: str(x.default, '', 2000) };
    const options = strList(x.options, 12);
    if (options.length) def.options = options;
    out.push(def);
  }
  return out;
}

function saneVars(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRec(v)) return out;
  for (const [k, val] of Object.entries(v)) if (typeof val === 'string' && val) out[k] = val.slice(0, 4000);
  return out;
}

/** 把任意来源的对象整理成合法草稿（读 localStorage、粘贴配方都走这里）。reference 一律为空 */
export function saneDraft(raw: unknown): Draft {
  if (!isRec(raw)) return { ...EMPTY_DRAFT };
  let batch: Draft['batch'] = null;
  if (isRec(raw.batch) && typeof raw.batch.key === 'string' && raw.batch.key) {
    batch = { key: raw.batch.key, values: Array.isArray(raw.batch.values) ? raw.batch.values.filter((x): x is string => typeof x === 'string').slice(0, 200) : [] };
  }
  return {
    templateId: strOrNull(raw.templateId),
    templateTitle: strOrNull(raw.templateTitle),
    body: str(raw.body, ''),
    varDefs: saneVarDefs(raw.varDefs),
    vars: saneVars(raw.vars),
    batch,
    modifiers: saneModifiers(raw.modifiers, 60),
    negative: str(raw.negative, '', 4000),
    presetId: str(raw.presetId, '1:1', 40) || '1:1',
    tier: isTier(raw.tier) ? raw.tier : '1k',
    count: Math.round(numIn(raw.count, 1, 1, 8)),
    provider: strOrNull(raw.provider),
    reference: null,
  };
}

function saneExport(raw: unknown): ExportOptions {
  const d = DEFAULT_PREFS.exportOptions;
  if (!isRec(raw)) return { ...d };
  let size: ExportOptions['size'] = d.size;
  const s = raw.size;
  if (isRec(s)) {
    if (s.kind === 'tier' && isTier(s.tier)) size = { kind: 'tier', tier: s.tier };
    else if (s.kind === 'px' && typeof s.width === 'number' && typeof s.height === 'number' && s.width >= 16 && s.height >= 16 && s.width <= 16384 && s.height <= 16384) {
      size = { kind: 'px', width: Math.round(s.width), height: Math.round(s.height) };
    } else if (s.kind === 'asset') size = { kind: 'asset' };
  }
  return {
    format: raw.format === 'jpeg' ? 'jpeg' : 'png',
    quality: numIn(raw.quality, d.quality, 0.6, 1),
    size,
    embedMeta: bool(raw.embedMeta, d.embedMeta),
    aiBadge: bool(raw.aiBadge, d.aiBadge),
    manifest: bool(raw.manifest, d.manifest),
    pattern: str(raw.pattern, d.pattern, 200).trim() || d.pattern,
  };
}

/** 设置的校验：也给 setPrefs 用，保证写进状态的值一定合法 */
export function sanePrefs(raw: unknown): Prefs {
  const d = DEFAULT_PREFS;
  if (!isRec(raw)) return { ...d, exportOptions: { ...d.exportOptions } };
  return {
    concurrency: Math.round(numIn(raw.concurrency, d.concurrency, 1, 4)),
    currentProjectId: str(raw.currentProjectId, '', 64),
    exportOptions: saneExport(raw.exportOptions),
    grid: raw.grid === 's' || raw.grid === 'l' ? raw.grid : 'm',
    complianceAck: bool(raw.complianceAck, false),
    onboarded: bool(raw.onboarded, false),
    notify: bool(raw.notify, false),
    avgMs: numIn(raw.avgMs, d.avgMs, 3000, 600000),
  };
}

function saneLib(raw: unknown): LibPrefs {
  if (!isRec(raw)) return { fav: [], recent: [], varHistory: {}, myModifiers: [] };
  const varHistory: Record<string, string[]> = {};
  if (isRec(raw.varHistory)) {
    for (const [k, v] of Object.entries(raw.varHistory).slice(0, 500)) {
      const list = strList(v, 5);
      if (list.length) varHistory[k] = list;
    }
  }
  return { fav: strList(raw.fav, 2000), recent: strList(raw.recent, 20), varHistory, myModifiers: saneModifiers(raw.myModifiers) };
}

function saneUi(raw: unknown): UiPrefs {
  const d = DEFAULT_UI;
  if (!isRec(raw)) return { ...d };
  return {
    libraryOpen: bool(raw.libraryOpen, d.libraryOpen),
    paramsOpen: bool(raw.paramsOpen, d.paramsOpen),
    assetSideOpen: bool(raw.assetSideOpen, d.assetSideOpen),
    negativeOpen: bool(raw.negativeOpen, d.negativeOpen),
  };
}

// ---------------------------------------------------------------------------
// 对外
// ---------------------------------------------------------------------------
export function readPrefs(): Prefs {
  const p = sanePrefs(load(K_PREFS));
  // 旧版本默认值偏小，升级一次到 4；用户之后手动改回 1 不再覆盖
  try {
    if (!globalThis.localStorage?.getItem(K_CONC_V2)) {
      p.concurrency = DEFAULT_PREFS.concurrency;
      save(K_PREFS, p);
      globalThis.localStorage?.setItem(K_CONC_V2, '1');
    }
  } catch { /* 存不了就按默认值用 */ }
  return p;
}
export function writePrefs(p: Prefs): void { save(K_PREFS, p); }
export function readLib(): LibPrefs { return saneLib(load(K_LIB)); }
export function writeLib(l: LibPrefs): void { save(K_LIB, l); }
export function readUi(): UiPrefs { return saneUi(load(K_UI)); }
export function writeUi(u: UiPrefs): void { save(K_UI, u); }
export function readDraft(): Draft { return saneDraft(load(K_DRAFT)); }

let draftTimer: ReturnType<typeof setTimeout> | null = null;
let draftPending: Draft | null = null;
let flushHooked = false;

/** 立刻把还没落盘的草稿写下去（页面要关时调） */
export function flushDraft(): void {
  if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
  if (!draftPending) return;
  const { reference: _drop, ...rest } = draftPending;
  void _drop;
  draftPending = null;
  save(K_DRAFT, rest);
}

/** 内部 400ms 防抖；reference 不存 */
export function writeDraft(d: Draft): void {
  draftPending = d;
  if (!flushHooked && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    flushHooked = true;
    // 关页面、切后台时把最后一次修改写下去，防抖窗口里的字不丢
    window.addEventListener('pagehide', flushDraft);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushDraft(); });
  }
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(flushDraft, 400);
}

let seqMemory = 0;
function readSeq(): number {
  const v = load(K_SEQ);
  return Math.max(seqMemory, typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
}

/** 资产流水号：从 1 起，每调一次加一。localStorage 存不了时只在本次会话里递增 */
export function nextSeq(): number {
  seqMemory = readSeq() + 1;
  save(K_SEQ, seqMemory);
  return seqMemory;
}

/** 保证流水号不小于 n：启动时按库里最大的 seq 调一次，导入备份后也调，防止清过 localStorage 后重号 */
export function ensureSeqAtLeast(n: number): void {
  if (!(n > readSeq())) return;
  seqMemory = Math.floor(n);
  save(K_SEQ, seqMemory);
}

/** 上次导出备份的时间（毫秒）；没备份过为 0 */
export function readLastBackup(): number {
  const v = load(K_BACKUP);
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
export function writeLastBackup(at: number): void { save(K_BACKUP, at); }
