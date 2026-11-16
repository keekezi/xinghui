// 文生图工作台的全部数据类型。与 docs/计划/文生图工作台方案.md 第 3.2 节逐字一致，改这里之前先改方案。
import type { Ratio, Tier, Health } from '../api';
import type { ModifierItem, PromptTemplate, PromptVar } from './library/types';

export type Id = string;

/** 画幅预设。基础比例与平台尺寸都是这个形状 */
export interface RatioPreset {
  /** 如 '1:1'、'taobao-main' */
  id: string;
  group: 'basic' | 'ecom' | 'social' | 'print';
  /** 如「淘宝主图」 */
  name: string;
  ratio: Ratio;
  /** 平台规定的像素；有就能在导出面板里「按平台尺寸」导出 */
  px?: { width: number; height: number };
  note?: string;
  /** 比 21:9 更扁或比 9:21 更长：提示「构图可能被裁切」 */
  extreme?: boolean;
}

/** 内存里的参考图 */
export interface RefImage { blob: Blob; name: string; width: number; height: number }

/** 编辑器草稿（创作区的全部输入） */
export interface Draft {
  /** 来源模板 id（库模板或我的模板），手写为 null */
  templateId: string | null;
  templateTitle: string | null;
  /** 正文，可含 {key} */
  body: string;
  /** 当前正文的变量定义：套用模板时取模板的，手写的 {key} 由 syncVarDefs 补上 */
  varDefs: PromptVar[];
  /** 变量值；没填的 key 不出现，拼装时用 default */
  vars: Record<string, string>;
  /** 批量变量：这个 key 逐行取值，每行一组图。null 为不批量 */
  batch: { key: string; values: string[] } | null;
  /** 选中的修饰词，按点选顺序 */
  modifiers: ModifierItem[];
  negative: string;
  /** RatioPreset.id */
  presetId: string;
  tier: Tier;
  /** 每组几张：1–8 */
  count: number;
  /** null 为自动（服务端主用，失败换备用） */
  provider: string | null;
  reference: RefImage | null;
}

/** 一次生成的参数快照：任务和资产各存一份，回填编辑器靠它 */
export interface GenParams {
  /** 实际发给模型的全文（已填变量、已接修饰词） */
  prompt: string;
  negative: string;
  presetId: string;
  ratio: Ratio;
  /** 用户选的档位：决定默认的查看与导出尺寸 */
  tier: Tier;
  provider: string | null;
  /** 库里 refs 仓库的 id；没用参考图为 null */
  refId: Id | null;
  source: {
    templateId: string | null;
    templateTitle: string | null;
    body: string;
    varDefs: PromptVar[];
    vars: Record<string, string>;
    modifiers: ModifierItem[];
  };
}

export type JobStatus = 'queued' | 'running' | 'saving' | 'done' | 'failed' | 'cancelled';

/** 队列里的一个任务（一张图）。只在内存 */
export interface Job {
  id: Id;
  /** 一次点击「生成」产生的所有任务共用 */
  batchId: Id;
  /** 在本批里的序号，从 0 起 */
  index: number;
  params: GenParams;
  reference: Blob | null;
  projectId: Id | '';
  status: JobStatus;
  queuedAt: number;
  startedAt: number;
  endedAt: number;
  /** 已尝试次数（含自动重试） */
  attempts: number;
  error: { code: string; message: string } | null;
  /** 成功后对应的资产 */
  assetId: Id | null;
  /** 没能入库时（空间不足、内存模式）留在内存里的成片 */
  orphan: { blob: Blob; width: number; height: number } | null;
}

export interface AssetMeta {
  id: Id;
  /** 全局流水号，从 1 起，用于文件名 */
  seq: number;
  createdAt: number;
  batchId: Id;
  params: GenParams;
  /** 默认取模板标题，没有模板取提示词前 12 个字；可改 */
  title: string;
  note: string;
  /** 底片（裁到画幅、未放大）的像素 */
  width: number;
  height: number;
  /** 模型给的原始像素（裁之前） */
  native: { width: number; height: number };
  model: string;
  provider: string;
  /** 备用模型出的 */
  fallback: boolean;
  /** 上游耗时（毫秒） */
  ms: number;
  /** 底片与缩略图合计字节数；瘦身后只算缩略图 */
  bytes: number;
  /** false：已瘦身，只剩缩略图和参数 */
  hasImage: boolean;
  /** 0 | 1，方便以后建索引 */
  favorite: 0 | 1;
  /** '' 为未归档 */
  projectId: Id | '';
  tags: string[];
  /** 0 为正常；非 0 是进回收站的时间 */
  trashedAt: number;
  /** 0 为没下载过；非 0 是最近一次下载时间 */
  downloadedAt: number;
}

export interface Project { id: Id; name: string; note: string; createdAt: number }

export interface UserTemplate extends PromptTemplate {
  custom: true;
  createdAt: number;
  updatedAt: number;
}

export type LedgerStatus = 'ok' | 'failed' | 'cancelled';

/** 一次生成尝试一条。以后计费、对账都读它 */
export interface LedgerEntry {
  id: Id;
  at: number;
  jobId: Id;
  batchId: Id;
  status: LedgerStatus;
  tier: Tier;
  /** 点数：UNIT_COST[tier]，失败和取消记 0 */
  units: number;
  model: string;
  provider: string;
  fallback: boolean;
  ms: number;
  errorCode: string | null;
  /** 来源：不写是文生图工作台；'aigen' 是修图工作台里的「AI 生图」（旧流水）；'mretouch' 是修图台的模型修图 */
  source?: 'aigen' | 'mretouch';
}

export interface UsageDay {
  /** 本地日期 YYYY-MM-DD */
  day: string;
  ok: number;
  failed: number;
  cancelled: number;
  units: number;
  byTier: Record<Tier, number>;
  /** 备用模型出的张数 */
  fallback: number;
  /** 成功任务的上游耗时合计 */
  msTotal: number;
}

export interface UsageTotals { ok: number; failed: number; cancelled: number; units: number; byTier: Record<Tier, number>; days: number }

export interface AssetFilter {
  /** 'all' 全部 | 'fav' 收藏 | 'none' 未归档 | 'trash' 回收站 | 项目 id */
  scope: 'all' | 'fav' | 'none' | 'trash' | Id;
  query: string;
  tags: string[];
  /** RatioPreset.id；'' 不限 */
  presetId: string;
  /** 模板 id；'' 不限 */
  templateId: string;
  /** 起止时间戳；0 不限 */
  from: number;
  to: number;
  downloaded: 'any' | 'yes' | 'no';
}

export interface ExportOptions {
  format: 'png' | 'jpeg';
  /** JPEG 质量 0.6–1 */
  quality: number;
  size:
    | { kind: 'tier'; tier: Tier }
    | { kind: 'asset' }                       // 各张用自己生成时选的档位
    | { kind: 'px'; width: number; height: number };
  /** 写入提示词等参数 */
  embedMeta: boolean;
  /** 加「AI 生成」角标 */
  aiBadge: boolean;
  /** 批量时在 ZIP 里附清单 */
  manifest: boolean;
  /** 命名规则，如 '{项目}_{标题}_{日期}_{序号}' */
  pattern: string;
}

export interface Prefs {
  /** 同时出图数 1–4 */
  concurrency: number;
  /** 新出的图归到哪个项目 */
  currentProjectId: Id | '';
  exportOptions: ExportOptions;
  grid: 's' | 'm' | 'l';
  /** 已看过使用须知 */
  complianceAck: boolean;
  /** 已走过新手引导 */
  onboarded: boolean;
  /** 一批出完发系统通知 */
  notify: boolean;
  /** 最近成功耗时的滑动平均（毫秒），估进度用 */
  avgMs: number;
}

export interface LibPrefs {
  /** 收藏的模板 id */
  fav: string[];
  /** 最近套用的模板 id，新的在前，最多 20 */
  recent: string[];
  /** 变量名 → 最近填过的值，最多 5 */
  varHistory: Record<string, string[]>;
  /** 我的常用修饰词 */
  myModifiers: ModifierItem[];
}

export interface UiPrefs {
  /** 库抽屉（暗房、影楼中等宽度） */
  libraryOpen: boolean;
  /** 参数抽屉（暗房、窄屏） */
  paramsOpen: boolean;
  /** 资产页的筛选侧栏 */
  assetSideOpen: boolean;
  negativeOpen: boolean;
}

export interface StorageInfo {
  /** 资产占用（各条 bytes 之和） */
  assetBytes: number;
  /** 浏览器报的本站已用与配额；拿不到为 0 */
  usage: number;
  quota: number;
  persisted: boolean;
}

export type Dialog =
  | null
  | { type: 'viewer'; assetId: Id; /** 翻页范围：本批或当前筛选结果 */ scope: 'batch' | 'assets' }
  | { type: 'compare'; a: Id; b: Id }
  | { type: 'export'; ids: Id[] }
  | { type: 'template'; templateId: string }
  | { type: 'templateEditor'; templateId: string | null; seed?: Partial<PromptTemplate> }
  | { type: 'project'; projectId: Id | null }
  | { type: 'storage' }
  | { type: 'batchVars'; key: string }
  | { type: 'compliance' }
  | { type: 'shortcuts' }
  | { type: 'queue' };

export interface Toast { id: number; text: string; action?: string }
export interface ConfirmAsk { title: string; body: string; ok: string; danger?: boolean }

export interface T2iState {
  /** 底座启动完（库已开、资产已读） */
  ready: boolean;
  /** 资产存在哪：打不开 IndexedDB 时是 memory */
  persistence: 'idb' | 'memory';
  /** undefined 还在问；null 没连上服务端 */
  health: Health | null | undefined;
  tab: 'create' | 'assets' | 'usage';
  dialog: Dialog;
  draft: Draft;
  /** 本次会话的任务，新的在前 */
  jobs: Job[];
  paused: boolean;
  /** 全部资产（含回收站），createdAt 降序 */
  assets: AssetMeta[];
  projects: Project[];
  userTemplates: UserTemplate[];
  filter: AssetFilter;
  /** 资产页多选 */
  selection: Id[];
  prefs: Prefs;
  lib: LibPrefs;
  ui: UiPrefs;
  storage: StorageInfo;
  today: UsageDay;
  totals: UsageTotals;
  toast: Toast | null;
  confirm: ConfirmAsk | null;
}
