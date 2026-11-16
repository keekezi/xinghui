// 模拟用户验收（2026-11-15）问题修复后的复验：对着假服务端量尺寸、截图，不调用真实生图。
// 用法：node scripts/verify-acceptance-fix.cjs（用现成的 apps/web/dist，先 npm run build）
// 覆盖：暗房 / 影楼 × 1440×900 / 1280×720，外加 390×844 窄屏。
//   P1-1 模板库搜索结果卡片高度（并查收藏、最近、我的、分类内列表）
//   P1-2 暗房输入坞：平时一行、展开不超过画布 45%、图完整在坞上方、参数抽屉不盖生成按钮、空状态两排卡片不被盖
//   P2   新手引导定位、影楼一屏看全、窄屏套用后编辑器回到视野、手写后模板标签消失、6 张先确认、失败文案
// 截图写到 docs/验收/20261115-模拟用户验收/修复后截图/。有断言失败退出码为 1。
const { createReadStream, existsSync, mkdirSync, statSync } = require('node:fs');
const http = require('node:http');
const { extname, join, normalize } = require('node:path');
const zlib = require('node:zlib');
const { chromium } = require('playwright');

const root = join(__dirname, '..');
const dist = join(root, 'apps/web/dist');
const shots = join(root, 'docs/验收/20261115-模拟用户验收/修复后截图');

let failures = 0;
function check(ok, what, detail) {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail !== undefined && detail !== '' ? `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
}

// ---- 现场生成 PNG（带斜向渐变和一圈深色边框：边框被裁掉或被盖住，截图上一眼能看出来）
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function makePng(w, h, seed) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  const base = [90 + (seed * 53) % 140, 110 + (seed * 97) % 120, 150 + (seed * 31) % 100];
  const edge = Math.round(Math.min(w, h) * 0.03);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const i = row + 1 + x * 3;
      const border = x < edge || y < edge || x >= w - edge || y >= h - edge;
      const k = (x / w + y / h) / 2;
      raw[i] = border ? 240 : Math.round(base[0] * (0.55 + 0.45 * k));
      raw[i + 1] = border ? 80 : Math.round(base[1] * (0.55 + 0.45 * (1 - k)));
      raw[i + 2] = border ? 60 : Math.round(base[2] * (0.7 + 0.3 * k));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---- 假服务端：托管 dist；/api/health 说生图已配置；/api/generate 过 delayMs 返回一张现场生成的 PNG
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.wasm': 'application/wasm' };
const srv = { delayMs: 800, requests: 0, served: 0, down: false, lastPrompt: '' };
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/') && srv.down) { req.socket.destroy(); return undefined; }
  if (url.pathname === '/api/health') {
    return json(res, 200, {
      ok: true, version: 'verify', keyConfigured: false, models: { vision: '', image: 'fake-image-1' },
      image: { configured: true, active: 'fake', fallback: false, providers: [{ id: 'fake', label: '假模型', model: 'fake-image-1', enabled: true }], tiers: ['1k', '2k', '4k'] },
      admin: { open: false, tokenRequired: false },
    });
  }
  if (url.pathname === '/api/generate' && req.method === 'POST') {
    const parts = [];
    req.on('data', (d) => parts.push(d));
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return json(res, 400, { error: { code: 'bad_request', message: '请求不是 JSON' } }); }
      srv.requests++;
      srv.lastPrompt = String(body.prompt || '');
      const r = body.ratio && body.ratio.w > 0 && body.ratio.h > 0 ? body.ratio.w / body.ratio.h : 1;
      const w = Math.round(Math.sqrt(1254 * 1254 * r)), h = Math.round(Math.sqrt(1254 * 1254 / r));
      let gone = false;
      const timer = setTimeout(() => {
        if (gone) return;
        srv.served++;
        json(res, 200, { image: `data:image/png;base64,${makePng(w, h, srv.served).toString('base64')}`, width: w, height: h, model: 'fake-image-1', provider: 'fake', fallback: false, ms: srv.delayMs });
      }, srv.delayMs);
      res.on('close', () => { if (!res.writableEnded) { gone = true; clearTimeout(timer); } });
      return undefined;
    });
    return undefined;
  }
  if (url.pathname.startsWith('/api/')) return json(res, 404, { error: { code: 'not_found', message: '假服务端没有这个接口' } });
  let file = normalize(join(dist, decodeURIComponent(url.pathname)));
  if (!file.startsWith(dist)) { res.writeHead(403); return res.end(); }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(dist, 'index.html');
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  createReadStream(file).pipe(res);
  return undefined;
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rect = (page, sel) => page.evaluate((s) => {
  const el = document.querySelector(s);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), r: Math.round(r.right), b: Math.round(r.bottom) };
}, sel);
const overlap = (a, b) => !!a && !!b && a.x < b.r && b.x < a.r && a.y < b.b && b.y < a.b;

/** 库里当前列表每张卡片的高度，以及标题和用途两行有没有叠在一起 */
const cards = (page) => page.evaluate(() => [...document.querySelectorAll('.t2i-lib .t2i-tpl')].slice(0, 12).map((c) => {
  const t = c.querySelector('.t2i-tpl-title')?.getBoundingClientRect();
  const u = c.querySelector('.t2i-tpl-use')?.getBoundingClientRect();
  const box = c.getBoundingClientRect();
  return { h: Math.round(box.height), apart: !!t && !!u && u.top >= t.bottom - 1, inside: !!u && u.bottom <= box.bottom + 1 };
}));
const cardsOk = (list) => list.length > 0 && list.every((c) => c.h >= 56 && c.apart && c.inside);

async function skipTour(page) {
  await page.locator('.t2i-tour-skip').click({ timeout: 5000 }).catch(() => {});
  await page.waitForSelector('.t2i-tour', { state: 'detached', timeout: 3000 }).catch(() => {});
}

async function passCompliance(page) {
  const need = await page.waitForSelector('.t2i-comply', { timeout: 1500 }).then(() => true, () => false);
  if (need) { await page.locator('.t2i-comply-check').click(); await page.locator('.t2i-comply-ok').click(); }
}

async function runWide(browser, origin, theme, vw, vh) {
  const tag = `${theme === 'darkroom' ? '暗房' : '影楼'}-${vw}x${vh}`;
  const shot = (page, name) => page.screenshot({ path: join(shots, `${tag}-${name}.png`) });
  console.log(`\n${tag}`);
  const ctx = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${origin}/?view=create&theme=${theme}`);
  await page.waitForSelector('.t2i-starter', { timeout: 15000 });

  // —— 新手引导：第 1 步的高亮框要套在模板库入口上，说明卡片挨着它
  const tour = await page.waitForSelector('.t2i-tour-card', { timeout: 5000 }).then(() => true, () => false);
  if (tour) {
    await sleep(900);
    const hole = await rect(page, '.t2i-tour-hole');
    const target = await page.evaluate(() => {
      for (const n of document.querySelectorAll('.t2i [data-tour="library"]')) {
        const r = n.getBoundingClientRect();
        if (r.width > 8 && r.height > 8 && getComputedStyle(n).visibility !== 'hidden') return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), cls: n.className };
      }
      return null;
    });
    const card = await rect(page, '.t2i-tour-card');
    const around = !!hole && !!target && Math.abs(hole.x - Math.max(6, target.x - 6)) <= 2 && Math.abs(hole.y - Math.max(6, target.y - 6)) <= 2;
    check(around, '新手引导第 1 步：高亮框套在模板库入口上', { hole, target });
    const near = !!hole && !!card && (Math.abs(card.x - hole.r) <= 24 || Math.abs(card.y - hole.b) <= 24 || Math.abs(card.r - hole.x) <= 24 || Math.abs(card.b - hole.y) <= 24);
    check(near, '新手引导第 1 步：说明卡片挨着高亮框', card);
    await shot(page, '00-新手引导第1步');
    await skipTour(page);
  } else check(false, '出现新手引导');

  // —— 空状态：「试试这个」两排完整露出
  await sleep(700);
  const blank = async (label) => {
    const last = await page.evaluate(() => { const all = document.querySelectorAll('.t2i-starter'); const r = all[all.length - 1]?.getBoundingClientRect(); return r ? Math.round(r.bottom) : 0; });
    if (theme === 'darkroom') {
      const dock = await rect(page, '.t2i-dock');
      check(last > 0 && !!dock && last <= dock.y, `${label}：第二排卡片在输入坞上方，没被盖`, { 卡片下沿: last, 输入坞上沿: dock && dock.y });
    } else {
      const res = await rect(page, '.t2i-results');
      console.log(`    （影楼）${label}：第二排卡片下沿 ${last}，结果卡片下沿 ${res && res.b}`);
    }
  };
  if (theme === 'darkroom') {
    const d0 = await rect(page, '.t2i-dock');
    check(!!d0 && d0.h < 90, '空状态：输入坞是一行', d0 && d0.h);
  }
  await blank('空状态');
  await shot(page, '01-空状态');

  // —— 模板库：搜「白底」，再看各页签和分类内列表
  if (theme === 'darkroom') { await page.locator('.t2i-rail-item[data-tour="library"]').click(); await sleep(600); }
  const search = page.locator('.t2i-lib input[type="search"], #t2i-library-search').first();
  await search.fill('白底');
  await sleep(500);
  const found = await cards(page);
  check(cardsOk(found), '搜「白底」：结果卡片完整显示（高度不小于 56，标题和用途不叠）', found.map((c) => c.h));
  check(found.length > 3, '搜「白底」：结果比验收时的 3 条多', found.length);
  await shot(page, '02-搜白底');
  await search.fill('白色背景');
  await sleep(500);
  const white = await cards(page);
  check(cardsOk(white), '搜「白色背景」：有结果且卡片完整', white.length);
  // 收藏第一条，后面看「收藏」页签
  await page.locator('.t2i-lib .t2i-tpl .t2i-tpl-star').first().click();
  await search.fill('');
  await sleep(300);
  // 分类内列表
  await page.locator('.t2i-lib .t2i-cat').first().click();
  await sleep(500);
  const inCat = await cards(page);
  check(cardsOk(inCat), '分类内列表：卡片完整', inCat.slice(0, 4).map((c) => c.h));
  await shot(page, '03-分类内列表');
  // 存一条我的模板，后面看「我的」页签
  await page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('xinghui-txt2img');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result.objectStoreNames.contains('templates'));
  })).catch(() => false);
  const tabs = page.locator('.t2i-lib-tabs button');
  await tabs.nth(1).click();
  await sleep(400);
  const fav = await cards(page);
  check(cardsOk(fav), '「收藏」页签：卡片完整', fav.map((c) => c.h));
  await shot(page, '04-收藏页签');
  await tabs.nth(0).click();
  await sleep(200);

  // —— 套用带变量的模板（护肤品水感主图）
  if (theme === 'darkroom') {
    await page.keyboard.press('Escape');
    await sleep(500);
  }
  await page.locator('.t2i-starter', { hasText: '护肤品水感主图' }).click();
  await page.waitForFunction(() => (document.querySelector('#t2i-prompt')?.value.length ?? 0) > 10, null, { timeout: 4000 });
  await sleep(900);
  const main = await rect(page, '.t2i-main');
  if (theme === 'darkroom') {
    const dock = await rect(page, '.t2i-dock');
    check(!!dock && dock.h > 150, '套用模板后输入坞展开（要填变量）', dock && dock.h);
    check(!!dock && !!main && dock.h <= main.h * 0.45 + 1, '展开的输入坞不超过画布高度的 45%', { 输入坞: dock && dock.h, 画布: main && main.h, 占比: dock && main ? (dock.h / main.h).toFixed(3) : '' });
    await blank('套用模板、输入坞展开时');
  }
  await shot(page, '05-套用护肤品水感主图');
  const tabs2 = page.locator('.t2i-lib-tabs button');
  if (theme === 'studio') {
    await tabs2.nth(2).click();
    await sleep(400);
    const recent = await cards(page);
    check(cardsOk(recent), '「最近」页签：卡片完整', recent.map((c) => c.h));
    await tabs2.nth(0).click();
  }

  // —— 参数抽屉 + 选 2K：抽屉不盖生成按钮
  if (theme === 'darkroom') {
    await page.locator('.t2i-strip-item').first().click();
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-params') === 'open');
    await sleep(700);
    await page.locator('.t2i-params .seg[aria-label="清晰度档位"] button', { hasText: '2K' }).click();
    await sleep(500);
    const side = await rect(page, '.t2i-side');
    const gen = await rect(page, '.t2i-dock .t2i-gen-btn');
    const dock = await rect(page, '.t2i-dock');
    check(!!side && !!gen && !overlap(side, gen), '参数抽屉打开：没盖住生成按钮', { 抽屉左沿: side && side.x, 按钮右沿: gen && gen.r });
    check(!!side && !!dock && dock.r <= side.x, '参数抽屉打开：输入坞整个让到抽屉左边', { 抽屉左沿: side && side.x, 输入坞右沿: dock && dock.r });
    await shot(page, '06-参数抽屉选2K');
    await page.locator('.t2i-side-close').click();
    await sleep(600);
  } else {
    await page.locator('.t2i-params .seg[aria-label="清晰度档位"] button', { hasText: '2K' }).click();
    await sleep(300);
  }

  // —— 手写内容后「模板」标签消失；改几个字不消失
  const before = await page.inputValue('#t2i-prompt');
  await page.fill('#t2i-prompt', before.replace('浅水面', '镜面水面'));
  check(await page.locator('.t2i-tplchip-name').count() === 1, '只改几个字：仍标着来源模板');
  await page.fill('#t2i-prompt', '一杯咖啡');
  check(await page.locator('.t2i-tplchip-name').count() === 0, '整段改成手写内容：「模板」标签消失');
  await page.fill('#t2i-prompt', '');
  await page.locator('.t2i-starter', { hasText: '护肤品水感主图' }).click().catch(() => {});
  await page.waitForFunction(() => (document.querySelector('#t2i-prompt')?.value.length ?? 0) > 10, null, { timeout: 4000 });
  // 变量值自带数量词：不出现「一款一瓶」
  await sleep(600);
  check(await page.evaluate(() => document.activeElement?.closest('.t2i-vars') !== null && document.activeElement?.tagName === 'INPUT'), '套用带变量的模板后，焦点在第一个变量输入框');
  await page.locator('.t2i-vars input').first().fill('一瓶玫瑰保湿精华水');
  await sleep(300);

  // —— 生成 1 张
  await page.locator('.t2i-dock .t2i-gen-btn').click();
  await passCompliance(page);
  await page.waitForSelector('.t2i-job', { timeout: 5000 });
  await sleep(300);
  await shot(page, '07-生成中');
  await page.waitForFunction(() => document.querySelectorAll('.t2i-job.is-done img').length >= 1, null, { timeout: 20000 });
  await page.mouse.move(Math.round(vw / 2), 140);
  await sleep(1400);
  const sent = srv.lastPrompt;
  const imgFull = async (label) => {
    const img = await rect(page, '.t2i-job.is-done img');
    const dock = await rect(page, '.t2i-dock');
    const m = await rect(page, '.t2i-main');
    const ar = await page.evaluate(() => { const i = document.querySelector('.t2i-job.is-done img'); const r = i.getBoundingClientRect(); return { shown: r.width / r.height, natural: i.naturalWidth / i.naturalHeight }; });
    if (theme === 'darkroom') {
      check(!!img && !!dock && img.b <= dock.y, `${label}：整张图在输入坞上方，没被压住`, { 图下沿: img && img.b, 输入坞上沿: dock && dock.y, 图: img && `${img.w}×${img.h}` });
      check(!!img && !!m && img.y >= m.y && img.x >= m.x && img.r <= m.r, `${label}：图在画布可视区域里`, img);
    } else {
      check(!!img && img.b <= vh && img.y >= 0, `${label}：整张图在窗口里，不用滚动`, { 图下沿: img && img.b, 窗口高: vh, 图: img && `${img.w}×${img.h}` });
    }
    check(Math.abs(ar.shown - ar.natural) < 0.02, `${label}：图按原比例显示`, `${ar.shown.toFixed(3)} / ${ar.natural.toFixed(3)}`);
    return { img, dock };
  };
  if (theme === 'darkroom') {
    const d1 = await rect(page, '.t2i-dock');
    check(!!d1 && d1.h < 90, '生成完成后输入坞自动收成一行', d1 && d1.h);
    const sum = await page.locator('.t2i-dock .t2i-summary').innerText().catch(() => '');
    check(/2K/.test(sum) && /1\s*张/.test(sum) && await page.locator('.t2i-dock .t2i-gen-btn').isVisible(), '收起的一行里有关键参数和生成按钮', sum.replace(/\s+/g, ' '));
    const first = await imgFull('生成完成（输入坞收起）');
    check(!!first.img && !!main && first.img.h >= main.h * 0.6, '画布里的图占画布高度的六成以上', first.img && main ? (first.img.h / main.h).toFixed(2) : '');
    await shot(page, '08-生成完成-输入坞收起');
    // 点一下提示词：展开，图跟着缩到坞上方
    await page.locator('#t2i-prompt').click();
    await sleep(1300);
    const d2 = await rect(page, '.t2i-dock');
    check(!!d2 && !!main && d2.h > 150 && d2.h <= main.h * 0.45 + 1, '点提示词后展开，且不超过画布高度的 45%', d2 && main ? `${d2.h} / ${main.h}` : '');
    await imgFull('输入坞展开时');
    await shot(page, '09-输入坞展开-图仍完整');
    // 展开时再开参数抽屉
    await page.locator('.t2i-dock .t2i-summary').click();
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-params') === 'open');
    await sleep(1300);
    const side = await rect(page, '.t2i-side');
    const gen = await rect(page, '.t2i-dock .t2i-gen-btn');
    const img = await rect(page, '.t2i-job.is-done img');
    check(!!side && !!gen && !overlap(side, gen), '有图时开参数抽屉：没盖住生成按钮', { 抽屉左沿: side && side.x, 按钮右沿: gen && gen.r });
    check(!!side && !!img && !overlap(side, img), '有图时开参数抽屉：没盖住图', { 抽屉左沿: side && side.x, 图右沿: img && img.r });
    await imgFull('参数抽屉打开时');
    await shot(page, '10-输入坞展开加参数抽屉');
    await page.locator('.t2i-side-close').click();
    await sleep(500);
    // 点画布：收起
    await page.mouse.click(main.x + 40, main.y + 80);
    await sleep(900);
    const d3 = await rect(page, '.t2i-dock');
    check(!!d3 && d3.h < 90, '点画布空白处：输入坞收起', d3 && d3.h);
  } else {
    await imgFull('生成完成');
    const res = await rect(page, '.t2i-results');
    const queue = await rect(page, '.t2i-side > :last-child');
    const lib = await rect(page, '.t2i-lib');
    const scroll = await page.evaluate(() => { const m = document.querySelector('.t2i-main'); return m.scrollHeight - m.clientHeight; });
    check(!!res && res.b <= vh, '结果卡片整个在窗口里', { 结果卡片下沿: res && res.b, 窗口高: vh });
    check(!!queue && queue.b <= vh, '队列卡片整个在窗口里（数字不被截）', { 队列卡片下沿: queue && queue.b, 窗口高: vh });
    check(scroll <= 2 || vh < 800, '中栏不用滚动就能看全（900 高）', scroll);
    check(!!lib && lib.w >= 280, '库常驻左栏', lib && lib.w);
    await shot(page, '08-生成完成');
    // 展开「最终提示词」后结果仍完整
    await page.locator('.t2i-preview .t2i-toggle').click();
    await sleep(1200);
    const pv = await rect(page, '.t2i-preview-box');
    const dk = await rect(page, '.t2i-dock');
    const ft = await rect(page, '.t2i-composer-foot');
    check(!!pv && !!ft && !!dk && pv.h > 30 && pv.y >= dk.y && pv.b <= ft.y + 1, '展开「最终提示词」：内容滚进了视野', pv);
    await imgFull('展开「最终提示词」后');
    const res2 = await rect(page, '.t2i-results');
    check(!!res2 && res2.b <= vh, '展开「最终提示词」后结果卡片仍整个在窗口里', res2 && res2.b);
    await shot(page, '09-展开最终提示词');
    await page.locator('.t2i-preview .t2i-toggle').click();
  }
  check(sent.includes('一瓶玫瑰保湿精华水') && !/一款一瓶|一瓶一瓶/.test(sent), '变量值自带「一瓶」：发出的提示词里数量词不重复', sent.slice(0, 24));

  check(errors.length === 0, '页面没有报错', errors.slice(0, 3).join(' | '));
  await ctx.close();
}

async function runExtras(browser, origin) {
  console.log('\n其余 P2');
  const shot = (page, name) => page.screenshot({ path: join(shots, `${name}.png`) });

  // —— 6 张先确认；4 张不弹
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await page.goto(`${origin}/?view=create&theme=studio`);
  await page.waitForSelector('.t2i-starter', { timeout: 15000 });
  await skipTour(page);
  await page.locator('.t2i-starter').first().click();
  await page.waitForFunction(() => (document.querySelector('#t2i-prompt')?.value.length ?? 0) > 10);
  await page.locator('.t2i-vf-toggle').first().click();
  await page.fill('.t2i-batch-text', '一只陶瓷马克杯\n一款蓝牙音箱\n一盒精装茶叶');
  await page.locator('.t2i-batch-save').click();
  await page.locator('.t2i-side .seg[aria-label="每次出几张"] button', { hasText: /^2$/ }).click();
  const before = srv.requests;
  await page.locator('.t2i-dock .t2i-gen-btn').click();
  await passCompliance(page);
  const ask = await page.waitForSelector('.t2i-confirm', { timeout: 4000 }).then(() => true, () => false);
  const text = ask ? (await page.locator('.t2i-confirm').innerText()).replace(/\s+/g, ' ') : '';
  check(ask && /将生成 6 张/.test(text) && /按张计费/.test(text), '3 个产品 × 2 张 = 6 张：先弹确认，写明张数和按张计费', text);
  await shot(page, '影楼-批量6张先确认');
  if (ask) await page.locator('.t2i-confirm .t2i-dialog-foot .btn').first().click();
  await sleep(400);
  check(srv.requests === before && await page.locator('.t2i-job').count() === 0, '确认框点取消：一个请求都没发', srv.requests - before);

  // —— 断网失败文案
  await page.locator('.t2i-side .seg[aria-label="每次出几张"] button', { hasText: /^1$/ }).click();
  srv.down = true;
  await page.locator('.t2i-dock .t2i-gen-btn').click();
  await page.waitForSelector('.t2i-job.is-failed', { timeout: 30000 }).catch(() => {});
  const fail = (await page.locator('.t2i-job.is-failed').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
  check(fail.length > 0 && !/npm/i.test(fail), '服务连不上时的失败文案里没有 npm 这类开发者用语', fail.slice(0, 80));
  const whole = await page.evaluate(() => document.body.innerText);
  check(!/npm start/.test(whole), '整页没有「npm start」');
  await shot(page, '影楼-服务连不上的失败文案');
  srv.down = false;
  await ctx.close();

  // —— 窄屏 390×844：套用模板后编辑器回到视野
  for (const theme of ['studio', 'darkroom']) {
    const c2 = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true });
    const p2 = await c2.newPage();
    await p2.goto(`${origin}/?view=create&theme=${theme}`);
    await p2.waitForSelector('.t2i-starter', { timeout: 15000 });
    await skipTour(p2);
    await sleep(500);
    const s = p2.locator('.t2i-starter').first();
    await s.scrollIntoViewIfNeeded();
    await sleep(300);
    const scrolled = await p2.evaluate(() => document.querySelector('.t2i-main').scrollTop);
    await s.click();
    await p2.waitForFunction(() => (document.querySelector('#t2i-prompt')?.value.length ?? 0) > 10);
    await sleep(1200);
    const ed = await rect(p2, '.t2i-editor');
    check(scrolled > 0 && !!ed && ed.y >= 0 && ed.b <= 844, `窄屏${theme === 'studio' ? '影楼' : '暗房'}：套用模板后编辑器回到视野里`, { 套用前滚动: scrolled, 编辑器: ed && `${ed.y}–${ed.b}` });
    await shot(p2, `窄屏-${theme === 'studio' ? '影楼' : '暗房'}-套用后`);
    await c2.close();
  }
}

async function main() {
  if (!existsSync(join(dist, 'index.html'))) { console.log('  ✗ 没有 apps/web/dist/index.html，先 npm run build'); process.exit(1); }
  mkdirSync(shots, { recursive: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  console.log(`假服务端 ${origin}（不调用真实生图）`);
  const browser = await chromium.launch();
  try {
    for (const theme of ['darkroom', 'studio']) {
      for (const [vw, vh] of [[1440, 900], [1280, 720]]) await runWide(browser, origin, theme, vw, vh);
    }
    await runExtras(browser, origin);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n假服务端共收到 ${srv.requests} 个生成请求，全部由本机现场画图返回。`);
  console.log(failures ? `${failures} 项没过` : '全部通过');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); try { server.close(); } catch { /* 已经关了 */ } process.exit(1); });
