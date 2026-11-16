// 文生图底座在真实浏览器里的测试（node tests/txt2img/run-db.cjs）。需要 playwright 的 Chromium。
// 做法：esbuild 把底座模块打成一个 IIFE（全局变量 T2I），本脚本起一个本机 http 服务（空白页 + 假的 /api/generate），
//       Playwright 打开后在真实的 IndexedDB 上断言。
// 覆盖：
//   一、db.ts 的增删改查、索引、事务、参考图清理、瘦身、流水与日汇总、批量导入
//   二、写 50 张后刷新，boot() 读回；回收站过期清理
//   三、assets.ts 的动作：收藏、标签、项目、回收站与撤销、彻底删除、瘦身、筛选
//   四、备份导出 → 删库 → 导入；别的连接要删库时让路（versionchange）
//   五、空间不足（用 CDP 把配额压小）：事务整体回滚、成片留在任务上
//   六、IndexedDB 打不开：退到内存，照常出图
//   七、多标签页：别的标签页升级了库
//   八、队列：并发上限、取消、超时自动重试、失败、暂停、参考图、离开提醒、完成提醒
const http = require('node:http');
const zlib = require('node:zlib');
const { mkdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { buildSync } = require('esbuild');
const { chromium } = require('playwright');

const root = join(__dirname, '../..');
const src = join(root, 'apps/web/src/txt2img');
const outDir = join(root, 'tmp/t2i-db');
const LAUNCH = { args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'] };

let failures = 0, total = 0;
function check(ok, what, detail = '') {
  total++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}
const section = (name) => console.log(`\n【${name}】`);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------------------
// 打包
// ---------------------------------------------------------------------------
mkdirSync(outDir, { recursive: true });
const bundle = buildSync({
  stdin: {
    contents: ['presets', 'compose', 'prefs', 'zip', 'usage', 'exporter', 'assets', 'imaging', 'backup', 'state', 'db', 'queue', 'urls']
      .map((m) => `export * as ${m} from './${m}';`).join('\n'),
    resolveDir: src, loader: 'ts',
  },
  bundle: true, format: 'iife', globalName: 'T2I', platform: 'browser', target: 'es2022', write: false,
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning',
}).outputFiles[0].text;

// ---------------------------------------------------------------------------
// 假服务端：空白页、打包好的脚本、/api/health、/api/generate
// ---------------------------------------------------------------------------
function pngOf(w, h, noise) {
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    for (let x = 0; x < w; x++) {
      const p = row + 1 + x * 3;
      if (noise) { raw[p] = (Math.random() * 256) | 0; raw[p + 1] = (Math.random() * 256) | 0; raw[p + 2] = (Math.random() * 256) | 0; }
      else { raw[p] = (x * 255 / w) | 0; raw[p + 1] = (y * 255 / h) | 0; raw[p + 2] = 160; }
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: noise ? 0 : 6 })), chunk('IEND', Buffer.alloc(0))]);
}
const IMG = `data:image/png;base64,${pngOf(1024, 1024, false).toString('base64')}`;
const IMG_BIG = `data:image/png;base64,${pngOf(1024, 1024, true).toString('base64')}`;   // 约 3 MB，压不动

const up = { inflight: 0, max: 0, calls: [], aborted: 0, seen: new Map() };
function resetUpstream() { up.inflight = 0; up.max = 0; up.calls = []; up.aborted = 0; up.seen = new Map(); }

const server = http.createServer((req, res) => {
  const send = (status, body, type = 'application/json; charset=utf-8') => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) return send(200, '<!doctype html><meta charset="utf-8"><title>星绘测试页</title><script src="/t2i.js"></script>', 'text/html; charset=utf-8');
  if (req.url === '/t2i.js') return send(200, bundle, 'text/javascript; charset=utf-8');
  if (req.url === '/api/health') {
    return send(200, JSON.stringify({ ok: true, version: 'test', keyConfigured: true, models: { vision: 'v', image: 'fake-image' },
      image: { configured: true, active: 'fake', fallback: true, providers: [{ id: 'fake', label: '假模型', model: 'fake-image', enabled: true }], tiers: ['1k', '2k', '4k'] }, admin: { open: true, tokenRequired: false } }));
  }
  if (req.method === 'POST' && req.url === '/api/generate') {
    let text = '';
    req.on('data', (c) => { text += c; });
    req.on('end', () => {
      const body = JSON.parse(text);
      const prompt = String(body.prompt);
      const nth = (up.seen.get(prompt) ?? 0) + 1;
      up.seen.set(prompt, nth);
      up.calls.push({ prompt, tier: body.tier, ratio: body.ratio, negative: body.negative ?? null, hasRef: typeof body.reference === 'string', nth });
      up.inflight++; up.max = Math.max(up.max, up.inflight);
      let finished = false;
      const done = (fn) => { if (finished) return; finished = true; up.inflight--; fn(); };
      res.on('close', () => { if (!finished) { finished = true; up.inflight--; up.aborted++; clearTimeout(timer); } });
      const delay = /SLOW/.test(prompt) ? 2500 : 350;
      const timer = setTimeout(() => {
        if (/FAIL/.test(prompt)) return done(() => send(502, JSON.stringify({ error: { code: 'upstream_error', message: '上游没有返回图片', detail: 'HTTP 500' } })));
        if (/TIMEOUT1/.test(prompt) && nth === 1) return done(() => send(504, JSON.stringify({ error: { code: 'upstream_timeout', message: '上游超时' } })));
        done(() => send(200, JSON.stringify({ image: /BIG/.test(prompt) ? IMG_BIG : IMG, width: 1024, height: 1024, model: 'fake-image', provider: 'fake', fallback: /FALLBACK/.test(prompt), ms: delay })));
      }, delay);
    });
    return undefined;
  }
  return send(404, '{}');
});

// ---------------------------------------------------------------------------
// 页面里的小工具
// ---------------------------------------------------------------------------
const HELPERS = `(() => {
  // 下载不真的落盘：记下压缩包，点击链接什么也不做
  window.__zips = []; window.__downloads = []; window.__csvs = [];
  const make = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (b) => {
    if (b instanceof Blob && b.type === 'application/zip') window.__zips.push(b);
    if (b instanceof Blob && b.type.startsWith('text/csv')) window.__csvs.push(b);
    return make(b);
  };
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { if (this.download) { window.__downloads.push(this.download); return; } return click.call(this); };
  window.H = {
    async img(w, h, color) {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d'); g.fillStyle = color || '#3a7'; g.fillRect(0, 0, w, h); g.fillStyle = '#fff'; g.fillRect(w / 4, h / 4, w / 2, h / 2);
      return new Promise((r) => c.toBlob(r, 'image/png'));
    },
    noise(bytes) {
      const a = new Uint8Array(bytes);
      for (let i = 0; i < bytes; i += 65536) crypto.getRandomValues(a.subarray(i, Math.min(bytes, i + 65536)));
      return new Blob([a], { type: 'image/png' });
    },
    n: 0,
    meta(over) {
      const i = ++this.n;
      return Object.assign({
        id: T2I.db.newId(), seq: i, createdAt: Date.now() - (1000 - i) * 1000, batchId: 'batch-1',
        params: { prompt: '第 ' + i + ' 张：一只陶瓷马克杯，白底', negative: '文字', presetId: '1:1', ratio: { w: 1, h: 1 }, tier: '1k', provider: null, refId: null,
          source: { templateId: 'ecom-01', templateTitle: '白底主图', body: '{product}，白底', varDefs: [], vars: { product: '一只陶瓷马克杯' }, modifiers: [] } },
        title: '白底主图', note: '', width: 64, height: 64, native: { width: 64, height: 64 }, model: 'm', provider: 'p', fallback: false, ms: 1000,
        bytes: 0, hasImage: true, favorite: 0, projectId: '', tags: [], trashedAt: 0, downloadedAt: 0,
      }, over || {});
    },
    /** 用一条独立的连接数仓库里的条数，数完马上关（不关会挡住别人删库） */
    counts() {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('xinghui-txt2img');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result; const out = {}; const names = [...db.objectStoreNames];
          if (!names.length) { db.close(); resolve(out); return; }
          const tx = db.transaction(names, 'readonly');
          for (const n of names) { const c = tx.objectStore(n).count(); c.onsuccess = () => { out[n] = c.result; }; }
          tx.oncomplete = () => { db.close(); resolve(out); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        };
      });
    },
    schema() {
      return new Promise((resolve) => {
        const req = indexedDB.open('xinghui-txt2img');
        req.onsuccess = () => {
          const db = req.result; const out = { version: db.version, stores: {} };
          const tx = db.transaction([...db.objectStoreNames], 'readonly');
          for (const n of db.objectStoreNames) { const s = tx.objectStore(n); out.stores[n] = { key: s.keyPath, indexes: [...s.indexNames].sort() }; }
          const multi = tx.objectStore('assets').index('tags').multiEntry;
          tx.oncomplete = () => { db.close(); resolve(Object.assign(out, { tagsMultiEntry: multi })); };
        };
      });
    },
    async fails(fn) { try { await fn(); return null; } catch (e) { return { name: e && e.name, message: String(e && e.message), quota: T2I.db.isQuotaError(e) }; } },
    idle() { return !T2I.state.t2i.get().jobs.some((j) => j.status === 'queued' || j.status === 'running' || j.status === 'saving'); },
    jobs() { return T2I.state.t2i.get().jobs.map((j) => ({ prompt: j.params.prompt, status: j.status, attempts: j.attempts, error: j.error, assetId: j.assetId, orphan: !!j.orphan, index: j.index })); },
    /** 另一个库里暂存一个 Blob（刷新页面后还能拿回来） */
    stash(key, blob) {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('t2i-test-stash', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('s');
        req.onsuccess = () => { const db = req.result; const tx = db.transaction('s', 'readwrite'); if (blob) tx.objectStore('s').put(blob, key); let out = null; if (!blob) { const g = tx.objectStore('s').get(key); g.onsuccess = () => { out = g.result; }; } tx.oncomplete = () => { db.close(); resolve(out); }; tx.onerror = () => reject(tx.error); };
      });
    },
  };
})();`;

async function openPage(browser, base, inits = []) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const s of [HELPERS, ...inits]) await page.addInitScript(s);
  await page.goto(base);
  await page.waitForFunction(() => typeof window.T2I === 'object');
  return { ctx, page, errors };
}
const waitIdle = (page, timeout = 30000) => page.waitForFunction(() => window.H.idle() && window.T2I.state.t2i.get().jobs.length > 0, null, { timeout, polling: 100 });

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${server.address().port}/`;
  const browser = await chromium.launch(LAUNCH);

  // =========================================================================
  section('一、db.ts：真实 IndexedDB 上的增删改查');
  {
    const { ctx, page, errors } = await openPage(browser, base);
    check(await page.evaluate(() => T2I.db.openDb()) === 'idb', 'openDb 返回 idb');
    check(await page.evaluate(async () => (await T2I.db.openDb()) === 'idb' && T2I.db.dbInfo().mode === 'idb'), 'openDb 重复调用无害');
    const schema = await page.evaluate(() => H.schema());
    check(schema.version === 1 && eq(Object.keys(schema.stores).sort(), ['assets', 'images', 'ledger', 'projects', 'refs', 'templates', 'thumbs', 'usage']), '库版本 1，八个对象仓库');
    check(eq(schema.stores.assets.indexes, ['batchId', 'createdAt', 'projectId', 'refId', 'tags', 'trashedAt']) && schema.tagsMultiEntry && eq(schema.stores.ledger.indexes, ['at']) && schema.stores.usage.key === 'day', '索引齐全：assets 六个（tags 是 multiEntry）、ledger 的 at；usage 主键是 day');

    const r1 = await page.evaluate(async () => {
      const image = await H.img(64, 64), thumb = await T2I.imaging.makeThumb(image);
      window.ids = [];
      await T2I.db.putRef('ref-1', await H.img(32, 32, '#a33'), 32, 32);
      for (let i = 0; i < 5; i++) {
        const m = H.meta({ bytes: image.size + thumb.size, tags: i < 2 ? ['主图', '春季'] : [], projectId: i === 4 ? 'p-x' : '' });
        if (i < 2) m.params.refId = 'ref-1';
        await T2I.db.putAsset(m, image, thumb);
        window.ids.push(m.id);
      }
      const all = await T2I.db.allAssets();
      const img = await T2I.db.getImage(window.ids[0]), th = await T2I.db.getThumb(window.ids[0]);
      const size = await T2I.imaging.imageSize(img);
      return { n: all.length, desc: all.every((a, i) => i === 0 || all[i - 1].createdAt >= a.createdAt), first: all[0].id === window.ids[4], imgSize: img.size === image.size, imgType: img.type, thType: th.type, size, counts: await H.counts(),
        missing: await T2I.db.getImage('没有这个'), ref: await T2I.db.getRef('ref-1'), noRef: await T2I.db.getRef('nope') };
    });
    check(r1.n === 5 && r1.desc && r1.first, 'putAsset ×5 → allAssets 读回 5 条，createdAt 降序');
    check(r1.imgSize && r1.imgType === 'image/png' && r1.thType === 'image/jpeg' && eq(r1.size, { width: 64, height: 64 }), 'getImage / getThumb 读回的 Blob 大小、类型、像素都对');
    check(r1.counts.assets === 5 && r1.counts.images === 5 && r1.counts.thumbs === 5 && r1.counts.refs === 1, '一张图入库同时写了 assets、images、thumbs');
    check(r1.missing === null && r1.noRef === null && r1.ref.width === 32, '读不存在的 id 返回 null；参考图读回带尺寸');

    const r2 = await page.evaluate(async () => {
      await T2I.db.patchAssets([ids[0], ids[1], '不存在的'], { favorite: 1, note: '客户：老王' });
      const a = (await T2I.db.getAssetMetas([ids[0], ids[2], '不存在的']));
      const m = { ...a[1], tags: ['改过'], title: '新标题' };
      await T2I.db.putAssetMetas([m, H.meta({ id: '库里没有的' })]);
      const all = await T2I.db.allAssets();
      // 用原生接口按索引查，确认索引真的能用
      const byTag = await new Promise((resolve) => { const req = indexedDB.open('xinghui-txt2img'); req.onsuccess = () => { const db = req.result; const q = db.transaction('assets').objectStore('assets').index('tags').getAllKeys('春季'); q.onsuccess = () => { db.close(); resolve(q.result.length); }; }; });
      const byRef = await new Promise((resolve) => { const req = indexedDB.open('xinghui-txt2img'); req.onsuccess = () => { const db = req.result; const q = db.transaction('assets').objectStore('assets').index('refId').count('ref-1'); q.onsuccess = () => { db.close(); resolve(q.result); }; }; });
      return { got: a.length, fav: all.filter((x) => x.favorite === 1).length, note: all.find((x) => x.id === ids[0]).note, title: all.find((x) => x.id === ids[2]).title, n: all.length, byTag, byRef };
    });
    check(r2.got === 2 && r2.fav === 2 && r2.note === '客户：老王' && r2.n === 5, 'patchAssets：批量打补丁，不存在的 id 跳过、不会凭空多出记录');
    check(r2.title === '新标题', 'putAssetMetas：整条覆盖；库里没有的不写回去');
    check(r2.byTag === 2 && r2.byRef === 2, 'tags（multiEntry）与 refId 索引能查');

    const r3 = await page.evaluate(async () => {
      await T2I.db.deleteAssets([ids[0]]);
      const c1 = await H.counts();
      const refStill = !!(await T2I.db.getRef('ref-1'));
      await T2I.db.deleteAssets([ids[1], '不存在的']);
      const c2 = await H.counts();
      return { c1, c2, refStill, refGone: (await T2I.db.getRef('ref-1')) === null, img: await T2I.db.getImage(ids[0]), th: await T2I.db.getThumb(ids[1]) };
    });
    check(r3.c1.assets === 4 && r3.c1.images === 4 && r3.c1.thumbs === 4 && r3.refStill, '彻底删除一张：元数据、底片、缩略图同时没了；参考图还有别的资产在用，留着');
    check(r3.c2.assets === 3 && r3.c2.images === 3 && r3.c2.thumbs === 3 && r3.c2.refs === 0 && r3.refGone && r3.img === null && r3.th === null, '最后一个引用它的资产删掉后，参考图一起清掉；images、thumbs 没有残留');

    const r4 = await page.evaluate(async () => {
      const before = (await T2I.db.getAssetMetas([ids[2]]))[0];
      const th = await T2I.db.getThumb(ids[2]);
      await T2I.db.dropImages([ids[2]]);
      const after = (await T2I.db.getAssetMetas([ids[2]]))[0];
      return { before: before.hasImage, after: after.hasImage, bytes: after.bytes === th.size, img: await T2I.db.getImage(ids[2]), th: !!(await T2I.db.getThumb(ids[2])), counts: await H.counts() };
    });
    check(r4.before === true && r4.after === false && r4.bytes && r4.img === null && r4.th && r4.counts.images === 2 && r4.counts.thumbs === 3, 'dropImages（瘦身）：底片删掉、缩略图留着，元数据同事务改成 hasImage:false、bytes 为缩略图大小');

    const r5 = await page.evaluate(async () => {
      await T2I.db.putProject({ id: 'p2', name: '秋季', note: '', createdAt: 2 });
      await T2I.db.putProject({ id: 'p1', name: '春季上新', note: '', createdAt: 1 });
      await T2I.db.putProject({ id: 'p1', name: '春季上新（改）', note: '', createdAt: 1 });
      const ps = await T2I.db.allProjects();
      await T2I.db.deleteProject('p2');
      const t = { id: 'my-1', title: '我的模板', use: '', prompt: '{a}', ratio: '1:1', tags: [], custom: true, createdAt: 1, updatedAt: 1 };
      await T2I.db.putTemplate(t); await T2I.db.putTemplate({ ...t, id: 'my-2', updatedAt: 5 });
      const ts = await T2I.db.allTemplates();
      await T2I.db.deleteTemplate('my-1');
      return { ps: ps.map((p) => p.name), psAfter: (await T2I.db.allProjects()).length, ts: ts.map((x) => x.id), tsAfter: (await T2I.db.allTemplates()).map((x) => x.id) };
    });
    check(eq(r5.ps, ['春季上新（改）', '秋季']) && r5.psAfter === 1, '项目：新建、改名（同主键覆盖）、删除；按创建时间排');
    check(eq(r5.ts, ['my-2', 'my-1']) && eq(r5.tsAfter, ['my-2']), '我的模板：保存、删除；最近改的在前');

    const r6 = await page.evaluate(async () => {
      const now = Date.now();
      const e = (over) => Object.assign({ id: T2I.db.newId(), at: now, jobId: 'j', batchId: 'b', status: 'ok', tier: '1k', units: 1, model: 'm', provider: 'p', fallback: false, ms: 30000, errorCode: null }, over);
      const first = e({});
      const d1 = await T2I.db.appendLedger(first);
      await T2I.db.appendLedger(first);                      // 同一条重写：不重复计数
      await T2I.db.appendLedger(e({ tier: '4k', fallback: true }));
      await T2I.db.appendLedger(e({ status: 'failed', units: 0 }));
      const d4 = await T2I.db.appendLedger(e({ status: 'cancelled', units: 0 }));
      await T2I.db.appendLedger(e({ at: now - 86400000 * 2 }));
      const days = await T2I.db.allUsageDays();
      const between = await T2I.db.ledgerBetween(now - 1000, now + 1000);
      const allL = await T2I.db.ledgerBetween(0, Number.MAX_SAFE_INTEGER);
      const dup = allL[0];
      const added = await T2I.db.bulkImport('ledger', [dup, e({ id: 'new-1', at: now - 86400000 * 5 }), { nope: 1 }, null, e({ id: '' })]);
      const added2 = await T2I.db.bulkImport('usage', [{ day: days[0].day, ok: 999 }, { day: '2020-01-01', ok: 1, failed: 0, cancelled: 0, units: 1, byTier: { '1k': 1, '2k': 0, '4k': 0 }, fallback: 0, msTotal: 1 }]);
      const kept = (await T2I.db.allUsageDays()).find((d) => d.day === days[0].day).ok;
      const rebuilt = await T2I.db.rebuildUsage();
      return { d1ok: d1.ok, d4, days: days.length, sorted: days[0].day < days[1].day, between: between.length, allL: allL.length, asc: allL.every((x, i) => i === 0 || allL[i - 1].at <= x.at), added, added2, kept,
        rebuilt: rebuilt.map((d) => d.ok + d.failed + d.cancelled), empty: (await T2I.db.ledgerBetween(5, 1)).length, key: T2I.usage.todayKey() };
    });
    check(r6.d1ok === 1 && r6.d4.day === r6.key && r6.d4.ok === 2 && r6.d4.failed === 1 && r6.d4.cancelled === 1 && r6.d4.units === 2 && r6.d4.byTier['4k'] === 1 && r6.d4.fallback === 1 && r6.d4.msTotal === 60000, 'appendLedger：流水与当天汇总同事务更新，返回更新后的汇总');
    check(r6.days === 2 && r6.sorted && r6.between === 4 && r6.allL === 5 && r6.asc && r6.empty === 0, 'ledgerBetween 按时间范围取、旧的在前；allUsageDays 按天排');
    check(r6.added === 1 && r6.added2 === 1 && r6.kept === 1, 'bulkImport：已有主键的跳过（不覆盖），没主键的丢掉，返回实际写入条数');
    check(eq(r6.rebuilt, [1, 1, 4]), 'rebuildUsage：按全部流水重算每日汇总（手工塞进去的那天被纠正）');
    check(errors.length === 0, '页面没有未捕获的错误', errors.join(' | '));
    await ctx.close();
  }

  // =========================================================================
  section('二、写 50 张后刷新，boot() 读回');
  {
    const { ctx, page, errors } = await openPage(browser, base);
    await page.evaluate(async () => {
      await T2I.db.openDb();
      const image = await H.img(48, 48), thumb = await T2I.imaging.makeThumb(image);
      for (let i = 0; i < 50; i++) await T2I.db.putAsset(H.meta({ seq: 100 + i, bytes: image.size + thumb.size }), image, thumb);
      await T2I.db.putAsset(H.meta({ id: 'trash-old', trashedAt: Date.now() - 8 * 86400000 }), image, thumb);
      await T2I.db.putAsset(H.meta({ id: 'trash-new', trashedAt: Date.now() - 6 * 86400000 }), image, thumb);
      await T2I.db.putProject({ id: 'p1', name: '春季上新', note: '', createdAt: 1 });
      localStorage.setItem('xh.t2i.prefs', JSON.stringify({ currentProjectId: '已经删掉的项目' }));
      localStorage.removeItem('xh.t2i.seq');
    });
    await page.reload();
    await page.waitForFunction(() => typeof window.T2I === 'object');
    const r = await page.evaluate(async () => {
      const before = T2I.state.t2i.get().ready;
      await Promise.all([T2I.state.boot(), T2I.state.boot()]);
      const s = T2I.state.t2i.get();
      return { before, ready: s.ready, mode: s.persistence, n: s.assets.length, desc: s.assets.every((a, i) => i === 0 || s.assets[i - 1].createdAt >= a.createdAt), hasOld: s.assets.some((a) => a.id === 'trash-old'), hasNew: s.assets.some((a) => a.id === 'trash-new'),
        projects: s.projects.length, counts: await H.counts(), bytes: s.storage.assetBytes, quota: s.storage.quota, usage: s.storage.usage, seq: T2I.prefs.nextSeq(), cur: s.prefs.currentProjectId, health: s.health && s.health.image.configured, day: s.today.day === T2I.usage.todayKey() };
    });
    check(r.before === false && r.ready === true && r.mode === 'idb', 'boot() 之后 ready，persistence 为 idb；重复调用无害');
    check(r.n === 51 && r.desc && r.projects === 1, '刷新后读回 50 张 + 回收站里没过期的 1 张，按时间倒序；项目也在');
    check(!r.hasOld && r.hasNew && r.counts.assets === 51 && r.counts.images === 51 && r.counts.thumbs === 51, '回收站里超过 7 天的启动时彻底删除（底片、缩略图一起），没过期的留着');
    check(r.bytes > 0 && r.quota > 0 && r.usage > 0, '容量：资产占用、浏览器已用与配额都拿到了', `资产 ${r.bytes} 字节，配额 ${Math.round(r.quota / 1048576)} MB`);
    check(r.seq === 150, '流水号按库里最大的 seq 接着来（localStorage 里的计数丢了也不重号）', `下一个是 ${r.seq}`);
    check(r.cur === '' && r.health === true && r.day, '当前项目已不存在时回到未归档；health 已问到；今日用量的日期是今天');
    check(errors.length === 0, '页面没有未捕获的错误', errors.join(' | '));

    // =======================================================================
    section('三、assets.ts 的动作');
    const a = await page.evaluate(async () => {
      const A = T2I.assets, S = () => T2I.state.t2i.get();
      const live = S().assets.filter((x) => !x.trashedAt).map((x) => x.id);
      const out = {};
      await A.toggleFavorite(live.slice(0, 3));
      out.fav3 = S().assets.filter((x) => x.favorite).length;
      await A.toggleFavorite(live.slice(0, 5));          // 不全是收藏 → 全部收藏
      out.fav5 = S().assets.filter((x) => x.favorite).length;
      await A.toggleFavorite(live.slice(0, 5));          // 全是收藏 → 全部取消
      out.fav0 = S().assets.filter((x) => x.favorite).length;
      await A.toggleFavorite(live.slice(0, 2));

      await A.addTags(live.slice(0, 4), [' 主图 ', '主图', '', '春季']);
      await A.addTags(live.slice(0, 2), ['主图']);
      await A.removeTag(live.slice(0, 1), '春季');
      out.tags = A.tagCounts(S().assets);
      await A.renameAsset(live[0], '  咖啡海报  ');
      await A.setNote(live[0], '客户：老王');
      out.rename = S().assets.find((x) => x.id === live[0]).title;
      out.emptyTitle = (await H.fails(() => A.renameAsset(live[0], '   ')))?.message;

      const p = await A.createProject('  夏季   活动 ');
      out.pname = p.name;
      out.dup = (await H.fails(() => A.createProject('夏季 活动')))?.message;
      out.empty = (await H.fails(() => A.createProject('  ')))?.message;
      await A.moveToProject(live.slice(0, 6), p.id);
      out.moved = S().assets.filter((x) => x.projectId === p.id).length;
      out.badMove = (await H.fails(() => A.moveToProject(live.slice(0, 1), '没有这个项目')))?.message;
      await A.renameProject(p.id, '夏季大促');
      T2I.state.setPrefs({ currentProjectId: p.id });
      A.setFilter({ scope: p.id });
      out.visible = A.filterAssets(S().assets, S().filter).length;
      out.search = A.filterAssets(S().assets, { ...A.EMPTY_FILTER, query: '老王 咖啡' }).length;
      await A.removeProject(p.id);
      out.afterRemove = { projects: S().projects.map((x) => x.name), inProject: S().assets.filter((x) => x.projectId === p.id).length, total: S().assets.length, scope: S().filter.scope, cur: S().prefs.currentProjectId };

      // 多选
      const vis = A.filterAssets(S().assets, A.EMPTY_FILTER);
      A.select(vis[0].id, false); A.selectRange(vis[5].id, vis);
      out.range = S().selection.length;
      A.select(vis[9].id, true); A.select(vis[0].id, true);
      out.additive = S().selection.length;
      A.selectAll(vis); out.all = S().selection.length === vis.length;
      A.clearSelection();

      // 回收站与撤销
      const victims = vis.slice(10, 16).map((x) => x.id);
      A.select(victims[0], false);
      await A.trash(victims);
      out.trashed = { n: A.filterAssets(S().assets, { ...A.EMPTY_FILTER, scope: 'trash' }).length, toast: S().toast, selection: S().selection.length, live: A.filterAssets(S().assets, A.EMPTY_FILTER).length };
      T2I.state.runToastAction();
      await new Promise((r) => setTimeout(r, 200));
      out.undone = A.filterAssets(S().assets, { ...A.EMPTY_FILTER, scope: 'trash' }).length;
      await A.trash(victims); T2I.state.dismissToast();
      await A.restore(victims.slice(0, 2));
      out.restored = A.filterAssets(S().assets, { ...A.EMPTY_FILTER, scope: 'trash' }).length;
      const bytesBefore = S().storage.assetBytes;
      T2I.state.openDialog({ type: 'viewer', assetId: victims[2], scope: 'assets' });
      await A.purge(victims.slice(2, 4));
      await new Promise((r) => setTimeout(r, 100));
      out.purged = { n: S().assets.length, counts: await H.counts(), dialog: S().dialog, bytesDown: S().storage.assetBytes < bytesBefore, db: (await T2I.db.allAssets()).length };
      await A.emptyTrash();
      out.emptied = { trash: A.filterAssets(S().assets, { ...A.EMPTY_FILTER, scope: 'trash' }).length, counts: await H.counts(), n: S().assets.length };

      // 瘦身
      const targets = A.filterAssets(S().assets, A.EMPTY_FILTER).slice(20, 23).map((x) => x.id);
      const before = S().storage.assetBytes;
      const freed = await A.slim(targets);
      await new Promise((r) => setTimeout(r, 100));
      out.slim = { freed, drop: before - S().storage.assetBytes, has: S().assets.filter((x) => targets.includes(x.id)).map((x) => x.hasImage), counts: await H.counts(), again: await A.slim(targets), thumb: !!(await T2I.db.getThumb(targets[0])) };
      out.candidates = A.slimCandidates(0).length;
      out.persist = typeof (await A.requestPersist());
      out.dbFav = (await T2I.db.allAssets()).filter((x) => x.favorite).length;
      return out;
    });
    check(a.fav3 === 3 && a.fav5 === 5 && a.fav0 === 0 && a.dbFav === 2, 'toggleFavorite：不全是收藏时全部收藏，全是收藏时全部取消；库里同步');
    check(eq(a.tags, [{ tag: '主图', count: 4 }, { tag: '春季', count: 3 }]), 'addTags / removeTag：去空格、不重复，单张和批量都行');
    check(a.rename === '咖啡海报' && /不能为空/.test(a.emptyTitle || ''), 'renameAsset / setNote；空标题报错');
    check(a.pname === '夏季 活动' && /已经有一个/.test(a.dup || '') && /要有一个名字/.test(a.empty || ''), 'createProject：名字理顺；重名、空名报错（中文）');
    check(a.moved === 6 && /不存在/.test(a.badMove || '') && a.visible === 6 && a.search === 1, 'moveToProject；移到不存在的项目报错；按项目筛选、多词搜索');
    check(eq(a.afterRemove.projects, ['春季上新']) && a.afterRemove.inProject === 0 && a.afterRemove.total === 51 && a.afterRemove.scope === 'all' && a.afterRemove.cur === '', '删项目不删图：图回到未归档，筛选和当前项目跟着回退');
    check(a.range === 6 && a.additive === 6 && a.all, '多选：点选、Shift 连选 6 张、Ctrl 加减、全选');
    check(a.trashed.n === 7 && a.trashed.toast && a.trashed.toast.action === '撤销' && a.trashed.selection === 0 && a.undone === 1, 'trash：6 张进回收站，提示条带「撤销」；点撤销全部回来');
    check(a.restored === 5, 'restore：恢复 2 张');
    check(a.purged.n === 49 && a.purged.db === 49 && a.purged.counts.images === 49 && a.purged.counts.thumbs === 49 && a.purged.dialog === null && a.purged.bytesDown, 'purge：彻底删除 2 张，底片缩略图无残留，正在看的大图关掉，占用下降');
    check(a.emptied.trash === 0 && a.emptied.n === 46 && a.emptied.counts.assets === 46 && a.emptied.counts.images === 46, 'emptyTrash：清空回收站');
    check(a.slim.freed > 0 && a.slim.freed === a.slim.drop && eq(a.slim.has, [false, false, false]) && a.slim.counts.images === 43 && a.slim.counts.thumbs === 46 && a.slim.again === 0 && a.slim.thumb, 'slim：3 张只留缩略图和参数，返回释放的字节数，占用同步下降；再瘦一次释放 0');
    check(a.candidates === 43 - 2 && a.persist === 'boolean', 'slimCandidates 排除收藏的和已瘦身的；requestPersist 返回布尔值', `候选 ${a.candidates} 张`);

    // =======================================================================
    section('四、备份导出 → 删库 → 导入');
    const b1 = await page.evaluate(async () => {
      const S = () => T2I.state.t2i.get();
      await T2I.db.putRef('ref-b', await H.img(40, 30, '#a33'), 40, 30);
      const withRef = S().assets.filter((x) => x.hasImage)[0];
      await T2I.db.putAssetMetas([{ ...withRef, params: { ...withRef.params, refId: 'ref-b' } }]);
      await T2I.state.saveUserTemplate(null, { title: '我的白底', use: '主图', prompt: '{product}，白底', ratio: '1:1', tags: ['主图'] });
      await T2I.usage.record({ jobId: 'j1', batchId: 'b1', status: 'ok', tier: '2k', model: 'm', provider: 'p', fallback: false, ms: 20000, errorCode: null });
      await T2I.usage.record({ jobId: 'j2', batchId: 'b1', status: 'failed', tier: '2k', model: '', provider: '', fallback: false, ms: 0, errorCode: 'upstream_error' });
      T2I.state.toggleFavTemplate('ecom-07'); T2I.state.addMyModifier({ label: '我的柔光', text: '柔和的窗光' });
      const progress = [];
      const res = await T2I.backup.exportBackup((d, t) => progress.push(d + '/' + t));
      const zip = window.__zips[window.__zips.length - 1];
      await H.stash('backup', zip);
      const names = (await T2I.zip.readZip(zip, { verify: true })).map((f) => f.name);
      const ctl = new AbortController(); ctl.abort();
      const cancelled = await H.fails(() => T2I.backup.exportBackup(undefined, ctl.signal));
      return { res, size: zip.size, names, progress: [progress[0], progress[progress.length - 1]], file: window.__downloads[window.__downloads.length - 1], cancelled, last: T2I.prefs.readLastBackup() > 0,
        want: { assets: S().assets.length, slim: S().assets.filter((x) => !x.hasImage).length, projects: S().projects.length, templates: S().userTemplates.length, today: S().today, totals: S().totals, favIds: S().assets.filter((x) => x.favorite).map((x) => x.id).sort() } };
    });
    const img = b1.names.filter((n) => n.startsWith('images/')).length, th = b1.names.filter((n) => n.startsWith('thumbs/')).length;
    check(b1.res.files === 1 && b1.res.assets === 46 && b1.res.bytes === b1.size && /^星绘文生图备份-\d{8}-\d{4}\.zip$/.test(b1.file), '导出备份：一个压缩包，文件名「星绘文生图备份-日期-时间.zip」', b1.file);
    check(['manifest.json', 'data/assets.json', 'data/projects.json', 'data/templates.json', 'data/ledger.json', 'data/usage.json', 'data/prefs.json'].every((n) => b1.names.includes(n)), '包里有 manifest 和六份数据');
    check(img === 43 && th === 3 && b1.names.includes('refs/ref-b.jpg') || (img === 43 && th === 3 && b1.names.some((n) => n.startsWith('refs/ref-b.'))), '底片 43 张；已瘦身的 3 张带缩略图；参考图跟着走', `images ${img}，thumbs ${th}`);
    check(b1.progress[0] === '0/46' && b1.progress[1] === '46/46' && b1.last, '导出有进度；记下了备份时间');
    check(b1.cancelled && b1.cancelled.name === 'AbortError', '导出可取消：抛 AbortError');

    // 别的连接要删库：我们的连接收到 versionchange 后让路，之后读写给出「请刷新」
    const vc = await page.evaluate(async () => {
      const events = [];
      T2I.db.onDbEvent((e) => events.push(e.type));
      const t0 = performance.now();
      const deleted = await new Promise((resolve) => { const req = indexedDB.deleteDatabase('xinghui-txt2img'); req.onsuccess = () => resolve('ok'); req.onerror = () => resolve('error'); req.onblocked = () => resolve('blocked'); });
      const err = await H.fails(() => T2I.db.allAssets());
      const err2 = await H.fails(() => T2I.assets.trash([T2I.state.t2i.get().assets[0].id]));
      return { deleted, ms: Math.round(performance.now() - t0), events, err, err2, toast: T2I.state.t2i.get().toast?.text ?? '', n: T2I.state.t2i.get().assets.length };
    });
    check(vc.deleted === 'ok' && vc.events.includes('versionchange'), '别的连接删库（或升级）时本页立刻让路，对方没有被挡住', `${vc.ms} 毫秒`);
    check(/刷新本页/.test(vc.err?.message || '') && /刷新本页/.test(vc.err2?.message || '') && /刷新本页/.test(vc.toast), '让路之后的读写抛「请刷新本页」，界面弹了同样的提示；不会悄悄写到别处');
    check(vc.n === 46, '内存里的资产没有因为失败的操作被改动');

    await page.reload();
    await page.waitForFunction(() => typeof window.T2I === 'object');
    const b2 = await page.evaluate(async () => {
      const S = () => T2I.state.t2i.get();
      localStorage.removeItem('xh.t2i.lib'); localStorage.removeItem('xh.t2i.seq');
      await T2I.state.boot();
      const empty = { n: S().assets.length, counts: await H.counts() };
      const zip = await H.stash('backup');
      const progress = [];
      const res = await T2I.backup.importBackup(zip, (d, t) => progress.push(d + '/' + t));
      const counts = await H.counts();
      const first = S().assets.find((x) => x.hasImage);
      const image = await T2I.db.getImage(first.id), thumb = await T2I.db.getThumb(first.id);
      const slim = S().assets.find((x) => !x.hasImage);
      const withRef = S().assets.find((x) => x.params.refId === 'ref-b');
      const ref = await T2I.db.getRef('ref-b');
      const res2 = await T2I.backup.importBackup(zip);
      return { empty, res, res2, counts, counts2: await H.counts(), progress: progress[progress.length - 1],
        imageOk: await T2I.imaging.imageSize(image), thumbSize: await T2I.imaging.imageSize(thumb), thumbType: thumb.type,
        slimThumb: !!(await T2I.db.getThumb(slim.id)), slimImage: await T2I.db.getImage(slim.id), withRef: !!withRef, ref: ref && [ref.width, ref.height],
        got: { assets: S().assets.length, slim: S().assets.filter((x) => !x.hasImage).length, projects: S().projects.length, templates: S().userTemplates.length, today: S().today, totals: S().totals, favIds: S().assets.filter((x) => x.favorite).map((x) => x.id).sort() },
        tplTitle: S().userTemplates[0]?.title, lib: S().lib, seq: T2I.prefs.nextSeq(), bytes: S().storage.assetBytes };
    });
    check(b2.empty.n === 0 && (b2.empty.counts.assets ?? 0) === 0, '删库后刷新：资产库是空的');
    check(b2.res.assets === 46 && b2.res.skipped === 0 && b2.res.projects === 1 && b2.res.templates === 1 && b2.progress === '46/46', '导入：46 张资产、1 个项目、1 个模板，有进度', JSON.stringify(b2.res));
    check(eq(b2.got, b1.want), '导入后资产数、瘦身数、项目、模板、今日与累计用量、收藏的是哪几张，都和导出前一致');
    check(b2.counts.assets === 46 && b2.counts.images === 43 && b2.counts.thumbs === 46 && b2.counts.refs === 1 && b2.counts.ledger === 2 && b2.counts.usage === 1, '库里：底片 43、缩略图 46（重做的 43 + 带来的 3）、参考图 1、流水 2');
    check(eq(b2.imageOk, { width: 48, height: 48 }) && Math.max(b2.thumbSize.width, b2.thumbSize.height) === 48 && b2.thumbType === 'image/jpeg', '导入的底片能正常打开；缩略图是导入时重做的 JPEG');
    check(b2.slimThumb && b2.slimImage === null && b2.withRef && eq(b2.ref, [40, 30]), '已瘦身的资产带回了缩略图；引用参考图的资产连同参考图一起回来');
    check(b2.tplTitle === '我的白底' && b2.lib.fav.includes('ecom-07') && b2.lib.myModifiers.some((m) => m.text === '柔和的窗光'), '我的模板、收藏的模板、我的常用修饰词都回来了');
    check(b2.seq > 149 && b2.bytes > 0, '流水号接在导入的最大 seq 之后；容量重新统计', `下一个 ${b2.seq}`);
    check(b2.res2.assets === 0 && b2.res2.skipped === 46 && b2.res2.projects === 0 && b2.res2.templates === 0 && eq(b2.counts2, b2.counts), '再导入一次：全部跳过，库里一条不多');
    const b3 = await page.evaluate(async () => {
      const zip = await H.stash('backup');
      const bytes = new Uint8Array(await zip.arrayBuffer());
      const names = (await T2I.zip.readZip(zip)).map((f) => f.name);
      const broken = bytes.slice(); broken[Math.floor(bytes.length / 2)] ^= 0xff;
      const other = await T2I.zip.makeZip([{ name: 'a.txt', blob: new Blob(['x']) }]);
      const future = await T2I.zip.makeZip([{ name: 'manifest.json', blob: new Blob([JSON.stringify({ app: 'xinghui-txt2img', kind: 'backup', version: 99 })]) }]);
      return { names: names.length, broken: await H.fails(() => T2I.backup.importBackup(new Blob([broken]))), other: await H.fails(() => T2I.backup.importBackup(other)), future: await H.fails(() => T2I.backup.importBackup(future)),
        text: await H.fails(() => T2I.backup.importBackup(new Blob(['这不是压缩包，只是一段足够长的文字文字文字文字']))), n: (await T2I.db.allAssets()).length };
    });
    check(/校验对不上|读不了|读不出来/.test(b3.broken?.message || '') && /不是星绘文生图的备份包/.test(b3.other?.message || '') && /更新版本/.test(b3.future?.message || '') && /读不了/.test(b3.text?.message || '') && b3.n === 46, '坏包、别的压缩包、更新版本的备份、不是压缩包：各有中文说明，库不动', b3.broken?.message);
    check(errors.length === 0, '页面没有未捕获的错误', errors.join(' | '));
    await ctx.close();
  }

  // =========================================================================
  section('五、空间不足（配额压到 1.5 MB）');
  {
    const { ctx, page, errors } = await openPage(browser, base);
    const cdp = await ctx.newCDPSession(page);
    const origin = new URL(base).origin;
    await page.evaluate(async () => { T2I.state.setPrefs({ complianceAck: true, concurrency: 2 }); await T2I.state.boot(); });
    await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1.5 * 1024 * 1024 });
    const q = await page.evaluate(async () => {
      const small = await H.img(64, 64), thumb = await T2I.imaging.makeThumb(small);
      const okMeta = H.meta({ id: 'small-ok' });
      await T2I.db.putAsset(okMeta, small, thumb);
      const before = await H.counts();
      const est = await navigator.storage.estimate();
      const big = H.noise(9 * 1024 * 1024);
      const err = await H.fails(() => T2I.db.putAsset(H.meta({ id: 'too-big' }), big, thumb));
      const after = await H.counts();
      const err2 = await H.fails(() => T2I.db.putRef('big-ref', big, 1, 1));
      // 资产动作在空间不足时的表现：改一条元数据很小，应该还能成
      await T2I.state.reloadFromDb();
      await T2I.assets.toggleFavorite(['small-ok']);
      return { quota: est.quota, err, err2, before, after, meta: (await T2I.db.getAssetMetas(['too-big'])).length, img: await T2I.db.getImage('too-big'), th: await T2I.db.getThumb('too-big'), text: T2I.db.dbErrorText(Object.assign(new Error('x'), { name: 'QuotaExceededError' })),
        fav: (await T2I.db.getAssetMetas(['small-ok']))[0].favorite, still: !!(await T2I.db.getImage('small-ok')) };
    });
    console.log(`  - 配额用 CDP 的 Storage.overrideQuotaForOrigin 压到 1.5 MB（navigator.storage.estimate 报的配额：${q.quota} 字节）`);
    check(q.err && q.err.name === 'QuotaExceededError' && q.err.quota === true, '写不下时 putAsset 抛 QuotaExceededError（DOMException 原样抛出，isQuotaError 为真）', q.err ? `${q.err.name}` : '没有抛错');
    check(eq(q.before, q.after) && q.meta === 0 && q.img === null && q.th === null, '事务整体回滚：元数据、底片、缩略图一条都没留下（没有「有记录没图」的半截数据）');
    check(q.err2 && q.err2.quota === true && /空间不够/.test(q.text), '其他写入（参考图）同样抛配额错误；dbErrorText 给出中文说明');
    check(q.fav === 1 && q.still, '空间不足不影响已有数据：原来的图还在，小的改动照常能写');

    // 队列：出图成功但入库失败 → 成片留在任务上，弹提示，不悄悄丢
    resetUpstream();
    await page.evaluate(() => { T2I.state.setBody('BIG 一张存不下的图'); return T2I.queue.generate(); });
    await waitIdle(page);
    // 流水是在任务标成「完成」之后记的，等它落库
    await page.waitForFunction(() => T2I.state.t2i.get().today.ok === 1, null, { timeout: 5000, polling: 50 }).catch(() => {});
    const o = await page.evaluate(async () => {
      const S = T2I.state.t2i.get(), job = S.jobs[0];
      const url = T2I.urls.useOrphanUrl(job.id);
      const size = job.orphan ? await T2I.imaging.imageSize(job.orphan.blob) : null;
      T2I.queue.clearFinished();
      const kept = T2I.state.t2i.get().jobs.length;
      T2I.state.runToastAction();
      const dialog = T2I.state.t2i.get().dialog;
      T2I.queue.dismissJob(job.id);
      return { status: job.status, assetId: job.assetId, orphan: !!job.orphan, bytes: job.orphan?.blob.size ?? 0, size, dims: job.orphan && [job.orphan.width, job.orphan.height], toast: S.toast, url: /^blob:/.test(url || ''), kept, dialog, gone: T2I.state.t2i.get().jobs.length,
        inAssets: S.assets.some((a) => a.params.prompt.startsWith('BIG')), counts: await H.counts(), today: S.today };
    });
    check(o.status === 'done' && o.assetId === null && o.orphan && o.bytes > 2000000 && eq(o.size, { width: 1024, height: 1024 }) && eq(o.dims, [1024, 1024]), '出图成功但库里存不下：任务仍是「完成」，成片留在 Job.orphan 上，能正常解码', `${Math.round(o.bytes / 1024)} KB`);
    check(o.toast && /空间不足，这张没存进资产库，请先下载/.test(o.toast.text) && o.toast.action === '清理空间' && o.dialog?.type === 'storage', '弹窗说明「空间不足，这张没存进资产库，请先下载」，按钮直达存储面板');
    check(!o.inAssets && o.counts.assets === 1 && o.counts.images === 1, '库里没有留下半截记录');
    check(o.url && o.kept === 1 && o.gone === 0, 'useOrphanUrl 给出地址；clearFinished 不清没入库的成片，dismissJob 才拿掉');
    const pend = await page.evaluate(async () => ({ pending: T2I.usage.pendingLedger(), inDb: (await T2I.db.ledgerBetween(0, Number.MAX_SAFE_INTEGER)).length }));
    check(o.today.ok === 1 && pend.pending + pend.inDb === 1, '这次出图照样算进今日用量；流水写不进库时留在内存里等补写，不丢', `库里 ${pend.inDb} 条，待补写 ${pend.pending} 条`);

    await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    const back = await page.evaluate(async () => {
      const big = H.noise(9 * 1024 * 1024), thumb = await T2I.imaging.makeThumb(await H.img(32, 32));
      const err = await H.fails(() => T2I.db.putAsset(H.meta({ id: 'big-ok' }), big, thumb));
      await T2I.usage.record({ jobId: 'j-later', batchId: 'b', status: 'failed', tier: '1k', model: '', provider: '', fallback: false, ms: 0, errorCode: 'x' });
      const S = T2I.state.t2i.get();
      return { err, size: (await T2I.db.getImage('big-ok'))?.size, pending: T2I.usage.pendingLedger(), ledger: (await T2I.db.ledgerBetween(0, Number.MAX_SAFE_INTEGER)).map((e) => e.status), today: [S.today.ok, S.today.failed], totals: [S.totals.ok, S.totals.failed] };
    });
    check(back.err === null && back.size === 9 * 1024 * 1024, '配额恢复后同样的图写得进去：库连接没有因为之前的失败坏掉');
    check(back.pending === 0 && eq(back.ledger, ['ok', 'failed']) && eq(back.today, [1, 1]) && eq(back.totals, [1, 1]), '之前没写进去的流水在下次记流水时补写进库，今日与累计没有多算也没有少算');
    check(errors.length === 0, '页面没有未捕获的错误', errors.join(' | '));
    await ctx.close();
  }

  // =========================================================================
  section('六、IndexedDB 打不开：退到内存');
  {
    const BREAK = `IDBFactory.prototype.open = function () { throw new DOMException('The user denied permission to access the database.', 'SecurityError'); };`;
    const { ctx, page, errors } = await openPage(browser, base, [BREAK]);
    resetUpstream();
    const m = await page.evaluate(async () => {
      const events = [];
      T2I.db.onDbEvent((e) => events.push(e.type + '：' + e.message));
      T2I.state.setPrefs({ complianceAck: true });
      await T2I.state.boot();
      const S = () => T2I.state.t2i.get();
      const first = { mode: S().persistence, ready: S().ready, info: T2I.db.dbInfo(), toast: S().toast?.text ?? '' };
      T2I.state.setBody('内存模式下的一张图');
      const n = await T2I.queue.generate();
      await new Promise((resolve) => { const t = setInterval(() => { if (H.idle()) { clearInterval(t); resolve(); } }, 50); });
      const job = S().jobs[0], asset = S().assets[0];
      const image = asset ? await T2I.db.getImage(asset.id) : null;
      await T2I.assets.addTags([asset.id], ['内存']);
      const p = await T2I.assets.createProject('内存项目');
      await T2I.assets.moveToProject([asset.id], p.id);
      await T2I.assets.trash([asset.id]); T2I.state.dismissToast();
      const trashed = S().assets[0].trashedAt > 0;
      await T2I.assets.purge([asset.id]);
      const res = await T2I.backup.exportBackup();
      return { first, events, n, job: { status: job.status, assetId: !!job.assetId, orphan: !!job.orphan }, image: image && (await T2I.imaging.imageSize(image)), today: S().today.ok, trashed, after: S().assets.length, dbAfter: (await T2I.db.allAssets()).length, projects: (await T2I.db.allProjects()).length, backup: res.files };
    });
    check(m.first.mode === 'memory' && m.first.ready && m.first.info.mode === 'memory' && /denied/.test(m.first.info.reason), 'indexedDB.open 抛错时退到内存实现，persistence 为 memory，工作台照常就绪');
    check(m.events.some((e) => e.startsWith('fallback')) && /关页面后不保留，请及时下载/.test(m.first.toast), '通知了界面：「这次的图只留在内存里，关页面后不保留，请及时下载」');
    check(m.n === 1 && m.job.status === 'done' && m.job.assetId && !m.job.orphan && eq(m.image, { width: 1024, height: 1024 }) && m.today === 1, '内存模式下照常出图：图是正常的资产，能读回底片，用量照记');
    check(m.trashed && m.after === 0 && m.dbAfter === 0 && m.projects === 1 && m.backup === 1, '内存模式下标签、项目、回收站、彻底删除、导出备份都能用（同一套函数）');
    check(errors.length === 0, '页面没有未捕获的错误', errors.join(' | '));
    await ctx.close();
  }

  // =========================================================================
  section('七、多标签页：别的标签页升级了库');
  {
    const ctx = await browser.newContext();
    const errors = [];
    const open = async () => { const p = await ctx.newPage(); p.on('pageerror', (e) => errors.push(e.message)); await p.addInitScript(HELPERS); await p.goto(base); await p.waitForFunction(() => typeof window.T2I === 'object'); return p; };
    const A = await open();
    await A.evaluate(async () => {
      await T2I.state.boot();
      const image = await H.img(32, 32);
      await T2I.db.putAsset(H.meta({ id: 'tab-a' }), image, await T2I.imaging.makeThumb(image));
      await T2I.state.reloadFromDb();
    });
    // 标签页 B：假装是新版本，把库升到 2
    const B = await ctx.newPage();
    await B.goto(base);
    const up2 = await B.evaluate(() => new Promise((resolve) => {
      const t0 = performance.now(); let blocked = false;
      const req = indexedDB.open('xinghui-txt2img', 2);
      req.onblocked = () => { blocked = true; };
      req.onupgradeneeded = () => { req.result.createObjectStore('v2-new'); };
      req.onsuccess = () => { window.__held = req.result; resolve({ ok: true, blocked, ms: Math.round(performance.now() - t0), version: req.result.version }); };
      req.onerror = () => resolve({ ok: false, blocked });
    }));
    check(up2.ok && up2.version === 2 && !up2.blocked, '标签页 B 把库升到新版本：标签页 A 收到 versionchange 立刻关库让路，B 没有被挡住', `${up2.ms} 毫秒`);
    const a2 = await A.evaluate(async () => ({
      toast: T2I.state.t2i.get().toast?.text ?? '', read: await H.fails(() => T2I.db.allAssets()),
      write: await H.fails(async () => { const im = await H.img(8, 8); await T2I.db.putAsset(H.meta({ id: 'after' }), im, im); }),
      action: await H.fails(() => T2I.assets.toggleFavorite(['tab-a'])), fav: T2I.state.t2i.get().assets[0].favorite,
    }));
    check(/另一个标签页里更新/.test(a2.toast) && /刷新本页/.test(a2.read?.message || '') && /刷新本页/.test(a2.write?.message || '') && /刷新本页/.test(a2.action?.message || '') && a2.fav === 0, '标签页 A：弹「已在另一个标签页里更新，请刷新本页」，之后的读写都明确报错，内存状态不变');
    // 标签页 C：旧版本的代码打开已经升过级的库
    const C = await open();
    const c = await C.evaluate(async () => { await T2I.state.boot(); return { mode: T2I.state.t2i.get().persistence, reason: T2I.db.dbInfo().reason, toast: T2I.state.t2i.get().toast?.text ?? '', ready: T2I.state.t2i.get().ready }; });
    check(c.mode === 'memory' && c.ready && /更新版本/.test(c.reason) && /请及时下载/.test(c.toast), '旧版本的页面打开新版本的库（VersionError）：不动库，退到内存并说明原因', c.reason);
    const kept = await B.evaluate(() => new Promise((resolve) => { const q = window.__held.transaction('assets').objectStore('assets').count(); q.onsuccess = () => resolve(q.result); }));
    check(kept === 1, '整个过程里库里的数据没有丢');
    check(errors.length === 0, '页面没有未捕获的错误', errors.join(' | '));
    await ctx.close();
  }

  // =========================================================================
  section('八、队列（对假上游）');
  {
    const { ctx, page, errors } = await openPage(browser, base);
    resetUpstream();
    const g0 = await page.evaluate(async () => {
      await T2I.state.boot();
      T2I.state.setPrefs({ concurrency: 3 });
      const empty = await T2I.queue.generate();
      const toast0 = T2I.state.t2i.get().toast?.text ?? '';
      T2I.state.setBody('{p}，白底');
      T2I.state.setBatch({ key: 'p', values: ['OK1 马克杯', 'OK2 花瓶', 'SLOW 台灯', 'TIMEOUT1 茶壶', 'FAIL 雨伞', 'OK3 FALLBACK 杯垫'] });
      T2I.state.setTier('2k'); T2I.state.setNegative('文字，水印');
      T2I.state.toggleModifier({ label: '柔光', text: '柔和的窗光' });
      const n0 = await T2I.queue.generate();
      const dialog = T2I.state.t2i.get().dialog;
      T2I.state.closeDialog();
      T2I.state.setPrefs({ complianceAck: true });
      const p1 = await T2I.assets.createProject('春季上新');
      T2I.state.setPrefs({ currentProjectId: p1.id });
      // 6 张超过确认阈值（queue.ts 的 CONFIRM_OVER）：先点一次取消，再点确定
      const waitAsk = () => new Promise((r) => { const t0 = Date.now(); const tick = () => { const c = T2I.state.t2i.get().confirm; if (c) r({ title: c.title, body: c.body }); else if (Date.now() - t0 > 4000) r(null); else setTimeout(tick, 20); }; tick(); });
      const refused = T2I.queue.generate();
      const asked = await waitAsk();
      T2I.state.answerConfirm(false);
      const nRefused = await refused;
      const jobsAfterRefuse = T2I.state.t2i.get().jobs.length;
      const going = T2I.queue.generate();
      await waitAsk();
      T2I.state.answerConfirm(true);
      const n = await going;
      const leave = !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
      return { empty, toast0, n0, dialog, n, leave, asked, nRefused, jobsAfterRefuse, over: T2I.queue.CONFIRM_OVER, jobs: H.jobs(), counts: T2I.queue.countJobs(T2I.state.t2i.get().jobs), pid: p1.id, history: T2I.state.t2i.get().lib.varHistory.p };
    });
    check(g0.empty === 0 && /提示词/.test(g0.toast0), '草稿为空时不入队，提示原因');
    check(g0.n0 === 0 && g0.dialog?.type === 'compliance', '没看过使用须知：打开须知弹窗，返回 0');
    check(g0.over === 4 && !!g0.asked && /将生成 6 张/.test(g0.asked.title) && /6 张/.test(g0.asked.body) && /按张计费/.test(g0.asked.body), '总张数超过 4（CONFIRM_OVER）先弹确认，写明张数和按张计费', g0.asked);
    check(g0.nRefused === 0 && g0.jobsAfterRefuse === 0, '确认框点取消：返回 0，一张都不入队');
    check(g0.n === 6 && eq(g0.jobs.map((j) => j.index), [0, 1, 2, 3, 4, 5]) && g0.jobs[0].prompt === 'OK1 马克杯，白底，柔和的窗光', '批量 6 行 × 1 张 = 入队 6 张；同一批按序号排，提示词已填变量、已接修饰词', g0.jobs[0].prompt);
    check(g0.counts.running === 3 && g0.counts.queued === 3, '并发 3：3 张进行，3 张排队');
    check(g0.leave, '有任务时离开页面会弹确认（beforeunload 被拦下）');
    check(g0.history && g0.history[0] === 'OK3 FALLBACK 杯垫' && g0.history.length === 5, '入队时把用过的变量值记进历史（最多 5 个）');

    // SLOW 那张开始跑以后取消它
    await page.waitForFunction(() => H.jobs().some((j) => /SLOW/.test(j.prompt) && j.status === 'running'), null, { timeout: 10000, polling: 50 });
    // 等假上游确实收到了这条请求再取消（请求还在路上就掐掉的话，服务端数不到这一次）
    for (let i = 0; i < 100 && !up.calls.some((c) => /SLOW/.test(c.prompt)); i++) await new Promise((r) => setTimeout(r, 30));
    await page.evaluate(() => { const j = T2I.state.t2i.get().jobs.find((x) => /SLOW/.test(x.params.prompt)); T2I.queue.cancelJob(j.id); });
    const mid = await page.evaluate(() => H.jobs().find((j) => /SLOW/.test(j.prompt)).status);
    check(mid === 'cancelled', '取消进行中的一张：状态立刻变「已取消」');
    const waiting = await page.waitForFunction(() => { const j = T2I.state.t2i.get().jobs.find((x) => /TIMEOUT1/.test(x.params.prompt)); return j.status === 'queued' && j.attempts === 1 && T2I.queue.isWaitingRetry(j.id) ? j.error : false; }, null, { timeout: 10000, polling: 30 }).then((h) => h.jsonValue());
    check(waiting && waiting.code === 'upstream_timeout' && /稍后自动再试一次/.test(waiting.message), '超时的那张回到排队等自动重试，卡片上有说明', waiting?.message);
    await waitIdle(page);
    const g1 = await page.evaluate(async () => {
      const S = T2I.state.t2i.get();
      const ledger = await T2I.db.ledgerBetween(0, Number.MAX_SAFE_INTEGER);
      const asset = S.assets[0];
      const image = await T2I.db.getImage(asset.id), thumb = await T2I.db.getThumb(asset.id);
      const fb = S.assets.find((a) => /FALLBACK/.test(a.params.prompt));
      return { jobs: H.jobs(), today: S.today, totals: S.totals, ledger: ledger.map((e) => e.status + ':' + (e.errorCode ?? '')), units: ledger.reduce((n, e) => n + e.units, 0),
        assets: S.assets.length, counts: await H.counts(), image: await T2I.imaging.imageSize(image), thumb: await T2I.imaging.imageSize(thumb), thumbType: thumb.type,
        meta: { w: asset.width, h: asset.height, native: asset.native, tier: asset.params.tier, hasImage: asset.hasImage, bytes: asset.bytes === image.size + thumb.size, model: asset.model, provider: asset.provider, title: asset.title, batch: asset.batchId, project: asset.projectId, seq: S.assets.map((a) => a.seq).sort((x, y) => x - y), negative: asset.params.negative, vars: asset.params.source.vars, mods: asset.params.source.modifiers.length },
        at2k: T2I.imaging.sizeAtTier(asset, '2k'), fallback: fb && fb.fallback, avg: S.prefs.avgMs, leave: !window.dispatchEvent(new Event('beforeunload', { cancelable: true })), persisted: typeof S.storage.persisted, bytes: S.storage.assetBytes };
    });
    const st = Object.fromEntries(g1.jobs.map((j) => [j.prompt.split(' ')[0], j]));
    check(up.max === 3, '假上游同时收到的请求最多 3 个（没有超过并发上限，也确实用满了）', `最多 ${up.max}`);
    check(st.OK1.status === 'done' && st.OK2.status === 'done' && st.OK3.status === 'done' && st.TIMEOUT1.status === 'done' && st.SLOW.status === 'cancelled' && st.FAIL.status === 'failed', '6 张的结局：4 张完成（含自动重试成功的 1 张）、1 张已取消、1 张失败');
    check(st.TIMEOUT1.attempts === 2 && up.seen.get('TIMEOUT1 茶壶，白底，柔和的窗光') === 2 && st.TIMEOUT1.error === null, '超时那张自动重试了一次并成功，错误说明已清掉');
    check(st.FAIL.attempts === 1 && st.FAIL.error.code === 'upstream_error' && /生图服务没有返回图片（HTTP 500）/.test(st.FAIL.error.message), '失败的那张不自动重试，原因是可读的中文', st.FAIL.error.message);
    for (let i = 0; i < 50 && up.aborted < 1; i++) await new Promise((r) => setTimeout(r, 30));
    check(up.aborted === 1, '取消时请求真的被掐断了（假上游看到连接关闭）');
    check(g1.ledger.length === 7 && g1.ledger.filter((s) => s.startsWith('ok')).length === 4 && g1.ledger.filter((s) => s === 'failed:upstream_timeout').length === 1 && g1.ledger.filter((s) => s === 'failed:upstream_error').length === 1 && g1.ledger.filter((s) => s === 'cancelled:aborted').length === 1 && g1.units === 4, '流水 7 条：成功 4、失败 2（含被自动重试的那次超时）、取消 1；点数只算成功的');
    check(g1.today.ok === 4 && g1.today.failed === 2 && g1.today.cancelled === 1 && g1.today.byTier['2k'] === 4 && g1.today.fallback === 1 && g1.totals.ok === 4 && g1.totals.days === 1, '当日汇总与累计和流水对得上；分档位、备用模型张数正确');
    check(g1.assets === 4 && g1.counts.assets === 4 && g1.counts.images === 4 && g1.counts.thumbs === 4, '4 张成片都进了资产库');
    check(eq(g1.image, { width: 1024, height: 1024 }) && g1.meta.w === 1024 && g1.meta.h === 1024 && eq(g1.meta.native, { width: 1024, height: 1024 }) && g1.meta.tier === '2k' && eq(g1.at2k, { width: 2048, height: 2048, upscaled: true }), '选的是 2K 档，库里存的是模型原生尺寸的底片（1024×1024），没有存放大后的 2048；查看时才按 2K 放大');
    check(Math.max(g1.thumb.width, g1.thumb.height) === 384 && g1.thumbType === 'image/jpeg' && g1.meta.bytes && g1.meta.hasImage, '缩略图长边 384 的 JPEG；bytes 是底片与缩略图之和');
    check(g1.meta.model === 'fake-image' && g1.meta.provider === 'fake' && g1.meta.project === g0.pid && g1.meta.negative === '文字，水印' && g1.meta.mods === 1 && g1.fallback === true && new Set(g1.meta.seq).size === 4, '元数据：模型、当前项目、反向词、修饰词、备用模型标记、流水号不重复');
    check(g1.avg !== 35000 && g1.avg < 35000 && !g1.leave, '平均耗时按 0.7 / 0.3 滑动更新；全部结束后离开页面不再拦', `avgMs ${g1.avg}`);

    // 重试、暂停、清理
    const g2 = await page.evaluate(async () => {
      const S = () => T2I.state.t2i.get();
      T2I.queue.retryFailed();
      const slow = S().jobs.find((x) => /SLOW/.test(x.params.prompt));
      T2I.queue.retryJob(slow.id);
      return { counts: T2I.queue.countJobs(S().jobs) };
    });
    check(g2.counts.running === 2 && g2.counts.failed === 0, 'retryFailed 与 retryJob：失败的、已取消的重新排队并开始');
    await waitIdle(page);
    const callsBefore = up.calls.length;
    const g3 = await page.evaluate(async () => {
      const S = () => T2I.state.t2i.get();
      const after = Object.fromEntries(H.jobs().map((j) => [j.prompt.split(' ')[0], j.status]));
      T2I.queue.setPaused(true);
      const asset = S().assets.find((a) => /OK1/.test(a.params.prompt));
      const n = await T2I.queue.again(asset.params, 2);
      await new Promise((r) => setTimeout(r, 700));
      const paused = { counts: T2I.queue.countJobs(S().jobs), paused: S().paused, order: S().jobs.slice(0, 2).map((j) => j.index), sameBatch: S().jobs[0].batchId === S().jobs[1].batchId && S().jobs[0].batchId !== S().jobs[2].batchId };
      return { after, n, paused };
    });
    check(g3.after.FAIL === 'failed' && g3.after.SLOW === 'done', '重试后：上游仍然出错的还是失败，之前取消的那张这次出来了');
    check(g3.n === 2 && g3.paused.paused && g3.paused.counts.queued === 2 && g3.paused.counts.running === 0 && up.calls.length === callsBefore, '暂停期间 again() 入队的 2 张不发请求');
    check(eq(g3.paused.order, [0, 1]) && g3.paused.sameBatch, '新的一批排在列表最前，是独立的批次');
    await page.evaluate(() => T2I.queue.setPaused(false));
    await waitIdle(page);
    const g4 = await page.evaluate(async () => {
      const S = () => T2I.state.t2i.get();
      const done = T2I.queue.countJobs(S().jobs);
      T2I.queue.clearFinished();
      const left = H.jobs().map((j) => j.status);
      // 全部取消
      T2I.state.setBatch(null); T2I.state.setBody('SLOW 全部取消'); T2I.state.setCount(4);
      await T2I.queue.generate();
      await new Promise((r) => setTimeout(r, 300));
      T2I.queue.cancelAll();
      const all = H.jobs().filter((j) => /全部取消/.test(j.prompt)).map((j) => j.status);
      await new Promise((r) => setTimeout(r, 300));
      return { done, left, all, assets: S().assets.length, today: S().today };
    });
    check(g4.done.done === 7 && eq(g4.left, ['failed']) && g4.assets === 7, '继续后 2 张出完；clearFinished 清掉完成的，失败的留着，资产不动');
    check(g4.all.length === 4 && g4.all.every((s) => s === 'cancelled') && g4.today.cancelled === 1 + 3, '全部取消：进行中的 3 张和排队的 1 张都停了；只有真正发出去的 3 张记了取消流水', `今日取消 ${g4.today.cancelled}`);

    // 参考图
    resetUpstream();
    const g5 = await page.evaluate(async () => {
      const S = () => T2I.state.t2i.get();
      await T2I.state.setReference(await H.img(1600, 1200, '#36a'), '参考.png');
      const ref = S().draft.reference;
      await T2I.state.setReference(new Blob(['不是图片'], { type: 'text/plain' }));
      const bad = { toast: S().toast?.text ?? '', still: S().draft.reference === ref };
      T2I.state.setBody('OK 参考图模式'); T2I.state.setCount(2); T2I.state.setTier('1k');
      const n = await T2I.queue.generate();
      await new Promise((resolve) => { const t = setInterval(() => { if (H.idle()) { clearInterval(t); resolve(); } }, 50); });
      const made = S().assets.filter((a) => /参考图模式/.test(a.params.prompt));
      const stored = await T2I.db.getRef(made[0].params.refId);
      const refs = (await H.counts()).refs;
      await T2I.state.setReference(null);
      T2I.state.clearDraft(); T2I.state.dismissToast();
      await T2I.state.loadParams(made[0].params, true);
      const d = S().draft;
      const again = await T2I.queue.again(made[0].params);
      await new Promise((resolve) => { const t = setInterval(() => { if (H.idle()) { clearInterval(t); resolve(); } }, 50); });
      await T2I.assets.purge(S().assets.filter((a) => /参考图模式/.test(a.params.prompt)).map((a) => a.id));
      return { ref: ref && [ref.name, ref.width, ref.height], bad, n, same: made.length === 2 && made[0].params.refId === made[1].params.refId, stored: stored && [stored.width, stored.height, stored.blob.type], refs,
        back: d.reference && [d.reference.width, d.reference.height], body: d.body, tier: d.tier, again, refsAfter: (await H.counts()).refs };
    });
    check(eq(g5.ref, ['参考.png', 1600, 1200]) && /读不出这张图片/.test(g5.bad.toast) && g5.bad.still, 'setReference：读出尺寸；不是图片时提示，原来的参考图不动');
    check(g5.n === 2 && up.calls.filter((c) => c.hasRef).length === 3 && g5.same && eq(g5.stored, [1024, 768, 'image/jpeg']) && g5.refs === 1, '带参考图生成：请求里带了参考图；库里存一份长边 1024 的 JPEG，这一批共用一个 refId');
    check(eq(g5.back, [1024, 768]) && g5.body === 'OK 参考图模式' && g5.tier === '1k' && g5.again === 1, 'loadParams(p, true) 把参数和参考图回填编辑器；again() 按 refId 取回参考图再出一张');
    check(g5.refsAfter === 0, '引用它的资产都彻底删除后，参考图也清掉了');

    // 套用并生成：模板详情里的按钮走的就是 applyTemplate 再 generate
    resetUpstream();
    const tg = await page.evaluate(async () => {
      const S = () => T2I.state.t2i.get();
      T2I.state.clearDraft(); T2I.state.dismissToast(); T2I.state.setCount(1);
      const tpl = { id: 'ecom-01', title: '纯白底标准主图', use: '平台主图', prompt: 'OK {product}，纯白背景，居中', negative: '水印', ratio: '3:4', tags: ['主图'], vars: [{ key: 'product', label: '产品', default: '保温杯' }] };
      const applied = await T2I.state.applyTemplate(tpl);
      const n = await T2I.queue.generate();
      await new Promise((resolve) => { const t = setInterval(() => { if (H.idle()) { clearInterval(t); resolve(); } }, 50); });
      const a = S().assets[0];
      const image = await T2I.db.getImage(a.id);
      const hit = T2I.assets.filterAssets(S().assets, { ...T2I.assets.EMPTY_FILTER, templateId: 'ecom-01' }).length;
      return { applied, n, prompt: a.params.prompt, tplId: a.params.source.templateId, title: a.title, preset: a.params.presetId, negative: a.params.negative, size: await T2I.imaging.imageSize(image), dims: [a.width, a.height], recent: S().lib.recent[0], hit };
    });
    check(tg.applied && tg.n === 1 && tg.prompt.startsWith('OK 保温杯，纯白背景，居中') && up.calls[0].prompt === tg.prompt && eq(up.calls[0].ratio, { w: 3, h: 4 }) && up.calls[0].negative === '水印',
      '套用并生成：套用模板后直接生成，不填变量用默认值；发给上游的是填好的提示词、模板的画幅和反向词', tg.prompt);
    check(tg.tplId === 'ecom-01' && tg.title === '纯白底标准主图' && tg.preset === '3:4' && tg.recent === 'ecom-01' && tg.hit === 1, '出来的资产记着模板来源，标题取模板名，能按模板筛出来；模板进了最近使用');
    check(eq(tg.size, { width: 768, height: 1024 }) && eq(tg.dims, [768, 1024]), '上游给 1024×1024、画幅 3:4：底片居中裁成 768×1024 存库（只裁不放大）');

    // 完成提醒：页面在后台时改标题，回到前台恢复
    const g6 = await page.evaluate(async () => {
      const title0 = document.title;
      let vis = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
      T2I.state.setBody('OK 后台出图'); T2I.state.setCount(2);
      await T2I.queue.generate();
      await new Promise((resolve) => { const t = setInterval(() => { if (H.idle()) { clearInterval(t); resolve(); } }, 50); });
      const hiddenTitle = document.title;
      vis = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      return { title0, hiddenTitle, back: document.title };
    });
    check(g6.hiddenTitle === '(2) 出图完成' && g6.back === g6.title0, '页面在后台时一批出完：标题变成「(2) 出图完成」，回到页面后恢复', `${g6.hiddenTitle} → ${g6.back}`);

    // 刷新：任务不恢复，已出的图都在
    const before = await page.evaluate(() => ({ assets: T2I.state.t2i.get().assets.length, today: T2I.state.t2i.get().today }));
    await page.reload();
    await page.waitForFunction(() => typeof window.T2I === 'object');
    const g7 = await page.evaluate(async () => { await T2I.state.boot(); const S = T2I.state.t2i.get(); return { jobs: S.jobs.length, assets: S.assets.length, today: S.today, draft: S.draft.body, ack: S.prefs.complianceAck }; });
    check(g7.jobs === 0 && g7.assets === before.assets && eq(g7.today, before.today), '刷新后：队列是空的（任务只在内存），已出的图和今日用量都在', `${g7.assets} 张`);
    check(g7.draft === 'OK 后台出图' && g7.ack === true, '草稿和「已看过须知」刷新后还在');
    check(errors.length === 0, '页面没有未捕获的错误', errors.join(' | '));
    await ctx.close();
  }

  // =========================================================================
  section('九、导出：尺寸、格式、角标、元数据、打包');
  {
    const { ctx, page, errors } = await openPage(browser, base);
    const x = await page.evaluate(async () => {
      const S = () => T2I.state.t2i.get();
      await T2I.state.boot();
      const p = await T2I.assets.createProject('春季上新');
      const image = await H.img(200, 200, '#2a6'), thumb = await T2I.imaging.makeThumb(image);
      const at = new Date(2026, 10, 15, 14, 2, 33).getTime();
      const mk = (over) => H.meta(Object.assign({ width: 200, height: 200, native: { width: 200, height: 200 }, createdAt: at, projectId: p.id, title: '新品/主图', bytes: image.size + thumb.size }, over));
      const a1 = mk({ seq: 1 }), a2 = mk({ seq: 1 }), a3 = mk({ seq: 3 });
      for (const m of [a1, a2, a3]) await T2I.db.putAsset(m, image, thumb);
      await T2I.state.reloadFromDb();
      await T2I.assets.slim([a3.id]);
      const out = {};

      // 单张：PNG、按资产档位（1K = 底片本身）、不带提示词
      const one = await T2I.exporter.renderAsset(S().assets.find((a) => a.id === a1.id), { ...T2I.prefs.DEFAULT_PREFS.exportOptions, embedMeta: false });
      const oneText = await T2I.imaging.readEmbeddedText(one.blob);
      out.one = { name: one.name, type: one.blob.type, size: await T2I.imaging.imageSize(one.blob), dims: [one.width, one.height], up: one.upscaled, keys: Object.keys(oneText).sort(), label: JSON.parse(oneText.AIGC).Label };

      // 放大到 2K 档的像素（这里底片 200，按 px 导出 400×400）、JPEG、带角标
      const opts = { format: 'jpeg', quality: 0.8, size: { kind: 'px', width: 400, height: 400 }, embedMeta: true, aiBadge: true, manifest: true, pattern: '{项目}_{标题}_{日期}_{序号}' };
      const plain = await T2I.imaging.renderTo(image, 400, 400, 'jpeg', 0.8);
      const badged = await T2I.imaging.stampAiBadge(plain, 'jpeg', 0.8);
      const px = async (blob) => { const bm = await createImageBitmap(blob); const c = document.createElement('canvas'); c.width = bm.width; c.height = bm.height; const g = c.getContext('2d'); g.drawImage(bm, 0, 0); return g.getImageData(0, 0, c.width, c.height); };
      const A = await px(plain), B = await px(badged);
      let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1, white = 0;
      for (let y = 0; y < 400; y++) for (let x2 = 0; x2 < 400; x2++) {
        const i = (y * 400 + x2) * 4;
        if (Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]) > 60) { minX = Math.min(minX, x2); minY = Math.min(minY, y); maxX = Math.max(maxX, x2); maxY = Math.max(maxY, y); }
        if (B.data[i] > 235 && B.data[i + 1] > 235 && B.data[i + 2] > 235 && x2 > 300 && y > 340) white++;
      }
      // 角标里白色笔画的上下范围 = 文字高度
      let top = 1e9, bottom = -1;
      for (let y = minY; y <= maxY; y++) for (let x2 = minX; x2 <= maxX; x2++) { const i = (y * 400 + x2) * 4; if (B.data[i] > 200 && B.data[i + 1] > 200 && B.data[i + 2] > 200 && A.data[i] < 200) { top = Math.min(top, y); bottom = Math.max(bottom, y); } }
      out.badge = { box: [minX, minY, maxX, maxY], textH: bottom - top + 1, white };

      // 批量：两张重名的 + 一张已瘦身的
      window.__zips.length = 0; window.__downloads.length = 0;
      const progress = [];
      const res = await T2I.exporter.downloadAssets([a1.id, a2.id, a3.id, '不存在'], opts, (d, t) => progress.push(d + '/' + t));
      const files = await T2I.zip.readZip(window.__zips[0], { verify: true });
      const jpgs = files.filter((f) => f.name.endsWith('.jpg'));
      const csv = await files.find((f) => f.name === '清单.csv').blob.text();
      const csvBytes = new Uint8Array(await files.find((f) => f.name === '清单.csv').blob.arrayBuffer());
      const text = await T2I.imaging.readEmbeddedText(jpgs[0].blob);
      out.batch = { res, progress: progress[progress.length - 1], zipName: window.__downloads[0], names: files.map((f) => f.name), sizes: await Promise.all(jpgs.map((f) => T2I.imaging.imageSize(f.blob))),
        bom: [csvBytes[0], csvBytes[1], csvBytes[2]], csvLines: csv.trim().split('\r\n').length, csvHas: csv.includes('400×400') && csv.includes('是'), prompt: JSON.parse(text['xinghui:params']).prompt, aigc: !!text.AIGC,
        downloaded: S().assets.filter((a) => a.downloadedAt > 0).length, dbDownloaded: (await T2I.db.allAssets()).filter((a) => a.downloadedAt > 0).length, savedFormat: S().prefs.exportOptions.format, savedBadge: S().prefs.exportOptions.aiBadge };

      // 一张：直接下载，不打包
      window.__zips.length = 0; window.__downloads.length = 0;
      const single = await T2I.exporter.downloadAssets([a1.id], { ...opts, format: 'png', aiBadge: false, size: { kind: 'asset' } });
      out.single = { res: single, zips: window.__zips.length, name: window.__downloads[0] };
      // 已瘦身的单张、提前取消
      const slimOnly = await T2I.exporter.downloadAssets([a3.id], opts);
      const ctl = new AbortController(); ctl.abort();
      window.__downloads.length = 0;
      const aborted = await T2I.exporter.downloadAssets([a1.id, a2.id], opts, undefined, ctl.signal);
      out.edge = { slimOnly, slimErr: (await H.fails(() => T2I.exporter.renderAsset(S().assets.find((a) => a.id === a3.id), opts)))?.message, aborted, abortedDownloads: window.__downloads.length };
      await T2I.usage.record({ jobId: 'j', batchId: 'b', status: 'ok', tier: '1k', model: 'm', provider: 'p', fallback: false, ms: 1000, errorCode: null });
      await T2I.exporter.downloadLedgerCsv(0, 0);
      out.ledgerName = window.__downloads[window.__downloads.length - 1];
      const lblob = window.__csvs[window.__csvs.length - 1];
      const lcsv = await lblob.text();                       // text() 会吃掉 BOM，BOM 另外按字节看
      const lhead = new Uint8Array(await lblob.slice(0, 3).arrayBuffer());
      out.ledgerCsv = { bom: lhead[0] === 0xef && lhead[1] === 0xbb && lhead[2] === 0xbf, lines: lcsv.trim().split(String.fromCharCode(13, 10)), n: (await T2I.db.ledgerBetween(0, Number.MAX_SAFE_INTEGER)).length };
      window.__csvs.length = 0;
      await T2I.exporter.downloadLedgerCsv(Date.now() + 86400000, Date.now() + 2 * 86400000);
      out.ledgerEmpty = (await window.__csvs[0].text()).trim().split(String.fromCharCode(13, 10)).length;
      return out;
    });
    check(x.one.name === '春季上新_新品_主图_20261115_0001.png' && x.one.type === 'image/png' && eq(x.one.size, { width: 200, height: 200 }) && eq(x.one.dims, [200, 200]) && x.one.up === false, '单张 PNG、1K：像素与底片一致，文件名符合命名规则（/ 换成 _）', x.one.name);
    check(eq(x.one.keys, ['AIGC', 'Software']) && x.one.label === '1', '关掉「带提示词信息」：文件里没有提示词，仍有 AI 生成标识字段');
    check(x.badge.box[2] >= 380 && x.badge.box[3] >= 380 && x.badge.box[0] > 200 && x.badge.box[1] > 300 && x.badge.white > 50, '角标画在右下角，带半透明底、白色文字', `范围 ${x.badge.box.join(',')}`);
    check(x.badge.textH >= 400 * 0.05 && x.badge.textH <= 400 * 0.09, '角标文字高度不低于最短边的 5%', `${x.badge.textH} 像素 / 最短边 400`);
    check(eq(x.batch.res, { ok: 2, failed: 0, skipped: 1 }) && x.batch.progress === '2/2' && /^星绘出图-\d{8}-\d{4}\.zip$/.test(x.batch.zipName), '批量下载 3 张（1 张已瘦身）：打成一个 ZIP，成功 2、跳过 1，有进度', x.batch.zipName);
    check(eq(x.batch.names, ['春季上新_新品_主图_20261115_0001.jpg', '春季上新_新品_主图_20261115_0001-2.jpg', '清单.csv']), 'ZIP 里 2 张图加一份清单；同批重名的加了 -2', x.batch.names.join(' | '));
    check(x.batch.sizes.every((s) => s.width === 400 && s.height === 400), '按平台像素导出：文件正好 400×400');
    check(eq(x.batch.bom, [0xef, 0xbb, 0xbf]) && x.batch.csvLines === 3 && x.batch.csvHas, '清单.csv：UTF-8 带 BOM，表头加每张一行，写明尺寸和是否放大');
    check(/一只陶瓷马克杯/.test(x.batch.prompt) && x.batch.aigc, '打开「带提示词信息」：JPEG 的注释段里能读回提示词，AI 生成标识也在');
    check(x.batch.downloaded === 2 && x.batch.dbDownloaded === 2 && x.batch.savedFormat === 'jpeg' && x.batch.savedBadge === true, '下载过的资产写了 downloadedAt（库里也有）；导出设置记进了 prefs');
    check(eq(x.single.res, { ok: 1, failed: 0, skipped: 0 }) && x.single.zips === 0 && /\.png$/.test(x.single.name), '只下一张时直接下载图片，不打包', x.single.name);
    check(eq(x.edge.slimOnly, { ok: 0, failed: 0, skipped: 1 }) && /已经瘦身/.test(x.edge.slimErr || '') && x.edge.aborted.ok === 0 && x.edge.abortedDownloads === 0, '已瘦身的跳过并说明；开始前就取消的什么都不下载');
    check(/^星绘用量流水-\d{8}-\d{4}\.csv$/.test(x.ledgerName || ''), '流水导出成 CSV', x.ledgerName);
    check(x.ledgerCsv.bom && x.ledgerCsv.lines.length === x.ledgerCsv.n + 1 && x.ledgerCsv.lines[0].startsWith('时间,状态,档位,点数,模型') && x.ledgerCsv.lines[1].includes(',成功,1K,1,m,p,否,1,') && x.ledgerEmpty === 1,
      '流水 CSV 的内容：带 BOM，表头加每次尝试一行（时间、状态、档位、模型、耗时）；时间范围里没有流水时只有表头', x.ledgerCsv.lines[1]);
    check(errors.length === 0, '页面没有未捕获的错误', errors.join(' | '));
    await ctx.close();
  }

  await browser.close();
  server.close();
  rmSync(outDir, { recursive: true, force: true });
  console.log(`\n共 ${total} 项，${failures ? `${failures} 项没过` : '全部通过'}`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
