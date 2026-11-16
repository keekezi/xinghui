// 提示词库单元测试：library/index.ts 的汇总与查找、library/search.ts 的搜索与高亮。
// 用法：node tests/txt2img/run-library.cjs。用 esbuild 把 TS 打成 CJS 再执行。失败退出码 1。
const { join } = require('node:path');
const { buildSync } = require('esbuild');

let pass = 0, fail = 0;
function check(ok, what, detail) {
  if (ok) pass++; else fail++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail !== undefined ? `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

let L, S;
try {
  // 两个入口打成一个包，保证 search 里用到的 index 和这里拿到的是同一份
  const code = buildSync({
    stdin: { contents: "export * as L from './index'; export * as S from './search';", resolveDir: join(__dirname, '../../apps/web/src/txt2img/library'), loader: 'ts' },
    bundle: true, format: 'cjs', platform: 'node', write: false, target: 'node18', logLevel: 'silent',
  }).outputFiles[0].text;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  ({ L, S } = mod.exports);
} catch (e) {
  console.log('库文件还打不成包（多半是内容文件没到齐）：');
  console.log(String(e && e.message ? e.message : e).split('\n').slice(0, 6).join('\n'));
  process.exit(1);
}

console.log('汇总 library/index.ts');
{
  check(L.CATEGORIES.length === 20, '20 个分类', L.CATEGORIES.length);
  check(L.CATEGORIES.map((c) => c.id).join(',') === 'ecom,food,beauty,fashion,jewelry,digital,home,baby,health,studio,poster,festival,social,brand,space,portrait,industry,travel,illus,texture', '分类按展示顺序排');
  const sum = L.CATEGORIES.reduce((n, c) => n + c.templates.length, 0);
  check(L.ALL_TEMPLATES.length === sum && L.TEMPLATE_COUNT === sum, 'ALL_TEMPLATES 与 TEMPLATE_COUNT 等于各类之和', sum);
  check(new Set(L.ALL_TEMPLATES.map((t) => t.id)).size === sum, '模板 id 全库唯一');
  check(L.MODIFIER_GROUPS.length === 11, '11 组修饰词', L.MODIFIER_GROUPS.length);
  const first = L.ALL_TEMPLATES[0];
  check(L.templateById(first.id) === first, 'templateById 找得到');
  check(L.templateById('nope-99') === undefined, 'templateById 找不到返回 undefined');
  check(L.ALL_TEMPLATES.every((t) => L.categoryOf(t.id)?.templates.includes(t)), 'categoryOf 对每条库模板都对');
  check(L.categoryOf('ecom-99')?.id === 'ecom', 'categoryOf 按 id 前缀也能认');
  check(L.categoryOf('mhz1abc9x2') === undefined && L.categoryOf('') === undefined, '我的模板 categoryOf 返回 undefined');
  check(L.STARTERS.length === 6 && new Set(L.STARTERS.map((t) => L.categoryOf(t.id).id)).size === 6, 'STARTERS 是 6 个不同分类的第一条', L.STARTERS.map((t) => t.id));
  check(L.STARTERS.every((t) => L.categoryOf(t.id).templates[0] === t), 'STARTERS 都是所在分类的第一条');
  const mine = [{ id: 'mhz1abc9x2', title: '我的', use: '', prompt: 'x', ratio: '1:1', tags: [] }];
  check(L.findTemplate(first.id, mine) === first, 'findTemplate 先找库');
  check(L.findTemplate('mhz1abc9x2', mine) === mine[0], 'findTemplate 再找我的模板');
  check(L.findTemplate('zzz', mine) === undefined, 'findTemplate 都没有返回 undefined');
}

console.log('分词 splitQuery');
{
  check(JSON.stringify(S.splitQuery('  白底   主图 ')) === '["白底","主图"]', '按空格分、去空');
  check(JSON.stringify(S.splitQuery('白底　主图')) === '["白底","主图"]', '全角空格也算');
  check(JSON.stringify(S.splitQuery('Logo logo LOGO')) === '["logo"]', '转小写并去重');
  check(S.splitQuery('   ').length === 0, '全是空格得空数组');
}

console.log('搜索 searchTemplates');
{
  const all = L.ALL_TEMPLATES;
  const mk0 = (id, o) => ({ id, title: '无', use: '无', prompt: '无', ratio: '1:1', tags: ['无'], ...o });
  const same = S.searchTemplates(all, '');
  check(same.length === all.length && same.every((t, i) => t === all[i]), '空查询返回原列表（顺序不变）');
  check(S.searchTemplates(all, '   ').length === all.length, '只有空格也算空查询');
  check(same !== all, '返回的是新数组，不是原数组本身');

  // 一条模板的全部检索文字；has：含这个词或它的同义词
  const hay = (t) => `${t.title}\n${t.tags.join('\n')}\n${L.categoryOf(t.id).name}\n${t.use}\n${t.prompt}`.toLowerCase();
  const has = (t, word) => [word, ...S.synonymsOf(word)].some((w) => hay(t).includes(w));
  for (const word of ['白底', '火锅', '小红书']) {
    const r = S.searchTemplates(all, word);
    check(r.length > 0 && r.every((t) => has(t, word)), `搜「${word}」有结果且每条都含这个词或它的同义词`, r.length);
  }
  check(S.searchTemplates(all, '火锅').every((t) => hay(t).includes('火锅')), '表里没有同义词的词只按原词找');

  // 排序：标题命中的排在只在别处命中的前面
  const r1 = S.searchTemplates(all, '白底');
  const lastTitleHit = r1.map((t) => t.title.includes('白底')).lastIndexOf(true);
  const firstNonTitle = r1.findIndex((t) => !t.title.includes('白底'));
  check(lastTitleHit >= 0 && (firstNonTitle < 0 || lastTitleHit < firstNonTitle), '标题含「白底」的排在前面', r1.slice(0, 3).map((t) => t.title));

  // 多个词：全部命中
  const r2 = S.searchTemplates(all, '白底 主图');
  check(r2.length > 0 && r2.every((t) => has(t, '白底') && has(t, '主图')), '「白底 主图」每条同时含两个词（或各自的同义词）', r2.length);
  check(r2.length <= r1.length, '加一个词结果不会变多');
  check(S.searchTemplates(all, '主图 白底').length === r2.length, '词的顺序不影响结果数量');

  check(S.searchTemplates(all, 'qwerty').length === 0, '搜不存在的词得空');
  check(S.searchTemplates(all, '白底 qwerty').length === 0, '有一个词没命中就不算');

  // 同义词：换个说法也找得到
  check(S.synonymsOf('白色背景').includes('白底') && S.synonymsOf('白底').includes('纯白') && S.synonymsOf('火锅').length === 0, 'synonymsOf：同组的词互为同义，表里没有的返回空');
  check(S.synonymsOf('KV').includes('海报'), 'synonymsOf：不分大小写');
  const white = S.searchTemplates(all, '白色背景');
  check(white.length >= r1.length && r1.every((t) => white.includes(t)), '搜「白色背景」能带出全部「白底」的结果', `${white.length} 条，白底 ${r1.length} 条`);
  check(r1.length > 3, '搜「白底」把写着「纯白背景」的模板也带出来（验收时只有 3 条）', r1.length);
  const exactCount = r1.filter((t) => hay(t).includes('白底')).length;
  check(exactCount > 0 && r1.slice(0, exactCount).every((t) => hay(t).includes('白底')), '含原词的排在只含同义词的前面', exactCount);
  for (const [q, want] of [['种草', '小红书'], ['首图', '主图'], ['kv', '海报'], ['过年', '春节'], ['月饼', '中秋'], ['粽子', '端午'], ['双11', '双十一'], ['618', '年中大促'], ['圣诞节', '圣诞'], ['妇女节', '女神节']]) {
    const a = S.searchTemplates(all, q), b = S.searchTemplates(all, want);
    check(a.length > 0 && b.some((t) => a.includes(t)), `搜「${q}」能找到「${want}」类的模板`, `${a.length} 条`);
  }
  const syn = [mk0('s-syn-body', { prompt: '纯白背景上放一只杯子' }), mk0('s-syn-title', { title: '纯白底主图' }), mk0('s-exact', { use: '白色背景台面' }), mk0('s-none', {})];
  check(S.searchTemplates(syn, '白色背景').map((t) => t.id).join(',') === 's-syn-title,s-exact,s-syn-body', '同义词命中分数减半：标题里的同义词 4 分，用途里的原词 2 分，正文里的同义词 0.5 分', S.searchTemplates(syn, '白色背景').map((t) => t.id).join(','));
  check(S.searchTemplates(all, '白色背景 qwerty').length === 0, '同义词也救不了没命中的另一个词');

  // 分类名命中
  const ecom = L.CATEGORIES[0];
  const r3 = S.searchTemplates(all, ecom.name);
  check(ecom.templates.every((t) => r3.includes(t)), `搜分类名「${ecom.name}」能带出该分类全部模板`, r3.length);

  // 打分：自造数据逐项验证 标题 8 > 标签 5 > 用途 2 > 正文 1，同分保持原顺序
  const mk = (id, o) => ({ id, title: '无', use: '无', prompt: '无', ratio: '1:1', tags: ['无'], ...o });
  const made = [
    mk('u-body', { prompt: '画面里有樱花' }),
    mk('u-use', { use: '樱花季用' }),
    mk('u-tag', { tags: ['樱花'] }),
    mk('u-title', { title: '樱花海报' }),
    mk('u-none', {}),
    mk('u-title2', { title: '樱花封面' }),
  ];
  const order = S.searchTemplates(made, '樱花').map((t) => t.id).join(',');
  check(order === 'u-title,u-title2,u-tag,u-use,u-body', '按命中位置排序：标题 > 标签 > 用途 > 正文，同分保持原顺序', order);
  const two = [mk('a', { title: '樱花', prompt: '夜景' }), mk('b', { title: '樱花夜景' }), mk('c', { title: '樱花' })];
  check(S.searchTemplates(two, '樱花 夜景').map((t) => t.id).join(',') === 'b,a', '多个词的分数相加：两个词都在标题的排最前');
  check(S.searchTemplates([mk('e', { title: 'Logo 展示' })], 'LOGO').length === 1, '英文不分大小写');

  // 画幅筛选
  const sq = S.searchTemplates(all, '', { ratio: '1:1' });
  check(sq.length > 0 && sq.length < all.length && sq.every((t) => t.ratio === '1:1'), '只看 1:1', sq.length);
  const sq2 = S.searchTemplates(all, '主图', { ratio: '1:1' });
  check(sq2.length > 0 && sq2.every((t) => t.ratio === '1:1'), '搜索与画幅筛选叠加', sq2.length);
  check(S.searchTemplates(all, '', { ratio: '' }).length === all.length, "ratio 传 '' 等于不筛");

  // 性能：全库搜 200 次
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) S.searchTemplates(all, i % 2 ? '白底 主图' : '小红书 封面 暖色');
  const ms = performance.now() - t0;
  check(ms < 400, '全库搜 200 次在 400ms 内', `${ms.toFixed(1)}ms`);
}

console.log('高亮 highlight');
{
  const join2 = (segs) => segs.map((s) => s.text).join('');
  const h1 = S.highlight('纯白底标准主图', '白底');
  check(JSON.stringify(h1) === JSON.stringify([{ text: '纯', hit: false }, { text: '白底', hit: true }, { text: '标准主图', hit: false }]), '切成三段，中间命中', h1);
  const h2 = S.highlight('纯白底标准主图', '白底 主图');
  check(h2.filter((s) => s.hit).map((s) => s.text).join('|') === '白底|主图' && join2(h2) === '纯白底标准主图', '两个词各自高亮，拼回原文');
  const h3 = S.highlight('白底白底', '白底');
  check(h3.length === 1 && h3[0].hit && h3[0].text === '白底白底', '相邻的命中并成一段', h3);
  const h4 = S.highlight('abcde', 'abc cde');
  check(h4.length === 1 && h4[0].hit, '重叠的命中并成一段', h4);
  const h5 = S.highlight('Logo 展示', 'logo');
  check(h5[0].text === 'Logo' && h5[0].hit, '不分大小写，保留原文的大小写', h5);
  check(JSON.stringify(S.highlight('没有命中', 'xyz')) === JSON.stringify([{ text: '没有命中', hit: false }]), '没命中返回整段');
  check(JSON.stringify(S.highlight('空查询', '  ')) === JSON.stringify([{ text: '空查询', hit: false }]), '空查询返回整段');
  check(S.highlight('', '白底').length === 0, '空文字返回空数组');
  const h6 = S.highlight('纯白背景上的杯子', '白色背景');
  check(h6.some((x) => x.hit && x.text.includes('纯白')) && join2(h6) === '纯白背景上的杯子', '文字里没有原词时高亮同义词', h6);
  const h7 = S.highlight('白底图，纯白台面', '白底');
  check(h7.filter((x) => x.hit).map((x) => x.text).join('|') === '白底', '文字里有原词时只高亮原词', h7);
  const long = L.ALL_TEMPLATES[0].prompt;
  check(join2(S.highlight(long, '光 镜头 产品')) === long, '长正文切段后拼回原文');
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
