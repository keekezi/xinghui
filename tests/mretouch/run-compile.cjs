// 模型修图提示词编译的纯函数测试（node tests/mretouch/run-compile.cjs）。不需要浏览器。
// 覆盖方案 8 节 A 包验收 2、9 节第 13–18 条里能在 Node 里断言的部分，以及「主代理定稿」第 1 条（改脸型识别不拦）。
// 做法：用 esbuild 把 mretouch/compile.ts 与 catalog 打成一个 CommonJS 文件放到 tmp/mretouch-compile/，require 后断言。
const { mkdirSync, readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

const root = join(__dirname, '../..');
const src = join(root, 'apps/web/src/mretouch');
const outDir = join(root, 'tmp/mretouch-compile');

let failures = 0, total = 0;
function check(ok, what, detail = '') {
  total++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const section = (name) => console.log(`\n【${name}】`);

mkdirSync(outDir, { recursive: true });
buildSync({
  stdin: {
    contents: `export * as C from './compile'; export * as K from './catalog/index'; export * as T from './catalog/common';`,
    resolveDir: src, loader: 'ts',
  },
  bundle: true, format: 'cjs', platform: 'node', target: 'node22', outfile: join(outDir, 'compile.cjs'), logLevel: 'warning',
});
const { C, K, T } = require(join(outDir, 'compile.cjs'));

const spec = (over = {}) => ({
  kind: 'recipe', category: 'portrait', tier: 'standard', style: 'clean',
  options: { skin: 30, preserveMoles: true, darkCircles: false, strayHair: false },
  custom: '', base: 'original', out: '1k', keepFace: true, provider: null, ...over,
});
const tf = (over = {}) => ({ ...spec(), kind: 'transform', transform: 'studio-retouch', option: null, body: null, ...over });
const lines = (r) => r.prompt.split('\n');
const len = (s) => Array.from(s).length;

// ───────────── 1. 方案 3.2 的完整示例逐字相等 ─────────────
section('完整示例（婚纱照 · 精修 · 通透韩式）');
{
  const md = readFileSync(join(root, 'docs/计划/模型修图方案.md'), 'utf8').split(/\r?\n/);
  const at = md.findIndex((l) => l.startsWith('**完整示例**'));
  const open = md.findIndex((l, i) => i > at && l.startsWith('```'));
  const close = md.findIndex((l, i) => i > open && l.startsWith('```'));
  const want = md.slice(open + 1, close).join('\n');
  check(at > 0 && want.length > 200, '从方案里取到示例', `${len(want)} 字`);
  const r = C.compile(spec({ category: 'wedding', tier: 'refined', style: 'korean', options: { skin: 45, preserveMoles: true, darkCircles: true, strayHair: false }, custom: '头纱边缘的杂线去掉' }));
  check(r.prompt === want, '编译结果与示例逐字相等');
  if (r.prompt !== want) {
    const a = r.prompt.split('\n'), b = want.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) console.log(`      第 ${i + 1} 行\n        得到：${a[i]}\n        应为：${b[i]}`);
  }
  check(r.title === '婚纱照 · 精修 · 通透韩式', '标题', r.title);
  check(r.blockers.length === 0 && r.reshape === false && eq(r.reshapeTerms, []), '没有拦截项，reshape 为假');
  check(lines(r).length === 9, '9 段（①②③④⑤⑥⑦⑨⑪）', String(lines(r).length));
}

// ───────────── 2. 轻修品类强制归位 ─────────────
section('轻修品类（儿童、新生儿）');
for (const category of ['children', 'newborn']) {
  const r = C.compile(spec({ category, style: K.categoryOf(category).styles[0].key, options: { skin: 80, preserveMoles: false, darkCircles: true, strayHair: true } }));
  check(r.prompt.includes('皮肤修饰强度 30%：轻度自然修饰，毛孔纹理清晰可见。'), `${category}：强度传 80 编译为 30`);
  check(!r.prompt.includes('皮肤修饰强度 80%'), `${category}：没有 80%`);
  check(!r.prompt.includes(T.DARK_CIRCLES) && !r.prompt.includes(T.STRAY_HAIR), `${category}：不含黑眼圈、碎发两句`);
  check(r.prompt.includes(T.MOLES_ON) && !r.prompt.includes(T.MOLES_OFF), `${category}：保留痣锁定为开`);
  check(r.prompt.includes(T.TIER_TEXT.gentle.standard), `${category}：用轻修品类的档次文本`);
  check(C.skinMax(spec({ category })) === 30, `${category}：skinMax 为 30`);
  const n = C.normalizeSpec(spec({ category, options: { skin: 80, preserveMoles: false, darkCircles: true, strayHair: true } }), { localAvailable: true });
  check(eq(n.options, { skin: 30, preserveMoles: true, darkCircles: false, strayHair: false }), `${category}：normalizeSpec 归位`, JSON.stringify(n.options));
}
{
  const r = C.compile(tf({ transform: 'kids-warm', options: { skin: 90, preserveMoles: true, darkCircles: false, strayHair: false } }));
  check(r.prompt.includes('皮肤修饰强度 30%') && C.skinMax(tf({ transform: 'kids-warm' })) === 30, '一键改造「亲子暖调」强度上限 30');
}
check(C.skinMax(spec()) === 100, '个人写真 skinMax 为 100');

// ───────────── 3. 非人像不含任何皮肤句 ─────────────
section('非人像');
{
  const skinish = [T.MOLES_ON, T.MOLES_OFF, T.DARK_CIRCLES, T.STRAY_HAIR, '皮肤修饰强度', '肤质'];
  let bad = [];
  for (const c of K.CATEGORIES.filter((x) => K.categoryKind(x) === 'object')) {
    for (const tier of ['standard', 'refined']) {
      const r = C.compile(spec({ category: c.key, style: c.styles[0].key, tier, options: { skin: 100, preserveMoles: false, darkCircles: true, strayHair: true } }));
      if (skinish.some((t) => r.prompt.includes(t))) bad.push(`${c.key}/${tier}`);
      if (!r.prompt.startsWith(T.KEEP_OBJECT + '\n')) bad.push(`${c.key} 基础约束`);
      if (!r.prompt.includes(T.TIER_TEXT.object[tier])) bad.push(`${c.key} 档次`);
    }
  }
  check(bad.length === 0, '13 个非人像品类 × 2 档：不含皮肤句、用 KEEP_OBJECT 与非人像档次', bad.join(' '));
  const r = C.compile(spec({ category: 'restoration', style: 'faithful' }));
  check(!C.isPortrait(spec({ category: 'restoration' })) && !r.prompt.includes('皮肤修饰强度'), '老照片修复按非人像处理');
  const n = C.normalizeSpec(spec({ category: 'product', style: 'catalog', keepFace: true, options: { skin: 70, preserveMoles: false, darkCircles: true, strayHair: true } }), { localAvailable: true });
  check(n.keepFace === false && n.options.skin === 0 && !n.options.darkCircles && !n.options.strayHair, 'normalizeSpec：非人像清掉皮肤选项、不保脸');
}

// ───────────── 4. 强度七个边界 ─────────────
section('皮肤修饰强度边界');
{
  const want = {
    0: ['肤质整理已关闭', T.SKIN_BANDS[0].text],
    1: ['轻度自然', '皮肤修饰强度 1%：轻度自然修饰，毛孔纹理清晰可见。'],
    30: ['轻度自然', '皮肤修饰强度 30%：轻度自然修饰，毛孔纹理清晰可见。'],
    31: ['适中细化', '皮肤修饰强度 31%：适度修饰，毛孔纹理仍然保留，面部结构不变。'],
    60: ['适中细化', '皮肤修饰强度 60%：适度修饰，毛孔纹理仍然保留，面部结构不变。'],
    61: ['细致整理', '皮肤修饰强度 61%：加强对暂时性瑕疵和肤色过渡的整理，毛孔、自然细纹和面部结构保留，不出现塑料质感。'],
    100: ['细致整理', '皮肤修饰强度 100%：加强对暂时性瑕疵和肤色过渡的整理，毛孔、自然细纹和面部结构保留，不出现塑料质感。'],
  };
  for (const [n, [label, text]] of Object.entries(want)) {
    const r = C.compile(spec({ options: { skin: Number(n), preserveMoles: true, darkCircles: false, strayHair: false } }));
    check(C.skinLabel(Number(n)) === label && lines(r)[5] === text, `强度 ${n}：${label}`, lines(r)[5] === text ? '' : lines(r)[5]);
  }
  check(T.SKIN_BANDS[0].text.startsWith('皮肤修饰强度 0%：本次不磨皮'), '强度 0 的句子');
  check(C.skinLabel(85) === '细致整理' && C.skinLabel(-5) === '肤质整理已关闭' && C.skinLabel(150) === '细致整理', '界面标签：85 / 越界取值');
}

// ───────────── 5. 改脸型：识别不拦（定稿第 1 条） ─────────────
section('改脸型、改身材（识别不拦）');
{
  const CONFLICT = ['五官的形状与比例', '面部结构不变', '五官和体形不动', '不改面部结构', '不改五官和体形', '五官比例不变', '身材比例不变', '不改身体比例', '面部结构保留', '不液化瘦脸', '不重塑五官', '不改脸型'];
  const fixedPart = (r) => lines(r).filter((l) => !l.startsWith(T.CUSTOM_PREFIX)).join('\n');
  const plain = C.compile(spec({ options: { skin: 45, preserveMoles: true, darkCircles: false, strayHair: false }, tier: 'refined', style: 'editorial' }));
  const r = C.compile(spec({ options: { skin: 45, preserveMoles: true, darkCircles: false, strayHair: false }, tier: 'refined', style: 'editorial', custom: '帮我瘦脸，腿再长一点' }));
  check(r.reshape === true, '「帮我瘦脸」：reshape 为真');
  check(eq(r.reshapeTerms, ['瘦脸', '腿再长']), '命中的词（固定词 + 日常说法「腿再长」）', r.reshapeTerms.join('、'));
  check(r.blockers.length === 0, 'blockers 为空（提交照常可用）', r.blockers.join('；'));
  check(r.notices[0] === T.RESHAPE_NOTICE && T.RESHAPE_NOTICE === '这一版会按你的要求改动脸型或身材，保脸合成自动关闭', '中性提示', r.notices.join('；'));
  check(CONFLICT.every((p) => !fixedPart(r).includes(p)), '冲突的约束句已改写', CONFLICT.filter((p) => fixedPart(r).includes(p)).join('、'));
  check(r.prompt.includes('除补充要求指定的调整外，其余面部特征保持原样'), '改写成「除补充要求指定的调整外，其余面部特征保持原样」');
  check(r.prompt.includes('画面里每个人的身份必须与输入照片一致，还是同一个人，人数不变'), '身份一致约束保留');
  check(lines(r)[1].startsWith(T.RULE_PREFIX_RESHAPE) && lines(r)[1].includes('个人的身份'), '品类规则带「补充要求优先」前缀，身份句保留');
  check(r.prompt.endsWith(T.CUSTOM_PREFIX + '帮我瘦脸，腿再长一点'), '用户原话一个字不改');
  check(plain.reshape === false && plain.prompt.startsWith(T.KEEP_PORTRAIT + '\n') && plain.prompt.includes('五官和体形不动。') && plain.prompt.includes('面部结构不变。') && plain.prompt.includes('，五官比例不变。'), '不含改脸型词时固定文本与原文逐字一致');
  check(r.hash !== plain.hash, '改脸型与否哈希不同');

  // 全部人像品类 × 风格 × 档次 × 强度：改写后都不留冲突句，身份句都在
  const bad = [];
  for (const c of K.CATEGORIES.filter((x) => K.categoryKind(x) !== 'object')) for (const s of c.styles) for (const tier of ['standard', 'refined']) for (const skin of [0, 30, 60, 100]) {
    const x = C.compile(spec({ category: c.key, style: s.key, tier, options: { skin, preserveMoles: false, darkCircles: true, strayHair: true }, custom: '微调五官，收下巴' }));
    const f = fixedPart(x);
    if (!x.reshape || x.blockers.length || CONFLICT.some((p) => f.includes(p)) || !f.includes('身份')) bad.push(`${c.key}/${s.key}/${tier}/${skin}`);
  }
  check(bad.length === 0, '18 个人像品类 × 6 风格 × 2 档 × 4 段强度：都识别、不拦、无冲突句、身份句在', bad.slice(0, 5).join(' '));

  const g = C.compile(spec({ category: 'children', style: 'fresh', custom: '帮孩子瘦脸' }));
  check(g.reshape && g.blockers.length === 0 && g.notices[0] === '儿童照片改脸型请谨慎，成片请仔细核对', '儿童照：同样不拦，提示改为谨慎核对', g.notices.join('；'));
  check(!fixedPart(g).includes('不改面部结构') && fixedPart(g).includes('除补充要求指定的调整外，其余面部特征保持原样'), '儿童照：轻修档次句已改写');

  const t = C.compile(tf({ custom: '顺便瘦脸' }));
  check(t.reshape && !t.prompt.includes(T.KEEP_TRANSFORM) && t.prompt.includes('必须保持人物的身份与原照片一致，还是同一个人'), '一键改造：KEEP_TRANSFORM 冲突部分改写、身份保留');
  const tb = C.compile(tf({ body: '把脸修成瓜子脸，其余照常' }));
  check(tb.reshape && eq(tb.reshapeTerms, ['瓜子脸']), '一键改造改写过的正文里命中也识别');

  const neg = C.compile(spec({ custom: '不要瘦脸，五官别动' }));
  check(neg.reshape === false && neg.prompt.startsWith(T.KEEP_PORTRAIT), '「不要瘦脸」是否定说法：不算命中，原文不改');
  const obj = C.compile(spec({ category: 'product', style: 'catalog', custom: '瘦身' }));
  check(obj.reshape === false && obj.notices.length === 0, '非人像品类不做改脸型识别');
  for (const term of ['瘦脸', '小脸', 'V脸', '大眼', '双眼皮', '瘦腿', '长腿', '增高', '微调五官', '改发际线', '修下颌线', '收下巴', '提眉']) {
    check(C.compile(spec({ custom: `请${term}一点` })).reshape, `识别「${term}」`);
  }
  check(eq(C.reshapeTermsIn('v脸+放大眼睛，瘦脸瘦脸'), ['瘦脸', 'V脸', '大眼', '放大眼睛']), 'reshapeTermsIn：按词表顺序去重、大小写不敏感');
  check(C.FORBIDDEN_TERMS === T.RESHAPE_TERMS, 'FORBIDDEN_TERMS 是 RESHAPE_TERMS 的别名');
  // 日常说法（2026-11-15 真实验证时发现「帮我把脸修瘦一点，下巴尖一些」没被认出来，补上「部位 + 改动」组合）
  for (const s of ['帮我把脸修瘦一点', '下巴尖一些', '眼睛大一点', '眼睛再修大些', '鼻梁挺一点', '腰细一点', '腿拉长', '把腿修长', '显得腿长', '身材修苗条', '肩膀窄一点', '嘴唇丰满一点', '修小脸型', '下颌线更清晰一点', '下颌线明显一些', '下巴线条利落些', '下颚线收紧', '脸部轮廓更分明']) {
    check(C.compile(spec({ custom: s })).reshape, `日常说法「${s}」识别为改脸型 / 身材`, C.reshapeTermsIn(s).join('、'));
  }
  // 不改形状、或否定的说法不能误判
  for (const s of ['脸部细节保留', '脸上高光柔和一点', '眼睛提亮', '眼袋淡化', '左脸的痘印处理干净', '腿部光线均匀', '脸色红润一点', '眼睛不要修大', '不要瘦脸', '脸别修小', '头纱大一点', '背景虚化大一些', '肤色白一点', '嘴唇颜色深一点', '照片更清晰一点', '整体清晰锐利', '下颌线的阴影柔和一点', '下颌线保持原样', '下巴的痘印处理干净', '头发轮廓清晰', '下颌线不要变清晰']) {
    check(!C.compile(spec({ custom: s })).reshape, `「${s}」不算改脸型`, C.reshapeTermsIn(s).join('、'));
  }
  check(eq(C.reshapeTermsIn('帮我把脸修瘦一点，下巴尖一些'), ['脸修瘦', '下巴尖']), '日常说法返回原文里命中的那一段', C.reshapeTermsIn('帮我把脸修瘦一点，下巴尖一些').join('、'));
}

// ───────────── 6. 长度上限 ─────────────
section('长度上限');
{
  const ok = C.compile(spec({ custom: '修'.repeat(800) }));
  check(ok.blockers.length === 0, '补充要求正好 800 字可以提交', `${len(ok.prompt)} 字`);
  const over = C.compile(spec({ custom: '修'.repeat(801) }));
  check(over.blockers.length === 1 && /800/.test(over.blockers[0]), '补充要求 801 字拦下', over.blockers[0]);
  const long = C.compile(tf({ body: '把背景整理干净。'.repeat(500) }));
  check(len(long.prompt) > 3800 && long.blockers.some((b) => /3800/.test(b) && /缩短/.test(b)), '整段超过 3800 字时拦下并提示缩短', `${len(long.prompt)} 字：${long.blockers[0]}`);
  check(C.CUSTOM_MAX === 800 && C.PROMPT_MAX === 3800, '常量 CUSTOM_MAX 800、PROMPT_MAX 3800');
}

// ───────────── 7. 哈希 ─────────────
section('哈希');
{
  const a = C.compile(spec({ custom: '头纱边缘的杂线去掉' }));
  const b = C.compile(spec({ custom: '头纱边缘的杂线去掉' }));
  const c = C.compile(spec({ custom: '头纱边缘的杂线去除' }));
  check(a.hash === b.hash && /^[0-9a-f]{16}$/.test(a.hash), '同样的要求哈希相同', a.hash);
  check(a.hash !== c.hash, '改一个字哈希不同');
  check(C.compile(spec({ custom: '  头纱边缘的杂线去掉 ' })).hash === a.hash, '首尾空白不影响（规范化后比）');
  check(C.compile(spec({ style: 'film' })).hash !== C.compile(spec()).hash, '换风格哈希不同');
  check(C.compile(spec(), { region: true }).hash !== C.compile(spec()).hash, '局部与整张哈希不同');
  check(C.compile(spec({ category: 'children', style: 'fresh', options: { skin: 80, preserveMoles: true, darkCircles: true, strayHair: false } })).hash
    === C.compile(spec({ category: 'children', style: 'fresh', options: { skin: 30, preserveMoles: true, darkCircles: false, strayHair: false } })).hash, '轻修品类归位后相同的要求哈希相同');
}

// ───────────── 8. 局部重做、底图说明 ─────────────
section('局部重做与底图说明');
{
  const r = C.compile(spec({ custom: '衣服去皱' }), { region: true });
  check(r.prompt.includes(T.REGION_TEXT), '多出局部指令');
  check(r.prompt.includes(T.BG_REGION) && !r.prompt.includes(T.BG_FULL), '背景指令换成「只修改送来的这一块」');
  const L = lines(r);
  check(L.indexOf(T.BG_REGION) + 1 === L.indexOf(T.REGION_TEXT) && L.indexOf(T.REGION_TEXT) < L.findIndex((l) => l.startsWith(T.CUSTOM_PREFIX)), '顺序：⑨ 背景 → ⑩ 局部 → ⑪ 补充要求');
  const loc = C.compile(spec({ base: 'local', custom: 'x' }));
  check(lines(loc).at(-1) === T.BASE_LOCAL_TEXT, '底图为本机成片时末尾多出底图说明');
  check(!C.compile(spec()).prompt.includes(T.BASE_LOCAL_TEXT), '底图为原片时没有底图说明');
  const tr = C.compile(tf({ base: 'local' }), { region: true });
  check(tr.prompt.includes(T.REGION_TEXT) && lines(tr).at(-1) === T.BASE_LOCAL_TEXT, '一键改造的局部重做也带局部指令和底图说明');
}

// ───────────── 9. 一键改造 ─────────────
section('一键改造');
{
  const blue = C.compile(tf({ transform: 'id-photo', option: 'blue' }));
  check(lines(blue)[0].includes('标准证件照蓝色（#438EDB）') && !blue.prompt.includes('{选项}'), '证件照选蓝底：代入小选项');
  check(blue.title === '一键改造 · 证件照 · 蓝底', '标题', blue.title);
  check(lines(blue)[1] === T.KEEP_TRANSFORM, '第二段是 KEEP_TRANSFORM');
  check(C.compile(tf({ transform: 'id-photo', option: 'nope' })).prompt.includes('纯白色（#FFFFFF）'), '小选项无效时用第一个');
  const own = C.compile(tf({ body: '只把背景换成浅灰色。' }));
  check(lines(own)[0] === '只把背景换成浅灰色。' && lines(own)[1] === T.KEEP_TRANSFORM, '改写后的正文生效，KEEP_TRANSFORM 仍自动追加');
  const s = C.compile(tf({ options: { skin: 45, preserveMoles: true, darkCircles: true, strayHair: true }, custom: '再亮一点' }));
  check(lines(s).length === 5 && lines(s)[2] === T.MOLES_ON && lines(s)[3].startsWith('皮肤修饰强度 45%') && lines(s)[4] === T.CUSTOM_PREFIX + '再亮一点', '正文 + KEEP_TRANSFORM + ⑤ + ⑥ + ⑪，不带黑眼圈碎发、品类规则、背景指令');
  check(K.TRANSFORMS.length === 14 && K.TRANSFORMS.every((t) => C.compile(tf({ transform: t.id })).blockers.length === 0), '14 个一键改造都能编译');
  check(C.isMonochrome(tf({ transform: 'bw-portrait' })) && !C.isMonochrome(tf()), 'isMonochrome：黑白肖像为真');
}

// ───────────── 10. 证件提示、品类查询 ─────────────
section('提示与查询');
{
  const r = C.compile(spec({ custom: '用来办护照' }));
  check(r.blockers.length === 0 && r.notices.includes(T.ID_NOTICE), '非证件品类写「护照」：提示不拦');
  check(!C.compile(spec({ category: 'idphoto', style: 'neutral', custom: '用来办护照' })).notices.includes(T.ID_NOTICE), '证件人像品类不提示');
  check(C.compile(spec({ category: 'nope' })).blockers.length === 1, '品类不存在时拦下');
  check(C.compile(spec({ style: 'nope' })).title === '个人写真 · 普修 · 通透原生', '风格不存在时用第一个');
  const hits = K.searchCategories('婚').map((c) => c.key);
  check(hits[0] === 'wedding' && hits.includes('wedding_report'), '搜索「婚」找到婚纱照和婚礼纪实', hits.join(','));
  check(K.searchCategories('').length === 31 && K.GROUPS.length === 5, '空搜索返回 31 个，5 组');
  check(C.isMultiFace(spec({ category: 'family', style: 'warm' })) && !C.isMultiFace(spec()), 'isMultiFace：全家福为真');
  check(C.isPortrait(spec()) && C.isPortrait(spec({ category: 'children' })) && !C.isPortrait(spec({ category: 'pet' })), 'isPortrait');
  check(C.isMonochrome(spec({ style: 'mono' })) && C.isMonochrome(spec({ category: 'maternity', style: 'monochrome' })) && !C.isMonochrome(spec()), 'isMonochrome：mono / monochrome');
}

// ───────────── 11. 规范化与默认底图 ─────────────
section('规范化与默认底图（1.5 节）');
{
  check(C.normalizeSpec(spec({ base: 'local' }), { localAvailable: false }).base === 'original', '本机成片不可用时底图改原片');
  check(C.normalizeSpec(spec({ base: 'local' }), { localAvailable: true }).base === 'local', '本机成片可用时保留');
  check(C.normalizeSpec(spec({ options: { skin: 140.6, preserveMoles: true, darkCircles: false, strayHair: false } }), { localAvailable: true }).options.skin === 100, '强度越界夹到 100');
  const env = (o) => ({ localAvailable: true, localTouched: false, fromRefine: false, ...o });
  const cases = [
    ['引擎不可用', C.defaultBase(spec(), env({ localAvailable: false, fromRefine: true })), 'original'],
    ['模型精修进来', C.defaultBase(spec(), env({ fromRefine: true })), 'local'],
    ['品类、动过本机配方', C.defaultBase(spec(), env({ localTouched: true })), 'local'],
    ['品类、没动过本机配方', C.defaultBase(spec(), env()), 'original'],
    ['一键改造「换纯色背景」', C.defaultBase(tf({ transform: 'solid-bg' }), env({ localTouched: true })), 'original'],
    ['一键改造「去除路人」', C.defaultBase(tf({ transform: 'remove-clutter' }), env()), 'local'],
    ['老照片修复', C.defaultBase(spec({ category: 'restoration' }), env({ localTouched: true })), 'original'],
    ['文档与画作', C.defaultBase(spec({ category: 'document' }), env({ localTouched: true })), 'original'],
  ];
  for (const [what, got, want] of cases) check(got === want, `默认底图：${what} → ${want}`, got);
}

try { rmSync(outDir, { recursive: true, force: true }); } catch { /* 留着也无妨 */ }
console.log(`\n${failures ? '✗' : '✓'} ${total - failures}/${total} 通过`);
process.exit(failures ? 1 : 0);
