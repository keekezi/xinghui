// 账号与积分前端 × 真服务端的主流程（node tests/e2e/run-account-real.cjs）。
//   起真服务端 apps/api/server.mjs：XH_ACCOUNTS=1、临时数据库（tmp/account-real/）、测试用的引导管理员；
//   生图上游指向本脚本里的假上游（不读 .env，不调用任何真实生图服务）。前端用 apps/web/dist（先 npm run build）。
//   走一遍：注册 → 生成被拦、注册后自动接着出 → 余额按 billing 刷新 → 模型修图扣费与 op → 套餐页价格与待支付订单
//          → 服务端 402 弹「积分不够」→ 管理员首次登录强制改密码、菜单进管理后台。
const { spawn } = require('node:child_process');
const { mkdirSync, rmSync } = require('node:fs');
const http = require('node:http');
const { join } = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { sampleDataUrl } = require('./lib/sample.cjs');

const root = join(__dirname, '../..');
const WORK = join(root, 'tmp/account-real');
const BOSS = 'boss_e2e', BOSS_PW = 'Boot-pass-1234';
let failures = 0;
const check = (ok, what, detail = '') => { console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`); if (!ok) failures++; };

function png(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * (w * 3 + 1) + 1 + x * 3; raw[i] = (x * 255 / w) | 0; raw[i + 1] = (y * 255 / h) | 0; raw[i + 2] = 140; }
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const b = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(zlib.crc32(b) >>> 0); return Buffer.concat([l, b, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const IMG = png(512, 512).toString('base64');
const upCalls = [];
const upstream = http.createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    upCalls.push(req.url);
    res.writeHead(req.url.startsWith('/v1/images/') ? 200 : 200, { 'Content-Type': 'application/json' });
    if (req.url.startsWith('/v1/images/')) setTimeout(() => res.end(JSON.stringify({ data: [{ b64_json: IMG }] })), 400);
    else res.end(JSON.stringify({ data: [{ id: 'gpt-image-2.6-sunburst' }] }));
  });
});

function startServer(base) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'apps/api/server.mjs')], {
      env: {
        PATH: process.env.PATH, PORT: '0', XH_ACCOUNTS: '1', XH_DB_FILE: join(WORK, 'xinghui.db'), XH_CONFIG_FILE: join(WORK, 'config.json'),
        XH_BOOTSTRAP_ADMIN_USER: BOSS, XH_BOOTSTRAP_ADMIN_PASSWORD: BOSS_PW, XH_API_BASE: base, XH_API_KEY: 'sk-fake-test', XH_IMAGE_API_BASE: base, XH_IMAGE_API_KEY: 'sk-fake-test',
        XH_STATIC_DIR: join(root, 'apps/web/dist'), XH_RATE_BURST: '2000', XH_GEN_RATE_BURST: '2000', XH_ADMIN_RATE_BURST: '2000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const st = { child, out: '', port: 0 };
    child.stdout.on('data', (d) => { st.out += d; const m = /"msg":"listening".*?"port":(\d+)/.exec(st.out); if (m && !st.port) { st.port = Number(m[1]); resolve(st); } });
    child.stderr.on('data', (d) => { st.out += d; });
    child.on('exit', () => { if (!st.port) reject(new Error('服务没有启动：' + st.out)); });
  });
}

const chip = async (page) => (await page.locator('.acc-chip b').innerText().catch(() => '')).replace(/\D/g, '');
const waitChip = (page, v, ms = 15000) => page.waitForFunction((x) => document.querySelector('.acc-chip b')?.textContent.replace(/\D/g, '') === x, v, { timeout: ms }).catch(() => {});
async function skipIntro(page) {
  try { await page.waitForSelector('.intro', { timeout: 3000 }); } catch { return; }
  await page.keyboard.press('Shift');
  await page.waitForSelector('.intro', { state: 'detached', timeout: 15000 }).catch(() => {});
}

(async () => {
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upBase = `http://127.0.0.1:${upstream.address().port}/v1`;
  const S = await startServer(upBase);
  const base = `http://127.0.0.1:${S.port}`;
  const browser = await chromium.launch();
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    await ctx.addInitScript(() => { try { if (!localStorage.getItem('xh.t2i.prefs')) localStorage.setItem('xh.t2i.prefs', JSON.stringify({ complianceAck: true, onboarded: true })); } catch { /* 无所谓 */ } });
    const page = await ctx.newPage();
    await page.addInitScript((u) => { window.__XH_SAMPLE__ = u; }, sampleDataUrl);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });

    console.log('注册与文生图');
    await page.goto(`${base}/?view=create&theme=darkroom`);
    await skipIntro(page);
    await page.waitForSelector('.acc-login-btn');
    check(true, '真服务端 health 带 accounts，顶栏出现「登录 / 注册」');
    await page.fill('#t2i-prompt', '一只陶瓷马克杯放在木质桌面上，窗边柔和自然光');
    await page.locator('.t2i-gen-btn:visible').first().click();
    await page.waitForSelector('.acc-auth');
    await page.locator('.acc-tabs button', { hasText: '注册' }).click();
    await page.fill('#acc-reg-name', 'carol_e2e');
    await page.fill('#acc-reg-pass', 'carol12345');
    await page.fill('#acc-reg-confirm', 'carol12345');
    await page.locator('.acc-agree input').check();
    await page.locator('.acc-auth .acc-submit').click();
    await page.waitForSelector('.acc-chip', { timeout: 8000 });
    await waitChip(page, '90');
    check(await chip(page) === '90', '注册送 100，自动接着出 1 张 1K，余额 90', await chip(page));
    check(upCalls.filter((u) => u.startsWith('/v1/images/')).length === 1, '上游只被调了一次');

    console.log('模型修图');
    await page.locator('.views button', { hasText: '修图' }).click();
    await page.evaluate(async () => {
      const b = await (await fetch(window.__XH_SAMPLE__)).blob();
      const dt = new DataTransfer(); dt.items.add(new File([b], '客片.jpg', { type: 'image/jpeg' }));
      document.querySelector('.stage').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await page.waitForFunction(() => document.querySelector('.app')?.className.includes('is-ready'), null, { timeout: 30000 }).catch(() => {});
    await page.evaluate(() => window.__xhShell.enterRefine());
    await page.waitForSelector('.mr-go-one');
    if (!(await page.locator('.mr-foot .mr-check input').isChecked())) await page.locator('.mr-foot .mr-check').click();
    const cost = await page.locator('.mr-go-one .acc-cost').getAttribute('data-credits');
    await page.locator('.mr-go-one').click();
    await waitChip(page, String(90 - Number(cost)), 30000);
    check(cost === '15' && await chip(page) === '75', '模型精修 1K 提示 15 积分，扣后余额 75', `${cost} / ${await chip(page)}`);

    console.log('套餐与订单');
    await page.goto(`${base}/?view=account&tab=plans`);
    await page.waitForSelector('.acc-plan[data-plan="lite"]');
    check((await page.locator('.acc-plan[data-plan="lite"] .acc-plan-price').innerText()).includes('¥49'), '轻享 ¥49');
    await page.locator('.acc-cur button', { hasText: '日元' }).click();
    check((await page.locator('.acc-plan[data-plan="lite"] .acc-plan-price').innerText()).includes('¥980'), '切日元 ¥980');
    await page.locator('.acc-pack[data-pack="s"] .acc-pack-buy').click();
    await page.waitForSelector('.acc-order-done');
    const no = await page.locator('.acc-order-no b').innerText();
    check(/^XH\d{8}/.test(no) && (await page.locator('.acc-order-done').innerText()).includes('联系管理员'), '加油包生成待支付订单', no);
    await page.locator('.acc-order-done .btn', { hasText: '知道了' }).click();
    await page.locator('.acc-page-tabs button[data-tab="ledger"]').click();
    await page.waitForSelector('.acc-ledger-table tbody tr');
    check(await page.locator('.acc-ledger-table tbody tr[data-kind="spend"]').count() === 2, '积分明细里两条消耗');

    console.log('服务端 402');
    await page.goto(`${base}/?view=create`);
    await page.waitForSelector('.acc-chip');
    const db = new DatabaseSync(join(WORK, 'xinghui.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    const uid = db.prepare("SELECT id FROM users WHERE username = 'carol_e2e'").get().id;
    db.prepare('UPDATE wallets SET balance = 3 WHERE user_id = ?').run(uid);
    db.close();
    const shown = await chip(page);
    await page.fill('#t2i-prompt', '一只陶瓷马克杯放在木质桌面上，窗边柔和自然光');
    await page.locator('.t2i-gen-btn:visible').first().click();
    await page.waitForSelector('.acc-short', { timeout: 8000 }).catch(() => {});
    const fig = await page.locator('.acc-short-figure').innerText().catch(() => '');
    check(/10[\s\S]*3[\s\S]*7/.test(fig), `余额 3（页面显示 ${shown}）时生成：弹「积分不够」，要 10、有 3、差 7`, fig.replace(/\s+/g, ' '));
    await page.locator('.acc-short .btn', { hasText: '先不了' }).click().catch(() => {});

    console.log('管理员');
    await page.locator('.acc-avatar').click();
    await page.locator('.acc-menu-list button[data-id="logout"]').click();
    await page.locator('.acc-login-btn').click();
    await page.fill('#acc-login-name', BOSS);
    await page.fill('#acc-login-pass', BOSS_PW);
    await page.locator('.acc-auth .acc-submit').click();
    await page.waitForSelector('.acc-pw-dialog', { timeout: 6000 }).catch(() => {});
    check(await page.locator('.acc-pw-dialog').count() === 1, '引导管理员首次登录弹「请先改密码」');
    await page.fill('#acc-pw-old', BOSS_PW);
    await page.fill('#acc-pw-new', 'Boss-new-5678');
    await page.fill('#acc-pw-confirm', 'Boss-new-5678');
    await page.locator('.acc-pw-dialog .acc-submit').click();
    await page.waitForSelector('.acc-pw-dialog', { state: 'detached', timeout: 6000 }).catch(() => {});
    await page.locator('.acc-avatar').click();
    await page.locator('.acc-menu-list button[data-id="admin"]').click();
    await page.waitForFunction(() => document.querySelector('.app')?.className.includes('view-admin'), null, { timeout: 6000 }).catch(() => {});
    check(page.url().includes('view=admin'), '改完密码，菜单「管理后台」进入 ?view=admin');
    check(errors.length === 0, '全程没有页面报错', errors.slice(0, 3).join(' | '));
  } catch (e) {
    failures++;
    console.error('脚本中断：', e);
  } finally {
    await browser.close();
    S.child.kill();
    upstream.close();
  }
  console.log(failures ? `\n${failures} 项没过` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
