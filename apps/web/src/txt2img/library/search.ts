// 模板搜索与命中高亮。纯函数，不碰界面。
import type { PromptTemplate, RatioId } from './types';
import { categoryOf } from './index';

/** 各字段的命中分：标题 8、标签 5、分类名 3、用途 2、正文 1 */
const SCORE = { title: 8, tag: 5, category: 3, use: 2, body: 1 } as const;

interface Hay { title: string; tags: string; category: string; use: string; body: string }

// 模板对象不变，小写后的检索文本算一次就够
const hayCache = new WeakMap<PromptTemplate, Hay>();

function hayOf(t: PromptTemplate): Hay {
  let h = hayCache.get(t);
  if (!h) {
    h = {
      title: t.title.toLowerCase(),
      tags: t.tags.join('\n').toLowerCase(),
      category: (categoryOf(t.id)?.name ?? '').toLowerCase(),
      use: t.use.toLowerCase(),
      body: t.prompt.toLowerCase(),
    };
    hayCache.set(t, h);
  }
  return h;
}

/** 把查询拆成词：按空白（含全角空格）分开，转小写，去重 */
export function splitQuery(query: string): string[] {
  const out: string[] = [];
  for (const w of query.toLowerCase().split(/[\s\u3000]+/)) {
    if (w && !out.includes(w)) out.push(w);
  }
  return out;
}

/**
 * 同义词表：一行是一组说法不同、找的是同一类模板的词（全部小写）。搜其中一个，另外几个也算命中，只是分数减半、排在原词命中的后面。
 * 只收老板们常用的叫法，要加词直接往对应那行里加；一个词可以出现在多行。
 */
export const SYNONYMS: readonly (readonly string[])[] = [
  ['白底', '白色背景', '纯白背景', '白背景', '纯白底', '白色底', '纯白'],
  ['小红书', '种草', '红书', '笔记'],
  ['主图', '首图', '头图'],
  ['海报', 'kv', '主视觉'],
  ['横幅', 'banner', '店招', '通栏'],
  ['详情页', '详情', '长图'],
  ['俯拍', '俯视', '顶视', '平铺'],
  ['logo', '标志', '商标', '徽标'],
  ['直播', '直播间'],
  ['抖音', '短视频'],
  ['公众号', '微信'],
  ['春节', '过年', '新年', '新春', '年货', '农历新年'],
  ['元旦', '跨年', '新年'],
  ['元宵', '元宵节', '花灯', '灯会'],
  ['情人节', '214', '520', '表白'],
  ['七夕', '七夕节', '鹊桥'],
  ['女神节', '三八', '妇女节', '38'],
  ['清明', '清明节', '踏青'],
  ['五一', '劳动节'],
  ['端午', '端午节', '粽子'],
  ['年中大促', '618'],
  ['中秋', '中秋节', '月饼'],
  ['国庆', '国庆节', '十一'],
  ['双十一', '双11', '双 11', '购物节'],
  ['圣诞', '圣诞节', 'christmas'],
  ['母亲节', '妈妈'],
  ['父亲节', '爸爸'],
  ['开学季', '开学', '返校'],
  ['毕业季', '毕业'],
];

const synonymIndex: Map<string, string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const group of SYNONYMS) {
    for (const word of group) {
      const others = map.get(word) ?? [];
      for (const w of group) if (w !== word && !others.includes(w)) others.push(w);
      map.set(word, others);
    }
  }
  return map;
})();

/** 一个词的同义说法（不含它自己）；表里没有返回空数组 */
export function synonymsOf(term: string): readonly string[] {
  return synonymIndex.get(term.toLowerCase()) ?? [];
}

function fieldScore(h: Hay, term: string): number {
  if (h.title.includes(term)) return SCORE.title;
  if (h.tags.includes(term)) return SCORE.tag;
  if (h.category.includes(term)) return SCORE.category;
  if (h.use.includes(term)) return SCORE.use;
  if (h.body.includes(term)) return SCORE.body;
  return 0;
}

/** 一个词在一条模板上的得分：取命中的最高位置；原词没命中时看同义词，得分减半；都没命中为 0 */
function termScore(h: Hay, term: string): number {
  const own = fieldScore(h, term);
  if (own) return own;
  let best = 0;
  for (const alt of synonymsOf(term)) {
    const s = fieldScore(h, alt);
    if (s > best) best = s;
  }
  return best / 2;
}

/** 搜索：空格分词，全部命中才算（同义词也算命中，分数减半）；按命中位置打分排序（标题 8、标签 5、分类名 3、用途 2、正文 1）。query 为空返回原列表 */
export function searchTemplates(list: readonly PromptTemplate[], query: string, opts?: { ratio?: RatioId | '' }): PromptTemplate[] {
  const ratio = opts?.ratio ?? '';
  const pool = ratio ? list.filter((t) => t.ratio === ratio) : list.slice();
  const terms = splitQuery(query);
  if (terms.length === 0) return pool;
  const scored: { t: PromptTemplate; score: number; at: number }[] = [];
  for (let i = 0; i < pool.length; i++) {
    const t = pool[i]!;
    const h = hayOf(t);
    let total = 0;
    let all = true;
    for (const term of terms) {
      const s = termScore(h, term);
      if (s === 0) { all = false; break; }
      total += s;
    }
    if (all) scored.push({ t, score: total, at: i });
  }
  scored.sort((a, b) => b.score - a.score || a.at - b.at);
  return scored.map((s) => s.t);
}

/** 把文字按命中的词切段，卡片上高亮用。某个词在这段文字里没有原词时，高亮它的同义词（搜「白色背景」时标出「纯白」） */
export function highlight(text: string, query: string): { text: string; hit: boolean }[] {
  const terms = splitQuery(query);
  if (!text) return [];
  if (terms.length === 0) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  // 小写后长度变了（极少数字符）就不切，免得错位
  if (lower.length !== text.length) return [{ text, hit: false }];
  const mark = new Uint8Array(text.length);
  let any = false;
  const paint = (word: string): boolean => {
    let hit = false;
    let from = 0;
    for (;;) {
      const at = lower.indexOf(word, from);
      if (at < 0) break;
      mark.fill(1, at, at + word.length);
      hit = true;
      from = at + word.length;
    }
    return hit;
  };
  for (const term of terms) {
    if (paint(term)) { any = true; continue; }
    for (const alt of synonymsOf(term)) if (paint(alt)) any = true;
  }
  if (!any) return [{ text, hit: false }];
  const out: { text: string; hit: boolean }[] = [];
  let start = 0;
  for (let i = 1; i <= text.length; i++) {
    if (i === text.length || mark[i] !== mark[start]) {
      out.push({ text: text.slice(start, i), hit: mark[start] === 1 });
      start = i;
    }
  }
  return out;
}
