// 提示词拼装：变量识别与替换、修饰词追加、把草稿展开成一份份生成参数。全是纯函数，不碰浏览器接口。
import type { PromptVar } from './library/types';
import type { Draft, GenParams } from './types';
import { presetOf } from './presets';

/** 提示词上限：与服务端 /api/generate 的 GEN_PROMPT_MAX 一致（apps/api/server.mjs） */
export const PROMPT_MAX: number = 4000;
/** 反向词上限：与服务端的 GEN_NEGATIVE_MAX 一致 */
export const NEGATIVE_MAX: number = 1000;
/** 每组张数的范围 */
export const COUNT_MIN = 1;
export const COUNT_MAX = 8;

// 变量写成 {key}：key 是 1–24 个字母、数字、下划线或短横线（中文也算字母），里面不能有空格和标点。
// 这样 JSON 片段 {"a":1}、空花括号 {} 都不会被当成变量。
const VAR_SOURCE = '\\{([\\p{L}\\p{N}_-]{1,24})\\}';
const varRe = () => new RegExp(VAR_SOURCE, 'gu');

/** 正文里出现的变量名，按出现顺序去重 */
export function varKeys(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(varRe())) {
    const key = m[1]!;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/** 让 varDefs 与正文一致：正文里有而定义里没有的补一条（label 用 key，default 为空），正文里没有的去掉 */
export function syncVarDefs(body: string, defs: PromptVar[]): PromptVar[] {
  const keys = varKeys(body);
  const out = keys.map((key) => defs.find((d) => d.key === key) ?? { key, label: key, default: '' });
  // 没变化时返回原数组，状态里的引用不变，组件少渲染一次
  if (out.length === defs.length && out.every((d, i) => d === defs[i])) return defs;
  return out;
}

// 数量短语「一瓶」「两只」：数词加一个量词。模板写「一瓶{product}」而填进来的值自己带了「一瓶」「一罐」时，只留值里的那个
const Q_NUM = '一两二三四五六七八九十几数半整\\d';
const Q_UNIT = '个只瓶罐杯盒包件条双套张把台块支束碗盘份款枚颗朵片袋桶根对副幅组间座辆位名盏串';
const LEAD_QUANT = new RegExp(`^[${Q_NUM}]+[${Q_UNIT}]`, 'u');
const TAIL_QUANT = new RegExp(`[${Q_NUM}][${Q_UNIT}]$`, 'u');

/**
 * 填变量：没填用 default，default 也空就原样留 {key}。
 * 变量前面紧挨着数量短语、填进来的值开头也是数量短语时，去掉前面那个，免得出现「一瓶一瓶玫瑰精华水」。
 */
export function fillVars(body: string, defs: PromptVar[], vars: Record<string, string>): string {
  let out = '';
  let last = 0;
  for (const m of body.matchAll(varRe())) {
    const key = m[1]!;
    out += body.slice(last, m.index);
    last = m.index + m[0].length;
    const typed = Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key] ?? '').trim() : '';
    const value = typed || (defs.find((d) => d.key === key)?.default?.trim() ?? '');
    if (!value) { out += m[0]; continue; }
    if (LEAD_QUANT.test(value)) out = out.replace(TAIL_QUANT, '');
    out += value;
  }
  return out + body.slice(last);
}

/** 填完以后还留在正文里的变量名（既没填、也没有默认值） */
export function unfilledKeys(body: string, defs: PromptVar[], vars: Record<string, string>): string[] {
  return varKeys(fillVars(body, defs, vars)).filter((k) => varKeys(body).includes(k));
}

const TAIL_PUNCT = /[\s，,。.；;、！!]+$/u;

function withModifiers(text: string, modifiers: Draft['modifiers']): string {
  let out = text.trim();
  for (const m of modifiers) {
    const piece = m.text.trim().replace(TAIL_PUNCT, '');
    if (!piece || out.includes(piece)) continue;
    const head = out.replace(TAIL_PUNCT, '');
    out = head ? `${head}，${piece}` : piece;
  }
  return out;
}

/** 批量变量里能用的值：去掉空行和首尾空格 */
export function batchValues(draft: Draft): string[] {
  if (!draft.batch) return [];
  return draft.batch.values.map((v) => v.trim()).filter(Boolean);
}

/**
 * 发给模型的全文：填好变量的正文 + 修饰词（用「，」接在末尾，重复的不接）。
 * 开着批量又没传 overrideVars 时，批量变量取第一行的值（预览用）。
 */
export function finalPrompt(draft: Draft, overrideVars?: Record<string, string>): string {
  let vars = draft.vars;
  if (overrideVars) vars = { ...vars, ...overrideVars };
  else if (draft.batch) {
    const first = batchValues(draft)[0];
    if (first) vars = { ...vars, [draft.batch.key]: first };
  }
  return withModifiers(fillVars(draft.body, draft.varDefs, vars), draft.modifiers);
}

/** 把草稿展开成参数快照：不批量返回 1 个，批量返回每行 1 个。refId 先填 null，由队列补 */
export function expandDraft(draft: Draft): GenParams[] {
  const preset = presetOf(draft.presetId);
  const keys = varKeys(draft.body);
  const batchOn = !!draft.batch && keys.includes(draft.batch.key);
  const rows: (Record<string, string> | undefined)[] = batchOn ? batchValues(draft).map((v) => ({ [draft.batch!.key]: v })) : [undefined];
  return rows.map((override) => {
    const merged = { ...draft.vars, ...override };
    // 只留正文里还在用、且填了值的变量
    const vars: Record<string, string> = {};
    for (const k of keys) {
      const v = (merged[k] ?? '').trim();
      if (v) vars[k] = v;
    }
    return {
      prompt: finalPrompt(draft, override ?? {}),
      negative: draft.negative.trim(),
      presetId: preset.id,
      ratio: { w: preset.ratio.w, h: preset.ratio.h },
      tier: draft.tier,
      provider: draft.provider,
      refId: null,
      source: {
        templateId: draft.templateId,
        templateTitle: draft.templateTitle,
        body: draft.body,
        varDefs: draft.varDefs.map((d) => ({ ...d })),
        vars,
        modifiers: draft.modifiers.map((m) => ({ ...m })),
      },
    };
  });
}

/** 生成前的检查：通过返回 null，否则返回给人看的原因 */
export function draftProblem(draft: Draft): string | null {
  if (!draft.body.trim() && draft.modifiers.every((m) => !m.text.trim())) return '先写一句提示词，或者从模板库里套用一个。';
  const keys = varKeys(draft.body);
  const batchOn = !!draft.batch && keys.includes(draft.batch.key);
  if (batchOn && batchValues(draft).length === 0) {
    const label = draft.varDefs.find((d) => d.key === draft.batch!.key)?.label ?? draft.batch!.key;
    return `批量变量「${label}」还没有填值，每行写一个。`;
  }
  const list = expandDraft(draft);
  for (const p of list) {
    const left = varKeys(p.prompt).filter((k) => keys.includes(k));
    if (left.length) {
      const label = draft.varDefs.find((d) => d.key === left[0])?.label ?? left[0]!;
      return `变量「${label}」还没有填。`;
    }
    if (!p.prompt.trim()) return '先写一句提示词，或者从模板库里套用一个。';
    if (p.prompt.length > PROMPT_MAX) return `提示词有 ${p.prompt.length} 字，超过上限 ${PROMPT_MAX} 字，删掉一些再生成。`;
  }
  if (draft.negative.trim().length > NEGATIVE_MAX) return `反向词超过上限 ${NEGATIVE_MAX} 字，删掉一些再生成。`;
  if (!Number.isInteger(draft.count) || draft.count < COUNT_MIN || draft.count > COUNT_MAX) return `每组张数要在 ${COUNT_MIN} 到 ${COUNT_MAX} 之间。`;
  return null;
}

/** 把正文切成文字段和变量段，编辑器高亮与模板详情都用 */
export function tokenize(body: string): { text: string; key: string | null }[] {
  const out: { text: string; key: string | null }[] = [];
  let last = 0;
  for (const m of body.matchAll(varRe())) {
    const at = m.index ?? 0;
    if (at > last) out.push({ text: body.slice(last, at), key: null });
    out.push({ text: m[0], key: m[1]! });
    last = at + m[0].length;
  }
  if (last < body.length) out.push({ text: body.slice(last), key: null });
  return out;
}
