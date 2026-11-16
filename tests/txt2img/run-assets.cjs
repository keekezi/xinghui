// 文生图工作台「画布与资产」冒烟（包 C）：node tests/txt2img/run-assets.cjs
// 先 npm run build。脚本起一个假服务端（托管 apps/web/dist，/api/health 返回生图已配置，/api/generate 约 1 秒后返回一张现场生成的 PNG），然后：
//   连续生成 3 张 → 「我的资产」里有 3 张 → 收藏 1 张并按收藏筛选 → 建项目并移入 → 多选 2 张批量下载（校验是 ZIP 且含 2 张图）
//   → 删除 1 张 → 刷新后资产仍在 → 打开大图看信息栏（模型原生尺寸）。两套主题各截图。
// 环境变量：XH_DIST 指定构建产物目录（默认 apps/web/dist）；XH_HEADED=1 有界面运行；
//   XH_STRESS=600 最后往库里克隆 600 条资产，检查分页加载与滚动帧率；再加 XH_PROFILE=1 打印滚动期间的 JS 耗时排行。
// 截图写到 docs/验收/20261115-文生图工作台/截图/，下载的文件写到 tmp/t2i-assets/。失败退出码 1。
const http = require('node:http');
const zlib = require('node:zlib');
const { existsSync, mkdirSync, readFileSync, rmSync, statSync } = require('node:fs');
const { extname, join, normalize, resolve } = require('node:path');
const { chromium } = require('playwright');

const root = join(__dirname, '../..');
const dist = resolve(process.env.XH_DIST || join(root, 'apps/web/dist'));
const shots = join(root, 'docs/验收/20261115-文生图工作台/截图');
const tmp = join(root, 'tmp/t2i-assets');

let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail !== '' ? `：${detail}` : ''}`);
  if (!ok) failures++;
  return ok;
}

// ---------------------------------------------------------------------------
// 现场生成 PNG（8 位 RGBA，不压缩滤波）
// ---------------------------------------------------------------------------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** 一张带色相渐变和编号色块的图：每次请求颜色不同，肉眼能分清 */
function makePng(w, h, n) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  const hue = (n * 67) % 360;
  const base = [0, 1, 2].map((k) => 128 + 110 * Math.cos(((hue + k * 120) * Math.PI) / 180));
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    for (let x = 0; x < w; x++) {
      const i = row + 1 + x * 4;
      const d = Math.hypot(x - w / 2, y - h / 2) / Math.hypot(w / 2, h / 2);
      const stripe = x < 40 * ((n % 6) + 1) && y < 40 ? 70 : 0;
      raw[i] = Math.max(0, Math.min(255, base[0] * (1 - d * 0.6) + (x / w) * 50 + stripe));
      raw[i + 1] = Math.max(0, Math.min(255, base[1] * (1 - d * 0.6) + (y / h) * 50 + stripe));
      raw[i + 2] = Math.max(0, Math.min(255, base[2] * (1 - d * 0.6) + stripe));
      raw[i + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------
// 假服务端
// ---------------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
const HEALTH = {
  ok: true, version: 'smoke', keyConfigured: true, models: { vision: 'fake-vision', image: 'fake-image-1' },
  image: { configured: true, active: 'main', fallback: true, providers: [{ id: 'main', label: '主用', model: 'fake-image-1', enabled: true }], tiers: ['1k', '2k', '4k'] },
  admin: { open: true, tokenRequired: false },
};
let generated = 0;
function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/api/health') return json(200, HEALTH);
    if (url.pathname === '/api/generate' && req.method === 'POST') {
      const parts = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* 当作默认参数 */ }
        const r = body.ratio && body.ratio.w > 0 && body.ratio.h > 0 ? body.ratio.w / body.ratio.h : 1;
        const w = r >= 1 ? 640 : Math.round(640 * r), h = r >= 1 ? Math.round(640 / r) : 640;
        const n = ++generated;
        setTimeout(() => json(200, { image: `data:image/png;base64,${makePng(w, h, n).toString('base64')}`, width: w, height: h, model: 'fake-image-1', provider: 'main', fallback: false, ms: 1000 }), 1000);
      });
      return undefined;
    }
    if (url.pathname.startsWith('/api/')) return json(404, { error: { code: 'not_found', message: '假服务端没有这个接口' } });
    let file = normalize(join(dist, decodeURIComponent(url.pathname)));
    if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(readFileSync(file));
    return undefined;
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

/** 读 ZIP 的中央目录，返回文件名列表 */
function zipNames(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) return null;
  const count = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  const names = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const n = buf.readUInt16LE(p + 28), x = buf.readUInt16LE(p + 30), c = buf.readUInt16LE(p + 32);
    names.push(buf.subarray(p + 46, p + 46 + n).toString('utf8'));
    p += 46 + n + x + c;
  }
  return names;
}

// ---------------------------------------------------------------------------
// 页面操作
// ---------------------------------------------------------------------------
const PREFS_INIT = `(() => { try {
  if (!localStorage.getItem('xh.t2i.prefs')) localStorage.setItem('xh.t2i.prefs', JSON.stringify({ complianceAck: true, onboarded: true }));
} catch (e) {} })();`;

async function shot(page, name) {
  await page.waitForTimeout(450);
  await page.screenshot({ path: join(shots, `${name}.png`) });
}
async function gotoTab(page, text) {
  await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
  const btn = page.locator('.t2i-rail-item:visible, .t2i-tabs-seg button:visible, .t2i-btabs button:visible').filter({ hasText: text }).first();
  await btn.click();
}
async function generateOne(page, prompt) {
  await page.fill('#t2i-prompt', prompt);
  await page.locator('.t2i-gen-btn:visible').first().click();
}
async function pickCard(page, i) {
  const card = page.locator('.t2i-asset').nth(i);
  await card.hover();
  await card.locator('.t2i-asset-check').click();
}
const count = (page, sel) => page.locator(sel).count();

async function main() {
  if (!existsSync(join(dist, 'index.html'))) { console.log(`没有构建产物：${dist}。先运行 npm run build。`); process.exit(1); }
  mkdirSync(shots, { recursive: true });
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });

  const server = await startServer();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: process.env.XH_HEADED !== '1' });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, locale: 'zh-CN' });
  await ctx.addInitScript(PREFS_INIT);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.message ? e.message : e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(m.text()); });

  try {
    console.log('暗房版：生成');
    await page.goto(`${origin}/?view=create&theme=darkroom`);
    await page.waitForSelector('.t2i[data-layout="darkroom"]');
    await page.waitForSelector('#t2i-prompt');
    await page.waitForFunction(() => !document.querySelector('.t2i-gen-btn')?.disabled, null, { timeout: 15000 }).catch(() => {});
    const prompts = ['一只陶瓷马克杯放在木桌上，柔和的窗光', '一束向日葵插在玻璃瓶里，白底', '一双白色运动鞋，纯色背景，俯拍'];
    for (const p of prompts) { await generateOne(page, p); await page.waitForTimeout(250); }
    await page.waitForSelector('.t2i-job.is-running, .t2i-job.is-queued', { timeout: 8000 }).catch(() => {});
    check((await count(page, '.t2i-job.is-running')) > 0, '任务卡片进入「显影中」', `${await count(page, '.t2i-job.is-running')} 张进行中`);
    const runText = await page.locator('.t2i-job.is-running').first().innerText().catch(() => '');
    check(/约 \d+ 秒/.test(runText), '进行中的卡片写着「约 N 秒」', runText.replace(/\s+/g, ' ').slice(0, 40));
    await shot(page, '包C-暗房-01-画布显影中');
    await page.locator('.t2i-canvas .t2i-q-badge').click();
    await page.waitForSelector('.t2i-queue-dialog');
    const qStats = await page.locator('.t2i-q-stats b').allInnerTexts();
    check(qStats.length === 4 && Number(qStats[0]) + Number(qStats[1]) + Number(qStats[3]) === 3, '队列浮层的读数对得上（进行 + 排队 + 完成 = 3）', qStats.join(' / '));
    await shot(page, '包C-暗房-01b-队列浮层');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelectorAll('.t2i-job.is-done').length + document.querySelectorAll('.t2i-film-frame').length >= 3 && !document.querySelector('.t2i-job.is-running, .t2i-job.is-queued'), null, { timeout: 30000 });
    check(generated === 3, '假服务端收到 3 次生成请求', generated);
    check((await count(page, '.t2i-film-frame')) === 3, '底片条里有 3 张', await count(page, '.t2i-film-frame'));
    await shot(page, '包C-暗房-02-画布成片');
    await page.locator('.t2i-canvas-switch').click();
    await page.waitForFunction(() => document.querySelectorAll('.t2i-job.is-done').length === 3);
    check((await count(page, '.t2i-job.is-done')) === 3, '「看本次全部」显示 3 张成片');
    await shot(page, '包C-暗房-02b-本次全部');
    await page.locator('.t2i-canvas-head .btn').filter({ hasText: '对比' }).click();
    await page.locator('.t2i-job-shot').nth(0).click();
    await page.locator('.t2i-job-shot').nth(1).click();
    await page.waitForSelector('.t2i-compare');
    await page.waitForFunction(() => document.querySelectorAll('.t2i-cmp-img').length === 2, null, { timeout: 8000 }).catch(() => {});
    check((await count(page, '.t2i-cmp-img')) === 2, '对比（分屏）里两张图都在', await count(page, '.t2i-cmp-img'));
    await shot(page, '包C-暗房-02c-对比分屏');
    await page.locator('.t2i-cmp-bar .seg button').nth(1).click();
    await page.waitForSelector('.t2i-cmp-side img');
    check((await count(page, '.t2i-cmp-side img')) === 2, '对比（并排）里两张图都在');
    await shot(page, '包C-暗房-02d-对比并排');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.t2i-compare', { state: 'detached', timeout: 5000 }).catch(() => {});

    console.log('我的资产');
    await gotoTab(page, '资产');
    await page.waitForSelector('.t2i-assets');
    await page.waitForSelector('.t2i-asset');
    check((await count(page, '.t2i-asset')) === 3, '资产页有 3 张', await count(page, '.t2i-asset'));
    await page.waitForFunction(() => document.querySelectorAll('.t2i-asset-shot img').length === 3, null, { timeout: 8000 }).catch(() => {});
    check((await count(page, '.t2i-asset-shot img')) === 3, '3 张缩略图都读出来了', await count(page, '.t2i-asset-shot img'));

    console.log('收藏与筛选');
    const firstCard = page.locator('.t2i-asset').first();
    await firstCard.hover();
    await firstCard.locator('.t2i-asset-fav').click();
    await page.waitForSelector('.t2i-asset.is-fav');
    await page.locator('.t2i-aside-btn').filter({ hasText: '收藏' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.t2i-asset').length === 1);
    check((await count(page, '.t2i-asset')) === 1, '按收藏筛选后只剩 1 张');
    await page.locator('.t2i-aside-btn').filter({ hasText: '全部' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.t2i-asset').length === 3);

    console.log('项目');
    await page.locator('.t2i-aside-add').first().click();
    await page.fill('.t2i-project-form input', '春季上新');
    await page.locator('.t2i-dialog-foot .btn-primary').click();
    await page.waitForSelector('.t2i-aside-name:text-is("春季上新")');
    await pickCard(page, 1);
    await page.waitForSelector('.t2i-atb-sel');
    await page.locator('.t2i-atb-sel .t2i-menu-trigger').click();
    await page.locator('.t2i-menu-list button').filter({ hasText: '春季上新' }).click();
    await page.waitForFunction(() => { const row = [...document.querySelectorAll('.t2i-aside-btn')].find((b) => b.textContent.includes('春季上新')); return row && row.querySelector('.t2i-aside-count')?.textContent.trim() === '1'; }, null, { timeout: 5000 }).catch(() => {});
    const projRow = page.locator('.t2i-aside-btn').filter({ hasText: '春季上新' });
    check((await projRow.locator('.t2i-aside-count').innerText()).trim() === '1', '新建项目并移入 1 张', await projRow.locator('.t2i-aside-count').innerText());
    await projRow.click();
    await page.waitForFunction(() => document.querySelectorAll('.t2i-asset').length === 1);
    check((await count(page, '.t2i-asset')) === 1, '按项目筛选只显示这 1 张');
    await page.locator('.t2i-aside-btn').filter({ hasText: '全部' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.t2i-asset').length === 3);
    await shot(page, '包C-暗房-03-资产页');

    console.log('多选与批量下载');
    await pickCard(page, 0);
    await pickCard(page, 1);
    const selText = await page.locator('.t2i-atb-n').innerText();
    check(/已选 2 张/.test(selText), '工具条显示「已选 2 张」', selText);
    await shot(page, '包C-暗房-04-多选');
    await page.locator('.t2i-atb-dl').click();
    await page.waitForSelector('.t2i-export');
    const nameText = await page.locator('.t2i-export-name').innerText().catch(() => '');
    check(/\.(png|jpg)$/.test(nameText), '导出面板有文件名预览', nameText);
    await shot(page, '包C-暗房-05-导出面板');
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.locator('.t2i-export-go').click()]);
    const zipPath = join(tmp, dl.suggestedFilename() || 'batch.zip');
    await dl.saveAs(zipPath);
    const zip = readFileSync(zipPath);
    const names = zip.readUInt32LE(0) === 0x04034b50 ? zipNames(zip) : null;
    check(!!names, '批量下载得到一个 ZIP', `${dl.suggestedFilename()}，${zip.length} 字节`);
    const imgs = (names || []).filter((n) => /\.(png|jpe?g)$/i.test(n));
    check(imgs.length === 2, 'ZIP 里有 2 张图', (names || []).join('、'));
    check((names || []).some((n) => /\.csv$/i.test(n)), 'ZIP 里附了清单 CSV');
    await page.waitForSelector('.t2i-export', { state: 'detached', timeout: 8000 }).catch(() => {});
    await page.waitForFunction(() => document.querySelectorAll('.t2i-asset-dl').length === 2, null, { timeout: 5000 }).catch(() => {});
    check((await count(page, '.t2i-asset-dl')) === 2, '下载过的 2 张带「已下载」标记', await count(page, '.t2i-asset-dl'));

    console.log('删除');
    if (await count(page, '.t2i-atb-sel')) await page.locator('.t2i-atb-sel .t2i-icon-btn').first().click();
    await pickCard(page, 2);
    await page.locator('.t2i-atb-del').click();
    await page.waitForFunction(() => document.querySelectorAll('.t2i-asset').length === 2);
    check((await count(page, '.t2i-asset')) === 2, '删除 1 张后剩 2 张');
    const toastText = await page.locator('.t2i-toast').innerText().catch(() => '');
    check(/撤销/.test(toastText), '删除后的提示条带「撤销」', toastText.replace(/\s+/g, ' '));
    await page.locator('.t2i-aside-btn').filter({ hasText: '回收站' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.t2i-asset.is-trashed').length === 1);
    check((await count(page, '.t2i-asset.is-trashed')) === 1, '删掉的那张在回收站里');

    console.log('刷新后仍在');
    await page.goto(`${origin}/?view=create&theme=darkroom`);
    await page.waitForSelector('#t2i-prompt');
    await gotoTab(page, '资产');
    await page.locator('.t2i-aside-btn').filter({ hasText: '全部' }).click();
    await page.waitForSelector('.t2i-asset');
    await page.waitForFunction(() => document.querySelectorAll('.t2i-asset').length === 2, null, { timeout: 8000 }).catch(() => {});
    check((await count(page, '.t2i-asset')) === 2, '刷新页面后 2 张资产还在', await count(page, '.t2i-asset'));
    check((await count(page, '.t2i-asset.is-fav')) === 1, '刷新后收藏状态还在');
    check((await page.locator('.t2i-aside-btn').filter({ hasText: '春季上新' }).count()) === 1, '刷新后项目还在');

    console.log('大图');
    await page.locator('.t2i-asset-shot').first().click();
    await page.waitForSelector('.t2i-view-info');
    await page.waitForSelector('.t2i-view-img', { timeout: 8000 }).catch(() => {});
    const info = (await page.locator('.t2i-view-info').innerText()).replace(/\s+/g, ' ');
    check(/模型原生\s*640×640/.test(info), '信息栏写着「模型原生 640×640」', (info.match(/模型原生[^导]*/) || [''])[0].slice(0, 40));
    check(info.includes('fake-image-1'), '信息栏有模型名');
    check(/提示词/.test(info) && /(马克杯|向日葵|运动鞋)/.test(info), '信息栏有提示词全文');
    const img = await page.locator('.t2i-view-img').evaluate((el) => ({ w: el.naturalWidth, h: el.naturalHeight })).catch(() => null);
    check(!!img && img.w === 640 && img.h === 640, '大图的实际像素与标注一致', img ? `${img.w}×${img.h}` : '没有图');
    await shot(page, '包C-暗房-06-大图');
    // 预览 2K：标注变成本机放大
    await page.locator('.t2i-view-tier .seg button').nth(1).click();
    await page.waitForFunction(() => /本机放大/.test(document.querySelector('.t2i-view-tier')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    const tierText = (await page.locator('.t2i-view-tier').innerText()).replace(/\s+/g, ' ');
    check(/2048×2048.*本机放大/.test(tierText), '预览 2K 时写明「2048×2048 · 本机放大」', tierText);
    await page.waitForTimeout(1200);
    // 翻页与收藏快捷键
    await page.locator('.t2i-view-stage').focus();
    const before = await page.locator('.t2i-view-count').innerText();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);
    const after = await page.locator('.t2i-view-count').innerText();
    check(before !== after, '按 → 翻到下一张', `${before} → ${after}`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.t2i-viewer', { state: 'detached', timeout: 5000 }).catch(() => {});
    check((await count(page, '.t2i-viewer')) === 0, '按 Esc 关闭大图');

    console.log('影楼版');
    await page.goto(`${origin}/?view=create&theme=studio`);
    await page.waitForSelector('.t2i[data-layout="studio"]');
    await page.waitForSelector('#t2i-prompt');
    await generateOne(page, '一杯拿铁咖啡，拉花，浅色大理石桌面');
    await page.waitForSelector('.t2i-job.is-running', { timeout: 8000 }).catch(() => {});
    await shot(page, '包C-影楼-01-画布显影中');
    await page.waitForSelector('.t2i-job.is-done', { timeout: 30000 });
    check((await count(page, '.t2i-job.is-done')) === 1, '影楼版出图 1 张');
    check((await count(page, '.t2i-queue-card')) === 1, '影楼版右栏有队列卡片');
    await shot(page, '包C-影楼-02-画布成片');
    await gotoTab(page, '资产');
    await page.waitForSelector('.t2i-asset');
    await page.waitForFunction(() => document.querySelectorAll('.t2i-asset-shot img').length >= 3, null, { timeout: 8000 }).catch(() => {});
    check((await count(page, '.t2i-asset')) === 3, '影楼版资产页有 3 张（2 张旧的 + 1 张新的）', await count(page, '.t2i-asset'));
    await shot(page, '包C-影楼-03-资产页');
    await pickCard(page, 0);
    await pickCard(page, 1);
    await shot(page, '包C-影楼-04-多选');
    await page.locator('.t2i-atb-sel .t2i-icon-btn').first().click();
    await page.locator('.t2i-asset-shot').first().click();
    await page.waitForSelector('.t2i-view-info');
    await page.waitForSelector('.t2i-view-img', { timeout: 8000 }).catch(() => {});
    await shot(page, '包C-影楼-05-大图');
    await page.keyboard.press('Escape');

    console.log('窄屏');
    await page.setViewportSize({ width: 390, height: 780 });
    await page.waitForTimeout(400);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow <= 0, '390 宽的资产页没有横向滚动条', overflow);
    await shot(page, '包C-影楼-06-窄屏资产页');
    await page.locator('.t2i-asset-shot').first().click();
    await page.waitForSelector('.t2i-view-info');
    await shot(page, '包C-影楼-07-窄屏大图');
    await page.keyboard.press('Escape');

    // 可选的压力检查：XH_STRESS=600 往库里克隆 600 条资产（只带缩略图），看分页和滚动
    if (process.env.XH_STRESS) {
      const n = Number(process.env.XH_STRESS) || 600;
      console.log(`压力：${n} 张资产`);
      await page.setViewportSize({ width: 1440, height: 900 });
      const made = await page.evaluate(async (total) => {
        const db = await new Promise((ok, no) => { const r = indexedDB.open('xinghui-txt2img'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
        const get = (store) => new Promise((ok, no) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
        const metas = (await get('assets')).filter((a) => !a.trashedAt), thumbs = await get('thumbs');
        const tx = db.transaction(['assets', 'thumbs'], 'readwrite');
        for (let i = 0; i < total; i++) {
          const m = metas[i % metas.length], t = thumbs.find((x) => x.id === m.id);
          const id = `zz${String(i).padStart(5, '0')}`;
          tx.objectStore('assets').put({ ...m, id, seq: 1000 + i, title: `压力样张 ${i + 1}`, createdAt: m.createdAt - (i + 1) * 20 * 60000, hasImage: false, favorite: 0, projectId: '', downloadedAt: 0, tags: i % 7 === 0 ? ['主图'] : [] });
          tx.objectStore('thumbs').put({ ...t, id });
        }
        await new Promise((ok, no) => { tx.oncomplete = ok; tx.onerror = () => no(tx.error); });
        db.close();
        return total;
      }, n);
      await page.goto(`${origin}/?view=create&theme=darkroom`);
      await page.waitForSelector('#t2i-prompt');
      await page.waitForTimeout(1500);
      const t0 = Date.now();
      await gotoTab(page, '资产');
      await page.waitForSelector('.t2i-asset');
      const firstPaint = Date.now() - t0;
      const first = await count(page, '.t2i-asset');
      check(first === 60, `进资产页先渲染 60 张（库里 ${made + 3} 张）`, `${first} 张，${firstPaint} 毫秒`);
      const scrollRun = async () => {
        const el = document.querySelector('.t2i-grid-scroll');
        let frames = 0, worst = 0, last = performance.now();
        const end = last + 4000;
        await new Promise((done) => {
          const tick = (now) => { frames++; worst = Math.max(worst, now - last); last = now; el.scrollTop += 90; if (now < end) requestAnimationFrame(tick); else done(); };
          requestAnimationFrame(tick);
        });
        return { frames, worst: Math.round(worst), cards: document.querySelectorAll('.t2i-asset').length, imgs: document.querySelectorAll('.t2i-asset-shot img').length };
      };
      const cdp = process.env.XH_PROFILE ? await ctx.newCDPSession(page) : null;
      if (cdp) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 500 }); await cdp.send('Profiler.start'); }
      const stat = await page.evaluate(scrollRun);
      if (cdp) {
        const { profile } = await cdp.send('Profiler.stop');
        const dt = profile.timeDeltas, self = new Map();
        const byId = new Map(profile.nodes.map((n) => [n.id, n]));
        profile.samples.forEach((id, i) => { const n = byId.get(id); const k = `${n.callFrame.functionName || '(匿名)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber}:${n.callFrame.columnNumber}`; self.set(k, (self.get(k) || 0) + (dt[i] || 0)); });
        const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14);
        for (const [k, v] of top) console.log(`    ${Math.round(v / 1000)} ms  ${k}`);
      }
      // 第二遍：卡片都已经在了，只看滚动本身
      await page.evaluate(() => { document.querySelector('.t2i-grid-scroll').scrollTop = 0; });
      await page.waitForTimeout(500);
      const again = await page.evaluate(scrollRun);
      console.log(`    第二遍（${stat.cards} 张已加载）：平均 ${Math.round(again.frames / 4)} 帧/秒，最长一帧 ${again.worst} 毫秒`);
      check(stat.cards > 60, '滚动时自动加载下一批', `滚了 4 秒后 ${stat.cards} 张卡片`);
      check(stat.frames / 4 >= 18 && stat.worst < 400, '滚动不卡（无头浏览器是软件渲染，帧率比真机低）', `平均 ${Math.round(stat.frames / 4)} 帧/秒，最长一帧 ${stat.worst} 毫秒`);
      await shot(page, '包C-暗房-07-六百张资产');
    }

    check(errors.length === 0, '控制台没有报错', errors.slice(0, 3).join(' | '));
  } catch (e) {
    failures++;
    console.log(`  ✗ 脚本中断：${e && e.message ? e.message.split('\n')[0] : e}`);
    await page.screenshot({ path: join(tmp, '中断时.png') }).catch(() => {});
    if (errors.length) console.log(`    页面报错：${errors.slice(0, 5).join(' | ')}`);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(failures ? `\n有 ${failures} 项没过` : '\n全部通过');
  process.exit(failures ? 1 : 0);
}

main();
