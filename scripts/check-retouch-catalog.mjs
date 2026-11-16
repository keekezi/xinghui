// 模型修图模板目录自检（方案 8 节 A 包验收 1）：核对条数、id 唯一、必填字段、文本长度、与方案原文逐字一致、
// 一键改造与 aigen/presets.ts 逐字一致、改脸型识别词、「不是……而是……」句式、编译后长度上限、轻修品类的强制归位。
// 用法：node scripts/check-retouch-catalog.mjs          有错误退出码 1
//       node scripts/check-retouch-catalog.mjs --json   另外输出一行 JSON 统计
// 做法：用 esbuild 把 catalog 与 compile.ts 打成一个 ESM 文件放到 tmp/retouch-catalog/ 后 import。
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const src = join(root, 'apps/web/src/mretouch');
const planPath = join(root, 'docs/计划/模型修图方案.md');
const aigenPath = join(root, 'apps/web/src/aigen/presets.ts');
const outDir = join(root, 'tmp/retouch-catalog');
const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');

const RULES = {
  categories: 31, stylesPer: 6, styles: 186, transforms: 14, regionPresets: 4,
  groups: { portrait: 7, milestones: 6, commercial: 6, scenes: 6, documentary: 6 },
  catNameMax: 6, styleNameMax: 6, hintMax: 30,
  ruleMin: 20, ruleMax: 160,
  styleMin: 15, styleMax: 100,
  bodyMin: 60, bodyMax: 260,
  regionMin: 20, regionMax: 80,
  noticeMax: 30,
  customMax: 800, promptMax: 3800,
  multi: ['family', 'graduation', 'event', 'wedding_report', 'couple', 'sports', 'concert'],
  gentle: ['children', 'newborn'],
  notices: ['idphoto', 'restoration', 'document'],
};

const errors = [];
const err = (where, msg) => errors.push(`${where}：${msg}`);
const len = (s) => Array.from(s).length;
const filled = (v) => typeof v === 'string' && v.trim().length > 0;

// ───────────── 加载 ─────────────
mkdirSync(outDir, { recursive: true });
const bundle = join(outDir, 'catalog.mjs');
buildSync({
  stdin: {
    contents: `export * as catalog from './catalog/index'; export * as common from './catalog/common'; export * as compile from './compile';`,
    resolveDir: src, loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', target: 'node22', outfile: bundle, logLevel: 'warning',
});
const { catalog, common, compile: C } = await import(pathToFileURL(bundle).href + `?t=${Date.now()}`);
let aigen = null;
if (existsSync(aigenPath)) {
  const b2 = join(outDir, 'aigen.mjs');
  buildSync({ entryPoints: [aigenPath], bundle: true, format: 'esm', platform: 'node', target: 'node22', outfile: b2, logLevel: 'warning' });
  aigen = await import(pathToFileURL(b2).href + `?t=${Date.now()}`);
}
const { CATEGORIES, TRANSFORMS, REGION_PRESETS, GROUPS } = catalog;

// ───────────── 1. 条数与 id ─────────────
if (CATEGORIES.length !== RULES.categories) err('品类', `应为 ${RULES.categories} 个，实际 ${CATEGORIES.length}`);
const styleTotal = CATEGORIES.reduce((n, c) => n + c.styles.length, 0);
if (styleTotal !== RULES.styles) err('风格', `应为 ${RULES.styles} 个，实际 ${styleTotal}`);
if (TRANSFORMS.length !== RULES.transforms) err('一键改造', `应为 ${RULES.transforms} 个，实际 ${TRANSFORMS.length}`);
if (REGION_PRESETS.length !== RULES.regionPresets) err('局部预设', `应为 ${RULES.regionPresets} 个，实际 ${REGION_PRESETS.length}`);
if (GROUPS.length !== 5) err('分组', `应为 5 组，实际 ${GROUPS.length}`);
const dup = (list, where) => {
  const seen = new Set();
  for (const k of list) { if (seen.has(k)) err(where, `id 重复：${k}`); seen.add(k); }
};
dup(CATEGORIES.map((c) => c.key), '品类');
dup(TRANSFORMS.map((t) => t.id), '一键改造');
dup(REGION_PRESETS.map((p) => p.id), '局部预设');
dup(GROUPS.map((g) => g.id), '分组');
const groupIds = new Set(GROUPS.map((g) => g.id));
for (const [g, n] of Object.entries(RULES.groups)) {
  const got = CATEGORIES.filter((c) => c.group === g).length;
  if (got !== n) err(`分组 ${g}`, `应有 ${n} 个品类，实际 ${got}`);
}
const openGroups = GROUPS.filter((g) => g.defaultOpen).map((g) => g.id).join(',');
if (openGroups !== 'portrait,milestones') err('分组', `默认展开应为 portrait,milestones，实际 ${openGroups}`);

// ───────────── 2. 必填字段与长度 ─────────────
const allTexts = []; // [where, text]：参与句式与识别词检查
for (const c of CATEGORIES) {
  const w = `品类 ${c.key}`;
  for (const f of ['key', 'name', 'hint', 'rule']) if (!filled(c[f])) err(w, `${f} 为空`);
  if (!groupIds.has(c.group)) err(w, `分组 ${c.group} 不存在`);
  if (typeof c.portrait !== 'boolean' || typeof c.gentle !== 'boolean') err(w, 'portrait / gentle 不是布尔值');
  if (c.gentle && !c.portrait) err(w, '轻修品类必须是人像');
  if (len(c.name) > RULES.catNameMax) err(w, `名称超过 ${RULES.catNameMax} 字`);
  if (len(c.hint) > RULES.hintMax) err(w, `用途说明超过 ${RULES.hintMax} 字`);
  if (len(c.rule) < RULES.ruleMin || len(c.rule) > RULES.ruleMax) err(w, `规则 ${len(c.rule)} 字，应在 ${RULES.ruleMin}–${RULES.ruleMax}`);
  if (c.notice != null && (!filled(c.notice) || len(c.notice) > RULES.noticeMax)) err(w, 'notice 为空或过长');
  if (c.styles.length !== RULES.stylesPer) err(w, `风格应为 ${RULES.stylesPer} 个，实际 ${c.styles.length}`);
  dup(c.styles.map((s) => s.key), `${w} 的风格`);
  allTexts.push([`${w}.rule`, c.rule], [`${w}.hint`, c.hint]);
  if (c.notice) allTexts.push([`${w}.notice`, c.notice]);
  for (const s of c.styles) {
    const ws = `${w} / 风格 ${s.key}`;
    for (const f of ['key', 'name', 'hint', 'prompt']) if (!filled(s[f])) err(ws, `${f} 为空`);
    if (len(s.name) > RULES.styleNameMax) err(ws, `名称超过 ${RULES.styleNameMax} 字`);
    if (len(s.hint) > RULES.hintMax) err(ws, `说明超过 ${RULES.hintMax} 字`);
    if (len(s.prompt) < RULES.styleMin || len(s.prompt) > RULES.styleMax) err(ws, `提示词 ${len(s.prompt)} 字，应在 ${RULES.styleMin}–${RULES.styleMax}`);
    allTexts.push([`${ws}.prompt`, s.prompt], [`${ws}.hint`, s.hint]);
  }
}
const multi = CATEGORIES.filter((c) => c.multi).map((c) => c.key).sort().join(',');
if (multi !== RULES.multi.slice().sort().join(',')) err('多人品类', `应为 ${RULES.multi.join('、')}，实际 ${multi}`);
const gentle = CATEGORIES.filter((c) => c.gentle).map((c) => c.key).sort().join(',');
if (gentle !== RULES.gentle.slice().sort().join(',')) err('轻修品类', `应为 ${RULES.gentle.join('、')}，实际 ${gentle}`);
const withNotice = CATEGORIES.filter((c) => c.notice).map((c) => c.key).sort().join(',');
if (withNotice !== RULES.notices.slice().sort().join(',')) err('品类提醒', `应为 ${RULES.notices.join('、')}，实际 ${withNotice}`);
if (catalog.categoryOf('restoration')?.portrait !== false) err('品类 restoration', '老照片修复应按非人像处理');

const TF_GROUPS = new Set(['精修', '背景', '风格', '修补']);
for (const t of TRANSFORMS) {
  const w = `一键改造 ${t.id}`;
  for (const f of ['id', 'name', 'hint', 'body']) if (!filled(t[f])) err(w, `${f} 为空`);
  if (!TF_GROUPS.has(t.group)) err(w, `分组 ${t.group} 不对`);
  if (t.base !== 'local' && t.base !== 'original') err(w, `默认底图 ${t.base} 不对`);
  if (typeof t.portrait !== 'boolean') err(w, 'portrait 不是布尔值');
  if (len(t.body) < RULES.bodyMin || len(t.body) > RULES.bodyMax) err(w, `正文 ${len(t.body)} 字，应在 ${RULES.bodyMin}–${RULES.bodyMax}`);
  const holes = (t.body.match(/\{选项\}/g) || []).length;
  if (t.options?.length) {
    if (holes !== 1) err(w, '有小选项但正文里 {选项} 不是正好 1 处');
    if (!filled(t.optionLabel)) err(w, '有小选项但没有 optionLabel');
    dup(t.options.map((o) => o.id), `${w} 的小选项`);
    for (const o of t.options) if (!filled(o.label) || !filled(o.text)) err(w, `小选项 ${o.id} 有空字段`);
  } else if (holes) err(w, '没有小选项但正文里有 {选项}');
  allTexts.push([`${w}.body`, t.body], [`${w}.hint`, t.hint]);
}
// 方案 3.4 表格里的补充字段
const TF_EXPECT = {
  'studio-retouch': ['精修', 'original'], 'id-photo': ['精修', 'original'], business: ['精修', 'original'],
  'solid-bg': ['背景', 'original'], 'gradient-bg': ['背景', 'original'],
  'wedding-outdoor': ['风格', 'original'], 'japanese-airy': ['风格', 'original'], film: ['风格', 'original'], 'new-chinese': ['风格', 'original'],
  'bw-portrait': ['风格', 'original'], 'kids-warm': ['风格', 'original'],
  'remove-clutter': ['修补', 'local'], 'lift-backlight': ['修补', 'local'], 'smooth-clothes': ['修补', 'local'],
};
for (const [id, [group, base]] of Object.entries(TF_EXPECT)) {
  const t = catalog.transformOf(id);
  if (!t) { err('一键改造', `缺少 ${id}`); continue; }
  if (t.group !== group) err(`一键改造 ${id}`, `分组应为 ${group}`);
  if (t.base !== base) err(`一键改造 ${id}`, `默认底图应为 ${base}`);
  if (!t.portrait) err(`一键改造 ${id}`, '应为人像');
}
if (!catalog.transformOf('kids-warm')?.gentle) err('一键改造 kids-warm', '强度上限应为 30（gentle）');
if (!catalog.transformOf('bw-portrait')?.monochrome) err('一键改造 bw-portrait', '应标黑白（monochrome）');
if (TRANSFORMS.filter((t) => t.monochrome).length !== 1 || TRANSFORMS.filter((t) => t.gentle).length !== 1) err('一键改造', 'monochrome / gentle 只应各有一个');

for (const p of REGION_PRESETS) {
  const w = `局部预设 ${p.id}`;
  if (!filled(p.name) || !filled(p.text)) err(w, '有空字段');
  if (len(p.text) < RULES.regionMin || len(p.text) > RULES.regionMax) err(w, `文字 ${len(p.text)} 字`);
  allTexts.push([`${w}.text`, p.text]);
}
if (REGION_PRESETS.filter((p) => p.relaxStructure).map((p) => p.name).join() !== '去背景杂物') err('局部预设', '只有「去背景杂物」放宽结构门槛');

const FIXED = {
  KEEP_PORTRAIT: common.KEEP_PORTRAIT, KEEP_OBJECT: common.KEEP_OBJECT, KEEP_TRANSFORM: common.KEEP_TRANSFORM,
  MOLES_ON: common.MOLES_ON, MOLES_OFF: common.MOLES_OFF, DARK_CIRCLES: common.DARK_CIRCLES, STRAY_HAIR: common.STRAY_HAIR,
  BG_FULL: common.BG_FULL, BG_REGION: common.BG_REGION, REGION_TEXT: common.REGION_TEXT, BASE_LOCAL_TEXT: common.BASE_LOCAL_TEXT,
  CUSTOM_PREFIX: common.CUSTOM_PREFIX, OBJECT_NOTE: common.OBJECT_NOTE, CONSENT_TEXT: common.CONSENT_TEXT,
  ID_NOTICE: common.ID_NOTICE, RESHAPE_NOTICE: common.RESHAPE_NOTICE, RESHAPE_NOTICE_GENTLE: common.RESHAPE_NOTICE_GENTLE,
  SKIN_HINT: common.SKIN_HINT, SKIN_HINT_GENTLE: common.SKIN_HINT_GENTLE, KEEP_FACE_HINT: common.KEEP_FACE_HINT,
};
for (const fam of ['portrait', 'gentle', 'object']) for (const t of ['standard', 'refined']) FIXED[`TIER_TEXT.${fam}.${t}`] = common.TIER_TEXT[fam][t];
common.SKIN_BANDS.forEach((b, i) => { FIXED[`SKIN_BANDS[${i}]`] = b.text; });
for (const [k, v] of Object.entries(FIXED)) {
  if (!filled(v)) err('固定文本', `${k} 为空`);
  allTexts.push([`固定文本 ${k}`, v]);
}

// ───────────── 3. 与方案原文逐字一致 ─────────────
let planChecked = 0;
if (existsSync(planPath)) {
  const md = readFileSync(planPath, 'utf8').split(/\r?\n/);
  const sec = (head, next) => {
    const a = md.findIndex((l) => l.startsWith(head));
    const b = md.findIndex((l, i) => i > a && l.startsWith(next));
    return a < 0 ? [] : md.slice(a, b < 0 ? undefined : b);
  };
  const same = (where, got, want) => { planChecked++; if (got !== want) err(where, `与方案原文不一致\n    方案：${want}\n    目录：${got}`); };
  // 3.3 品类与风格
  const s33 = sec('### 3.3 ', '### 3.4 ');
  let cur = null, group = null;
  const seenCats = new Set();
  for (const l of s33) {
    let m;
    if ((m = l.match(/^#### 第.组 .+（`(\w+)`）$/))) { group = m[1]; continue; }
    if ((m = l.match(/^\*\*`(\w+)` (.+?)\*\*（(.+?)）｜(.+?)｜规则：(.+)$/))) {
      const [, key, name, hint, type, rule] = m;
      cur = catalog.categoryOf(key);
      seenCats.add(key);
      if (!cur) { err(`方案品类 ${key}`, '目录里没有'); continue; }
      same(`品类 ${key}.name`, cur.name, name);
      same(`品类 ${key}.hint`, cur.hint, hint.replace(/^新增。/, ''));
      same(`品类 ${key}.rule`, cur.rule, rule);
      same(`品类 ${key}.group`, cur.group, group);
      const kind = type.startsWith('轻修') ? 'gentle' : type.startsWith('人像') ? 'portrait' : 'object';
      same(`品类 ${key}.类型`, catalog.categoryKind(cur), kind);
      cur.__seen = new Set();
      continue;
    }
    if ((m = l.match(/^- `(\w+)` (.+?)（(.+?)）：(.+)$/)) && cur) {
      const [, key, name, hint, prompt] = m;
      const s = cur.styles.find((x) => x.key === key);
      if (!s) { err(`方案风格 ${cur.key}/${key}`, '目录里没有'); continue; }
      cur.__seen.add(key);
      same(`风格 ${cur.key}/${key}.name`, s.name, name);
      same(`风格 ${cur.key}/${key}.hint`, s.hint, hint);
      same(`风格 ${cur.key}/${key}.prompt`, s.prompt, prompt);
    }
  }
  for (const c of CATEGORIES) {
    if (!seenCats.has(c.key)) err(`品类 ${c.key}`, '方案 3.3 里没有');
    else for (const s of c.styles) if (!c.__seen?.has(s.key)) err(`风格 ${c.key}/${s.key}`, '方案 3.3 里没有');
    delete c.__seen;
  }
  // 3.2 固定文本
  const s32 = sec('### 3.2 ', '### 3.3 ');
  const quoteAfter = (label) => {
    const i = s32.findIndex((l) => l.startsWith(`**${label}**`));
    const q = s32.slice(i + 1).find((l) => l.startsWith('> '));
    return i < 0 || !q ? null : q.slice(2);
  };
  for (const k of ['KEEP_PORTRAIT', 'KEEP_OBJECT', 'KEEP_TRANSFORM']) {
    const want = quoteAfter(k);
    if (want == null) err('方案 3.2', `找不到 ${k}`); else same(`固定文本 ${k}`, common[k], want);
  }
  const rows = s32.filter((l) => l.startsWith('| ') && !l.startsWith('| ---')).map((l) => l.slice(1, -1).split('|').map((x) => x.trim()));
  const fam = { 人像: 'portrait', 轻修品类: 'gentle', 非人像: 'object' };
  let tierRows = 0, skinRows = 0;
  for (const r of rows) {
    if (r.length === 4 && fam[r[1]] && /普修|精修/.test(r[0])) {
      tierRows++;
      const t = r[0].includes('普修') ? 'standard' : 'refined';
      same(`档次 ${fam[r[1]]}.${t}`, common.TIER_TEXT[fam[r[1]]][t], r[3]);
      if (r[2] !== '同上') same(`档次说明 ${r[1]}.${t}`, common.TIER_HINT[fam[r[1]] === 'object' ? 'object' : 'person'][t], r[2]);
    }
    if (r.length === 3 && /^\d+(–\d+)?$/.test(r[0])) {
      skinRows++;
      const [lo, hi] = r[0].split('–').map(Number);
      const b = common.SKIN_BANDS.find((x) => x.min === lo && x.max === (hi ?? lo));
      if (!b) err('强度', `方案的 ${r[0]} 段在目录里没有`);
      else { same(`强度 ${r[0]} 标签`, b.label, r[1]); same(`强度 ${r[0]} 文本`, b.text, r[2]); }
    }
  }
  if (tierRows !== 6) err('方案 3.2', `档次表应解析出 6 行，实际 ${tierRows}`);
  if (skinRows !== 4) err('方案 3.2', `强度表应解析出 4 行，实际 ${skinRows}`);
  const PROTECT = {
    '保留痣与印记（开）': 'MOLES_ON', '保留痣与印记（关）': 'MOLES_OFF', 淡化黑眼圈: 'DARK_CIRCLES', 整理碎发: 'STRAY_HAIR',
    '背景（整图）': 'BG_FULL', '背景（局部重做）': 'BG_REGION', 局部指令: 'REGION_TEXT', 底图说明: 'BASE_LOCAL_TEXT',
  };
  let protectRows = 0;
  for (const r of rows) {
    if (r.length === 3 && PROTECT[r[0]]) { protectRows++; same(`保护项 ${r[0]}`, common[PROTECT[r[0]]], r[2]); }
    if (r.length === 3 && r[0] === '补充要求') { protectRows++; same('补充要求前缀', common.CUSTOM_PREFIX + '<用户文字>', r[2]); }
  }
  if (protectRows !== 9) err('方案 3.2', `保护项表应解析出 9 行，实际 ${protectRows}`);
  const objNote = s32.find((l) => l.startsWith('非人像品类不显示'));
  if (!objNote || !objNote.includes(`「${common.OBJECT_NOTE}」`)) err('非人像说明', '与方案 3.2 不一致');
  const skinNote = s32.find((l) => l.startsWith('滑杆下方的说明'));
  if (!skinNote || !skinNote.includes(`「${common.SKIN_HINT}」`) || !skinNote.includes(`「${common.SKIN_GENTLE_TICK}」`) || !skinNote.includes(`「${common.SKIN_HINT_GENTLE}」`)) err('滑杆说明', '与方案 3.2 不一致');
  // 3.2 禁用项第一条（定稿后为识别词）：原词全部在 RESHAPE_TERMS 里
  const forb = s32.find((l) => l.includes('RESHAPE_TERMS') && l.includes('瘦脸'));
  const want = forb ? (forb.match(/`([^`]*瘦脸[^`]*)`/)?.[1] ?? '').split('、').map((x) => x.trim()).filter(Boolean) : [];
  if (!want.length) err('方案 3.2', '找不到改脸型词表');
  for (const t of want) if (!common.RESHAPE_TERMS.includes(t)) err('RESHAPE_TERMS', `缺少方案里的「${t}」`);
  for (const t of ['微调五官', '改发际线', '修下颌线', '收下巴', '提眉']) if (!common.RESHAPE_TERMS.includes(t)) err('RESHAPE_TERMS', `缺少定稿第 1 条的「${t}」`);
  const idTerms = s32.find((l) => l.includes('身份证、护照'));
  if (!idTerms || !idTerms.includes(`「${common.ID_NOTICE.replace('「证件人像」', '『证件人像』')}」`)) err('证件提示', '与方案 3.2 不一致');
  // 3.5 局部预设
  const s35 = sec('### 3.5 ', '---');
  const prows = s35.filter((l) => l.startsWith('| ') && !l.startsWith('| ---') && !l.startsWith('| 名称')).map((l) => l.slice(1, -1).split('|').map((x) => x.trim()));
  if (prows.length !== 4) err('方案 3.5', `应解析出 4 行，实际 ${prows.length}`);
  for (const [name, text] of prows) {
    const p = REGION_PRESETS.find((x) => x.name === name);
    if (!p) err(`局部预设 ${name}`, '目录里没有'); else same(`局部预设 ${name}`, p.text, text);
  }
  // 3.4 表：名称一致
  const s34 = sec('### 3.4 ', '### 3.5 ');
  for (const l of s34) {
    const m = l.match(/^\| `([\w-]+)` \| (.+?) \| (.+?) \|/);
    if (m) { const t = catalog.transformOf(m[1]); if (!t) err(`方案一键改造 ${m[1]}`, '目录里没有'); else same(`一键改造 ${m[1]}.name`, t.name, m[2]); }
  }
  // 1.1 与 6.2 的界面文案
  const consent = md.find((l) => l.startsWith('- 勾选框文字'));
  if (!consent || !consent.includes(`**${common.CONSENT_TITLE}**。${common.CONSENT_TEXT}`)) err('同意文字', '与方案 6.2 不一致');
  const keepFace = md.find((l) => l.startsWith('「保脸」开关默认开'));
  if (!keepFace || !keepFace.includes(`「${common.KEEP_FACE_HINT}」`)) err('保脸说明', '与方案 4.3 不一致');
  const reshapeNote = md.find((l) => l.includes('输入框下出一行中性提示'));
  if (!reshapeNote || !reshapeNote.includes(`「${common.RESHAPE_NOTICE}」`)) err('改脸型提示', '与定稿第 1 条不一致');
  const reshapeGentle = md.find((l) => l.includes('轻修品类同样不拦'));
  if (!reshapeGentle || !reshapeGentle.includes(`「${common.RESHAPE_NOTICE_GENTLE}」`)) err('轻修改脸型提示', '与定稿第 1 条不一致');
} else {
  err('方案原文', `找不到 ${planPath}`);
}

// ───────────── 4. 与 aigen/presets.ts 逐字一致 ─────────────
let aigenChecked = 0;
let aigenNote = '';
if (aigen) {
  if (aigen.KEEP !== common.KEEP_TRANSFORM) err('KEEP_TRANSFORM', '与 aigen/presets.ts 的 KEEP 不一致');
  const ids = aigen.PRESETS.map((p) => p.id).sort().join(',');
  if (ids !== TRANSFORMS.map((t) => t.id).sort().join(',')) err('一键改造', `id 与 aigen/presets.ts 不是一一对应：${ids}`);
  for (const p of aigen.PRESETS) {
    const t = catalog.transformOf(p.id);
    if (!t) continue;
    for (const f of ['name', 'hint', 'group', 'body', 'optionLabel']) {
      aigenChecked++;
      if ((p[f] ?? null) !== (t[f] ?? null)) err(`一键改造 ${p.id}.${f}`, `与 aigen/presets.ts 不一致\n    原文：${p[f]}\n    目录：${t[f]}`);
    }
    aigenChecked++;
    if (JSON.stringify(p.options ?? null) !== JSON.stringify(t.options ?? null)) err(`一键改造 ${p.id}.options`, '与 aigen/presets.ts 不一致');
    // 原来的拼法（正文 + KEEP）与新编译的前两段一致
    const old = aigen.presetPrompt(p);
    const spec = { kind: 'transform', transform: p.id, option: null, body: null, options: { skin: 30, preserveMoles: true, darkCircles: false, strayHair: false }, custom: '', base: 'original', out: '1k', keepFace: true, provider: null };
    const lines = C.compile(spec).prompt.split('\n');
    aigenChecked++;
    if (lines[0] + lines[1] !== old) err(`一键改造 ${p.id}`, '编译结果的正文与 KEEP 拼起来和原 presetPrompt 不一致');
  }
  aigenNote = `已与 aigen/presets.ts 逐项比对 ${aigenChecked} 处`;
} else {
  aigenNote = 'aigen/presets.ts 已删除，跳过比对（删除前的比对结果见 docs/验收/20261115-模型修图/测试日志/catalog.log）';
}

// ───────────── 5. 句式、改脸型识别词 ─────────────
const NOT_BUT = /不是[^。；！？\n]*?而是/;
let reshapeHits = 0, notButHits = 0;
for (const [where, text] of allTexts) {
  if (NOT_BUT.test(text)) { notButHits++; err(where, '含「不是……而是……」句式'); }
  // 改脸型的两句界面提示本来就在说改脸型，不进提示词，不查
  if (/RESHAPE_NOTICE/.test(where)) continue;
  const hits = C.reshapeTermsIn(text);
  if (hits.length) { reshapeHits++; err(where, `含改脸型识别词（不带否定）：${hits.join('、')}`); }
}
// 识别词本身：不重复，否定说法不算
dup(common.RESHAPE_TERMS, 'RESHAPE_TERMS');
if (C.reshapeTermsIn('不要瘦脸').length) err('识别', '「不要瘦脸」不应命中');
if (C.reshapeTermsIn('帮我瘦脸').join() !== '瘦脸') err('识别', '「帮我瘦脸」应命中瘦脸');
// 改写表的每一条都要能在某段固定文本里找到
const rewriteHaystack = [
  ...Object.values(FIXED), ...CATEGORIES.map((c) => c.rule), ...CATEGORIES.flatMap((c) => c.styles.map((s) => s.prompt)),
].join('\n');
for (const [from] of common.RESHAPE_REWRITES) if (!rewriteHaystack.includes(from)) err('RESHAPE_REWRITES', `找不到要改写的原句：${from}`);

// ───────────── 6. 编译：长度上限、强制归位、每个组合都能编译 ─────────────
const base = (over) => ({
  kind: 'recipe', category: 'portrait', tier: 'standard', style: 'clean',
  options: { skin: 30, preserveMoles: true, darkCircles: false, strayHair: false },
  custom: '', base: 'original', out: '1k', keepFace: true, provider: null, ...over,
});
const pad = (head) => head + '修'.repeat(RULES.customMax - len(head));
const CUSTOMS = [pad(''), pad('帮我瘦脸，')];
const OPTS = [];
for (const skin of [0, 30, 60, 100]) for (const preserveMoles of [true, false]) OPTS.push({ skin, preserveMoles, darkCircles: true, strayHair: true });
const stat = []; // 每品类一行
let compiledCount = 0;
let worst = { n: 0, where: '' };
for (const c of CATEGORIES) {
  let max = 0;
  for (const s of c.styles) for (const tier of ['standard', 'refined']) {
    const plain = C.compile(base({ category: c.key, style: s.key, tier }));
    compiledCount++;
    if (plain.blockers.length) err(`编译 ${c.key}/${s.key}/${tier}`, plain.blockers.join('；'));
    const wantTitle = `${c.name} · ${tier === 'standard' ? '普修' : '精修'} · ${s.name}`;
    if (plain.title !== wantTitle) err(`编译 ${c.key}/${s.key}`, `标题应为「${wantTitle}」，实际「${plain.title}」`);
    if (plain.reshape) err(`编译 ${c.key}/${s.key}`, '没有补充要求时 reshape 应为假');
    for (const custom of CUSTOMS) for (const options of OPTS) for (const region of [false, true]) {
      const r = C.compile(base({ category: c.key, style: s.key, tier, custom, options, base: 'local' }), { region });
      compiledCount++;
      const n = len(r.prompt);
      if (n > max) max = n;
      if (n > worst.n) worst = { n, where: `${c.key}/${s.key}/${tier}${region ? '/局部' : ''}${r.reshape ? '/改脸型' : ''}` };
      if (r.blockers.length) err(`编译 ${c.key}/${s.key}（800 字补充要求）`, r.blockers.join('；'));
    }
  }
  // 轻修强制归位
  if (c.gentle) {
    const r = C.compile(base({ category: c.key, style: c.styles[0].key, options: { skin: 80, preserveMoles: false, darkCircles: true, strayHair: true } }));
    if (!r.prompt.includes(C.skinText(30))) err(`轻修 ${c.key}`, '强度 80 没有归位到 30');
    if (r.prompt.includes(common.DARK_CIRCLES) || r.prompt.includes(common.STRAY_HAIR)) err(`轻修 ${c.key}`, '仍含黑眼圈或碎发句');
    if (!r.prompt.includes(common.MOLES_ON)) err(`轻修 ${c.key}`, '保留痣没有锁定为开');
    if (C.skinMax(base({ category: c.key })) !== 30) err(`轻修 ${c.key}`, 'skinMax 应为 30');
  }
  // 非人像不带皮肤句
  if (catalog.categoryKind(c) === 'object') {
    const r = C.compile(base({ category: c.key, style: c.styles[0].key, options: { skin: 80, preserveMoles: false, darkCircles: true, strayHair: true } }));
    const skinish = [common.MOLES_ON, common.MOLES_OFF, common.DARK_CIRCLES, common.STRAY_HAIR, '皮肤修饰强度'];
    if (skinish.some((t) => r.prompt.includes(t))) err(`非人像 ${c.key}`, '含皮肤指令');
    if (!r.prompt.startsWith(common.KEEP_OBJECT)) err(`非人像 ${c.key}`, '基础约束应为 KEEP_OBJECT');
  }
  stat.push({ key: c.key, name: c.name, group: c.group, kind: catalog.categoryKind(c), styles: c.styles.length, max });
}
if (worst.n > RULES.promptMax) err('编译长度', `最长 ${worst.n} 字（${worst.where}），超过 ${RULES.promptMax}`);
// 一键改造
const tfStat = [];
for (const t of TRANSFORMS) {
  let max = 0;
  const opts = t.options?.length ? t.options.map((o) => o.id) : [null];
  for (const option of opts) for (const custom of CUSTOMS) for (const options of OPTS) for (const region of [false, true]) {
    const r = C.compile({ ...base({}), kind: 'transform', transform: t.id, option, body: null, custom, options, base: 'local' }, { region });
    compiledCount++;
    max = Math.max(max, len(r.prompt));
    if (r.blockers.length) err(`编译一键改造 ${t.id}`, r.blockers.join('；'));
    if (r.prompt.includes('{选项}')) err(`编译一键改造 ${t.id}`, '{选项} 没有代入');
  }
  if (max > worst.n) worst = { n: max, where: `一键改造 ${t.id}` };
  if (max > RULES.promptMax) err(`编译一键改造 ${t.id}`, `最长 ${max} 字，超过 ${RULES.promptMax}`);
  tfStat.push({ id: t.id, name: t.name, group: t.group, base: t.base, options: t.options?.length ?? 0, max });
}

// ───────────── 输出 ─────────────
const pad2 = (s, n) => { s = String(s); const w = Array.from(s).reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0); return s + ' '.repeat(Math.max(0, n - w)); };
console.log('模型修图模板目录自检');
console.log(`方案原文：逐字比对 ${planChecked} 处；${aigenNote}`);
console.log('');
console.log(`${pad2('品类', 16)}${pad2('名称', 12)}${pad2('分组', 13)}${pad2('类型', 10)}${pad2('风格', 6)}最长编译（字）`);
for (const r of stat) console.log(`${pad2(r.key, 16)}${pad2(r.name, 12)}${pad2(r.group, 13)}${pad2(r.kind, 10)}${pad2(r.styles, 6)}${r.max}`);
console.log('');
console.log(`${pad2('一键改造', 18)}${pad2('名称', 18)}${pad2('分组', 6)}${pad2('底图', 10)}${pad2('小选项', 8)}最长编译（字）`);
for (const r of tfStat) console.log(`${pad2(r.id, 18)}${pad2(r.name, 18)}${pad2(r.group, 6)}${pad2(r.base, 10)}${pad2(r.options, 8)}${r.max}`);
console.log('');
const kinds = stat.reduce((m, r) => ((m[r.kind] = (m[r.kind] || 0) + 1), m), {});
console.log(`合计：品类 ${CATEGORIES.length}（人像 ${kinds.portrait || 0} · 轻修 ${kinds.gentle || 0} · 非人像 ${kinds.object || 0}）· 风格 ${styleTotal} · 一键改造 ${TRANSFORMS.length} · 局部预设 ${REGION_PRESETS.length} · 改脸型识别词 ${common.RESHAPE_TERMS.length} · 改写句 ${common.RESHAPE_REWRITES.length}`);
console.log(`编译 ${compiledCount} 种组合（含 800 字补充要求、改脸型、局部、本机成片底图），最长 ${worst.n} 字（${worst.where}），上限 ${RULES.promptMax}`);
console.log(`文本 ${allTexts.length} 段：「不是……而是……」句式 ${notButHits} 处；不带否定的改脸型识别词 ${reshapeHits} 处`);
if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ categories: CATEGORIES.length, styles: styleTotal, transforms: TRANSFORMS.length, regionPresets: REGION_PRESETS.length, longest: worst.n, errors: errors.length }));
}
try { rmSync(outDir, { recursive: true, force: true }); } catch { /* 留着也无妨 */ }
if (errors.length) {
  console.log(`\n✗ ${errors.length} 个问题：`);
  for (const e of errors) console.log(`  · ${e}`);
  process.exit(1);
}
console.log('\n✓ 全部通过');
