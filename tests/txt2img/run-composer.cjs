// 文生图工作台冒烟：创作主流程，在无头 Chromium 里对着一个假服务端实测。
// 用法：node tests/txt2img/run-composer.cjs（先自动 npm run build；已经构建过可加 SKIP_BUILD=1）
// 假服务端：托管 apps/web/dist；/api/health 返回生图已配置；/api/generate 延迟 1 秒返回一张现场生成的 PNG（宽高按请求的 ratio）。
// 流程：打开 /?view=create → 空状态与新手引导 → 选画幅、选清晰度、张数 → 写提示词、填变量、看最终提示词 →
//       生成（先过使用须知）→ 看到结果 → 取消一次 → 两套主题各切一次并截图 → 四个宽度不出横向滚动条 → 快捷键 → 没配密钥的提示条。
// 截图写到 docs/验收/20261115-文生图工作台/截图/。任何断言失败退出码为 1。
const { execSync } = require('node:child_process');
const { createReadStream, existsSync, mkdirSync, readFileSync, statSync } = require('node:fs');
const http = require('node:http');
const { extname, join, normalize } = require('node:path');
const zlib = require('node:zlib');
const { chromium } = require('playwright');

const root = join(__dirname, '../..');
const dist = join(root, 'apps/web/dist');
const shots = join(root, 'docs/验收/20261115-文生图工作台/截图');

// 确认阈值只在 queue.ts 里定，这里读出来用，改阈值不用改脚本
const CONFIRM_OVER = Number((readFileSync(join(root, 'apps/web/src/txt2img/queue.ts'), 'utf8').match(/export const CONFIRM_OVER = (\d+);/) || [])[1]);
if (!(CONFIRM_OVER >= 1)) { console.log('  ✗ 没在 queue.ts 里读到 CONFIRM_OVER'); process.exit(1); }

let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail !== '' && detail !== undefined ? `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
}

// ---------------------------------------------------------------------------
// 现场生成 PNG：一张带斜向渐变的图，颜色由提示词决定，方便肉眼区分
// ---------------------------------------------------------------------------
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
  const base = [80 + (seed * 53) % 150, 80 + (seed * 97) % 150, 80 + (seed * 31) % 150];
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const k = (x / w + y / h) / 2;
      const i = row + 1 + x * 3;
      raw[i] = Math.round(base[0] * (0.55 + 0.45 * k));
      raw[i + 1] = Math.round(base[1] * (0.55 + 0.45 * (1 - k)));
      raw[i + 2] = Math.round(base[2] * (0.7 + 0.3 * k));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------
// 假服务端
// ---------------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.wasm': 'application/wasm' };
const srv = { configured: true, delayMs: 1000, requests: [], aborted: 0, served: 0 };

function health() {
  return {
    ok: true, version: 'smoke', keyConfigured: false, models: { vision: '', image: 'fake-image-1' },
    image: { configured: srv.configured, active: 'fake', fallback: false, providers: [{ id: 'fake', label: '假模型', model: 'fake-image-1', enabled: true }], tiers: ['1k', '2k', '4k'] },
    admin: { open: false, tokenRequired: false },
  };
}
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/health') return json(res, 200, health());
  if (url.pathname === '/api/generate' && req.method === 'POST') {
    const parts = [];
    req.on('data', (d) => parts.push(d));
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return json(res, 400, { error: { code: 'bad_request', message: '请求不是 JSON' } }); }
      if (!srv.configured) return json(res, 400, { error: { code: 'no_image_key', message: '没有配置生图密钥' } });
      if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 4000) return json(res, 400, { error: { code: 'bad_request', message: '提示词为空或超过 4000 字' } });
      srv.requests.push(body);
      const r = body.ratio && body.ratio.w > 0 && body.ratio.h > 0 ? body.ratio.w / body.ratio.h : 1;
      // 模仿上游：固定出约 100 万像素，画幅按比例
      const w = Math.round(Math.sqrt(1024 * 1024 * r) / 8) * 8, h = Math.round(Math.sqrt(1024 * 1024 / r) / 8) * 8;
      let gone = false;
      const timer = setTimeout(() => {
        if (gone) return;
        srv.served++;
        json(res, 200, { image: `data:image/png;base64,${makePng(w, h, srv.served).toString('base64')}`, width: w, height: h, model: 'fake-image-1', provider: 'fake', fallback: false, ms: srv.delayMs });
      }, srv.delayMs);
      res.on('close', () => { if (!res.writableEnded) { gone = true; srv.aborted++; clearTimeout(timer); } });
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

async function main() {
  if (!process.env.SKIP_BUILD) {
    console.log('构建 npm run build');
    try { execSync('npm run build', { cwd: root, stdio: 'inherit' }); } catch { console.log('  ✗ 构建失败，冒烟没法继续'); process.exit(1); }
  }
  if (!existsSync(join(dist, 'index.html'))) { console.log('  ✗ 没有 apps/web/dist/index.html，先 npm run build'); process.exit(1); }
  mkdirSync(shots, { recursive: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  console.log(`假服务端 ${origin}`);

  const browser = await chromium.launch();
  const errors = [];
  const watch = (page) => {
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`); });
  };
  const shot = (page, name) => page.screenshot({ path: join(shots, name) });
  const noHScroll = (page) => page.evaluate(() => {
    const t = document.querySelector('.t2i');
    return { doc: document.documentElement.scrollWidth - window.innerWidth, t2i: t ? t.scrollWidth - t.clientWidth : 0 };
  });
  const settle = (ms = 700) => sleep(ms);

  try {
    // ------------------------------------------------------------------ 暗房：第一次进入
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin }).catch(() => {});
    const page = await ctx.newPage();
    watch(page);
    await page.goto(`${origin}/?view=create&theme=darkroom`);
    await page.waitForSelector('.t2i', { timeout: 15000 });

    console.log('第一次进入（暗房）');
    check(await page.getAttribute('.t2i', 'data-layout') === 'darkroom', '根元素 data-layout=darkroom');
    await page.waitForSelector('.t2i-starter', { timeout: 10000 }).catch(() => {});
    const starters = await page.locator('.t2i-starter').count();
    check(starters >= 1, '画布空状态有「试试这个」模板卡', starters);
    check(await page.locator('.t2i-blank-steps li').count() === 3, '空状态有三步说明');
    check(await page.locator('.t2i-banner').count() === 0, '生图已配置：没有提示条');
    const tour = await page.waitForSelector('.t2i-tour-card', { timeout: 5000 }).then(() => true, () => false);
    check(tour, '出现新手引导');
    if (tour) {
      await shot(page, '01-暗房-新手引导.png');
      await page.click('.t2i-tour-skip');
      await page.waitForSelector('.t2i-tour', { state: 'detached', timeout: 3000 }).catch(() => {});
      check(await page.locator('.t2i-tour').count() === 0, '引导可以跳过');
    }
    check(await page.locator('.t2i-rail').isVisible(), '暗房：左侧导轨');
    check(await page.locator('.t2i-strip').isVisible(), '暗房：右侧参数贴边条');
    check(await page.locator('.t2i-foot').isVisible(), '暗房：底部底片条');
    const dockBox = await page.locator('.t2i-dock').boundingBox();
    const mainBox = await page.locator('.t2i-main').boundingBox();
    check(!!dockBox && !!mainBox && dockBox.width <= 882 && Math.abs((dockBox.x + dockBox.width / 2) - (mainBox.x + mainBox.width / 2)) < 3, '暗房：输入坞悬浮在画布下沿、水平居中、最宽 880', dockBox && Math.round(dockBox.width));
    check(!!dockBox && dockBox.height < 90, '暗房：空状态下输入坞是一行', dockBox && Math.round(dockBox.height));
    const lastStarter = await page.evaluate(() => { const all = document.querySelectorAll('.t2i-starter'); return Math.round(all[all.length - 1].getBoundingClientRect().bottom); });
    check(!!dockBox && lastStarter <= dockBox.y, '暗房：「试试这个」第二排没被输入坞盖住', `${lastStarter} ≤ ${dockBox && Math.round(dockBox.y)}`);
    await settle();
    await shot(page, '02-暗房-空状态.png');

    // ------------------------------------------------------------------ 参数
    console.log('选画幅、清晰度、张数');
    await page.click('.t2i-strip-item >> nth=0');
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-params') === 'open');
    await settle(500);
    check(await page.locator('.t2i-side .t2i-params').isVisible(), '点贴边条展开参数抽屉');
    const ratioBtn = page.locator('.t2i-ratio-item', { hasText: '3:4' }).first();
    await ratioBtn.click();
    check((await page.locator('.t2i-ratio-now').innerText()).includes('3:4'), '画幅选 3:4，选中项写明比例', (await page.locator('.t2i-ratio-now').innerText()).replace(/\s+/g, ' '));
    const groups = await page.locator('.t2i-ratio .seg button').count();
    check(groups >= 2, '画幅有分组（基础、电商、社媒、印刷）', groups);
    if (groups >= 2) {
      await page.locator('.t2i-ratio .seg button').nth(1).click();
      await settle(300);
      const px = await page.locator('.t2i-ratio-item .t2i-ratio-px').count();
      check(px >= 1, '平台尺寸带像素', px);
      await page.locator('.t2i-ratio .seg button').nth(0).click();
      await settle(300);
      await page.locator('.t2i-ratio-item', { hasText: '3:4' }).first().click();
    }
    const tierSeg = page.locator('.t2i-params .seg[aria-label="清晰度档位"]');
    await tierSeg.locator('button', { hasText: '2K' }).click();
    const sizes2k = await page.locator('.t2i-tier-sizes').innerText();
    const hint2k = await page.locator('.t2i-params .t2i-field[aria-label="清晰度"] .t2i-field-hint').innerText();
    check(/已在本机放大/.test(hint2k) && /2048/.test(hint2k), '2K：写明实际像素并标「已在本机放大」', hint2k);
    check(/模型原生尺寸/.test(sizes2k) && /已在本机放大/.test(sizes2k) && /3840/.test(sizes2k), '三档各有一行像素说明', sizes2k.replace(/\s+/g, ' '));
    await tierSeg.locator('button', { hasText: '4K' }).click();
    check(/3840/.test(await page.locator('.t2i-params .t2i-field[aria-label="清晰度"] .t2i-field-hint').innerText()), '4K：长边 3840');
    await tierSeg.locator('button', { hasText: '1K' }).click();
    check(/模型原生尺寸/.test(await page.locator('.t2i-params .t2i-field[aria-label="清晰度"] .t2i-field-hint').innerText()), '1K（默认）：模型原生尺寸，不放大');
    await page.locator('.t2i-params .seg[aria-label="每次出几张"] button', { hasText: /^2$/ }).click();
    await shot(page, '03-暗房-参数抽屉.png');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-params') === 'closed');
    check(true, 'Esc 收起参数抽屉');

    // ------------------------------------------------------------------ 提示词与变量
    console.log('写提示词、填变量');
    await page.fill('#t2i-prompt', '{product}放在木质桌面上，窗边柔和自然光，45 度俯拍，写着新品上市');
    await page.waitForSelector('#t2i-vf-product', { timeout: 3000 }).catch(() => {});
    check(await page.locator('#t2i-vf-product').count() === 1, '手写 {product} 后多出对应的变量输入框');
    check(await page.locator('.t2i-editor-back mark').count() === 1, '正文里的 {product} 高亮');
    await page.fill('#t2i-vf-product', '一只陶瓷马克杯');
    await page.locator('.t2i-preview .t2i-toggle').click();
    await settle(400);
    const final = await page.locator('.t2i-preview-text').innerText();
    check(final.includes('一只陶瓷马克杯') && !final.includes('{product}'), '最终提示词里变量已替换', final.slice(0, 40));
    check(/模型画中文字不稳/.test(await page.locator('.t2i-enhance').innerText()), '提到「写着」时出现画字提醒');
    check(await page.locator('.t2i-el').count() === 6, '体检条有六项');
    check(/\d+ \/ 4000/.test(await page.locator('.t2i-counter').innerText()), '字数计数，上限 4000', await page.locator('.t2i-counter').innerText());
    check(/生成\s*2\s*张/.test(await page.locator('.t2i-dock .t2i-gen-btn').innerText()), '按钮写明张数「生成 2 张」', (await page.locator('.t2i-dock .t2i-gen-btn').innerText()).replace(/\s+/g, ' '));
    // 单键不抢输入
    await page.focus('#t2i-prompt');
    await page.keyboard.press('End');
    await page.keyboard.type('2');
    check(await page.getAttribute('.t2i', 'data-tab') === 'create' && (await page.inputValue('#t2i-prompt')).endsWith('2'), '在提示词框里按 2 只是打字，不切页');
    await page.keyboard.press('Backspace');
    // 超长
    const longText = '好'.repeat(4010);
    const keep = await page.inputValue('#t2i-prompt');
    await page.fill('#t2i-prompt', longText);
    check(await page.locator('.t2i-counter.is-over').count() === 1 && await page.locator('.t2i-dock .t2i-gen-btn').isDisabled(), '超过 4000 字：计数变红，生成按钮禁用');
    check(/超过 4000 字/.test(await page.locator('.t2i-dock .t2i-gen-why').innerText().catch(() => '')), '禁用时写明原因');
    await page.fill('#t2i-prompt', keep);
    await page.fill('#t2i-vf-product', '一只陶瓷马克杯');
    await settle(300);
    await shot(page, '04-暗房-写好提示词.png');

    // ------------------------------------------------------------------ 生成
    console.log('生成');
    await page.focus('#t2i-prompt');
    await page.keyboard.press('Control+Enter');
    const comply = await page.waitForSelector('.t2i-comply', { timeout: 4000 }).then(() => true, () => false);
    check(comply, 'Ctrl+Enter 触发生成，第一次先弹使用须知');
    if (comply) {
      const text = await page.locator('.t2i-comply').innerText();
      check(['生成内容由 AI 生成', '商用前自行确认不侵权', '不得生成违法内容', '涉及真人肖像须获授权'].every((t) => text.includes(t)), '须知四条齐全');
      check(!/GB\s*\d|GB\/T/.test(text), '须知里不引用具体标准编号');
      check(await page.locator('.t2i-comply-ok').isDisabled(), '不勾选不能继续');
      await shot(page, '05-使用须知.png');
      await page.locator('.t2i-comply-check').click();
      await page.locator('.t2i-comply-ok').click();
    }
    await page.waitForSelector('.t2i-job', { timeout: 5000 }).catch(() => {});
    check(await page.locator('.t2i-job').count() === 2, '画布出现 2 个任务卡片', await page.locator('.t2i-job').count());
    await shot(page, '06-暗房-生成中.png');
    await page.waitForFunction(() => document.querySelectorAll('.t2i-job.is-done img').length >= 2, null, { timeout: 30000 }).catch(() => {});
    check(await page.locator('.t2i-job.is-done img').count() === 2, '2 张成片显示出来', await page.locator('.t2i-job.is-done img').count());
    const req = srv.requests[0];
    check(!!req && req.prompt.includes('一只陶瓷马克杯') && !req.prompt.includes('{product}'), '发给服务端的提示词已填变量', req && req.prompt.slice(0, 30));
    check(!!req && req.ratio && req.ratio.w * 4 === req.ratio.h * 3, '请求的画幅是 3:4', req && req.ratio);
    check(!!req && req.tier === '1k', '请求的档位是 1k', req && req.tier);
    const natural = await page.evaluate(() => { const i = document.querySelector('.t2i-job.is-done img'); return i ? i.naturalWidth / i.naturalHeight : 0; });
    check(Math.abs(natural - 0.75) < 0.02, '成片比例是 3:4', natural.toFixed(3));
    await page.mouse.move(700, 200);
    await settle(1200);
    await shot(page, '07-暗房-结果.png');
    const folded = await page.locator('.t2i-dock').boundingBox();
    check(!!folded && folded.height < 90, '暗房：生成后输入坞自动收成一行', folded && Math.round(folded.height));
    const lowest = await page.evaluate(() => Math.max(...[...document.querySelectorAll('.t2i-job.is-done img')].map((i) => i.getBoundingClientRect().bottom)));
    check(!!folded && lowest <= folded.y, '暗房：成片整张在输入坞上方', `${Math.round(lowest)} ≤ ${folded && Math.round(folded.y)}`);
    // 点提示词展开：不超过画布高度的 45%，图跟着让到坞上方；参数抽屉不盖生成按钮
    await page.locator('#t2i-prompt').click();
    await settle(1200);
    const opened = await page.locator('.t2i-dock').boundingBox();
    const stage = await page.locator('.t2i-main').boundingBox();
    check(!!opened && !!stage && opened.height > 150 && opened.height <= stage.height * 0.45 + 1, '暗房：点提示词展开，高度不超过画布的 45%', opened && stage && `${Math.round(opened.height)} / ${Math.round(stage.height)}`);
    const lowest2 = await page.evaluate(() => Math.max(...[...document.querySelectorAll('.t2i-job.is-done img')].map((i) => i.getBoundingClientRect().bottom)));
    check(!!opened && lowest2 <= opened.y, '暗房：展开时成片仍整张在输入坞上方', `${Math.round(lowest2)} ≤ ${opened && Math.round(opened.y)}`);
    await page.locator('.t2i-dock .t2i-summary').click();
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-params') === 'open');
    await settle(900);
    const sideBox = await page.locator('.t2i-side').boundingBox();
    const genBox = await page.locator('.t2i-dock .t2i-gen-btn').boundingBox();
    check(!!sideBox && !!genBox && genBox.x + genBox.width <= sideBox.x, '暗房：参数抽屉打开时不盖生成按钮', sideBox && genBox && `${Math.round(genBox.x + genBox.width)} ≤ ${Math.round(sideBox.x)}`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-params') === 'closed');
    await page.mouse.click(stage.x + 40, stage.y + 80);
    await settle(800);
    const refolded = await page.locator('.t2i-dock').boundingBox();
    check(!!refolded && refolded.height < 90, '暗房：点画布空白处，输入坞收起', refolded && Math.round(refolded.height));

    // 再点一次不再弹须知；取消一次
    console.log('取消');
    srv.delayMs = 6000;
    const before = srv.aborted;
    await page.hover('.t2i-dock');
    await settle(500);
    await page.locator('.t2i-dock .t2i-gen-btn').click();
    await page.waitForSelector('.t2i-job.is-running', { timeout: 5000 }).catch(() => {});
    check(await page.locator('.t2i-comply').count() === 0, '第二次生成不再弹须知');
    check(await page.locator('.t2i-job.is-running').count() >= 1, '新任务在生成中');
    await page.mouse.move(700, 200);
    await page.locator('.t2i-job.is-running .t2i-job-x').first().click({ force: true });
    await page.waitForSelector('.t2i-job.is-cancelled', { timeout: 5000 }).catch(() => {});
    check(await page.locator('.t2i-job.is-cancelled').count() >= 1, '取消后卡片变「已取消」');
    await sleep(400);
    check(srv.aborted > before, '取消时请求确实断开了', srv.aborted - before);
    // 把另一张也取消掉，免得后面一直等
    for (let i = 0; i < 3 && await page.locator('.t2i-job.is-running .t2i-job-x, .t2i-job.is-queued .t2i-job-x').count(); i++) {
      await page.locator('.t2i-job.is-running .t2i-job-x, .t2i-job.is-queued .t2i-job-x').first().click({ force: true });
      await sleep(300);
    }
    srv.delayMs = 1000;
    check(await page.locator('.t2i-film-track button').count() >= 2, '已经出来的图还在（底片条里）', await page.locator('.t2i-film-track button').count());

    // ------------------------------------------------------------------ 快捷键
    console.log('快捷键');
    await page.mouse.click(700, 120);
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press('Shift+?');
    const keys = await page.waitForSelector('.t2i-keys', { timeout: 3000 }).then(() => true, () => false);
    check(keys, '按 ? 打开快捷键面板');
    if (keys) await shot(page, '08-快捷键面板.png');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.t2i-keys', { state: 'detached', timeout: 3000 }).catch(() => {});
    check(await page.locator('.t2i-keys').count() === 0, 'Esc 关掉浮层');
    await page.keyboard.press('2');
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-tab') === 'assets', null, { timeout: 3000 }).catch(() => {});
    check(await page.getAttribute('.t2i', 'data-tab') === 'assets', '按 2 切到我的资产');
    await settle();
    await shot(page, '09-暗房-我的资产.png');
    await page.keyboard.press('3');
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-tab') === 'usage', null, { timeout: 3000 }).catch(() => {});
    check(await page.getAttribute('.t2i', 'data-tab') === 'usage', '按 3 切到用量');
    await page.keyboard.press('1');
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-tab') === 'create', null, { timeout: 3000 }).catch(() => {});
    check(await page.getAttribute('.t2i', 'data-tab') === 'create', '按 1 回到创作');
    await page.keyboard.press('/');
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-lib') === 'open', null, { timeout: 3000 }).catch(() => {});
    await settle(600);
    const libFocus = await page.evaluate(() => document.activeElement instanceof HTMLInputElement && document.activeElement.type === 'search');
    check(await page.getAttribute('.t2i', 'data-lib') === 'open' && libFocus, '按 / 打开库抽屉并聚焦模板搜索');
    await shot(page, '10-暗房-库抽屉.png');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-lib') === 'closed', null, { timeout: 3000 }).catch(() => {});
    check(await page.getAttribute('.t2i', 'data-lib') === 'closed', 'Esc 收起库抽屉');
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press('p');
    await settle(300);
    check(await page.evaluate(() => document.activeElement?.id === 't2i-prompt'), '按 P 聚焦提示词');

    // ------------------------------------------------------------------ 切主题
    console.log('切到影楼');
    const promptBefore = await page.inputValue('#t2i-prompt');
    const jobsBefore = await page.locator('.t2i-job').count();
    await page.click('button[aria-label="切换外观"]');
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-layout') === 'studio', null, { timeout: 3000 }).catch(() => {});
    check(await page.getAttribute('.t2i', 'data-layout') === 'studio', '切主题后 data-layout=studio，页面没刷新');
    check(await page.inputValue('#t2i-prompt') === promptBefore, '草稿还在');
    check(jobsBefore > 0 && await page.locator('.t2i-job').count() === jobsBefore, '结果还在', jobsBefore);
    await page.mouse.move(700, 10);
    await settle(900);
    const cols = await page.evaluate(() => ['.t2i-lib', '.t2i-main', '.t2i-side'].map((s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r ? [Math.round(r.left), Math.round(r.width)] : null; }));
    check(cols.every(Boolean) && cols[0][0] < cols[1][0] && cols[1][0] < cols[2][0] && cols[0][1] === 300 && cols[2][1] === 320, '影楼：库 300、创作、参数 320 三栏常驻', cols);
    check(await page.locator('.t2i-tabs').isVisible() && await page.locator('.t2i-rail').count() === 0, '影楼：顶部二级页签，没有导轨');
    check(await page.locator('.t2i-strip').count() === 0 && await page.locator('.t2i-foot').count() === 0, '影楼：没有贴边条和底片条');
    check(await page.locator('.t2i-side .t2i-params').isVisible(), '影楼：参数卡片摊开');
    const dockStudio = await page.locator('.t2i-dock').boundingBox();
    check(!!dockStudio && dockStudio.height > 200, '影楼：提示词卡片常驻展开', dockStudio && Math.round(dockStudio.height));
    check((await noHScroll(page)).doc <= 0, '1440 宽没有横向滚动条', await noHScroll(page));
    await shot(page, '11-影楼-结果.png');
    // 影楼下再生成一张，确认两版共用同一份状态
    await page.locator('.t2i-side .seg[aria-label="每次出几张"] button', { hasText: /^1$/ }).click();
    await page.locator('.t2i-dock .t2i-gen-btn').click();
    await page.waitForFunction(() => document.querySelectorAll('.t2i-job.is-done img').length >= 1 && !document.querySelector('.t2i-job.is-running, .t2i-job.is-queued'), null, { timeout: 30000 }).catch(() => {});
    check(await page.locator('.t2i-job.is-running, .t2i-job.is-queued').count() === 0 && srv.served >= 3, '影楼下也能生成', srv.served);
    await settle(900);
    await shot(page, '12-影楼-再生成.png');

    console.log('四个宽度');
    await page.setViewportSize({ width: 1180, height: 820 });
    await settle(700);
    check((await noHScroll(page)).doc <= 0 && (await noHScroll(page)).t2i <= 0, '影楼 1180：没有横向滚动条', await noHScroll(page));
    const libHidden = await page.evaluate(() => getComputedStyle(document.querySelector('.t2i-lib')).visibility === 'hidden');
    check(libHidden && await page.locator('.t2i-tabs-lib').isVisible(), '影楼 1180：左栏收成抽屉，页签栏出现「模板库」按钮');
    await page.click('.t2i-tabs-lib');
    await settle(600);
    check(await page.evaluate(() => getComputedStyle(document.querySelector('.t2i-lib')).visibility === 'visible'), '影楼 1180：点「模板库」滑出抽屉');
    await shot(page, '13-影楼-1180-库抽屉.png');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await settle(500);
    await page.setViewportSize({ width: 760, height: 900 });
    await settle(700);
    check((await noHScroll(page)).doc <= 0 && (await noHScroll(page)).t2i <= 0, '影楼 760：没有横向滚动条', await noHScroll(page));
    await page.setViewportSize({ width: 390, height: 780 });
    await settle(700);
    check((await noHScroll(page)).doc <= 0 && (await noHScroll(page)).t2i <= 0, '影楼 390：没有横向滚动条', await noHScroll(page));
    check(await page.locator('.t2i-btabs').isVisible() && await page.locator('.t2i-act .t2i-gen-btn').isVisible(), '窄屏：底部页签，生成按钮吸底');
    check((await page.locator('.t2i-btabs').innerText()).replace(/\s+/g, '').startsWith('创作模板资产'), '窄屏：三个页签「创作 / 模板 / 资产」');
    await shot(page, '14-影楼-390.png');
    await page.click('.t2i-act-params');
    await settle(600);
    check(await page.evaluate(() => getComputedStyle(document.querySelector('.t2i-side')).visibility === 'visible'), '窄屏：参数收进底部抽屉');
    await shot(page, '15-影楼-390-参数抽屉.png');
    await page.locator('.t2i-side-close').click();
    await settle(500);
    await page.locator('.t2i-btabs > button', { hasText: '模板' }).click();
    await settle(600);
    check(await page.getAttribute('.t2i', 'data-lib') === 'open', '窄屏：点「模板」进模板页');
    await shot(page, '16-影楼-390-模板页.png');
    await page.locator('.t2i-btabs > button', { hasText: '创作' }).click();
    await settle(400);

    console.log('切回暗房');
    await page.click('button[aria-label="切换外观"]');
    await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-layout') === 'darkroom', null, { timeout: 3000 }).catch(() => {});
    await settle(700);
    check(await page.getAttribute('.t2i', 'data-layout') === 'darkroom' && await page.inputValue('#t2i-prompt') === promptBefore, '切回暗房，草稿还在');
    check((await noHScroll(page)).doc <= 0 && (await noHScroll(page)).t2i <= 0, '暗房 390：没有横向滚动条', await noHScroll(page));
    await shot(page, '17-暗房-390.png');
    await page.setViewportSize({ width: 760, height: 900 });
    await settle(600);
    check((await noHScroll(page)).doc <= 0 && (await noHScroll(page)).t2i <= 0, '暗房 760：没有横向滚动条', await noHScroll(page));
    await page.setViewportSize({ width: 1180, height: 820 });
    await settle(600);
    check((await noHScroll(page)).doc <= 0 && (await noHScroll(page)).t2i <= 0, '暗房 1180：没有横向滚动条', await noHScroll(page));
    await page.setViewportSize({ width: 1440, height: 900 });
    await settle(700);
    check((await noHScroll(page)).doc <= 0 && (await noHScroll(page)).t2i <= 0, '暗房 1440：没有横向滚动条', await noHScroll(page));
    await shot(page, '18-暗房-切回来.png');

    // 刷新后草稿还在
    await sleep(600);
    await page.reload();
    await page.waitForSelector('#t2i-prompt');
    await settle(800);
    check(await page.inputValue('#t2i-prompt') === promptBefore, '刷新后正文还在');
    check(await page.locator('#t2i-vf-product').inputValue().catch(() => '') === '一只陶瓷马克杯', '刷新后变量还在');
    await ctx.close();

    // ------------------------------------------------------------------ 没配密钥
    console.log('没有配置生图密钥');
    srv.configured = false;
    const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p2 = await ctx2.newPage();
    watch(p2);
    await p2.goto(`${origin}/?view=create&theme=studio`);
    await p2.waitForSelector('.t2i-banner', { timeout: 8000 }).catch(() => {});
    check(/还没有配置生图密钥/.test(await p2.locator('.t2i-banners').innerText().catch(() => '')), '顶部提示条「还没有配置生图密钥」');
    await p2.locator('.t2i-tour-skip').click({ timeout: 4000 }).catch(() => {});
    await p2.fill('#t2i-prompt', '一杯咖啡');
    check(await p2.locator('.t2i-dock .t2i-gen-btn').isDisabled() && /还没有配置生图密钥/.test(await p2.locator('.t2i-dock .t2i-gen-why').innerText().catch(() => '')), '生成按钮禁用并写明原因');
    await settle(600);
    await shot(p2, '19-影楼-没配密钥.png');
    await p2.click('.t2i-banner-go');
    const setOpen = await p2.waitForSelector('.set-dialog', { timeout: 3000 }).then(() => true, () => false);
    check(setOpen, '提示条上的按钮打开设置窗口');
    if (setOpen) {
      srv.configured = true;
      await p2.keyboard.press('Escape');
      await p2.waitForSelector('.set-dialog', { state: 'detached', timeout: 3000 }).catch(() => {});
      await p2.waitForSelector('.t2i-banner', { state: 'detached', timeout: 5000 }).catch(() => {});
      check(await p2.locator('.t2i-banner').count() === 0, '设置关掉后重新问服务端，提示条消失');
    }
    await ctx2.close();

    // ------------------------------------------------------------------ 其余创作功能
    console.log('批量变量、参考图、反向词、修饰词、配方、清空');
    srv.configured = true;
    const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx3.grantPermissions(['clipboard-read', 'clipboard-write'], { origin }).catch(() => {});
    const p3 = await ctx3.newPage();
    watch(p3);
    await p3.goto(`${origin}/?view=create&theme=studio`);
    await p3.waitForSelector('#t2i-prompt');
    await p3.locator('.t2i-tour-skip').click({ timeout: 4000 }).catch(() => {});
    // 试试这个：套用模板
    await p3.locator('.t2i-starter').first().click();
    await p3.waitForFunction(() => document.querySelector('#t2i-prompt')?.value.length > 10, null, { timeout: 4000 }).catch(() => {});
    check((await p3.inputValue('#t2i-prompt')).length > 10 && await p3.locator('.t2i-vars input').count() >= 1, '点「试试这个」：提示词和变量输入框都填好了');
    check(await p3.locator('.t2i-tplchip-name').count() === 1, '编辑器上标出来源模板', await p3.locator('.t2i-tplchip-name').innerText().catch(() => ''));
    // 批量变量
    await p3.locator('.t2i-vf-toggle').first().click();
    await p3.waitForSelector('.t2i-batch-text');
    await p3.fill('.t2i-batch-text', '一只陶瓷马克杯\n一款蓝牙音箱\n一盒精装茶叶');
    check(/3\s*行/.test(await p3.locator('.t2i-batch-sum').innerText()), '批量：三行算三组', (await p3.locator('.t2i-batch-sum').innerText()).replace(/\s+/g, ' '));
    await p3.locator('.t2i-batch-save').click();
    await p3.locator('.t2i-side .seg[aria-label="每次出几张"] button', { hasText: /^2$/ }).click();
    check(/生成\s*6\s*张/.test(await p3.locator('.t2i-dock .t2i-gen-btn').innerText()), '批量 3 行 × 2 张：按钮写「生成 6 张」', (await p3.locator('.t2i-dock .t2i-gen-btn').innerText()).replace(/\s+/g, ' '));
    // 反向词
    await p3.locator('.t2i-neg .t2i-toggle').click();
    await p3.fill('.t2i-neg-input', '');
    await p3.locator('.t2i-neg-acts .t2i-add').first().click();
    check(/水印/.test(await p3.inputValue('.t2i-neg-input')), '「常用反向词」一键填入', await p3.inputValue('.t2i-neg-input'));
    // 修饰词
    await p3.locator('.t2i-mods .t2i-add').click();
    await p3.waitForSelector('.t2i-picker');
    const modBtn = p3.locator('.t2i-picker .t2i-dialog-body button.t2i-chip, .t2i-picker .t2i-dialog-body .t2i-chip button, .t2i-picker .t2i-dialog-body [aria-pressed]').first();
    const canPick = await modBtn.count();
    if (canPick) await modBtn.click();
    await p3.locator('.t2i-picker .t2i-dialog-foot .btn-primary').click();
    check(canPick > 0 && await p3.locator('.t2i-mods .t2i-chip').count() === 1, '修饰词：选一个，编辑器下出现标签', await p3.locator('.t2i-mods .t2i-chip').count());
    // 参考图
    await p3.locator('.t2i-ref input[type="file"]').setInputFiles({ name: '参考.png', mimeType: 'image/png', buffer: makePng(320, 240, 5) });
    await p3.waitForSelector('.t2i-ref-card', { timeout: 4000 }).catch(() => {});
    check(/320×240/.test(await p3.locator('.t2i-ref-card').innerText().catch(() => '')), '参考图：显示缩略图和尺寸', (await p3.locator('.t2i-ref-card').innerText().catch(() => '')).replace(/\s+/g, ' '));
    check(await p3.locator('.t2i-dock .t2i-gen-ref').count() === 1, '生成按钮旁标「参考图模式」');
    await settle(500);
    await shot(p3, '20-影楼-批量与参考图.png');
    // 配方复制 → 清空 → 撤销 → 清空 → 粘贴配方
    const body3 = await p3.inputValue('#t2i-prompt');
    await p3.locator('.t2i-composer-foot .t2i-menu-trigger').click();
    await p3.locator('.t2i-menu-list button', { hasText: '复制配方' }).click();
    const recipe = await p3.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    check(recipe.trim().startsWith('{'), '复制配方：剪贴板里是一段 JSON', recipe.slice(0, 30));
    await p3.locator('.t2i-clear').click();
    check(await p3.inputValue('#t2i-prompt') === '', '清空编辑器');
    const undo = await p3.waitForSelector('.t2i-toast-act', { timeout: 3000 }).then(() => true, () => false);
    check(undo, '清空后提示条带「撤销」');
    if (undo) { await p3.click('.t2i-toast-act'); check(await p3.inputValue('#t2i-prompt') === body3, '撤销后内容回来'); }
    await p3.locator('.t2i-clear').click();
    await p3.locator('.t2i-composer-foot .t2i-menu-trigger').click();
    await p3.locator('.t2i-menu-list button', { hasText: '粘贴配方' }).click();
    await p3.waitForSelector('.t2i-recipe-text');
    await p3.fill('.t2i-recipe-text', recipe);
    await p3.locator('.t2i-recipe-apply').click();
    await settle(400);
    check(await p3.inputValue('#t2i-prompt') === body3 && /生成\s*6\s*张/.test(await p3.locator('.t2i-dock .t2i-gen-btn').innerText()), '粘贴配方：正文、批量、张数都还原');
    // 总张数超过 CONFIRM_OVER（queue.ts，现在是 4）先确认：3 行 × 2 张 = 6 张要确认，写明张数和按张计费
    const sentBefore = srv.requests.length;
    await p3.locator('.t2i-dock .t2i-gen-btn').click();
    await p3.locator('.t2i-comply-check').click({ timeout: 4000 }).catch(() => {});
    await p3.locator('.t2i-comply-ok').click({ timeout: 2000 }).catch(() => {});
    const ask = await p3.waitForSelector('.t2i-confirm', { timeout: 4000 }).then(() => true, () => false);
    const askText = ask ? (await p3.locator('.t2i-confirm').innerText()).replace(/\s+/g, ' ') : '';
    check(ask && /将生成 6 张/.test(askText) && /按张计费/.test(askText), `总张数 6 张超过 ${CONFIRM_OVER}：先弹确认，写明张数和按张计费`, askText);
    if (ask) await p3.locator('.t2i-confirm .t2i-dialog-foot .btn').first().click();
    await settle(300);
    check(await p3.locator('.t2i-job').count() === 0 && srv.requests.length === sentBefore, '确认框点取消：不生成，一个请求都没发');
    // 刚好 CONFIRM_OVER 张不用确认：关掉批量，每次 4 张
    await p3.locator('.t2i-vf-batch, .t2i-vf-toggle.is-on').first().click();
    await p3.waitForSelector('.t2i-batch-text');
    await p3.locator('.t2i-batch-off').click();
    await p3.locator('.t2i-side .seg[aria-label="每次出几张"] button', { hasText: new RegExp(`^${CONFIRM_OVER}$`) }).click();
    srv.delayMs = 300;
    await p3.locator('.t2i-dock .t2i-gen-btn').click();
    await p3.waitForSelector('.t2i-job', { timeout: 4000 }).catch(() => {});
    check(await p3.locator('.t2i-confirm').count() === 0 && await p3.locator('.t2i-job').count() === CONFIRM_OVER, `刚好 ${CONFIRM_OVER} 张：不弹确认，直接排队`, await p3.locator('.t2i-job').count());
    await p3.waitForFunction((n) => document.querySelectorAll('.t2i-job.is-done img').length >= n, CONFIRM_OVER, { timeout: 30000 }).catch(() => {});
    await ctx3.close();

    console.log('控制台');
    check(errors.length === 0, '页面没有报错', errors.slice(0, 5).join(' | '));
  } finally {
    await browser.close();
    server.close();
  }
  console.log(failures ? `\n${failures} 项没过` : '\n全部通过');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); try { server.close(); } catch { /* 已经关了 */ } process.exit(1); });
