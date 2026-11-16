// 提示词库自检：对 apps/web/src/txt2img/library 下的全部内容文件做一致性检查，输出统计表。
// 用法：node scripts/check-prompt-library.mjs            有错误退出码 1
//       node scripts/check-prompt-library.mjs --json     另外输出一行 JSON 统计（给别的脚本用）
// 库文件是纯数据的 TS：用 esbuild 把类型标注去掉后动态 import；没装 esbuild 时退回 Node 自带的去类型。
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const LIB_DIR = join(here, '../apps/web/src/txt2img/library');
const require = createRequire(import.meta.url);

/** 展示顺序即检查顺序。file 不带扩展名，id 是分类 id，exportName 是文件里的导出名 */
const CATEGORY_FILES = [
  ['cat-ecom', 'ecom', 'catEcom'], ['cat-food', 'food', 'catFood'], ['cat-beauty', 'beauty', 'catBeauty'],
  ['cat-fashion', 'fashion', 'catFashion'], ['cat-jewelry', 'jewelry', 'catJewelry'], ['cat-digital', 'digital', 'catDigital'],
  ['cat-home', 'home', 'catHome'], ['cat-baby', 'baby', 'catBaby'], ['cat-health', 'health', 'catHealth'],
  ['cat-studio', 'studio', 'catStudio'], ['cat-poster', 'poster', 'catPoster'], ['cat-festival', 'festival', 'catFestival'],
  ['cat-social', 'social', 'catSocial'], ['cat-brand', 'brand', 'catBrand'], ['cat-space', 'space', 'catSpace'],
  ['cat-portrait', 'portrait', 'catPortrait'], ['cat-industry', 'industry', 'catIndustry'], ['cat-travel', 'travel', 'catTravel'],
  ['cat-illus', 'illus', 'catIllus'], ['cat-texture', 'texture', 'catTexture'],
];
const MODIFIER_FILE = ['modifiers', 'MODIFIERS'];

// 规则里的数字集中在这里
const RULES = {
  ratios: ['1:1', '3:4', '4:3', '2:3', '3:2', '9:16', '16:9', '21:9'],
  titleMax: 12,
  useMin: 8, useMax: 60,
  promptMin: 60, promptMax: 500,
  negativeMax: 120,
  tagsMin: 2, tagsMax: 5, tagMax: 8,
  optionsMin: 3, optionsMax: 6,
  perCategoryMin: 12, perCategoryMax: 20,
  totalMin: 300, totalMax: 340,
  modifierGroups: 11,
  modifierItemsMin: 6, modifierItemsMax: 16,
  modifierLabelMax: 8, modifierTextMax: 40,
};

const errors = [];
const warnings = [];
const err = (where, msg) => errors.push(`${where}：${msg}`);
const warn = (where, msg) => warnings.push(`${where}：${msg}`);

/** 按字符数（一个汉字算 1）量长度 */
const len = (s) => Array.from(s).length;
const isStr = (v) => typeof v === 'string';
const filled = (v) => isStr(v) && v.trim().length > 0;

function stripTypes(source, file) {
  try {
    const esbuild = require('esbuild');
    return esbuild.transformSync(source, { loader: 'ts', format: 'esm', sourcefile: file }).code;
  } catch (e) {
    if (e && e.code !== 'MODULE_NOT_FOUND' && e.errors) throw e; // esbuild 在，但文件有语法错误
    const mod = require('node:module');
    if (typeof mod.stripTypeScriptTypes === 'function') return mod.stripTypeScriptTypes(source);
    throw new Error('需要 esbuild（npm install）或 Node 22.13 以上');
  }
}

async function load(file) {
  const path = join(LIB_DIR, `${file}.ts`);
  if (!existsSync(path)) return { missing: true };
  try {
    const code = stripTypes(readFileSync(path, 'utf8'), path);
    const mod = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
    return { mod };
  } catch (e) {
    return { failed: e instanceof Error ? e.message.split('\n')[0] : String(e) };
  }
}

/** 正文里的 {变量}，按出现顺序去重 */
function keysIn(body) {
  const out = [];
  for (const m of body.matchAll(/\{([^{}]*)\}/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

const seenIds = new Map();      // 模板 id → 所在文件
const seenPrompts = new Map();  // 正文 → 模板 id
const seenTitles = new Map();   // 标题 → 模板 id
const rows = [];                // 统计表
const missingFiles = [];
const ratioCount = Object.fromEntries(RULES.ratios.map((r) => [r, 0]));
let varTotal = 0;
let promptChars = 0;
let promptShortest = Infinity;
let promptLongest = 0;

function checkTemplate(t, cat, file, index) {
  const where = `${file}.ts ${isStr(t?.id) ? t.id : `第 ${index + 1} 条`}`;
  if (!t || typeof t !== 'object') { err(where, '不是对象'); return; }

  // id：分类 id-两位序号，全库唯一，序号按顺序排
  if (!filled(t.id)) err(where, '缺 id');
  else {
    const m = new RegExp(`^${cat.id}-(\\d{2})$`).exec(t.id);
    if (!m) err(where, `id 格式应为「${cat.id}-两位序号」`);
    else if (Number(m[1]) !== index + 1) warn(where, `序号与位置不符（排在第 ${index + 1} 条）`);
    if (seenIds.has(t.id)) err(where, `id 重复，另一处在 ${seenIds.get(t.id)}.ts`);
    else seenIds.set(t.id, file);
  }

  if (!filled(t.title)) err(where, '缺标题');
  else {
    if (len(t.title) > RULES.titleMax) err(where, `标题 ${len(t.title)} 字，超过 ${RULES.titleMax} 字：「${t.title}」`);
    if (seenTitles.has(t.title)) warn(where, `标题与 ${seenTitles.get(t.title)} 相同：「${t.title}」`);
    else seenTitles.set(t.title, t.id);
  }

  if (!filled(t.use)) err(where, '缺用途');
  else if (len(t.use) < RULES.useMin || len(t.use) > RULES.useMax) warn(where, `用途 ${len(t.use)} 字，建议 ${RULES.useMin}–${RULES.useMax} 字`);

  if (!RULES.ratios.includes(t.ratio)) err(where, `画幅不合法：${JSON.stringify(t.ratio)}`);
  else ratioCount[t.ratio]++;

  if (!Array.isArray(t.tags)) err(where, 'tags 不是数组');
  else {
    if (t.tags.length < RULES.tagsMin || t.tags.length > RULES.tagsMax) err(where, `标签 ${t.tags.length} 个，应为 ${RULES.tagsMin}–${RULES.tagsMax} 个`);
    if (new Set(t.tags).size !== t.tags.length) err(where, '标签有重复');
    for (const tag of t.tags) {
      if (!filled(tag)) err(where, '有空标签');
      else if (len(tag) > RULES.tagMax) warn(where, `标签「${tag}」超过 ${RULES.tagMax} 字`);
    }
  }

  if (t.negative !== undefined) {
    if (!filled(t.negative)) err(where, 'negative 写了但是空的');
    else if (len(t.negative) > RULES.negativeMax) warn(where, `反向词 ${len(t.negative)} 字，建议不超过 ${RULES.negativeMax} 字`);
  }

  // 变量定义
  const defined = [];
  if (t.vars !== undefined && !Array.isArray(t.vars)) err(where, 'vars 不是数组');
  for (const v of Array.isArray(t.vars) ? t.vars : []) {
    if (!v || !filled(v.key)) { err(where, '有变量缺 key'); continue; }
    if (!/^[a-z]+$/.test(v.key)) err(where, `变量 key「${v.key}」只能用小写英文字母`);
    if (defined.includes(v.key)) err(where, `变量 ${v.key} 定义了两次`);
    defined.push(v.key);
    if (!filled(v.label)) err(where, `变量 ${v.key} 缺中文名`);
    if (!filled(v.default)) err(where, `变量 ${v.key} 缺默认值`);
    if (v.options !== undefined) {
      if (!Array.isArray(v.options)) err(where, `变量 ${v.key} 的 options 不是数组`);
      else {
        if (v.options.length < RULES.optionsMin || v.options.length > RULES.optionsMax) err(where, `变量 ${v.key} 的快捷选项 ${v.options.length} 个，应为 ${RULES.optionsMin}–${RULES.optionsMax} 个`);
        if (v.options.some((o) => !filled(o))) err(where, `变量 ${v.key} 有空的快捷选项`);
        if (new Set(v.options).size !== v.options.length) err(where, `变量 ${v.key} 的快捷选项有重复`);
        if (filled(v.default) && !v.options.includes(v.default)) warn(where, `变量 ${v.key} 的默认值不在快捷选项里`);
      }
    }
  }
  varTotal += defined.length;

  // 正文与变量对应
  if (!filled(t.prompt)) { err(where, '缺正文'); return; }
  const n = len(t.prompt);
  promptChars += n;
  promptShortest = Math.min(promptShortest, n);
  promptLongest = Math.max(promptLongest, n);
  if (n < RULES.promptMin || n > RULES.promptMax) err(where, `正文 ${n} 字，应为 ${RULES.promptMin}–${RULES.promptMax} 字`);
  const used = keysIn(t.prompt);
  for (const k of used) if (!defined.includes(k)) err(where, `正文里的 {${k}} 没有定义`);
  for (const k of defined) if (!used.includes(k)) err(where, `变量 ${k} 定义了但正文没用到`);
  const stray = t.prompt.replace(/\{[^{}]*\}/g, '');
  if (/[{}]/.test(stray)) err(where, '正文里有不成对的花括号');
  if (isStr(t.negative) && /[{}]/.test(t.negative)) warn(where, '反向词里有花括号（反向词不做变量替换）');
  if (seenPrompts.has(t.prompt)) err(where, `正文与 ${seenPrompts.get(t.prompt)} 完全相同`);
  else seenPrompts.set(t.prompt, t.id);
}

async function checkCategories() {
  const seenNames = new Map();
  for (const [file, id, exportName] of CATEGORY_FILES) {
    const r = await load(file);
    if (r.missing) { missingFiles.push(`${file}.ts`); rows.push({ file, id, name: '（文件未到）', count: 0, state: '缺' }); continue; }
    if (r.failed) { err(`${file}.ts`, `读不了：${r.failed}`); rows.push({ file, id, name: '（读取失败）', count: 0, state: '错' }); continue; }
    const cat = r.mod[exportName];
    if (!cat || typeof cat !== 'object') {
      err(`${file}.ts`, `没有导出 ${exportName}（现有导出：${Object.keys(r.mod).join('、') || '无'}）`);
      rows.push({ file, id, name: '（导出名不对）', count: 0, state: '错' });
      continue;
    }
    const before = errors.length;
    if (cat.id !== id) err(`${file}.ts`, `分类 id 应为 ${id}，实际是 ${JSON.stringify(cat.id)}`);
    if (!filled(cat.name)) err(`${file}.ts`, '缺分类名');
    else if (seenNames.has(cat.name)) err(`${file}.ts`, `分类名与 ${seenNames.get(cat.name)}.ts 相同`);
    else seenNames.set(cat.name, file);
    if (!filled(cat.desc)) err(`${file}.ts`, '缺分类说明');
    const list = Array.isArray(cat.templates) ? cat.templates : [];
    if (!Array.isArray(cat.templates)) err(`${file}.ts`, 'templates 不是数组');
    if (list.length < RULES.perCategoryMin || list.length > RULES.perCategoryMax) err(`${file}.ts`, `模板 ${list.length} 条，应为 ${RULES.perCategoryMin}–${RULES.perCategoryMax} 条`);
    list.forEach((t, i) => checkTemplate(t, { id }, file, i));
    rows.push({ file, id, name: filled(cat.name) ? cat.name : '？', count: list.length, state: errors.length > before ? '错' : '好' });
  }
}

const modifierStats = { groups: 0, items: 0, rows: [], missing: false };

async function checkModifiers() {
  const [file, exportName] = MODIFIER_FILE;
  const r = await load(file);
  if (r.missing) { missingFiles.push(`${file}.ts`); modifierStats.missing = true; return; }
  if (r.failed) { err(`${file}.ts`, `读不了：${r.failed}`); return; }
  const groups = r.mod[exportName];
  if (!Array.isArray(groups)) { err(`${file}.ts`, `没有导出数组 ${exportName}（现有导出：${Object.keys(r.mod).join('、') || '无'}）`); return; }
  modifierStats.groups = groups.length;
  if (groups.length !== RULES.modifierGroups) err(`${file}.ts`, `修饰词 ${groups.length} 组，应为 ${RULES.modifierGroups} 组`);
  const ids = new Set();
  const names = new Set();
  const texts = new Map();
  for (const [gi, g] of groups.entries()) {
    const where = `${file}.ts ${isStr(g?.id) ? g.id : `第 ${gi + 1} 组`}`;
    if (!g || typeof g !== 'object') { err(where, '不是对象'); continue; }
    if (!filled(g.id) || !/^[a-z]+$/.test(g.id)) err(where, '组 id 只能用小写英文字母');
    else if (ids.has(g.id)) err(where, '组 id 重复');
    ids.add(g.id);
    if (!filled(g.name)) err(where, '缺组名');
    else if (names.has(g.name)) err(where, `组名「${g.name}」重复`);
    names.add(g.name);
    const items = Array.isArray(g.items) ? g.items : [];
    if (!Array.isArray(g.items)) err(where, 'items 不是数组');
    if (items.length < RULES.modifierItemsMin || items.length > RULES.modifierItemsMax) err(where, `修饰词 ${items.length} 条，应为 ${RULES.modifierItemsMin}–${RULES.modifierItemsMax} 条`);
    const labels = new Set();
    for (const [ii, it] of items.entries()) {
      const at = `${where} 第 ${ii + 1} 条`;
      if (!it || !filled(it.label) || !filled(it.text)) { err(at, '缺 label 或 text'); continue; }
      if (labels.has(it.label)) err(at, `label「${it.label}」在本组重复`);
      labels.add(it.label);
      if (texts.has(it.text)) err(at, `text 与 ${texts.get(it.text)} 完全相同（按 text 判断是否已选，会互相顶掉）`);
      else texts.set(it.text, `${g.id}「${it.label}」`);
      if (/[{}]/.test(it.text)) err(at, 'text 里有花括号，会被当成变量');
      if (len(it.label) > RULES.modifierLabelMax) warn(at, `label「${it.label}」超过 ${RULES.modifierLabelMax} 字`);
      if (len(it.text) > RULES.modifierTextMax) warn(at, `text ${len(it.text)} 字，建议不超过 ${RULES.modifierTextMax} 字`);
    }
    modifierStats.items += items.length;
    modifierStats.rows.push({ id: isStr(g.id) ? g.id : '？', name: isStr(g.name) ? g.name : '？', count: items.length });
  }
}

/** 汉字占两格的对齐 */
const widthOf = (s) => Array.from(String(s)).reduce((n, ch) => n + (ch.codePointAt(0) > 0x2e7f ? 2 : 1), 0);
const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - widthOf(s)));
const padL = (s, w) => ' '.repeat(Math.max(0, w - widthOf(s))) + String(s);

await checkCategories();
await checkModifiers();

const total = rows.reduce((n, r) => n + r.count, 0);
const present = rows.filter((r) => r.state !== '缺').length;
if (missingFiles.length === 0 && (total < RULES.totalMin || total > RULES.totalMax)) warn('全库', `模板共 ${total} 条，预期 ${RULES.totalMin}–${RULES.totalMax} 条`);
for (const f of missingFiles) err(f, '文件还没有');

console.log('提示词库自检');
console.log(`目录：apps/web/src/txt2img/library`);
console.log('');
console.log(`${pad('序', 4)}${pad('分类 id', 10)}${pad('分类名', 16)}${padL('条数', 6)}  状态`);
console.log('-'.repeat(44));
rows.forEach((r, i) => console.log(`${pad(String(i + 1), 4)}${pad(r.id, 10)}${pad(r.name, 16)}${padL(r.count, 6)}  ${r.state}`));
console.log('-'.repeat(44));
console.log(`${pad('', 4)}${pad('合计', 10)}${pad(`${present} / ${CATEGORY_FILES.length} 个分类`, 16)}${padL(total, 6)}`);
console.log('');
if (modifierStats.missing) console.log('修饰词：modifiers.ts 还没有');
else {
  console.log(`修饰词：${modifierStats.groups} 组，共 ${modifierStats.items} 条`);
  console.log(`  ${modifierStats.rows.map((g) => `${g.name} ${g.count}`).join(' · ')}`);
}
console.log('');
if (total > 0) {
  console.log(`画幅分布：${RULES.ratios.filter((r) => ratioCount[r] > 0).map((r) => `${r} × ${ratioCount[r]}`).join(' · ')}`);
  console.log(`正文字数：最短 ${promptShortest}，最长 ${promptLongest}，平均 ${Math.round(promptChars / total)}`);
  console.log(`变量：共 ${varTotal} 个，平均每条 ${(varTotal / total).toFixed(1)} 个`);
  console.log('');
}
console.log(`分类 ${present} 个 · 模板 ${total} 条 · 修饰词 ${modifierStats.groups} 组 ${modifierStats.items} 条`);
console.log('');

if (warnings.length) {
  console.log(`提醒 ${warnings.length} 条（不影响通过）：`);
  for (const w of warnings) console.log(`  · ${w}`);
  console.log('');
}
if (errors.length) {
  console.log(`问题 ${errors.length} 条：`);
  for (const e of errors) console.log(`  ✗ ${e}`);
  console.log('');
  console.log('结论：未通过');
} else {
  console.log('结论：通过');
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ categories: present, templates: total, modifierGroups: modifierStats.groups, modifierItems: modifierStats.items, errors: errors.length, warnings: warnings.length, missing: missingFiles }));
}
process.exitCode = errors.length ? 1 : 0;
