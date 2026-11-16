// 模型修图的全部类型（方案 6.1）。底座包所有；追加只做向后兼容的新增，记在 docs/计划/模型修图方案-底座变更.md。
import type { Ratio, Tier } from '../api';

export type RetouchMode = 'local' | 'model';
export type CategoryGroup = 'portrait' | 'milestones' | 'commercial' | 'scenes' | 'documentary';
export type RecipeTier = 'standard' | 'refined';
export type BaseKind = 'local' | 'original';

export interface StyleDef { key: string; name: string; hint: string; prompt: string }
export interface CategoryDef {
  key: string; name: string; hint: string; group: CategoryGroup;
  /** 品类保护规则（提示词第 ② 段） */
  rule: string;
  /** 人像：显示强度与保护项、做脸部比对与保脸 */
  portrait: boolean;
  /** 轻修品类：强度上限 30，隐藏黑眼圈与碎发 */
  gentle: boolean;
  /** 多人品类：把关徽标后加「只比对了主要人物」 */
  multi?: boolean;
  /** 选中时栏里的提醒（证件、老照片、文档） */
  notice?: string;
  styles: readonly StyleDef[];
}
export interface TransformOption { id: string; label: string; text: string }
export interface TransformDef {
  id: string; name: string; hint: string; group: '精修' | '背景' | '风格' | '修补';
  /** 正文；有 options 时用 {选项} 占位 */
  body: string;
  optionLabel?: string; options?: readonly TransformOption[];
  base: BaseKind; portrait: boolean; gentle?: boolean; monochrome?: boolean;
}

export interface RetouchOptions {
  /** 皮肤修饰强度 0..100 */
  skin: number;
  preserveMoles: boolean; darkCircles: boolean; strayHair: boolean;
}

interface SpecCommon {
  options: RetouchOptions;
  /** 补充要求，≤ 800 字 */
  custom: string;
  base: BaseKind;
  /** 成片档位 */
  out: Tier;
  keepFace: boolean;
  /** null：按服务端的主备规则 */
  provider: string | null;
}
export type ModelSpec =
  | (SpecCommon & { kind: 'recipe'; category: string; tier: RecipeTier; style: string })
  | (SpecCommon & { kind: 'transform'; transform: string; option: string | null; /** 用户改写过的正文；null 用模板原文 */ body: string | null });

/** 相对坐标 0..1 */
export interface Region { x: number; y: number; w: number; h: number }

export interface Compiled {
  prompt: string;
  /** 「婚纱照 · 精修 · 通透韩式」 */
  title: string;
  /** 规范化后的要求的哈希：判断两次要求是否相同 */
  hash: string;
  /** 不允许提交的原因；空数组表示可以提交 */
  blockers: string[];
  /** 只提醒不拦的话 */
  notices: string[];
  /**
   * 定稿第 1 条：补充要求命中 RESHAPE_TERMS（改脸型、改身材）时为真。
   * 不进 blockers；为真时这一版默认不做保脸合成，比对的 mismatch 用中性文案。
   */
  reshape: boolean;
  /** 命中的词，按在 RESHAPE_TERMS 里的顺序去重；reshape 为假时是空数组 */
  reshapeTerms: string[];
}

export type GuardLevel = 'consistent' | 'review' | 'mismatch' | 'unknown' | 'na';
export interface GuardMetrics {
  faceIou: number | null; structure: number | null; shiftPct: number | null; scale: number | null;
  hueDeg: number | null; ev: number | null; satRatio: number | null; frame: number | null; weakTiles: number | null;
}
export interface GuardReport { level: GuardLevel; metrics: GuardMetrics; reasons: string[]; multiFace: boolean }

export type ReviewStatus = 'pending' | 'approved' | 'rejected';
export interface ModelVersion {
  id: string;
  photoId: number;
  /** 这张照片的第几版，从 1 起 */
  seq: number;
  createdAt: number;
  spec: ModelSpec;
  prompt: string; title: string; hash: string;
  /** 实际发出去的底图；baseFellBack：要的是本机成片，渲染失败改发了原片 */
  base: BaseKind; baseFellBack: boolean;
  parentId: string | null;
  region: Region | null;
  /** 原片（摆正后）的像素宽高：比例的唯一来源 */
  sourceRatio: Ratio;
  /** 模型原图裁到原片比例后的尺寸（1K 档的导出尺寸） */
  width: number; height: number;
  native: { width: number; height: number };
  model: string; provider: string; fallback: boolean; ms: number;
  /** 图片在 versions.ts 仓库里的键；keptKey 为 null 表示没有保脸成片 */
  rawKey: string; keptKey: string | null; baseKey: string; thumbKey: string;
  /** 展示与导出用哪一张 */
  show: 'kept' | 'raw';
  guard: { raw: GuardReport; kept: GuardReport | null };
  review: ReviewStatus;
  /** 人像成片是否已经过特写确认 */
  faceChecked: boolean;
  /** 「我的资产」里的 id；没存成为 null */
  assetId: string | null;
  consentAt: number;
  /** 定稿第 1、2 条：这一版按补充要求改了脸型或身材（取自 Compiled.reshape）。为真时默认不做保脸合成 */
  reshape: boolean;
  /** 命中的词（取自 Compiled.reshapeTerms），「这一版的要求」里展示 */
  reshapeTerms: string[];
}

export type MJobStatus = 'queued' | 'preparing' | 'running' | 'checking' | 'done' | 'failed' | 'unconfirmed' | 'cancelled';
export interface MJob {
  id: string; batchId: string; photoId: number; photoName: string;
  spec: ModelSpec; prompt: string; title: string; hash: string;
  parentId: string | null; region: Region | null;
  status: MJobStatus;
  /** 发给服务端的幂等键；每次「新生成」换新的，核对沿用 */
  requestId: string;
  attempts: number;
  queuedAt: number; startedAt: number; sentAt: number; endedAt: number;
  error: { code: string; message: string; maybeBilled: boolean } | null;
  versionId: string | null;
  /** 取自 Compiled.reshape，生成版本时原样带过去 */
  reshape: boolean;
  reshapeTerms: string[];
}

export interface PhotoModelState {
  versions: ModelVersion[];
  /** 看片台正在看的版本 */
  currentVersionId: string | null;
  approvedVersionId: string | null;
}

export type CompareSource = 'original' | 'local' | 'raw' | 'base' | { versionId: string };
export interface MRetouchState {
  mode: RetouchMode;
  /** 引擎不可用、由系统切过来的 */
  modeForced: boolean;
  /** 本批照片已勾选同意（换一批清零，不落盘） */
  consent: boolean;
  /** 栏里当前填的要求（整批共用） */
  spec: ModelSpec;
  photos: Record<number, PhotoModelState>;
  /** 新的在后 */
  jobs: MJob[];
  paused: boolean;
  concurrency: 1 | 2 | 3;
  saveToAssets: boolean;
  compare: { left: CompareSource; view: 'split' | 'side' | 'after'; splitX: number; faceZoom: boolean };
  /** 正在框选局部重做的选区；null 表示不在框选 */
  regionDraft: { photoId: number; baseVersionId: string | null; region: Region | null } | null;
  /** 等用户在批量确认框里点头的一次提交；null 表示没有 */
  pendingBatch: { photoIds: number[]; spec: ModelSpec } | null;
  /** 存在本机的常用配方，最多 12 条 */
  favorites: { id: string; name: string; spec: ModelSpec }[];
  /** 生图服务的状态（来自 /api/health）；null 表示还没问到或没有服务端 */
  service: { configured: boolean; idempotent: boolean; providers: { id: string; label: string; enabled: boolean }[] } | null;
  /** 追加：每个品类上次用的风格（品类 key → 风格 key），落盘在 prefs */
  lastStyles: Record<string, string>;
  /** 追加：「很慢」提示已关（xh.mretouch.slowHintOff 的内存镜像） */
  slowHintOff: boolean;
}
