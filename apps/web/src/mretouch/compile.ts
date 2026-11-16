// 把栏里的要求编译成提示词（方案 3.1、3.2；改脸型按「主代理定稿」第 1 条识别不拦）。纯函数，不碰 store。
import type { BaseKind, CategoryDef, Compiled, ModelSpec, RetouchOptions, TransformDef } from './types';
import {
  BASE_LOCAL_TEXT, BG_FULL, BG_REGION, CUSTOM_PREFIX, DARK_CIRCLES, ID_NOTICE, ID_TERMS, KEEP_OBJECT, KEEP_PORTRAIT, KEEP_TRANSFORM,
  MOLES_OFF, MOLES_ON, REGION_TEXT, RESHAPE_NEGATIONS, RESHAPE_PATTERNS, RESHAPE_NOTICE, RESHAPE_NOTICE_GENTLE, RESHAPE_REWRITES, RESHAPE_TERMS,
  RULE_PREFIX, RULE_PREFIX_RESHAPE, SKIN_BANDS, SKIN_GENTLE_MAX, SKIN_MAX, STRAY_HAIR, STYLE_PREFIX, TIER_NAME, TIER_TEXT,
} from './catalog/common';
import { categoryKind, categoryOf, styleOf, transformOf } from './catalog/index';

export const CUSTOM_MAX = 800;
export const PROMPT_MAX = 3800;
/** 方案 7.2 原名保留；定稿后它就是 RESHAPE_TERMS，命中只识别不拦 */
export const FORBIDDEN_TERMS: readonly string[] = RESHAPE_TERMS;

/** 非人像品类规范化后的皮肤选项（不进提示词，只为让哈希稳定） */
const OBJECT_OPTIONS: RetouchOptions = { skin: 0, preserveMoles: true, darkCircles: false, strayHair: false };

const clampInt = (n: number, lo: number, hi: number) => (Number.isFinite(n) ? Math.round(Math.min(hi, Math.max(lo, n))) : lo);

function lookup(spec: ModelSpec): { cat: CategoryDef | null; tf: TransformDef | null } {
  if (spec.kind === 'recipe') return { cat: categoryOf(spec.category) ?? null, tf: null };
  return { cat: null, tf: transformOf(spec.transform) ?? null };
}

/** 人像（做脸部比对与保脸、通过前特写确认）。老照片修复按非人像 */
export function isPortrait(spec: ModelSpec): boolean {
  const { cat, tf } = lookup(spec);
  if (cat) return categoryKind(cat) !== 'object';
  return !!tf?.portrait;
}

function isGentle(spec: ModelSpec): boolean {
  const { cat, tf } = lookup(spec);
  return cat ? cat.gentle : !!tf?.gentle;
}

export function isMultiFace(spec: ModelSpec): boolean {
  const { cat } = lookup(spec);
  return !!cat?.multi;
}

/** 黑白类：品类风格 key 为 mono / monochrome，一键改造带 monochrome 标记（bw-portrait） */
export function isMonochrome(spec: ModelSpec): boolean {
  if (spec.kind === 'recipe') return spec.style === 'mono' || spec.style === 'monochrome';
  return !!transformOf(spec.transform)?.monochrome;
}

export function skinMax(spec: ModelSpec): number {
  return isGentle(spec) ? SKIN_GENTLE_MAX : SKIN_MAX;
}

function bandOf(n: number) {
  const v = clampInt(n, 0, 100);
  return SKIN_BANDS.find((b) => v >= b.min && v <= b.max) ?? SKIN_BANDS[0];
}

export function skinLabel(n: number): string {
  return bandOf(n).label;
}

/** ⑥ 强度句，N 代入实际数值 */
export function skinText(n: number): string {
  return bandOf(n).text.replace('N%', `${clampInt(n, 0, 100)}%`);
}

/** 规范化：轻修品类强度封顶 30、关掉黑眼圈与碎发、锁定保留痣；非人像清掉皮肤选项；本机成片不可用时底图改原片 */
export function normalizeSpec(spec: ModelSpec, env: { localAvailable: boolean }): ModelSpec {
  const custom = spec.custom.trim();
  const base: BaseKind = spec.base === 'local' && !env.localAvailable ? 'original' : spec.base;
  const portrait = isPortrait(spec);
  const gentle = isGentle(spec);
  let options: RetouchOptions = { ...spec.options, skin: clampInt(spec.options.skin, 0, SKIN_MAX) };
  if (!portrait) options = { ...OBJECT_OPTIONS };
  else if (gentle) options = { skin: Math.min(options.skin, SKIN_GENTLE_MAX), preserveMoles: true, darkCircles: false, strayHair: false };
  // 一键改造不带黑眼圈、碎发两句（3.1 节的拼接式里没有 ⑦⑧）
  if (spec.kind === 'transform') options = { ...options, darkCircles: false, strayHair: false };
  const keepFace = portrait ? spec.keepFace : false;
  if (spec.kind === 'recipe') {
    const cat = categoryOf(spec.category);
    const style = cat ? styleOf(cat, spec.style).key : spec.style;
    return { ...spec, style, options, custom, base, keepFace };
  }
  const tf = transformOf(spec.transform);
  const option = tf?.options?.length ? (tf.options.find((o) => o.id === spec.option) ?? tf.options[0]).id : null;
  const body = spec.body == null ? null : spec.body.trim() || null;
  return { ...spec, option, body, options, custom, base, keepFace };
}

/** 词前面同一小句里紧挨着否定词时（「不要瘦脸」）不算 */
function negated(text: string, at: number): boolean {
  let from = at;
  while (from > 0 && at - from < 4 && !/[，。；、,.;!?！？\s]/.test(text[from - 1])) from--;
  const before = text.slice(from, at);
  return RESHAPE_NEGATIONS.some((n) => before.includes(n));
}

/**
 * 补充要求里命中的改脸型、改身材的说法：先按 RESHAPE_TERMS 的固定词（按表的顺序去重），
 * 再按 RESHAPE_PATTERNS 的「部位 + 改动」组合认日常说法（返回原文里命中的那一段，如「脸修瘦」）。
 * 否定说法不算：否定词在命中段前面紧挨着（「不要瘦脸」），或夹在命中段里面（「眼睛别修大」）。
 */
export function reshapeTermsIn(text: string): string[] {
  const hit: string[] = [];
  const t = text.toUpperCase();
  /** 固定词在原文里占过的位置（含否定掉的），组合说法与它重叠时不再另记，免得「瘦脸瘦脸」再记一个「脸瘦」 */
  const covered: [number, number][] = [];
  for (const term of RESHAPE_TERMS) {
    const needle = term.toUpperCase();
    let counted = false;
    for (let i = t.indexOf(needle); i >= 0; i = t.indexOf(needle, i + needle.length)) {
      covered.push([i, i + needle.length]);
      if (!counted && !negated(t, i)) { hit.push(term); counted = true; }
    }
  }
  const overlaps = (a: number, b: number) => covered.some(([x, y]) => a < y && x < b);
  for (const { re } of RESHAPE_PATTERNS) {
    const g = new RegExp(re.source, 'g');
    for (let m = g.exec(t); m; m = g.exec(t)) {
      const end = m.index + m[0].length;
      const inner = RESHAPE_NEGATIONS.some((n) => m![0].includes(n));
      if (!inner && !negated(t, m.index) && !overlaps(m.index, end)) {
        const seg = text.slice(m.index, end);
        if (!hit.includes(seg)) hit.push(seg);
        covered.push([m.index, end]);
        g.lastIndex = end;
        continue;
      }
      g.lastIndex = m.index + 1;
    }
  }
  return hit;
}

/** 改脸型时改写固定文本里与要求冲突的约束句 */
function rewrite(text: string): string {
  let out = text;
  for (const [from, to] of RESHAPE_REWRITES) out = out.split(from).join(to);
  return out;
}

/** FNV-1a 64 位（两路 32 位拼起来），够区分要求 */
function hash64(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000193 ^ 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}

const len = (s: string) => Array.from(s).length;

/**
 * 编译成提示词。region 为真时加局部指令并换背景指令。
 * 传进来的 spec 先按「本机成片可用」规范化（底图不在这里改）；底图该不该改原片由调用方先 normalizeSpec。
 */
export function compile(spec0: ModelSpec, opts?: { region?: boolean }): Compiled {
  const region = !!opts?.region;
  const spec = normalizeSpec(spec0, { localAvailable: true });
  const blockers: string[] = [];
  const notices: string[] = [];
  const portrait = isPortrait(spec);
  const gentle = isGentle(spec);
  const userText = spec.custom + (spec.kind === 'transform' && spec.body ? `\n${spec.body}` : '');
  const reshapeTerms = portrait ? reshapeTermsIn(userText) : [];
  const reshape = reshapeTerms.length > 0;
  const fix = (s: string) => (reshape ? rewrite(s) : s);
  const parts: string[] = [];
  let title = '';

  const personParts = (o: RetouchOptions, withEyesHair: boolean) => {
    parts.push(o.preserveMoles ? MOLES_ON : fix(MOLES_OFF));
    parts.push(fix(skinText(o.skin)));
    if (withEyesHair && !gentle) {
      if (o.darkCircles) parts.push(DARK_CIRCLES);
      if (o.strayHair) parts.push(STRAY_HAIR);
    }
  };

  if (spec.kind === 'recipe') {
    const cat = categoryOf(spec.category);
    if (!cat) {
      blockers.push('找不到这个品类，请重新选择');
      return { prompt: '', title: '', hash: hash64(canonical({ spec, region })), blockers, notices, reshape: false, reshapeTerms: [] };
    }
    const style = styleOf(cat, spec.style);
    const kind = categoryKind(cat);
    title = `${cat.name} · ${TIER_NAME[spec.tier]} · ${style.name}`;
    parts.push(fix(kind === 'object' ? KEEP_OBJECT : KEEP_PORTRAIT));
    parts.push((reshape ? RULE_PREFIX_RESHAPE : RULE_PREFIX) + fix(cat.rule));
    parts.push(fix(TIER_TEXT[kind][spec.tier]));
    parts.push(STYLE_PREFIX + fix(style.prompt));
    if (kind !== 'object') personParts(spec.options, true);
    parts.push(region ? BG_REGION : BG_FULL);
    if (region) parts.push(REGION_TEXT);
    if (spec.category !== 'idphoto' && ID_TERMS.some((t) => spec.custom.includes(t))) notices.push(ID_NOTICE);
  } else {
    const tf = transformOf(spec.transform);
    if (!tf) {
      blockers.push('找不到这个一键改造，请重新选择');
      return { prompt: '', title: '', hash: hash64(canonical({ spec, region })), blockers, notices, reshape: false, reshapeTerms: [] };
    }
    const opt = tf.options?.find((o) => o.id === spec.option) ?? tf.options?.[0];
    title = `一键改造 · ${tf.name}${opt ? ` · ${opt.label}` : ''}`;
    const body = spec.body ?? tf.body;
    parts.push(body.replace('{选项}', opt?.text ?? ''));
    parts.push(fix(KEEP_TRANSFORM));
    if (tf.portrait) personParts(spec.options, false);
    if (region) parts.push(REGION_TEXT);
  }
  if (spec.custom) parts.push(CUSTOM_PREFIX + spec.custom);
  if (spec.base === 'local') parts.push(BASE_LOCAL_TEXT);

  const prompt = parts.join('\n');
  if (reshape) notices.unshift(gentle ? RESHAPE_NOTICE_GENTLE : RESHAPE_NOTICE);
  if (len(spec.custom) > CUSTOM_MAX) blockers.push(`补充要求最多 ${CUSTOM_MAX} 字，现在 ${len(spec.custom)} 字，请删短一些`);
  else if (len(prompt) > PROMPT_MAX) blockers.push(`整段提示词超过 ${PROMPT_MAX} 字（现在 ${len(prompt)} 字），请缩短补充要求`);

  return { prompt, title, hash: hash64(canonical({ spec, region })), blockers, notices, reshape, reshapeTerms };
}

/** 按 1.5 节的表给默认底图 */
export function defaultBase(spec: ModelSpec, env: { localAvailable: boolean; localTouched: boolean; fromRefine: boolean }): BaseKind {
  if (!env.localAvailable) return 'original';
  if (env.fromRefine) return 'local';
  if (spec.kind === 'transform') return transformOf(spec.transform)?.base ?? 'original';
  if (spec.category === 'restoration' || spec.category === 'document') return 'original';
  return env.localTouched ? 'local' : 'original';
}
