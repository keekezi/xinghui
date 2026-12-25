// 模型修图的本机记忆（方案 6.1 末尾）。键 xh.mretouch.prefs 存整套偏好；修图方式另存 xh.mretouch.mode，
// 很慢提示另存 xh.mretouch.slowHintOff（1.2、1.3 节写明的键）。同意一律不落盘。
// 读出来的东西逐项校验，坏数据当作没有，不抛错。
import type { Tier } from '../api';
import type { BaseKind, ModelSpec, RecipeTier, RetouchMode, RetouchOptions } from './types';

export const PREFS_KEY = 'xh.mretouch.prefs';
export const MODE_KEY = 'xh.mretouch.mode';
export const SLOW_HINT_KEY = 'xh.mretouch.slowHintOff';
const CONC_V2_KEY = 'xh.mretouch.concurrency.v2';
export const FAVORITES_MAX = 12;

export interface MRetouchPrefs {
  mode: RetouchMode;
  /** 上次的整套要求，补充要求一律清空后再存 */
  spec: ModelSpec | null;
  /** 品类 key → 上次用的风格 key */
  lastStyles: Record<string, string>;
  concurrency: 1 | 2 | 3;
  saveToAssets: boolean;
  favorites: { id: string; name: string; spec: ModelSpec }[];
  slowHintOff: boolean;
}

export const DEFAULT_PREFS: MRetouchPrefs = {
  mode: 'local', spec: null, lastStyles: {}, concurrency: 3, saveToAssets: true, favorites: [], slowHintOff: false,
};

const TIERS: readonly Tier[] = ['1k', '2k', '4k'];
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown, max = 200): x is string => typeof x === 'string' && x.length <= max;

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function readJson(key: string): unknown {
  const ls = storage();
  if (!ls) return null;
  try {
    const raw = ls.getItem(key);
    return raw == null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  const ls = storage();
  if (!ls) return;
  try {
    if (value == null) ls.removeItem(key);
    else ls.setItem(key, value);
  } catch {
    // 无痕模式或空间满：记不住就算了，不打断修图
  }
}

function sanitizeOptions(x: unknown): RetouchOptions | null {
  if (!isObj(x)) return null;
  const skin = typeof x.skin === 'number' && Number.isFinite(x.skin) ? Math.round(Math.min(100, Math.max(0, x.skin))) : null;
  if (skin == null) return null;
  if (typeof x.preserveMoles !== 'boolean' || typeof x.darkCircles !== 'boolean' || typeof x.strayHair !== 'boolean') return null;
  return { skin, preserveMoles: x.preserveMoles, darkCircles: x.darkCircles, strayHair: x.strayHair };
}

/** 校验一份要求；不合格返回 null。只查结构，品类和风格是否存在由 compile.normalizeSpec 管 */
export function sanitizeSpec(x: unknown): ModelSpec | null {
  if (!isObj(x)) return null;
  const options = sanitizeOptions(x.options);
  if (!options) return null;
  const custom = typeof x.custom === 'string' ? x.custom.slice(0, 800) : '';
  const base: BaseKind | null = x.base === 'local' || x.base === 'original' ? x.base : null;
  const out = TIERS.includes(x.out as Tier) ? (x.out as Tier) : null;
  if (!base || !out || typeof x.keepFace !== 'boolean') return null;
  const provider = x.provider === null ? null : str(x.provider, 64) ? x.provider : null;
  const common = { options, custom, base, out, keepFace: x.keepFace, provider };
  if (x.kind === 'recipe') {
    const tier: RecipeTier | null = x.tier === 'standard' || x.tier === 'refined' ? x.tier : null;
    if (!tier || !str(x.category, 64) || !x.category || !str(x.style, 64) || !x.style) return null;
    return { ...common, kind: 'recipe', category: x.category, tier, style: x.style };
  }
  if (x.kind === 'transform') {
    if (!str(x.transform, 64) || !x.transform) return null;
    const option = x.option === null ? null : str(x.option, 64) ? x.option : null;
    const body = x.body === null ? null : str(x.body, 4000) ? x.body : null;
    return { ...common, kind: 'transform', transform: x.transform, option, body };
  }
  return null;
}

/** 读全部偏好。缺的、坏的项用默认值 */
export function loadPrefs(): MRetouchPrefs {
  const p = readJson(PREFS_KEY);
  const out: MRetouchPrefs = { ...DEFAULT_PREFS, lastStyles: {}, favorites: [] };
  if (isObj(p)) {
    const spec = sanitizeSpec(p.spec);
    if (spec) out.spec = { ...spec, custom: '' };
    if (isObj(p.lastStyles)) {
      for (const [k, v] of Object.entries(p.lastStyles)) if (str(k, 64) && str(v, 64)) out.lastStyles[k] = v;
    }
    if (p.concurrency === 1 || p.concurrency === 2 || p.concurrency === 3) out.concurrency = p.concurrency;
    if (typeof p.saveToAssets === 'boolean') out.saveToAssets = p.saveToAssets;
    if (Array.isArray(p.favorites)) {
      for (const f of p.favorites) {
        if (out.favorites.length >= FAVORITES_MAX) break;
        if (!isObj(f) || !str(f.id, 64) || !f.id || !str(f.name, 40)) continue;
        const spec = sanitizeSpec(f.spec);
        if (spec) out.favorites.push({ id: f.id, name: f.name, spec });
      }
    }
  }
  // 旧版本默认 2，升级一次到 3；用户之后手动改回 1/2 不再覆盖
  if (!storage()?.getItem(CONC_V2_KEY)) {
    out.concurrency = DEFAULT_PREFS.concurrency;
    storage()?.setItem(CONC_V2_KEY, '1');
  }
  const mode = storage()?.getItem(MODE_KEY) ?? null;
  if (mode === 'local' || mode === 'model') out.mode = mode;
  out.slowHintOff = storage()?.getItem(SLOW_HINT_KEY) === '1';
  return out;
}

/** 合并写入。mode、slowHintOff 写各自的键，其余写 xh.mretouch.prefs */
export function savePrefs(patch: Partial<MRetouchPrefs>): void {
  if (patch.mode) write(MODE_KEY, patch.mode);
  if (patch.slowHintOff !== undefined) write(SLOW_HINT_KEY, patch.slowHintOff ? '1' : null);
  const keys = ['spec', 'lastStyles', 'concurrency', 'saveToAssets', 'favorites'] as const;
  if (!keys.some((k) => k in patch)) return;
  const prev = readJson(PREFS_KEY);
  const next: Record<string, unknown> = isObj(prev) ? { ...prev } : {};
  for (const k of keys) {
    if (!(k in patch)) continue;
    const v = patch[k];
    next[k] = k === 'spec' && v ? { ...(v as ModelSpec), custom: '' } : v;
  }
  write(PREFS_KEY, JSON.stringify(next));
}

/** 清掉全部模型修图的本机记忆（设置里的「清除本机数据」可调） */
export function clearPrefs(): void {
  write(PREFS_KEY, null);
  write(MODE_KEY, null);
  write(SLOW_HINT_KEY, null);
}
