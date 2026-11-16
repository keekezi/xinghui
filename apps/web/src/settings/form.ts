// 「模型与密钥」表单的数据：服务端配置 ↔ 表单、校验、只含改动字段的补丁。纯函数，不碰界面。
import type { AdminConfig, AdminPatch, AdminProvider } from '../api';

export interface ProviderForm {
  id: string;
  label: string;
  base: string;
  model: string;
  /** 新密钥；留空表示不改 */
  key: string;
  /** 清除服务器上已存的密钥 */
  clearKey: boolean;
  enabled: boolean;
}
export interface VisionForm { base: string; model: string; key: string; clearKey: boolean }
export interface Form {
  providers: ProviderForm[];
  active: string;
  fallback: boolean;
  vision: VisionForm;
  /** 超时，界面上按秒填 */
  imageSec: string;
  adviceSec: string;
}

export const PRIMARY = 'primary';
export const BACKUP = 'backup';
export const DEFAULT_LABEL: Record<string, string> = { [PRIMARY]: '主用模型', [BACKUP]: 'Seedream（备用）' };
export const TIMEOUT_RANGE = { image: [10, 1800], advice: [3, 120] } as const;

const blank = (id: string): AdminProvider => ({ id, label: DEFAULT_LABEL[id] ?? id, base: '', model: '', keySet: false, keyTail: '', enabled: false });

/** 界面上固定有主用、备用两张卡；服务端没有的那张按空卡显示，其余的（如果有）跟在后面 */
export function providersOf(cfg: AdminConfig): AdminProvider[] {
  const list = cfg.image?.providers ?? [];
  const pick = (id: string) => list.find((p) => p.id === id) ?? blank(id);
  return [pick(PRIMARY), pick(BACKUP), ...list.filter((p) => p.id !== PRIMARY && p.id !== BACKUP)];
}

const sec = (ms: number | undefined, fallback: number) => String(Math.round((typeof ms === 'number' && ms > 0 ? ms : fallback * 1000) / 1000));

export function toForm(cfg: AdminConfig): Form {
  return {
    providers: providersOf(cfg).map((p) => ({ id: p.id, label: p.label ?? '', base: p.base ?? '', model: p.model ?? '', key: '', clearKey: false, enabled: !!p.enabled })),
    active: cfg.image?.active || PRIMARY,
    fallback: !!cfg.image?.fallback,
    vision: { base: cfg.vision?.base ?? '', model: cfg.vision?.model ?? '', key: '', clearKey: false },
    imageSec: sec(cfg.timeouts?.imageMs, 300),
    adviceSec: sec(cfg.timeouts?.adviceMs, 20),
  };
}

/** 保存后这把密钥在不在（已存且没有要清除，或者这次填了新的） */
export function willHaveKey(saved: { keySet: boolean } | undefined, f: { key: string; clearKey: boolean }): boolean {
  return !!f.key.trim() || (!!saved?.keySet && !f.clearKey);
}

/** 这个生图模型现在不能用的原因；能用返回 null */
export function unusableReason(saved: AdminProvider | undefined, f: ProviderForm): string | null {
  if (!willHaveKey(saved, f)) return '还没有填密钥';
  if (!f.enabled) return '没有启用';
  return null;
}

export type Errors = Record<string, string>;
const HTTP = /^https?:\/\/\S+$/i;

function checkSeconds(text: string, [min, max]: readonly [number, number]): string | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return `填 ${min}–${max} 之间的整数`;
  const n = Number(t);
  return n < min || n > max ? `范围是 ${min}–${max} 秒` : null;
}

/** 校验。键名：p.<id>.base / p.<id>.model / vision.base / vision.model / t.image / t.advice */
export function validate(f: Form): Errors {
  const e: Errors = {};
  for (const p of f.providers) {
    const base = p.base.trim();
    if (base && !HTTP.test(base)) e[`p.${p.id}.base`] = '接口地址要以 http:// 或 https:// 开头';
    else if (!base && p.enabled) e[`p.${p.id}.base`] = '启用前先填接口地址';
    if (p.enabled && !p.model.trim()) e[`p.${p.id}.model`] = '启用前先填模型名';
  }
  const vb = f.vision.base.trim();
  if (vb && !HTTP.test(vb)) e['vision.base'] = '接口地址要以 http:// 或 https:// 开头';
  if (vb && !f.vision.model.trim()) e['vision.model'] = '填了地址就要填模型名';
  const ti = checkSeconds(f.imageSec, TIMEOUT_RANGE.image);
  if (ti) e['t.image'] = ti;
  const ta = checkSeconds(f.adviceSec, TIMEOUT_RANGE.advice);
  if (ta) e['t.advice'] = ta;
  return e;
}

/** 密钥字段：填了新的传字符串，要清除传 null，其余不带这个字段 */
function keyPatch(f: { key: string; clearKey: boolean }): { key?: string | null } {
  if (f.key.trim()) return { key: f.key.trim() };
  if (f.clearKey) return { key: null };
  return {};
}

/** 只含改动字段的补丁；没有改动返回 null */
export function buildPatch(cfg: AdminConfig, f: Form): AdminPatch | null {
  const was = toForm(cfg);
  const patch: AdminPatch = {};

  const providers: NonNullable<NonNullable<AdminPatch['image']>['providers']> = [];
  for (const p of f.providers) {
    const old = was.providers.find((o) => o.id === p.id);
    const item: (typeof providers)[number] = { id: p.id, ...keyPatch(p) };
    if (!old || p.label.trim() !== old.label.trim()) item.label = p.label.trim();
    if (!old || p.base.trim() !== old.base.trim()) item.base = p.base.trim();
    if (!old || p.model.trim() !== old.model.trim()) item.model = p.model.trim();
    if (!old || p.enabled !== old.enabled) item.enabled = p.enabled;
    if (Object.keys(item).length > 1) providers.push(item);
  }
  const image: NonNullable<AdminPatch['image']> = {};
  if (f.active !== was.active) image.active = f.active;
  if (f.fallback !== was.fallback) image.fallback = f.fallback;
  if (providers.length) image.providers = providers;
  if (Object.keys(image).length) patch.image = image;

  const vision: NonNullable<AdminPatch['vision']> = { ...keyPatch(f.vision) };
  if (f.vision.base.trim() !== was.vision.base.trim()) vision.base = f.vision.base.trim();
  if (f.vision.model.trim() !== was.vision.model.trim()) vision.model = f.vision.model.trim();
  if (Object.keys(vision).length) patch.vision = vision;

  const timeouts: NonNullable<AdminPatch['timeouts']> = {};
  if (f.imageSec.trim() !== was.imageSec) timeouts.imageMs = Number(f.imageSec.trim()) * 1000;
  if (f.adviceSec.trim() !== was.adviceSec) timeouts.adviceMs = Number(f.adviceSec.trim()) * 1000;
  if (Object.keys(timeouts).length) patch.timeouts = timeouts;

  return Object.keys(patch).length ? patch : null;
}

/** 服务端 bad_config 的说明大致落在哪个区域（按字段名和中文关键词猜；猜不到返回 null，只在底部显示） */
export function errorArea(text: string): string | null {
  const t = text.toLowerCase();
  if (/timeout|超时/.test(t)) return 'timeouts';
  if (/vision|视觉|微调/.test(t)) return 'vision';
  if (/backup|备用|seedream/.test(t)) return `p.${BACKUP}`;
  if (/primary|主用/.test(t)) return `p.${PRIMARY}`;
  return null;
}
