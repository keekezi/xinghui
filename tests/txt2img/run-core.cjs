// 文生图底座的纯函数测试（node tests/txt2img/run-core.cjs）。不需要浏览器。
// 做法：用 esbuild 把 apps/web/src/txt2img 下的底座模块打成一个 CommonJS 文件放到 tmp/t2i-core/，在 Node 里 require 后断言。
// 覆盖：画幅预设、提示词拼装与变量替换、ZIP（打出的包由本脚本另写的解析器核对 CRC 与文件名）、用量汇总、
//       文件命名与 CSV、资产筛选与分组、图片元数据读写、localStorage 读写校验、备份的分卷与校验、草稿与库偏好动作。
const { mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const { buildSync } = require('esbuild');

const root = join(__dirname, '../..');
const src = join(root, 'apps/web/src/txt2img');
const outDir = join(root, 'tmp/t2i-core');

let failures = 0, total = 0;
function check(ok, what, detail = '') {
  total++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function section(name) { console.log(`\n【${name}】`); }
async function throwsWith(fn, re) {
  try { await fn(); } catch (e) { return re.test(String(e && e.message)); }
  return false;
}

// 假的 localStorage：prefs.ts 读写它。必须在加载模块之前放好（state.ts 一加载就读草稿和设置）
const store = new Map();
const fakeStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};
Object.defineProperty(globalThis, 'localStorage', { value: fakeStorage, configurable: true, writable: true });
store.set('xh.t2i.prefs', '{坏的 JSON');
store.set('xh.t2i.lib', JSON.stringify({ fav: ['a', 'a', 3, 'b'], recent: 'x', varHistory: { product: ['1', '2', '3', '4', '5', '6', '7'] }, myModifiers: [{ text: '柔光' }, { label: 'x' }, null] }));

mkdirSync(outDir, { recursive: true });
buildSync({
  stdin: {
    contents: ['presets', 'compose', 'prefs', 'zip', 'usage', 'exporter', 'assets', 'imaging', 'backup', 'state', 'db', 'queue']
      .map((m) => `export * as ${m} from './${m}';`).join('\n'),
    resolveDir: src, loader: 'ts',
  },
  bundle: true, format: 'cjs', platform: 'node', target: 'node22', outfile: join(outDir, 'core.cjs'),
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning',
});
const M = require(join(outDir, 'core.cjs'));
const { presets, compose, prefs, zip, usage, exporter, assets, imaging, backup, state, db, queue } = M;

const draftOf = (over = {}) => ({ ...prefs.EMPTY_DRAFT, ...over });
let seq = 0;
function assetOf(over = {}) {
  seq++;
  return {
    id: `a${String(seq).padStart(3, '0')}`, seq, createdAt: Date.now() - seq * 1000, batchId: 'b1',
    params: {
      prompt: '一只陶瓷马克杯，白底', negative: '文字', presetId: '1:1', ratio: { w: 1, h: 1 }, tier: '1k', provider: null, refId: null,
      source: { templateId: 'ecom-01', templateTitle: '白底主图', body: '{product}，白底', varDefs: [], vars: { product: '一只陶瓷马克杯' }, modifiers: [] },
    },
    title: '白底主图', note: '', width: 1254, height: 1254, native: { width: 1254, height: 1254 }, model: 'm', provider: 'p', fallback: false, ms: 30000,
    bytes: 2000000, hasImage: true, favorite: 0, projectId: '', tags: [], trashedAt: 0, downloadedAt: 0,
    ...over,
  };
}

(async () => {
  // -------------------------------------------------------------------------
  section('画幅预设 presets.ts');
  {
    const ids = presets.PRESETS.map((p) => p.id);
    check(new Set(ids).size === ids.length, '预设 id 不重复', `${ids.length} 项`);
    check(ids.length === 24, '8 个基础比例 + 16 个平台尺寸');
    check(eq(ids.slice(0, 8), ['1:1', '3:4', '4:3', '2:3', '3:2', '9:16', '16:9', '21:9']), '基础八项的 id 与提示词库的 RatioId 一致');
    check(presets.PRESETS.every((p) => Math.max(p.ratio.w, p.ratio.h) / Math.min(p.ratio.w, p.ratio.h) <= 3), '所有预设的长短边之比不超过服务端上限 3');
    check(presets.PRESETS.filter((p) => p.px).every((p) => Math.abs(p.px.width / p.px.height - p.ratio.w / p.ratio.h) / (p.ratio.w / p.ratio.h) <= 0.01), '平台像素与自己的比例吻合（1% 内）');
    check(presets.presetOf('不存在').id === '1:1', 'presetOf 找不到时返回 1:1');
    check(presets.presetOf('xhs-34').px.height === 1660, 'presetOf 按 id 取到小红书封面 1242×1660');
    const sq = presets.platformSizesFor({ w: 1, h: 1 }).map((p) => `${p.px.width}x${p.px.height}`);
    check(sq.includes('800x800') && sq.includes('1080x1080') && !sq.includes('750x1000'), '1:1 的平台尺寸有 800×800、1080×1080，没有 750×1000');
    const tall = presets.platformSizesFor({ w: 3, h: 4 }).map((p) => `${p.px.width}x${p.px.height}`);
    check(tall.includes('750x1000') && tall.includes('1242x1660') && !tall.includes('800x800'), '3:4 的平台尺寸有 750×1000、1242×1660，没有 800×800');
    check(presets.platformSizesFor({ w: 0, h: 1 }).length === 0, '非法比例返回空');
    check(presets.ratioText({ w: 3, h: 4 }) === '3:4' && presets.ratioText({ w: 2.35, h: 1 }) === '2.35:1', 'ratioText');
    check(eq(presets.PRESET_GROUPS.map((g) => g.id), ['basic', 'ecom', 'social', 'print']), '四个分组');
    check(presets.PRESETS.filter((p) => p.extreme).map((p) => p.id).sort().join() === 'rollup,shop-banner', '店铺横幅和易拉宝标了 extreme');
  }

  // -------------------------------------------------------------------------
  section('提示词拼装 compose.ts');
  {
    check(compose.PROMPT_MAX === 4000, 'PROMPT_MAX 与服务端一致（4000）');
    check(eq(compose.varKeys('{a} 和 {颜色}，再来 {a}，{b_2}'), ['a', '颜色', 'b_2']), 'varKeys 按出现顺序去重，支持中文变量名');
    check(eq(compose.varKeys('{"a":1} {} { x } {太长太长太长太长太长太长太长太长太长太长太长太长太长}'), []), 'JSON 片段、空花括号、带空格的、超长的不算变量');
    const defs = [{ key: 'product', label: '产品', default: '保温杯' }, { key: 'old', label: '旧', default: 'x' }];
    const synced = compose.syncVarDefs('{product} 放在 {scene}', defs);
    check(eq(synced.map((d) => d.key), ['product', 'scene']) && synced[0] === defs[0] && synced[1].label === 'scene' && synced[1].default === '', 'syncVarDefs 补上新变量、去掉不用的、保留原定义');
    const same = [{ key: 'product', label: '产品', default: '保温杯' }];
    check(compose.syncVarDefs('{product}', same) === same, 'syncVarDefs 没变化时返回原数组');
    check(compose.fillVars('{product}在{scene}', defs, { product: ' 马克杯 ' }) === '马克杯在{scene}', 'fillVars：填了用填的（去空格），没填没默认值原样留');
    check(compose.fillVars('{product}', defs, {}) === '保温杯', 'fillVars：没填用默认值');
    check(compose.fillVars('{product}', defs, { product: '   ' }) === '保温杯', 'fillVars：只填空格等于没填');
    check(compose.fillVars('{toString}', [], {}) === '{toString}', 'fillVars 不会取到对象原型上的东西');
    check(compose.fillVars('一瓶{product}立在水面上', defs, { product: '一瓶玫瑰保湿精华水' }) === '一瓶玫瑰保湿精华水立在水面上', 'fillVars：模板写「一瓶{product}」、填的值自带「一瓶」时不重复');
    check(compose.fillVars('桌上放着一瓶{product}', defs, { product: '两罐面霜' }) === '桌上放着两罐面霜', 'fillVars：值自带别的数量词时用值里的');
    check(compose.fillVars('一瓶{product}', defs, { product: '玫瑰精华水' }) === '一瓶玫瑰精华水', 'fillVars：值不带数量词时模板里的数量词照留');
    check(compose.fillVars('一瓶{product}', [{ key: 'product', label: '产品', default: '一支眼霜' }], {}) === '一支眼霜', 'fillVars：默认值自带数量词也一样处理');
    check(compose.fillVars('第一{product}和{product}', defs, { product: '一个杯子' }) === '第一一个杯子和一个杯子', 'fillVars：前面不是数量短语就不动');

    const d1 = draftOf({ body: '一杯咖啡。', modifiers: [{ label: '柔光', text: '柔和的窗光' }, { label: '俯拍', text: '俯拍视角，' }, { label: '重复', text: '柔和的窗光' }] });
    check(compose.finalPrompt(d1) === '一杯咖啡，柔和的窗光，俯拍视角', 'finalPrompt：修饰词用「，」接在末尾，重复的不接，首尾标点理顺', compose.finalPrompt(d1));
    check(compose.finalPrompt(draftOf({ body: '', modifiers: [{ label: 'a', text: '柔光' }] })) === '柔光', 'finalPrompt：正文为空时只有修饰词');
    check(compose.finalPrompt(draftOf({ body: '柔光下的杯子', modifiers: [{ label: 'a', text: '柔光' }] })) === '柔光下的杯子', 'finalPrompt：正文里已有的修饰词不再接');
    const d2 = draftOf({ body: '{product}，白底', varDefs: [{ key: 'product', label: '产品', default: '保温杯' }], vars: { product: '马克杯' } });
    check(compose.finalPrompt(d2) === '马克杯，白底' && compose.finalPrompt(d2, { product: '花瓶' }) === '花瓶，白底', 'finalPrompt：overrideVars 盖过草稿里的值');

    const d3 = draftOf({ ...d2, batch: { key: 'product', values: ['马克杯', '  ', '花瓶 ', '台灯'] }, presetId: 'xhs-34', tier: '2k', negative: ' 文字 ', templateId: 'ecom-01', templateTitle: '白底' });
    const rows = compose.expandDraft(d3);
    check(rows.length === 3 && eq(rows.map((r) => r.prompt), ['马克杯，白底', '花瓶，白底', '台灯，白底']), 'expandDraft：批量 3 行有效值 → 3 份（空行跳过）');
    check(rows.every((r) => r.refId === null && r.tier === '2k' && r.presetId === 'xhs-34' && eq(r.ratio, { w: 3, h: 4 }) && r.negative === '文字'), 'expandDraft：画幅、档位、反向词带进每一份，refId 留空');
    check(eq(rows[1].source.vars, { product: '花瓶' }) && rows[1].source.body === '{product}，白底' && rows[1].source.templateId === 'ecom-01', 'expandDraft：source 里记着这一行的变量值和模板来源');
    check(compose.finalPrompt(d3) === '马克杯，白底', 'finalPrompt：开着批量时预览取第一行');
    check(compose.expandDraft(draftOf({ ...d2, batch: { key: '已经不在正文里', values: ['x', 'y'] } })).length === 1, 'expandDraft：批量变量不在正文里时当作没开批量');
    const stale = compose.expandDraft(draftOf({ body: '{a}', varDefs: [{ key: 'a', label: 'a', default: '' }], vars: { a: '1', gone: '2' } }))[0];
    check(eq(stale.source.vars, { a: '1' }), 'expandDraft：正文里已经不用的变量值不带进快照');

    check(/提示词/.test(compose.draftProblem(draftOf()) || ''), 'draftProblem：空草稿');
    check(compose.draftProblem(draftOf({ body: '一杯咖啡' })) === null, 'draftProblem：正常草稿通过');
    check(compose.draftProblem(draftOf({ body: '', modifiers: [{ label: 'a', text: '柔光' }] })) === null, 'draftProblem：只有修饰词也能出');
    check(/还没有填/.test(compose.draftProblem(draftOf({ body: '{颜色}的杯子', varDefs: [{ key: '颜色', label: '颜色', default: '' }] })) || ''), 'draftProblem：变量没填也没默认值');
    check(/超过上限 4000/.test(compose.draftProblem(draftOf({ body: '字'.repeat(4001) })) || ''), 'draftProblem：超过 4000 字');
    check(compose.draftProblem(draftOf({ body: '字'.repeat(4000) })) === null, 'draftProblem：正好 4000 字通过');
    check(/超过上限/.test(compose.draftProblem(draftOf({ body: '{p}', varDefs: [{ key: 'p', label: 'p', default: '' }], vars: { p: '字'.repeat(4001) } })) || ''), 'draftProblem：按填完变量后的长度算');
    check(/批量变量/.test(compose.draftProblem(draftOf({ ...d2, batch: { key: 'product', values: ['', ' '] } })) || ''), 'draftProblem：批量没有值');
    check(/反向词/.test(compose.draftProblem(draftOf({ body: 'x', negative: '字'.repeat(1001) })) || ''), 'draftProblem：反向词超长');
    check(/张数/.test(compose.draftProblem(draftOf({ body: 'x', count: 9 })) || ''), 'draftProblem：张数越界');

    const body = '前{a}中{颜色}后';
    const toks = compose.tokenize(body);
    check(toks.map((t) => t.text).join('') === body && eq(toks.map((t) => t.key), [null, 'a', null, '颜色', null]), 'tokenize：切段后拼回原文，变量段带 key');
    check(eq(compose.tokenize(''), []) && eq(compose.tokenize('{a}'), [{ text: '{a}', key: 'a' }]), 'tokenize：空串与只有变量');
  }

  // -------------------------------------------------------------------------
  section('ZIP zip.ts');
  {
    const te = new TextEncoder();
    check(zip.crc32(te.encode('123456789')) === 0xcbf43926, 'crc32("123456789") = CBF43926');
    check(zip.crc32(new Uint8Array(0)) === 0, 'crc32(空) = 0');
    const big = new Uint8Array(100000).map((_, i) => (i * 131 + 7) & 255);
    check(zip.crc32(big) === zlib.crc32(big), 'crc32 与 Node zlib 的结果一致（10 万字节）');
    check(zip.crc32(big.subarray(40000), zip.crc32(big.subarray(0, 40000))) === zlib.crc32(big), 'crc32 分段接着算，结果相同');

    const files = [
      { name: '春季上新/白底主图_20261115_0001.png', bytes: big },
      { name: '清单.csv', bytes: te.encode('﻿文件名,提示词\r\n') },
      { name: 'empty.txt', bytes: new Uint8Array(0) },
      { name: 'emoji-🌟-名字.jpg', bytes: te.encode('jpg') },
    ];
    const blob = await zip.makeZip(files.map((f) => ({ name: f.name, blob: new Blob([f.bytes]) })), { date: new Date(2026, 10, 15, 14, 2, 30) });
    const buf = Buffer.from(await blob.arrayBuffer());
    check(blob.type === 'application/zip', 'makeZip 返回 application/zip');

    // 本脚本自己的解析器：不用 zip.ts 的任何代码
    const eocd = buf.length - 22;
    check(buf.readUInt32LE(eocd) === 0x06054b50, '结尾记录签名');
    const n = buf.readUInt16LE(eocd + 10), cenSize = buf.readUInt32LE(eocd + 12), cenAt = buf.readUInt32LE(eocd + 16);
    check(n === files.length && buf.readUInt16LE(eocd + 8) === files.length && cenAt + cenSize === eocd, '文件数与中央目录位置正确');
    let p = cenAt, allOk = true, detail = '';
    for (let i = 0; i < n; i++) {
      const sig = buf.readUInt32LE(p), flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16);
      const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24), nameLen = buf.readUInt16LE(p + 28), localAt = buf.readUInt32LE(p + 42);
      const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
      const lsig = buf.readUInt32LE(localAt), lflags = buf.readUInt16LE(localAt + 6), lmethod = buf.readUInt16LE(localAt + 8), lcrc = buf.readUInt32LE(localAt + 14);
      const lsize = buf.readUInt32LE(localAt + 18), lnameLen = buf.readUInt16LE(localAt + 26), lextra = buf.readUInt16LE(localAt + 28);
      const lname = buf.subarray(localAt + 30, localAt + 30 + lnameLen).toString('utf8');
      const data = buf.subarray(localAt + 30 + lnameLen + lextra, localAt + 30 + lnameLen + lextra + usize);
      const want = files[i];
      const ok = sig === 0x02014b50 && lsig === 0x04034b50 && (flags & 0x0800) && (lflags & 0x0800) && method === 0 && lmethod === 0
        && csize === usize && lsize === usize && name === want.name && lname === want.name
        && crc === zlib.crc32(want.bytes) && lcrc === crc && Buffer.compare(data, Buffer.from(want.bytes)) === 0;
      if (!ok) { allOk = false; detail += ` ${want.name}`; }
      p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    }
    check(allOk, '每个文件：存储方式、UTF-8 标志（第 11 位）、文件名、CRC、内容，中央目录与本地文件头一致', detail);
    const t = buf.readUInt16LE(cenAt + 12), dt = buf.readUInt16LE(cenAt + 14);
    check((dt >> 9) + 1980 === 2026 && ((dt >> 5) & 15) === 11 && (dt & 31) === 15 && (t >> 11) === 14 && ((t >> 5) & 63) === 2, 'DOS 日期时间正确');

    // 系统自带的解压工具也认（Windows 的 tar 是 bsdtar，能读 ZIP；没有就跳过）
    const zipPath = join(outDir, 'sample.zip');
    writeFileSync(zipPath, buf);
    try {
      const tar = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe') : 'tar';
      const listing = execFileSync(tar, ['-tf', zipPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      check(listing.split(/\r?\n/).filter(Boolean).length === files.length, '系统的 tar 能列出包里的文件', `${files.length} 个`);
    } catch { console.log('  - 跳过：这台机器的 tar 读不了 ZIP'); }

    const back = await zip.readZip(blob, { verify: true });
    let rt = back.length === files.length;
    for (let i = 0; rt && i < back.length; i++) rt = back[i].name === files[i].name && Buffer.compare(Buffer.from(await back[i].blob.arrayBuffer()), Buffer.from(files[i].bytes)) === 0;
    check(rt, 'makeZip → readZip 往返：文件名与内容一致');

    const bad = Buffer.from(buf);
    bad[30 + Buffer.byteLength(files[0].name) + 5] ^= 0xff;
    check(await throwsWith(() => zip.readZip(new Blob([bad]), { verify: true }), /校验对不上/), 'readZip(verify)：内容被改过时报「校验对不上」');
    check((await zip.readZip(new Blob([bad]))).length === files.length, 'readZip 不带 verify 时不核对内容');
    check(await throwsWith(() => zip.readZip(new Blob([buf.subarray(0, buf.length - 40)])), /读不了/), 'readZip：截断的包报「读不了」');
    check(await throwsWith(() => zip.readZip(new Blob([te.encode('这不是压缩包，只是一段足够长的文字文字文字')])), /读不了/), 'readZip：不是 ZIP 的文件报「读不了」');
    check((await zip.readZip(await zip.makeZip([]))).length === 0, '空包能写能读');

    check(await throwsWith(() => zip.makeZip([{ name: 'a.png', blob: new Blob(['1']) }, { name: 'a.png', blob: new Blob(['2']) }]), /两个「a.png」/), 'makeZip：包内重名报错');
    check(await throwsWith(() => zip.makeZip([{ name: '../x', blob: new Blob(['1']) }]), /不能放进压缩包/), 'makeZip：带 .. 的路径报错');
    check(await throwsWith(() => zip.makeZip([{ name: '', blob: new Blob(['1']) }]), /不能放进压缩包/), 'makeZip：空文件名报错');
    const huge = { size: 4 * 1024 ** 3 + 5, slice() { throw new Error('不该读到这里'); } };
    check(await throwsWith(() => zip.makeZip([{ name: 'huge.bin', blob: huge }]), /超过 4 GB/), 'makeZip：单个文件超过 4 GB 报错，不出坏包');
    const part = { size: 3 * 1024 ** 3, slice: () => ({ arrayBuffer: async () => new ArrayBuffer(0) }) };
    check(await throwsWith(() => zip.makeZip([{ name: '1.bin', blob: part }, { name: '2.bin', blob: part }]), /总大小超过 4 GB/), 'makeZip：整包超过 4 GB 报错');
    check(await throwsWith(() => zip.makeZip(Array.from({ length: 65536 }, (_, i) => ({ name: `${i}`, blob: new Blob([]) }))), /最多放 65535/), 'makeZip：文件数超过 65535 报错');
  }

  // -------------------------------------------------------------------------
  section('用量 usage.ts');
  {
    const at = new Date(2026, 10, 15, 23, 59, 59).getTime();
    check(usage.dayKeyOf(at) === '2026-11-15' && usage.dayKeyOf(at + 1000) === '2026-11-16', 'dayKeyOf 按本地日期，跨零点换天');
    const e = (over) => ({ id: 'x', at, jobId: 'j', batchId: 'b', status: 'ok', tier: '1k', units: 1, model: 'm', provider: 'p', fallback: false, ms: 30000, errorCode: null, ...over });
    let day = usage.emptyDay('2026-11-15');
    const day0 = day;
    day = usage.addEntry(day, e({}));
    day = usage.addEntry(day, e({ tier: '4k', fallback: true, ms: 50000 }));
    day = usage.addEntry(day, e({ status: 'failed', units: 0, ms: 9000 }));
    day = usage.addEntry(day, e({ status: 'cancelled', units: 0 }));
    check(day.ok === 2 && day.failed === 1 && day.cancelled === 1 && day.units === 2 && eq(day.byTier, { '1k': 1, '2k': 0, '4k': 1 }) && day.fallback === 1 && day.msTotal === 80000, 'addEntry：成功计入档位、点数、备用、耗时；失败和取消只计次数');
    check(day0.ok === 0 && day0.byTier['1k'] === 0, 'addEntry 不改传入的对象');
    check(usage.addEntry({ day: 'x' }, e({})).ok === 1, 'addEntry：汇总缺字段（旧数据）也能加');

    const ledger = [e({ at }), e({ at: at + 2000, tier: '2k' }), e({ at: at + 3000, status: 'failed' }), e({ at: at - 86400000 * 3, status: 'cancelled' })];
    const days = usage.daysFromLedger(ledger);
    check(eq(days.map((d) => d.day), ['2026-11-12', '2026-11-15', '2026-11-16']) && days[2].ok === 1 && days[2].failed === 1 && days[2].byTier['2k'] === 1, 'daysFromLedger：按天汇总，旧的在前');
    const totals = usage.totalsOf([...days, usage.emptyDay('2026-11-20')]);
    check(totals.ok === 2 && totals.failed === 1 && totals.cancelled === 1 && totals.units === 2 && totals.days === 3 && eq(totals.byTier, { '1k': 1, '2k': 1, '4k': 0 }), 'totalsOf：累计数字对得上，没记录的天不算天数');
    const recent = usage.fillRecent(days, 7, new Date(2026, 10, 16, 10).getTime());
    check(recent.length === 7 && recent[0].day === '2026-11-10' && recent[6].day === '2026-11-16' && recent[2].cancelled === 1 && recent[3].ok === 0 && recent[5].ok === 1, 'fillRecent：最近 7 天，缺的天补零，旧的在前');
    check(usage.fillRecent([], 30, new Date(2026, 2, 31, 12).getTime())[0].day === '2026-03-02', 'fillRecent：跨月往前数 30 天');
    check(eq(usage.UNIT_COST, { '1k': 1, '2k': 1, '4k': 1 }) && (await usage.checkQuota(99)).ok === true, '计费口子：每张 1 点，额度恒通过');
  }

  // -------------------------------------------------------------------------
  section('文件命名与 CSV exporter.ts');
  {
    const a = assetOf({ title: '新品/主图:第1版?', seq: 42, createdAt: new Date(2026, 10, 15, 14, 2, 33).getTime() });
    const size = { width: 2048, height: 2048 };
    check(exporter.fileNameWith(a, '{项目}_{标题}_{日期}_{序号}', size, '春季上新') === '春季上新_新品_主图_第1版_20261115_0042', '默认规则；标题里的 / : ? 换成 _', exporter.fileNameWith(a, '{项目}_{标题}_{日期}_{序号}', size, '春季上新'));
    check(exporter.fileNameWith(a, '{项目}_{序号}', size, '') === '未归档_0042', '没归档时 {项目} 写「未归档」');
    check(exporter.fileNameWith(a, '{日期}_{时间}_{宽}x{高}_{档位}_{模板}', size, '') === '20261115_140233_2048x2048_2K_白底主图', '全部占位符', exporter.fileNameWith(a, '{日期}_{时间}_{宽}x{高}_{档位}_{模板}', size, ''));
    check(exporter.fileNameWith(a, '{档位}', { width: 3840, height: 2160 }, '') === '4K' && exporter.fileNameWith(a, '{档位}', { width: 1254, height: 1254 }, '') === '1K', '{档位} 按导出像素算');
    check(exporter.fileNameWith(assetOf({ params: { ...a.params, source: { ...a.params.source, templateTitle: null } } }), '{模板}', size, '') === '手写', '没用模板时 {模板} 写「手写」');
    check(exporter.fileNameWith(a, '', size, '').length > 0 && exporter.fileNameWith(a, '   ', size, '') === exporter.fileNameWith(a, '{标题}_{序号}', size, ''), '空规则退回「标题_序号」');
    check(exporter.fileNameWith(a, '{不认识}_{序号}', size, '') === '{不认识}_0042', '不认识的占位符原样保留');
    const used = new Map();
    const names = [1, 2, 3].map(() => exporter.fileNameWith(a, '{标题}', size, '', used));
    check(eq(names, ['新品_主图_第1版', '新品_主图_第1版-2', '新品_主图_第1版-3']), '同批重名依次加 -2、-3');
    const used2 = new Map();
    const n2 = [exporter.fileNameWith(assetOf({ title: 'Cup' }), '{标题}', size, '', used2), exporter.fileNameWith(assetOf({ title: 'cup' }), '{标题}', size, '', used2)];
    check(n2[0] === 'Cup' && n2[1] === 'cup-2', '重名不分大小写（Windows、macOS 的文件系统不分）');
    const used3 = new Map();
    const n3 = [exporter.fileNameWith(assetOf({ title: 'x-2' }), '{标题}', size, '', used3), exporter.fileNameWith(assetOf({ title: 'x' }), '{标题}', size, '', used3), exporter.fileNameWith(assetOf({ title: 'x' }), '{标题}', size, '', used3)];
    check(new Set(n3).size === 3, '加序号后撞上别人的原名时继续往后数', n3.join(' / '));
    check(exporter.safeName('a\\b/c:d*e?f"g<h>i|j') === 'a_b_c_d_e_f_g_h_i_j', 'safeName：九种非法字符');
    check(exporter.safeName('  ..名字.. ') === '名字' && exporter.safeName('') === '未命名' && exporter.safeName('///') === '未命名', 'safeName：去首尾的点和空格，空的给「未命名」');
    check(exporter.safeName('CON') === '_CON' && exporter.safeName('com1') === '_com1', 'safeName：Windows 保留名前面加 _');
    check(exporter.safeName('a\tb\nc') === 'a b c', 'safeName：换行和制表符变空格');
    check(exporter.safeName('长'.repeat(300)).length === 120, 'safeName：最长 120 字');
    check(exporter.PATTERN_TOKENS.length === 9 && exporter.PATTERN_TOKENS.every((t) => /^\{.+\}$/.test(t.token) && t.desc), '九个占位符都有说明');

    check(exporter.csvCell('a,b') === '"a,b"' && exporter.csvCell('他说"好"') === '"他说""好"""' && exporter.csvCell('两\n行') === '"两\n行"', 'csvCell：逗号、引号、换行');
    check(exporter.csvCell('=1+1') === "'=1+1" && exporter.csvCell('-5') === "'-5" && exporter.csvCell('@a') === "'@a" && exporter.csvCell('+86') === "'+86", 'csvCell：= + - @ 开头的加单引号，Excel 不当公式');
    const csv = exporter.toCsv([['文件名', '提示词'], ['a.png', '一杯,咖啡']]);
    check(csv.charCodeAt(0) === 0xfeff && csv.slice(1) === '文件名,提示词\r\na.png,"一杯,咖啡"\r\n', 'toCsv：UTF-8 BOM 开头，CRLF 换行');
    const mcsv = exporter.manifestCsv([{ name: 'a.png', asset: a, width: 2048, height: 2048, upscaled: true }]);
    check(mcsv.split('\r\n').length === 3 && /a\.png,.*2048×2048,是,m,2026-11-15 14:02:33/.test(mcsv), 'manifestCsv：表头 + 每张一行，含尺寸、是否放大、模型、时间');
    const lcsv = exporter.ledgerCsv([{ id: 'l1', at: a.createdAt, jobId: 'j1', batchId: 'b1', status: 'failed', tier: '4k', units: 0, model: 'm', provider: 'p', fallback: true, ms: 12345, errorCode: 'upstream_timeout' }]);
    check(/2026-11-15 14:02:33,失败,4K,0,m,p,是,12\.3,upstream_timeout,j1,b1,文生图/.test(lcsv), 'ledgerCsv：每次尝试一行，含时间、状态、档位、模型、耗时、来源', lcsv.split('\r\n')[1]);
    const acsv = exporter.ledgerCsv([{ id: 'l2', at: a.createdAt, jobId: 'aigen-1', batchId: 'aigen', source: 'aigen', status: 'ok', tier: '1k', units: 1, model: 'm', provider: 'p', fallback: false, ms: 17300, errorCode: null }]);
    check(/,成功,1K,1,m,p,否,17\.3,,aigen-1,aigen,AI 生图/.test(acsv) && acsv.split('\r\n')[0].endsWith('来源'), 'ledgerCsv：修图里「AI 生图」的流水在「来源」一列标明', acsv.split('\r\n')[1]);
  }

  // -------------------------------------------------------------------------
  section('资产筛选与分组 assets.ts');
  {
    const now = Date.now();
    const list = [
      assetOf({ id: 'f1', createdAt: now - 1000, favorite: 1, projectId: 'p1', tags: ['主图', '春季'], downloadedAt: now }),
      assetOf({ id: 'f2', createdAt: now - 2000, projectId: 'p1', tags: ['主图'], title: '咖啡海报', note: '客户：老王' }),
      assetOf({ id: 'f3', createdAt: now - 3000, params: { ...assetOf().params, presetId: 'xhs-34', prompt: 'Latte Art 特写', source: { ...assetOf().params.source, templateId: 'food-02' } } }),
      assetOf({ id: 'f4', createdAt: now - 4000, trashedAt: now - 500, tags: ['主图'], favorite: 1 }),
      assetOf({ id: 'f5', createdAt: now - 86400000 * 40, projectId: 'p2' }),
    ];
    const F = (over) => assets.filterAssets(list, { ...assets.EMPTY_FILTER, ...over }).map((a) => a.id);
    check(eq(F({}), ['f1', 'f2', 'f3', 'f5']), '全部：自动排除回收站，保持顺序');
    check(eq(F({ scope: 'trash' }), ['f4']), '回收站');
    check(eq(F({ scope: 'fav' }), ['f1']), '收藏（回收站里的收藏不算）');
    check(eq(F({ scope: 'none' }), ['f3']), '未归档');
    check(eq(F({ scope: 'p1' }), ['f1', 'f2']), '按项目');
    check(eq(F({ tags: ['主图'] }), ['f1', 'f2']) && eq(F({ tags: ['主图', '春季'] }), ['f1']), '按标签（多个标签都要有）');
    check(eq(F({ presetId: 'xhs-34' }), ['f3']), '按画幅');
    check(eq(F({ templateId: 'food-02' }), ['f3']), '按模板');
    check(eq(F({ from: now - 3500 }), ['f1', 'f2', 'f3']) && eq(F({ to: now - 3500 }), ['f5']) && eq(F({ from: now - 2500, to: now - 1500 }), ['f2']), '按日期范围');
    check(eq(F({ downloaded: 'yes' }), ['f1']) && eq(F({ downloaded: 'no' }), ['f2', 'f3', 'f5']), '按是否已下载');
    check(eq(F({ query: '咖啡' }), ['f2']) && eq(F({ query: '老王' }), ['f2']) && eq(F({ query: '春季' }), ['f1']) && eq(F({ query: 'latte art' }), ['f3']), '搜索：标题、备注、标签、提示词，不分大小写');
    check(eq(F({ query: '马克杯 白底' }), ['f1', 'f2', 'f5']) && eq(F({ query: '马克杯 不存在的词' }), []), '搜索：多个词全部命中才算');
    check(eq(F({ scope: 'p1', tags: ['主图'], downloaded: 'no', query: '海报' }), ['f2']), '条件可叠加');
    check(eq(F({ scope: 'trash', tags: ['主图'] }), ['f4']), '回收站里也能叠加条件');

    const groups = assets.groupByDay(list.filter((a) => a.id !== 'f4'));
    check(groups[0].label === '今天' && groups[0].items.length >= 1 && groups[groups.length - 1].items[0].id === 'f5' && /月\d+日$/.test(groups[groups.length - 1].label), 'groupByDay：今天在前，旧的写「M月D日」');
    check(assets.groupByDay([assetOf({ createdAt: new Date(new Date().getFullYear() - 1, 0, 5, 12).getTime() })])[0].label === `${new Date().getFullYear() - 1}年1月5日`, 'groupByDay：跨年的带年份');
    const y = new Date(); y.setDate(y.getDate() - 1); y.setHours(12);
    check(assets.groupByDay([assetOf({ createdAt: y.getTime() })])[0].label === '昨天', 'groupByDay：昨天');
    check(eq(assets.tagCounts(list), [{ tag: '主图', count: 2 }, { tag: '春季', count: 1 }]), 'tagCounts：按数量倒序，回收站里的不算');
    const cand = assets.slimCandidatesOf([...list, assetOf({ id: 'old-fav', createdAt: now - 86400000 * 40, favorite: 1 }), assetOf({ id: 'old-slim', createdAt: now - 86400000 * 40, hasImage: false }), assetOf({ id: 'old-trash', createdAt: now - 86400000 * 40, trashedAt: now })], 30, now);
    check(eq(cand, ['f5']), 'slimCandidatesOf：30 天前、未收藏、未进回收站、还有底片');
  }

  // -------------------------------------------------------------------------
  section('图片尺寸与元数据 imaging.ts');
  {
    const a = assetOf({ width: 1254, height: 1254 });
    check(eq(imaging.sizeAtTier(a, '1k'), { width: 1254, height: 1254, upscaled: false }), 'sizeAtTier 1K：底片本身，不放大');
    check(eq(imaging.sizeAtTier(a, '2k'), { width: 2048, height: 2048, upscaled: true }) && eq(imaging.sizeAtTier(a, '4k'), { width: 3840, height: 3840, upscaled: true }), 'sizeAtTier 2K / 4K：长边 2048 / 3840，标放大');
    const tall = assetOf({ width: 1086, height: 1448, params: { ...a.params, ratio: { w: 3, h: 4 }, tier: '4k' } });
    check(eq(imaging.sizeAtTier(tall, '2k'), { width: 1536, height: 2048, upscaled: true }), 'sizeAtTier：竖图按比例');
    check(eq(imaging.sizeAtTier(assetOf({ width: 2400, height: 2400 }), '2k'), { width: 2400, height: 2400, upscaled: false }), 'sizeAtTier：底片已经不小于这一档时用底片，不缩小');
    check(eq(imaging.sizeForExport(tall, { kind: 'asset' }), { width: 2880, height: 3840, upscaled: true }), 'sizeForExport asset：用这张图生成时选的档位');
    check(eq(imaging.sizeForExport(a, { kind: 'px', width: 800, height: 800 }), { width: 800, height: 800, upscaled: false }) && imaging.sizeForExport(a, { kind: 'px', width: 2480, height: 3508 }).upscaled, 'sizeForExport px：平台像素，比底片大才标放大');
    check(imaging.tierLabelOf(3840, 2160) === '4K' && imaging.tierLabelOf(1536, 2048) === '2K' && imaging.tierLabelOf(1254, 1254) === '1K', 'tierLabelOf');

    // 真的 PNG：1×1，用 zlib 压一行像素
    const chunk = (type, data) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
      const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
      const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body));
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 255, 0, 0]))), chunk('IEND', Buffer.alloc(0))]);
    const fields = { AIGC: '{"Label":"1"}', 'xinghui:params': JSON.stringify({ prompt: '一只陶瓷马克杯，白底 ☕', negative: '文字' }) };
    const out = Buffer.from(await (await imaging.embedText(new Blob([png], { type: 'image/png' }), 'png', fields)).arrayBuffer());
    // 独立解析：逐块核对 CRC，找 iTXt
    let at = 8, crcOk = true; const types = []; const texts = {};
    while (at < out.length) {
      const len = out.readUInt32BE(at); const type = out.subarray(at + 4, at + 8).toString('latin1');
      const body = out.subarray(at + 4, at + 8 + len);
      if (out.readUInt32BE(at + 8 + len) !== zlib.crc32(body)) crcOk = false;
      types.push(type);
      if (type === 'iTXt') { const d = out.subarray(at + 8, at + 8 + len); const k = d.indexOf(0); texts[d.subarray(0, k).toString('latin1')] = d.subarray(k + 5).toString('utf8'); }
      at += 12 + len;
    }
    check(crcOk && eq(types, ['IHDR', 'iTXt', 'iTXt', 'IDAT', 'IEND']), 'PNG：iTXt 块插在 IHDR 之后，每块 CRC 正确', types.join(' '));
    check(eq(texts, fields), 'PNG：独立解析读回的文字与写入的一致（含中文和表情）');
    check(out.includes(Buffer.from('一只陶瓷马克杯', 'utf8')), 'PNG：用文本工具能在文件里搜到提示词');
    check(Buffer.compare(out.subarray(out.length - 12 - 12 - 12), png.subarray(png.length - 36)) === 0, 'PNG：原有的图像数据原样保留');
    check(eq(await imaging.readEmbeddedText(new Blob([out])), fields), 'PNG：readEmbeddedText 读回');
    check((await imaging.embedText(new Blob([png]), 'png', {})).size === png.length, '没有字段时原样返回');
    check(await throwsWith(() => imaging.embedText(new Blob([Buffer.from('not a png, definitely not a png file here')]), 'png', fields), /不是 PNG/), 'PNG：不是 PNG 的文件报错');
    check(await throwsWith(() => imaging.embedText(new Blob([png]), 'png', { '中文键': 'x' }), /字段名/), '字段名不是英文时报错');

    // JPEG：SOI + APP0 + 一段假数据 + EOI
    const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
    const rest = Buffer.from([0xff, 0xdb, 0x00, 0x04, 1, 2, 0xff, 0xd9]);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, rest]);
    const longText = '提示词'.repeat(30000);                    // 27 万字节，超过一个 COM 段
    const jf = { AIGC: '{"Label":"1"}', 'xinghui:params': longText };
    const jout = Buffer.from(await (await imaging.embedText(new Blob([jpg], { type: 'image/jpeg' }), 'jpeg', jf)).arrayBuffer());
    check(jout[0] === 0xff && jout[1] === 0xd8 && Buffer.compare(jout.subarray(2, 20), app0) === 0 && jout[20] === 0xff && jout[21] === 0xfe, 'JPEG：COM 段插在 APP0 之后');
    let q = 2, segOk = true, coms = 0;
    while (q < jout.length && jout[q] === 0xff && jout[q + 1] !== 0xd9) { const l = jout.readUInt16BE(q + 2); if (l < 2 || l > 65535) segOk = false; if (jout[q + 1] === 0xfe) coms++; q += 2 + l; }
    check(segOk && coms === 6 && jout[q] === 0xff && jout[q + 1] === 0xd9 && Buffer.compare(jout.subarray(jout.length - rest.length), rest) === 0, 'JPEG：超长文字拆成多段，段长合法，后面的数据原样保留', `${coms} 段`);
    check(eq(await imaging.readEmbeddedText(new Blob([jout])), jf), 'JPEG：readEmbeddedText 读回（多段接起来，中文不断字）');
    check(await throwsWith(() => imaging.embedText(new Blob([png]), 'jpeg', jf), /不是 JPEG/), 'JPEG：不是 JPEG 的文件报错');

    const mf = imaging.metaFields(a, true), mf0 = imaging.metaFields(a, false);
    check(JSON.parse(mf.AIGC).Label === '1' && JSON.parse(mf0.AIGC).ProduceID === a.id, 'metaFields：AI 生成标识始终有');
    check(JSON.parse(mf['xinghui:params']).prompt === a.params.prompt && !('xinghui:params' in mf0), 'metaFields：带提示词开关关掉时不写参数');
  }

  // -------------------------------------------------------------------------
  section('localStorage 读写 prefs.ts');
  {
    check(eq(state.t2i.get().prefs, prefs.DEFAULT_PREFS), '设置的 JSON 坏了：整体用默认值');
    const lib = state.t2i.get().lib;
    check(eq(lib.fav, ['a', 'b']) && eq(lib.recent, []) && lib.varHistory.product.length === 5 && eq(lib.myModifiers, [{ label: '柔光', text: '柔光' }]), '库偏好逐字段校验：去重、去掉类型不对的、历史最多 5 条');
    check(eq(prefs.DEFAULT_PREFS.exportOptions, { format: 'png', quality: 0.92, size: { kind: 'asset' }, embedMeta: true, aiBadge: false, manifest: true, pattern: '{项目}_{标题}_{日期}_{序号}' }) && prefs.DEFAULT_PREFS.concurrency === 4 && prefs.DEFAULT_PREFS.avgMs === 35000 && prefs.DEFAULT_PREFS.grid === 'm', '默认设置与方案 3.3 一致');
    check(prefs.EMPTY_DRAFT.presetId === '1:1' && prefs.EMPTY_DRAFT.tier === '1k' && prefs.EMPTY_DRAFT.count === 1, '默认草稿与方案一致');
    const p = prefs.sanePrefs({ concurrency: 99, grid: 'xl', avgMs: -5, exportOptions: { format: 'webp', quality: 5, size: { kind: 'px', width: 800, height: 800 }, pattern: '  ' }, notify: 'yes' });
    check(p.concurrency === 4 && p.grid === 'm' && p.avgMs === 3000 && p.exportOptions.format === 'png' && p.exportOptions.quality === 1 && eq(p.exportOptions.size, { kind: 'px', width: 800, height: 800 }) && p.exportOptions.pattern === prefs.DEFAULT_PREFS.exportOptions.pattern && p.notify === false, 'sanePrefs：越界的夹回范围，不认识的换默认');
    const d = prefs.saneDraft({ body: 123, count: 50, tier: '8k', modifiers: [{ text: 'a' }, { text: 'a' }, 5], vars: { a: 1, b: 'x' }, batch: { key: 'k', values: ['1', 2] }, reference: { blob: 'x' } });
    check(d.body === '' && d.count === 8 && d.tier === '1k' && d.modifiers.length === 1 && eq(d.vars, { b: 'x' }) && eq(d.batch, { key: 'k', values: ['1'] }) && d.reference === null, 'saneDraft：乱七八糟的输入整理成合法草稿');
    check(eq(prefs.saneDraft(null), prefs.EMPTY_DRAFT) && eq(prefs.saneDraft('x'), prefs.EMPTY_DRAFT), 'saneDraft：不是对象时给空草稿');

    store.delete('xh.t2i.seq');
    const s1 = prefs.nextSeq(), s2 = prefs.nextSeq();
    check(s2 === s1 + 1 && store.get('xh.t2i.seq') === String(s2), 'nextSeq 递增并落盘');
    prefs.ensureSeqAtLeast(500);
    check(prefs.nextSeq() === 501, 'ensureSeqAtLeast 之后从更大的号接着来');
    prefs.ensureSeqAtLeast(3);
    check(prefs.nextSeq() === 502, 'ensureSeqAtLeast 不会把号调小');
    store.delete('xh.t2i.seq');
    check(prefs.nextSeq() === 503, 'localStorage 里的号丢了，本次会话里也不重号');

    prefs.writeDraft(draftOf({ body: '草稿一', reference: { blob: new Blob(['x']), name: 'r', width: 1, height: 1 } }));
    prefs.writeDraft(draftOf({ body: '草稿二', reference: { blob: new Blob(['x']), name: 'r', width: 1, height: 1 } }));
    check(!(store.get('xh.t2i.draft') || '').includes('草稿二'), 'writeDraft 有防抖：刚写完还没落盘');
    await new Promise((r) => setTimeout(r, 480));
    const saved = JSON.parse(store.get('xh.t2i.draft'));
    check(saved.body === '草稿二' && !('reference' in saved), '400ms 后落盘最后一次的内容，参考图不存');
    prefs.writeDraft(draftOf({ body: '草稿三' }));
    prefs.flushDraft();
    check(JSON.parse(store.get('xh.t2i.draft')).body === '草稿三' && prefs.readDraft().body === '草稿三', 'flushDraft 立刻落盘；readDraft 读回');
    const broken = { getItem() { throw new Error('禁用'); }, setItem() { throw new Error('满了'); } };
    Object.defineProperty(globalThis, 'localStorage', { value: broken, configurable: true, writable: true });
    let threw = false;
    try { prefs.writePrefs(prefs.DEFAULT_PREFS); prefs.readPrefs(); prefs.nextSeq(); prefs.writeDraft(draftOf()); prefs.flushDraft(); } catch { threw = true; }
    check(!threw && eq(prefs.readLib(), prefs.DEFAULT_LIB), 'localStorage 读写都抛错时不影响使用，读出默认值');
    Object.defineProperty(globalThis, 'localStorage', { value: fakeStorage, configurable: true, writable: true });
    check(prefs.readLastBackup() === 0 && (prefs.writeLastBackup(123), prefs.readLastBackup()) === 123, '上次备份时间读写');
  }

  // -------------------------------------------------------------------------
  section('备份的分卷与校验 backup.ts');
  {
    const MB = 1024 * 1024;
    const plan = backup.planVolumes([{ id: 'a', bytes: 300 * MB }, { id: 'b', bytes: 300 * MB }, { id: 'c', bytes: 300 * MB }, { id: 'd', bytes: 900 * MB }, { id: 'e', bytes: 1 }], 800 * MB);
    check(eq(plan, [['a', 'b'], ['c'], ['d'], ['e']]), 'planVolumes：每卷不超过 800 MB，单张就超的自己占一卷');
    check(eq(backup.planVolumes([], 800 * MB), [[]]), 'planVolumes：没有资产也出一卷（只带数据）');
    const good = assetOf({ id: 'ok_1-x' });
    check(eq(backup.saneAsset(JSON.parse(JSON.stringify(good))), good), 'saneAsset：合法的元数据原样通过');
    check(backup.saneAsset({ ...good, id: '../../etc' }) === null && backup.saneAsset({ ...good, params: null }) === null && backup.saneAsset({ ...good, width: 0 }) === null && backup.saneAsset(null) === null, 'saneAsset：id 不合法、缺参数、尺寸为 0 的丢掉');
    const fixed = backup.saneAsset({ id: 'x1', createdAt: 5, width: 10, height: 10, params: { prompt: 'p', ratio: { w: 1, h: 1 }, tier: '9k' }, favorite: 'yes', tags: ['a', 'a', 3, ' '], hasImage: undefined });
    check(fixed && fixed.params.tier === '1k' && fixed.favorite === 0 && eq(fixed.tags, ['a']) && fixed.hasImage === true && fixed.params.source.body === 'p' && fixed.projectId === '' && fixed.trashedAt === 0, 'saneAsset：缺的字段补默认值');
  }

  // -------------------------------------------------------------------------
  section('草稿与库偏好动作 state.ts');
  {
    const g = () => state.t2i.get();
    state.setBody('一只{product}放在{scene}');
    check(eq(g().draft.varDefs.map((d) => d.key), ['product', 'scene']), 'setBody：手写的 {变量} 自动出现定义');
    state.setVar('product', '马克杯');
    state.setVar('scene', '窗台');
    state.setVar('scene', '');
    check(eq(g().draft.vars, { product: '马克杯' }), 'setVar：填值；清空时删掉这个 key');
    state.setBatch({ key: 'scene', values: ['a', 'b'] });
    state.setBody('一只{product}');
    check(g().draft.batch === null && eq(g().draft.varDefs.map((d) => d.key), ['product']), 'setBody：变量删掉后定义同步去掉，批量变量跟着关');
    const m = { label: '柔光', text: '柔和的窗光' };
    state.toggleModifier(m); state.toggleModifier({ label: '俯拍', text: '俯拍' }); state.toggleModifier({ ...m });
    check(eq(g().draft.modifiers.map((x) => x.text), ['俯拍']), 'toggleModifier：按 text 开关');
    state.removeModifier('俯拍');
    check(g().draft.modifiers.length === 0, 'removeModifier');
    state.setCount(99); const c1 = g().draft.count; state.setCount(0); const c2 = g().draft.count; state.setCount(4);
    check(c1 === 8 && c2 === 1 && g().draft.count === 4, 'setCount 夹在 1–8');
    state.setPreset('不存在'); const p1 = g().draft.presetId; state.setPreset('xhs-34');
    check(p1 === '1:1' && g().draft.presetId === 'xhs-34', 'setPreset：不认识的 id 退回 1:1');
    state.setTier('4k'); state.setNegative('文字'); state.setProvider('seedream'); state.toggleModifier(m);

    const tpl = { id: 'ecom-01', title: '白底主图', use: '主图', prompt: '{product}，纯白背景', negative: '水印', ratio: '1:1', tags: ['主图'], vars: [{ key: 'product', label: '产品', default: '保温杯', options: ['保温杯', '马克杯'] }] };
    // 编辑器里是手写内容：要先确认
    const pending = state.applyTemplate(tpl);
    await new Promise((r) => setTimeout(r, 0));
    check(g().confirm !== null && /白底主图/.test(g().confirm.body), 'applyTemplate：编辑器有手写内容时先弹确认');
    state.answerConfirm(false);
    check((await pending) === false && g().draft.body === '一只{product}' && g().confirm === null, '用户取消：返回 false，手写内容还在');
    const pending2 = state.applyTemplate(tpl);
    await new Promise((r) => setTimeout(r, 0));
    state.answerConfirm(true);
    const d = (await pending2) && g().draft;
    check(d && d.body === tpl.prompt && d.templateId === 'ecom-01' && d.templateTitle === '白底主图' && eq(d.vars, {}) && d.negative === '水印' && d.presetId === '1:1' && d.varDefs[0].label === '产品', 'applyTemplate：覆盖正文、变量定义、变量值、反向词、画幅');
    check(d.tier === '4k' && d.count === 4 && d.modifiers.length === 1 && d.provider === 'seedream', 'applyTemplate：修饰词、档位、张数不动');
    check(g().lib.recent[0] === 'ecom-01', 'applyTemplate：记入最近使用');
    const again = await state.applyTemplate({ ...tpl, id: 'ecom-02', title: '场景主图', prompt: '{product}在{scene}', vars: undefined });
    check(again === true && g().confirm === null && g().draft.templateId === 'ecom-02' && eq(g().lib.recent.slice(0, 2), ['ecom-02', 'ecom-01']), '正文没被手改过时换模板不弹确认；最近使用新的在前');
    for (let i = 0; i < 25; i++) await state.applyTemplate({ ...tpl, id: `t-${i}` });
    check(g().lib.recent.length === 20 && g().lib.recent[0] === 't-24', '最近使用最多 20 个');

    state.setVar('product', '花瓶');
    const recipe = state.exportRecipe();
    check(!recipe.includes('reference') && JSON.parse(recipe).draft.vars.product === '花瓶', 'exportRecipe：JSON 里有全部参数，不含参考图');
    const before = g().draft;
    state.clearDraft();
    check(g().draft.body === '' && g().draft.templateId === null && g().draft.modifiers.length === 0 && g().draft.tier === '4k' && g().draft.count === 4 && g().toast && g().toast.action === '撤销', 'clearDraft：清空编辑器，画幅档位张数不动，提示条带「撤销」');
    state.runToastAction();
    check(eq(g().draft, before) && g().toast === null, '点撤销：内容回来');
    state.clearDraft(); state.dismissToast();
    check(state.importRecipe(recipe) === true && eq({ ...g().draft, reference: null }, { ...before, reference: null }), 'importRecipe：粘贴配方后全部参数还原');
    check(state.importRecipe('不是 JSON') === false && state.importRecipe('{"kind":"别的"}') === false && state.importRecipe('{"kind":"xinghui-txt2img-recipe","draft":{}}') === false, 'importRecipe：格式不对返回 false，草稿不动');

    state.toggleFavTemplate('ecom-01'); state.toggleFavTemplate('food-03'); state.toggleFavTemplate('ecom-01');
    check(g().lib.fav[0] === 'food-03' && !g().lib.fav.includes('ecom-01'), 'toggleFavTemplate');
    state.addMyModifier({ label: '', text: ' 我的柔光 ' }); state.addMyModifier({ label: 'x', text: '我的柔光' }); state.addMyModifier({ label: 'x', text: '  ' });
    check(g().lib.myModifiers.filter((x) => x.text === '我的柔光').length === 1, 'addMyModifier：去空格、不重复、空的不存');
    state.removeMyModifier('我的柔光');
    check(!g().lib.myModifiers.some((x) => x.text === '我的柔光'), 'removeMyModifier');
    for (let i = 1; i <= 7; i++) state.rememberVars({ brand: `品牌${i}`, empty: '  ' });
    state.rememberVars({ brand: '品牌5' });
    check(eq(g().lib.varHistory.brand, ['品牌5', '品牌7', '品牌6', '品牌4', '品牌3']) && !('empty' in g().lib.varHistory), 'rememberVars：每个变量名留最近 5 个，新的在前，重复的提到最前');
    check(JSON.parse(store.get('xh.t2i.lib')).varHistory.brand.length === 5, '库偏好变化即写 localStorage');

    state.setPrefs({ concurrency: 9, grid: 'l' });
    check(g().prefs.concurrency === 4 && g().prefs.grid === 'l' && JSON.parse(store.get('xh.t2i.prefs')).concurrency === 4, 'setPrefs：夹回范围并落盘');
    state.setUi({ libraryOpen: true });
    check(g().ui.libraryOpen === true && JSON.parse(store.get('xh.t2i.ui')).libraryOpen === true, 'setUi 落盘');
    state.setTab('assets'); state.openDialog({ type: 'storage' });
    check(g().tab === 'assets' && g().dialog.type === 'storage', 'setTab、openDialog');
    state.closeDialog(); state.setTab('create');
    state.toast('第一条'); const id1 = g().toast.id; state.toast('第二条', '去看看', () => {});
    check(g().toast.id > id1 && g().toast.action === '去看看', 'toast：新的顶掉旧的，id 递增');
    state.dismissToast();
    const c1p = state.askConfirm({ title: '一', body: '', ok: '好' });
    const c2p = state.askConfirm({ title: '二', body: '', ok: '好' });
    state.answerConfirm(true);
    check((await c1p) === false && (await c2p) === true, 'askConfirm：上一个没答就又问时，上一个按取消算');

    check(eq(queue.countJobs([{ status: 'running' }, { status: 'saving' }, { status: 'queued' }, { status: 'failed' }, { status: 'done' }, { status: 'done' }, { status: 'cancelled' }]), { running: 2, queued: 1, failed: 1, done: 2 }), 'countJobs：进行含正在入库的');
    check(queue.estimateMs() === g().prefs.avgMs, 'estimateMs 取 prefs.avgMs');
    const a = db.newId(), b = db.newId();
    check(/^[0-9a-z]{15}$/.test(a) && a < b, 'newId：15 位 36 进制，后要的字典序更大');
    const dq = new Error('x'); dq.name = 'QuotaExceededError';
    check(db.isQuotaError(dq) && !db.isQuotaError(new Error('x')) && /空间不够/.test(db.dbErrorText(dq)), 'isQuotaError、dbErrorText');
  }

  rmSync(outDir, { recursive: true, force: true });
  console.log(`\n共 ${total} 项，${failures ? `${failures} 项没过` : '全部通过'}`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
