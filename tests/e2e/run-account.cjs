// 账号与积分前端验收（node tests/e2e/run-account.cjs）。方案见 docs/计划/账号与积分方案.md 第 6、8 节。
//   起一个本地假服务端（Node http）：托管前端构建产物，按方案第 5 节假装注册、登录、退出、/api/me、流水、套餐、订单、
//   改密码、改资料，以及 /api/generate、/api/retouch 的 401 / 402 / 扣费与 billing 字段。不调用任何真实生图上游。
//   覆盖第 8 节里前端能验的条目：
//     - accounts 字段缺失时一切照旧（没有登录入口、生成请求体里没有 op）；
//     - 不登录本机修图可用；文生图「生成」、模型修图「修这一张」被拦下时弹登录，登录后自动接着做；
//     - 注册校验（用户名规则、保留字、密码规则、两次不一致、邮箱格式、重名）与到账提示；
//     - 顶栏余额、扣费后用 billing.balance 立即刷新；消耗提示与单价一致；op 字段与方案一致；
//     - 402「积分不够」卡片；队列遇 402 暂停，补充积分后继续；
//     - 套餐页双币种价格（¥49 / ¥980 等）、「开通」生成待支付订单；账户中心各页签；改密码；强制改密码；
//     - 头像菜单与积分抽屉在修图台空状态、文生图、两套外观、390 宽下都浮在最上面，菜单项用真实 click() 点得到；
//     - 两个账号的「我的资产」互不可见（IndexedDB 按用户 id 分库）；
//     - 两套外观与 390 宽截图。
// 构建：默认构建到 tmp/account-e2e/dist（不碰 apps/web/dist）；XH_DIST=apps/web/dist 直接用已有产物。
// 截图写到 docs/验收/20261116-账号与积分/截图/。
const { execSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, statSync } = require('node:fs');
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { extname, join, normalize } = require('node:path');
const zlib = require('node:zlib');
const { chromium } = require('playwright');
const { sampleDataUrl } = require('./lib/sample.cjs');

const root = join(__dirname, '../..');
const shots = join(root, 'docs/验收/20261116-账号与积分/截图');
const dist = process.env.XH_DIST ? join(root, process.env.XH_DIST) : join(root, 'tmp/account-e2e/dist');
const softGl = process.env.XH_SOFT_GL ? process.env.XH_SOFT_GL === '1' : process.platform === 'linux';
const LAUNCH = { args: softGl ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'] : [], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } };

let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}

function png(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      const i = row + 1 + x * 3;
      raw[i] = Math.round(60 + 180 * (x / w)); raw[i + 1] = Math.round(80 + 120 * (y / h)); raw[i + 2] = 150;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ———— 假服务端的数据 ————
const PLANS = [
  { id: 'free', name: '免费', credits: 0, price: { CNY: 0, JPY: 0 }, perks: ['注册一次性送 100 积分（90 天有效）', '同时出图 4 张', '资产只存本机'], limits: { concurrency: 4, batchMax: 10 } },
  { id: 'lite', name: '轻享 Lite', credits: 600, price: { CNY: 4900, JPY: 980 }, perks: ['每月 600 积分（约 60 张）', '同时出图 4 张'], limits: { concurrency: 4, batchMax: 20 } },
  { id: 'pro', name: '专业 Pro', credits: 2000, price: { CNY: 12900, JPY: 2480 }, perks: ['每月 2,000 积分（约 200 张）', '同时出图 4 张', '批量单次 50 张'], limits: { concurrency: 4, batchMax: 50 } },
  { id: 'studio', name: '影楼 Studio', credits: 6000, price: { CNY: 29900, JPY: 5980 }, perks: ['每月 6,000 积分（约 600 张）', '同时出图 4 张', '批量单次 200 张', '优先排队（预留）'], limits: { concurrency: 4, batchMax: 200 } },
];
const PACKS = [
  { id: 's', name: '加油包·小', credits: 300, price: { CNY: 2900, JPY: 600 }, validDays: 365 },
  { id: 'm', name: '加油包·中', credits: 1000, price: { CNY: 8900, JPY: 1800 }, validDays: 365 },
  { id: 'l', name: '加油包·大', credits: 3000, price: { CNY: 23900, JPY: 4800 }, validDays: 365 },
];
const OPS = [
  ['txt2img', '文生图', { '1k': 10, '2k': 12, '4k': 15 }], ['txt2img_ref', '文生图带参考图', { '1k': 12, '2k': 14, '4k': 17 }],
  ['mretouch_standard', '模型修图·普修', { '1k': 10, '2k': 12, '4k': 15 }], ['mretouch_refined', '模型修图·精修', { '1k': 15, '2k': 17, '4k': 20 }],
  ['mretouch_transform', '模型修图·一键改造', { '1k': 12, '2k': 14, '4k': 17 }], ['region', '局部重做', { '-': 6 }],
];
const PRICING = OPS.flatMap(([op, opName, prices]) => Object.entries(prices).map(([tier, credits]) => ({ op, opName, tier, credits })));
const price = (op, tier) => (PRICING.find((r) => r.op === op && r.tier === tier) || PRICING.find((r) => r.op === op && r.tier === '-'))?.credits ?? 0;
const PAYMENT = { enabled: false, message: '在线支付即将开通，请联系管理员开通' };

function freshState() {
  return { accounts: { enabled: true, registration: true }, users: [], sessions: new Map(), seq: 1, orderSeq: 1, gens: [], retouches: [], delay: 600 };
}
let S = freshState();

function addUser(u) {
  const user = {
    id: S.seq++, username: u.username, password: u.password, nickname: u.nickname || u.username, email: u.email || null, role: u.role || 'user',
    currency: u.currency || 'CNY', mustChange: !!u.mustChange, plan: 'free', periodEnd: null, w: { plan: 0, pack: 0, gift: u.gift ?? 100 }, ledger: [], orders: [], ledgerSeq: 1,
  };
  S.users.push(user);
  if (user.w.gift) log(user, user.w.gift, 'gift', { note: '注册赠送' });
  return user;
}
const total = (u) => u.w.plan + u.w.pack + u.w.gift;
function log(u, delta, kind, extra = {}) {
  u.ledger.unshift({ id: u.ledgerSeq++, at: Date.now(), delta, balanceAfter: total(u), kind, op: extra.op ?? null, tier: extra.tier ?? null, note: extra.note ?? null, orderNo: extra.orderNo ?? null });
}
const planOf = (id) => PLANS.find((p) => p.id === id) || PLANS[0];
function meOf(u) {
  return {
    id: u.id, username: u.username, nickname: u.nickname, email: u.email, role: u.role, currency: u.currency, mustChangePassword: u.mustChange,
    plan: { id: u.plan, periodEnd: u.periodEnd, next: null },
    credits: { total: total(u), plan: u.w.plan, pack: u.w.pack, gift: u.w.gift, nextExpire: u.w.gift ? { amount: u.w.gift, at: Date.now() + 90 * 86400000 } : null },
    limits: { ...planOf(u.plan).limits },
  };
}
function spend(u, n) {
  let left = n;
  for (const k of ['plan', 'pack', 'gift']) { const t = Math.min(left, u.w[k]); u.w[k] -= t; left -= t; }
}

// ———— HTTP ————
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.wasm': 'application/wasm' };
const send = (res, status, obj, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(obj)); };
const fail = (res, status, code, message, extra = {}) => send(res, status, { error: { code, message }, ...extra });
const readBody = (req) => new Promise((resolve) => { const parts = []; req.on('data', (c) => parts.push(c)); req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { resolve({}); } }); });
function userOf(req) {
  const m = /(?:^|;\s*)xh_session=([^;]+)/.exec(req.headers.cookie || '');
  const id = m ? S.sessions.get(m[1]) : undefined;
  return id ? S.users.find((u) => u.id === id) || null : null;
}
function startSession(u) {
  const t = randomBytes(16).toString('hex');
  S.sessions.set(t, u.id);
  return { 'Set-Cookie': `xh_session=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` };
}
const imageReply = (ratio) => {
  const r = ratio && ratio.w > 0 && ratio.h > 0 ? ratio.w / ratio.h : 1;
  const w = r >= 1 ? 320 : Math.round(320 * r), h = r >= 1 ? Math.round(320 / r) : 320;
  return { image: `data:image/png;base64,${png(w, h).toString('base64')}`, width: w, height: h, model: 'fake-image', provider: 'primary', fallback: false, ms: S.delay };
};

/** 计费：返回 null 表示已经回了错误 */
function bill(req, res, body, allowed, fallbackOp) {
  if (!S.accounts?.enabled) return { u: null, op: null };
  const u = userOf(req);
  if (!u) { fail(res, 401, 'login_required', '要先登录'); return null; }
  if (u.mustChange) { fail(res, 403, 'password_change_required', '要先改密码'); return null; }
  const op = body.op ?? fallbackOp;
  if (!allowed.includes(op)) { fail(res, 400, 'bad_op', 'op 与接口不匹配'); return null; }
  if (op === 'region') {
    const g = body.region;
    const ok = g && ['x', 'y', 'w', 'h', 'imageWidth', 'imageHeight'].every((k) => Number.isInteger(g[k])) && g.x >= 0 && g.y >= 0 && g.x + g.w <= g.imageWidth && g.y + g.h <= g.imageHeight;
    if (!ok) { fail(res, 400, 'bad_region_op', '局部重做要带 region'); return null; }
  }
  const need = price(op, op === 'region' ? '-' : body.tier);
  if (total(u) < need) { fail(res, 402, 'insufficient_credits', '积分不够', { need, balance: total(u) }); return null; }
  return { u, op, need };
}
function settle(b, body, requestId) {
  if (!b.u) return undefined;
  spend(b.u, b.need);
  log(b.u, -b.need, 'spend', { op: b.op, tier: b.op === 'region' ? '-' : body.tier });
  return { charged: b.need, balance: total(b.u), requestId: requestId || randomBytes(8).toString('hex') };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  const M = req.method;
  if (path === '/api/health') {
    const h = {
      ok: true, version: '9.9.9-acc', keyConfigured: false, models: { vision: 'v', image: 'fake-image' },
      image: { configured: true, active: 'primary', fallback: false, providers: [{ id: 'primary', label: '主用模型', model: 'fake-image', enabled: true }], tiers: ['1k', '2k', '4k'], idempotent: true },
      admin: { open: true, tokenRequired: false },
    };
    if (S.accounts) h.accounts = S.accounts;
    return send(res, 200, h);
  }
  if (path === '/api/plans') return send(res, 200, { plans: PLANS, packs: PACKS, pricing: PRICING, payment: PAYMENT });
  if (path === '/api/auth/register' && M === 'POST') {
    const b = await readBody(req);
    const key = String(b.username || '').toLowerCase();
    if (S.users.some((u) => u.username.toLowerCase() === key)) return fail(res, 409, 'username_taken', '这个用户名已经有人用了');
    if (b.email && S.users.some((u) => u.email === b.email)) return fail(res, 409, 'email_taken', '这个邮箱已经注册过了');
    const u = addUser({ username: b.username, password: b.password, nickname: b.nickname, email: b.email, currency: b.currency });
    return send(res, 200, { user: meOf(u) }, startSession(u));
  }
  if (path === '/api/auth/login' && M === 'POST') {
    const b = await readBody(req);
    const u = S.users.find((x) => (x.username.toLowerCase() === String(b.username).toLowerCase() || x.email === b.username) && x.password === b.password);
    if (!u) return fail(res, 401, 'bad_credentials', '用户名或密码不对');
    return send(res, 200, { user: meOf(u) }, startSession(u));
  }
  if (path === '/api/auth/logout' && M === 'POST') {
    const m = /(?:^|;\s*)xh_session=([^;]+)/.exec(req.headers.cookie || '');
    if (m) S.sessions.delete(m[1]);
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'xh_session=; Path=/; Max-Age=0' });
  }
  if (path === '/api/me') { const u = userOf(req); return send(res, 200, { user: u ? meOf(u) : null }); }
  if (path.startsWith('/api/me/') || path.startsWith('/api/orders')) {
    const u = userOf(req);
    if (!u) return fail(res, 401, 'login_required', '要先登录');
    if (path === '/api/me/password') {
      const b = await readBody(req);
      if (b.oldPassword !== u.password) return fail(res, 400, 'bad_old_password', '原密码不对');
      u.password = b.newPassword; u.mustChange = false;
      return send(res, 200, { ok: true });
    }
    if (u.mustChange) return fail(res, 403, 'password_change_required', '要先改密码');
    if (path === '/api/me/profile') {
      const b = await readBody(req);
      if (b.nickname) u.nickname = b.nickname;
      if ('email' in b) u.email = b.email || null;
      if (b.currency) u.currency = b.currency;
      return send(res, 200, { user: meOf(u) });
    }
    if (path === '/api/me/ledger') {
      const cursor = Number(url.searchParams.get('cursor') || 0);
      const limit = Math.min(50, Number(url.searchParams.get('limit') || 50));
      const list = u.ledger.filter((l) => !cursor || l.id < cursor);
      const items = list.slice(0, limit);
      return send(res, 200, { items, next: list.length > limit ? String(items[items.length - 1].id) : null });
    }
    if (path === '/api/me/orders') return send(res, 200, { items: u.orders });
    if (path === '/api/me/logout-others') return send(res, 200, { ok: true, count: 0 });
    if (path === '/api/orders' && M === 'POST') {
      const b = await readBody(req);
      const [kind, id] = String(b.item).split(':');
      const thing = kind === 'plan' ? PLANS.find((p) => p.id === id) : PACKS.find((p) => p.id === id);
      if (!thing) return fail(res, 400, 'bad_item', '没有这个商品');
      const cur = b.currency || u.currency;
      const order = { no: `XH20261116${String(100000 + S.orderSeq++)}`, item: b.item, itemName: kind === 'plan' ? `${thing.name} 月度套餐` : thing.name, currency: cur, amount: thing.price[cur], status: 'pending', createdAt: Date.now(), paidAt: null };
      u.orders.unshift(order);
      return send(res, 200, { order, payment: PAYMENT });
    }
    if (path === '/api/orders/cancel' && M === 'POST') {
      const b = await readBody(req);
      const o = u.orders.find((x) => x.no === b.no && x.status === 'pending');
      if (!o) return fail(res, 404, 'order_not_found', '没有这张待支付订单');
      o.status = 'cancelled';
      return send(res, 200, { order: o });
    }
    return fail(res, 404, 'not_found', '没有这个接口');
  }
  if (path === '/api/generate' && M === 'POST') {
    const body = await readBody(req);
    const b = bill(req, res, body, ['txt2img', 'txt2img_ref'], body.reference ? 'txt2img_ref' : 'txt2img');
    if (!b) return;
    S.gens.push({ op: body.op, hasOp: 'op' in body, tier: body.tier, user: b.u?.username ?? null });
    await new Promise((r) => setTimeout(r, S.delay));
    return send(res, 200, { ...imageReply(body.ratio), ...(b.u ? { billing: settle(b, body) } : {}) });
  }
  if (path === '/api/retouch' && M === 'POST') {
    const body = await readBody(req);
    const b = bill(req, res, body, ['mretouch_standard', 'mretouch_refined', 'mretouch_transform', 'region'], 'mretouch_standard');
    if (!b) return;
    S.retouches.push({ op: body.op, tier: body.tier, region: body.region ?? null, user: b.u?.username ?? null });
    await new Promise((r) => setTimeout(r, S.delay));
    return send(res, 200, { ...imageReply(body.ratio), ...(b.u ? { billing: settle(b, body, body.requestId) } : {}) });
  }
  if (path === '/api/retouch/cancel') return send(res, 200, { cancelled: false });
  if (path.startsWith('/api/')) return fail(res, 404, 'not_found', '没有这个接口');
  let file = normalize(join(dist, decodeURIComponent(path)));
  if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, 'index.html');
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(readFileSync(file));
});

// ———— 页面小动作 ————
const settle_ = (page, ms = 600) => page.waitForTimeout(ms);
const shot = (page, name) => page.screenshot({ path: join(shots, name), timeout: 120000 });
async function skipIntro(page) {
  try { await page.waitForSelector('.intro', { timeout: 3000 }); } catch { return; }
  await page.keyboard.press('Shift');
  await page.waitForSelector('.intro', { state: 'detached', timeout: 15000 }).catch(() => {});
}
async function open(page, base, q) {
  await page.addInitScript((u) => { window.__XH_SAMPLE__ = u; }, sampleDataUrl);
  await page.goto(`${base}/?${q}`);
  await skipIntro(page);
  await page.waitForFunction(() => !!document.querySelector('header.top'));
  await settle_(page, 500);
}
const chipText = async (page) => (await page.locator('.acc-chip b').innerText().catch(() => '')).replace(/[,\s]/g, '');
const genBtn = (page) => page.locator('.t2i-gen-btn:visible').first();
async function writePrompt(page, text = '一只陶瓷马克杯放在木质桌面上，窗边柔和自然光') {
  await page.waitForSelector('#t2i-prompt');
  await page.fill('#t2i-prompt', text);
}
async function dropSample(page) {
  return page.evaluate(async () => {
    const b = await (await fetch(window.__XH_SAMPLE__)).blob();
    const dt = new DataTransfer();
    dt.items.add(new File([b], '客片01.jpg', { type: 'image/jpeg' }));
    document.querySelector('.stage').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
}
async function register(page, name, pass = 'abc12345', extra = {}) {
  if (!(await page.locator('.acc-auth').count())) { await page.locator('.acc-login-btn').click(); await page.waitForSelector('.acc-auth'); }
  await page.locator('.acc-tabs button', { hasText: '注册' }).click();
  await page.fill('#acc-reg-name', name);
  await page.fill('#acc-reg-pass', pass);
  await page.fill('#acc-reg-confirm', pass);
  if (extra.email) await page.fill('#acc-reg-email', extra.email);
  if (!(await page.locator('.acc-agree input').isChecked())) await page.locator('.acc-agree input').check();
  await page.locator('.acc-auth .acc-submit').click();
}
async function login(page, name, pass) {
  if (!(await page.locator('.acc-auth').count())) { await page.locator('.acc-login-btn').click(); await page.waitForSelector('.acc-auth'); }
  await page.locator('.acc-tabs button', { hasText: '登录' }).click();
  await page.fill('#acc-login-name', name);
  await page.fill('#acc-login-pass', pass);
  await page.locator('.acc-auth .acc-submit').click();
}
async function logout(page) {
  await page.locator('.acc-avatar').click();
  await page.locator('.acc-menu-list button[data-id="logout"]').click();
  await page.waitForSelector('.acc-login-btn');
}
/** 每个资产库里的资产数：{ 库名: 条数 } */
const assetDbs = (page) => page.evaluate(async () => {
  const out = {};
  for (const d of await indexedDB.databases()) {
    if (!d.name || !d.name.startsWith('xinghui-txt2img')) continue;
    out[d.name] = await new Promise((resolve) => {
      const r = indexedDB.open(d.name);
      r.onsuccess = () => { const db = r.result; try { const q = db.transaction('assets').objectStore('assets').count(); q.onsuccess = () => { db.close(); resolve(q.result); }; } catch { db.close(); resolve(-1); } };
      r.onerror = () => resolve(-1);
    });
  }
  return out;
});
/** 真实点击头像菜单里的一项（不用 dispatchEvent）：点得到就说明菜单浮在所有内容之上 */
async function menuClick(page, id) {
  await page.locator('.acc-avatar').click();
  await page.waitForSelector('.acc-menu-list');
  await page.locator(`.acc-menu-list button[data-id="${id}"]`).click({ timeout: 4000 });
}

// ———— 流程 ————
async function noAccounts(page, base) {
  console.log('\n账号系统关着（health 没有 accounts 字段）');
  S = freshState(); S.accounts = null;
  await open(page, base, 'view=create&theme=darkroom');
  check(await page.locator('.acc-top, .acc-login-btn, .acc-chip').count() === 0, '顶栏没有登录入口、没有积分');
  await writePrompt(page);
  check(await page.locator('.acc-cost').count() === 0, '生成按钮旁没有消耗提示');
  await genBtn(page).click();
  await page.waitForFunction(() => document.querySelectorAll('.t2i-job, .t2i-card, img').length > 0, null, { timeout: 10000 }).catch(() => {});
  for (let i = 0; i < 40 && !S.gens.length; i++) await settle_(page, 200);
  check(S.gens.length === 1 && !S.gens[0].hasOp, '照常出图，请求体里没有 op 字段', JSON.stringify(S.gens));
  check(await page.locator('.acc-auth').count() === 0, '没有弹登录');
  await page.goto(`${base}/?view=account`);
  await settle_(page, 800);
  check(!page.url().includes('view=account') || (await page.locator('.acc-page').count()) === 0, '?view=account 在账号系统关着时回到工作台');
}

async function signupAndGenerate(page, base) {
  console.log('\n不登录：本机修图可用；生成时弹登录，注册后自动接着生成');
  S = freshState();
  await open(page, base, 'view=retouch&theme=darkroom');
  check(await page.locator('.acc-login-btn').count() === 1, '顶栏右侧有「登录 / 注册」');
  await dropSample(page);
  await page.waitForFunction(() => document.querySelector('.app')?.className.includes('is-ready'), null, { timeout: 30000 }).catch(() => {});
  check(await page.locator('.app.is-ready').count() === 1 && await page.locator('.acc-auth').count() === 0, '不登录也能用本机修图（照片载入、没有弹登录）');

  await page.locator('.views button', { hasText: '文生图' }).click();
  await writePrompt(page);
  const cost0 = await page.locator('.t2i-gen .acc-cost:visible').first().getAttribute('data-credits').catch(() => null);
  check(cost0 === '10', '没登录时也写明「消耗 10 积分」（1 张 1K）', String(cost0));
  await genBtn(page).click();
  await page.waitForSelector('.acc-auth');
  check((await page.locator('.acc-reason').innerText()).includes('登录'), '点生成弹出登录窗，写明原因');
  check(S.gens.length === 0, '没登录时没有发生成请求');
  await settle_(page);
  await shot(page, '01-登录弹窗-暗房.png');

  // 注册校验
  await page.locator('.acc-tabs button', { hasText: '注册' }).click();
  await page.locator('.acc-auth .acc-submit').click();
  check(await page.locator('.acc-field-err').count() >= 3, '空表单提交：各项都有提示');
  const errOf = async (id) => (await page.locator(`#${id}`).locator('xpath=ancestor::div[contains(@class,"acc-field")][1]').locator('.acc-field-err').innerText().catch(() => ''));
  await page.fill('#acc-reg-name', 'ab'); check((await errOf('acc-reg-name')).includes('3–20'), '用户名太短有提示');
  await page.fill('#acc-reg-name', 'a b!'); check((await errOf('acc-reg-name')).includes('只能用'), '用户名有非法字符有提示');
  await page.fill('#acc-reg-name', 'Admin'); check((await errOf('acc-reg-name')).includes('保留'), '保留字 admin 不可用');
  await page.fill('#acc-reg-pass', 'abcdefgh'); check((await errOf('acc-reg-pass')).includes('字母和数字'), '密码没有数字有提示');
  await page.fill('#acc-reg-pass', 'abc12345'); await page.fill('#acc-reg-confirm', 'abc12346'); check((await errOf('acc-reg-confirm')).includes('不一样'), '两次密码不一致有提示');
  await page.fill('#acc-reg-email', 'not-an-email'); check((await errOf('acc-reg-email')).includes('格式'), '邮箱格式不对有提示');
  check(await page.locator('.acc-strength').count() === 1, '有密码强度提示');
  check((await page.locator('.acc-seg[aria-labelledby="acc-reg-cur"] button.is-on').innerText()) === '人民币', 'zh-CN 浏览器默认结算币种是人民币');
  await page.locator('.acc-terms summary', { hasText: '用户协议' }).first().click();
  check((await page.locator('.acc-terms[open] .acc-terms-body').first().innerText()).includes('初稿，上线前请法务过目'), '用户协议可展开，标注了初稿');
  await settle_(page);
  await shot(page, '02-注册校验-暗房.png');
  // 重名（服务端判）
  addUser({ username: 'taken', password: 'abc12345' });
  await page.fill('#acc-reg-email', '');
  await register(page, 'taken');
  await page.waitForFunction(() => document.querySelector('#acc-reg-name')?.closest('.acc-field')?.querySelector('.acc-field-err')?.textContent.includes('有人用了'), null, { timeout: 5000 }).catch(() => {});
  check((await errOf('acc-reg-name')).includes('有人用了'), '重名：服务端的提示落在用户名框下');

  await register(page, 'alice');
  await page.waitForSelector('.acc-chip', { timeout: 8000 });
  const toast = await page.locator('.acc-toast').innerText().catch(() => '');
  check(toast.includes('100') && toast.includes('90 天'), '注册成功提示「已送你 100 积分，90 天内有效」', toast);
  for (let i = 0; i < 50 && S.gens.length < 1; i++) await settle_(page, 200);
  check(S.gens.length === 1 && S.gens[0].op === 'txt2img' && S.gens[0].user === 'alice', '登录后自动接着生成，请求带 op=txt2img', JSON.stringify(S.gens));
  await page.waitForFunction(() => document.querySelector('.acc-chip b')?.textContent.replace(/\D/g, '') === '90', null, { timeout: 10000 }).catch(() => {});
  check(await chipText(page) === '90', '顶栏余额由 billing.balance 立即刷新为 90', await chipText(page));
  await settle_(page, 2000); // 等成片存进 alice 的资产库

  // 消耗提示与单价一致
  console.log('\n消耗提示');
  check(await page.locator('.t2i-gen .acc-cost:visible').first().getAttribute('data-credits') === '10', '1 张 1K：消耗 10 积分');
}

async function tiersAndShortage(page, base) {
  console.log('\n档位单价、402 卡片、队列暂停后继续（影楼外观）');
  const alice = S.users.find((u) => u.username === 'alice');
  await open(page, base, 'view=create&theme=studio');
  await page.waitForSelector('.acc-chip');
  await writePrompt(page);
  // 改档位和张数：直接点参数里的分段（影楼外观参数常驻）
  const paramsOpen = await page.locator('.t2i-params').isVisible().catch(() => false);
  if (!paramsOpen) await page.locator('[aria-label*="参数"]').first().click().catch(() => {});
  if (!(await page.locator('.seg[aria-label="清晰度档位"]:visible').count())) await page.locator('.t2i-summary:visible').first().click().catch(() => {});
  const tierSeg = page.locator('.seg[aria-label="清晰度档位"]:visible').first();
  if (await tierSeg.count()) {
    await tierSeg.locator('button', { hasText: '4K' }).click();
    await page.locator('.seg[aria-label="每次出几张"]:visible button', { hasText: /^2$/ }).click();
    await settle_(page, 300);
    check(await page.locator('.t2i-gen .acc-cost:visible').first().getAttribute('data-credits') === '30', '2 张 4K：消耗 30 积分（15 × 2）', await page.locator('.t2i-gen .acc-cost:visible').first().getAttribute('data-credits'));
    await page.locator('.seg[aria-label="每次出几张"]:visible button', { hasText: /^1$/ }).click();
    await tierSeg.locator('button', { hasText: '2K' }).click();
    await settle_(page, 300);
    check(await page.locator('.t2i-gen .acc-cost:visible').first().getAttribute('data-credits') === '12', '1 张 2K：消耗 12 积分');
    await tierSeg.locator('button', { hasText: '1K' }).click();
  } else check(false, '找到清晰度分段');

  // 服务端余额比本机看到的少：发出去被 402，队列暂停、弹卡片
  alice.w = { plan: 0, pack: 0, gift: 5 };
  const before = S.gens.length;
  await genBtn(page).click();
  await page.waitForSelector('.acc-short', { timeout: 8000 });
  const fig = await page.locator('.acc-short-figure').innerText();
  check(/10[\s\S]*5[\s\S]*5/.test(fig), '402：卡片写明这次要 10、现有 5、还差 5', fig.replace(/\s+/g, ' '));
  check(S.gens.length === before, '402 时没有出图');
  check(await chipText(page) === '5', '顶栏余额跟着变成 5', await chipText(page));
  await settle_(page);
  await shot(page, '03-积分不够-影楼.png');
  await page.locator('.acc-short .btn', { hasText: '先不了' }).click();
  const paused = await page.locator('.t2i-queue .btn', { hasText: '继续' }).count();
  check(paused === 1, '队列暂停，排队的任务还在，有「继续」');
  // 本机已知余额不够：直接弹卡片，不发请求
  await genBtn(page).click();
  await page.waitForSelector('.acc-short', { timeout: 4000 }).catch(() => {});
  check(await page.locator('.acc-short').count() === 1, '余额明显不够时点生成直接弹「积分不够」');
  await page.locator('.acc-short .acc-short-pack').click();
  await page.waitForSelector('.acc-page');
  check(page.url().includes('view=account') && (await page.locator('.acc-page-tabs button.is-on').innerText()) === '套餐与加油包', '「买加油包」去账户中心的套餐页签');

  // 补充积分后继续
  alice.w.pack = 300;
  await page.locator('.views button', { hasText: '文生图' }).click();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('.acc-chip').click();
  await page.waitForSelector('.acc-drawer');
  await page.waitForFunction(() => document.querySelector('.acc-chip b')?.textContent.replace(/\D/g, '') === '305', null, { timeout: 6000 }).catch(() => {});
  await page.keyboard.press('Escape');
  const n0 = S.gens.length;
  await page.locator('.t2i-queue .btn', { hasText: '继续' }).click();
  for (let i = 0; i < 50 && S.gens.length === n0; i++) await settle_(page, 200);
  check(S.gens.length === n0 + 1, '补充积分后点「继续」，暂停的那张接着出', `${n0} → ${S.gens.length}`);
  await page.waitForFunction(() => document.querySelector('.acc-chip b')?.textContent.replace(/\D/g, '') === '295', null, { timeout: 8000 }).catch(() => {});
  check(await chipText(page) === '295', '扣 10 后余额 295', await chipText(page));
  await settle_(page, 2000);
}

async function accountCenter(page, base) {
  console.log('\n账户中心');
  for (const theme of ['darkroom', 'studio']) {
    await open(page, base, `view=account&tab=overview&theme=${theme}`);
    await page.waitForSelector('.acc-overview');
    const total = await page.locator('.acc-balance-total b').getAttribute('data-total');
    check(total === '295', `${theme} 概览：积分总数 295`, total);
    check(await page.locator('.acc-wallets.is-wide li').count() === 3, `${theme} 概览：三个钱包分项`);
    await page.waitForFunction(() => /\d/.test(document.querySelector('.acc-stat b')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    check((await page.locator('.acc-stat').first().innerText()).includes('20'), `${theme} 概览：本月消耗 20`, (await page.locator('.acc-stat').first().innerText()).replace(/\s+/g, ' '));
    await settle_(page, 700);
    await shot(page, `04-账户中心-概览-${theme === 'studio' ? '影楼' : '暗房'}.png`);

    await page.locator('.acc-page-tabs button[data-tab="ledger"]').click();
    await page.waitForSelector('.acc-ledger-table tbody tr');
    check(await page.locator('.acc-ledger-table tbody tr[data-kind="spend"]').count() === 2 && await page.locator('.acc-ledger-table tbody tr[data-kind="gift"]').count() === 1, `${theme} 积分明细：两条消耗、一条赠送`);
    await page.locator('.acc-toolbar select').selectOption('spend');
    check(await page.locator('.acc-ledger-table tbody tr').count() === 2, `${theme} 积分明细：按类型筛选`);
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }).catch(() => null), page.locator('.acc-csv').click()]);
    check(!!dl && (dl.suggestedFilename() || '').endsWith('.csv'), `${theme} 积分明细：导出 CSV`, dl?.suggestedFilename());
    await settle_(page, 500);
    await shot(page, `05-积分明细-${theme === 'studio' ? '影楼' : '暗房'}.png`);

    await page.locator('.acc-page-tabs button[data-tab="plans"]').click();
    await page.waitForSelector('.acc-plan[data-plan="lite"]');
    const lite = await page.locator('.acc-plan[data-plan="lite"] .acc-plan-price').innerText();
    const pro = await page.locator('.acc-plan[data-plan="pro"] .acc-plan-price').innerText();
    const studio = await page.locator('.acc-plan[data-plan="studio"] .acc-plan-price').innerText();
    check(lite.includes('¥49') && pro.includes('¥129') && studio.includes('¥299'), `${theme} 套餐：人民币 ¥49 / ¥129 / ¥299`, [lite, pro, studio].join(' | ').replace(/\s+/g, ' '));
    check(await page.locator('.acc-plan.is-current[data-plan="free"]').count() === 1, `${theme} 套餐：当前档（免费）高亮`);
    check((await page.locator('.acc-pack[data-pack="s"] .acc-pack-price').innerText()).includes('¥29'), `${theme} 加油包：小 ¥29`);
    check(await page.locator('.acc-price-table tr[data-op="mretouch_refined"]').innerText().then((t) => /15[\s\S]*17[\s\S]*20/.test(t)), `${theme} 单价表：精修 15 / 17 / 20`);
    await page.locator('.acc-cur button', { hasText: '日元' }).click();
    const liteJ = await page.locator('.acc-plan[data-plan="lite"] .acc-plan-price').innerText();
    const studioJ = await page.locator('.acc-plan[data-plan="studio"] .acc-plan-price').innerText();
    check(liteJ.includes('¥980') && studioJ.includes('5,980'), `${theme} 切日元：¥980 / ¥5,980`, `${liteJ} | ${studioJ}`.replace(/\s+/g, ' '));
    await settle_(page, 700);
    await shot(page, `06-套餐-日元-${theme === 'studio' ? '影楼' : '暗房'}.png`);
    await page.locator('.acc-cur button', { hasText: '人民币' }).click();
  }

  // 开通：生成待支付订单
  await page.locator('.acc-plan[data-plan="pro"] .acc-plan-buy').click();
  await page.waitForSelector('.acc-order-done');
  const msg = await page.locator('.acc-order-done').innerText();
  const no = await page.locator('.acc-order-no b').innerText();
  check(msg.includes('在线支付即将开通') && /^XH\d+/.test(no) && msg.includes('¥129'), '「开通」生成待支付订单，提示联系管理员、给出订单号', no);
  await settle_(page, 500);
  await shot(page, '07-订单已生成-影楼.png');
  await page.locator('.acc-order-done .btn', { hasText: '知道了' }).click();

  await page.locator('.acc-page-tabs button[data-tab="orders"]').click();
  await page.waitForSelector(`.acc-order-table tr[data-no="${no}"]`);
  check(await page.locator(`.acc-order-table tr[data-no="${no}"][data-status="pending"]`).count() === 1, '订单页：刚才的订单是「待支付」');
  await page.locator(`.acc-order-table tr[data-no="${no}"] .acc-order-cancel`).click();
  await page.waitForSelector(`.acc-order-table tr[data-no="${no}"][data-status="cancelled"]`, { timeout: 5000 }).catch(() => {});
  check(await page.locator(`.acc-order-table tr[data-no="${no}"][data-status="cancelled"]`).count() === 1, '订单页：待支付的可以取消');

  // 安全：改资料、改密码
  await page.locator('.acc-page-tabs button[data-tab="security"]').click();
  await page.waitForSelector('.acc-security');
  await page.fill('#acc-pf-nick', '爱丽丝');
  await page.locator('.acc-profile .acc-submit').click();
  await page.waitForFunction(() => document.querySelector('.acc-avatar span')?.textContent === '爱', null, { timeout: 5000 }).catch(() => {});
  check(await page.locator('.acc-avatar span').innerText() === '爱', '改昵称后头像首字跟着变');
  await page.fill('#acc-pw-old', 'wrong1234');
  await page.fill('#acc-pw-new', 'newpass123');
  await page.fill('#acc-pw-confirm', 'newpass123');
  await page.locator('.acc-pass-form .acc-submit').click();
  await page.waitForSelector('.acc-pass-form .acc-form-err', { timeout: 5000 }).catch(() => {});
  check((await page.locator('.acc-pass-form .acc-form-err').innerText().catch(() => '')).includes('原密码不对'), '原密码错：提示「原密码不对」');
  await page.fill('#acc-pw-old', 'abc12345');
  await page.locator('.acc-pass-form .acc-submit').click();
  await page.waitForFunction(() => document.querySelector('.acc-toast')?.textContent.includes('密码已改好'), null, { timeout: 5000 }).catch(() => {});
  check(S.users.find((u) => u.username === 'alice').password === 'newpass123', '改密码成功');
  await settle_(page, 500);
  await shot(page, '08-安全-影楼.png');
}

async function menusOnTop(page, base) {
  console.log('\n头像菜单与积分抽屉浮在最上面（真实点击）');
  for (const theme of ['darkroom', 'studio']) {
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width: w, height: h });
      for (const view of ['retouch', 'create']) {
        const tag = `${theme === 'studio' ? '影楼' : '暗房'} ${w} ${view === 'retouch' ? '修图台空状态' : '文生图'}`;
        await open(page, base, `view=${view}&theme=${theme}`);
        if (view === 'retouch') await page.evaluate(() => document.querySelector('.file')?.click());
        await page.waitForSelector('.acc-avatar');
        let ok = true;
        try { await menuClick(page, 'account'); await page.waitForSelector('.acc-page', { timeout: 4000 }); } catch (e) { ok = false; console.log('   ', String(e.message).split('\n')[0]); }
        check(ok, `${tag}：头像菜单「账户中心」真实点击可达`);
        await page.locator('.acc-back').click().catch(() => {});
        await open(page, base, `view=${view}&theme=${theme}`);
        await page.locator('.acc-chip').click();
        await page.waitForSelector('.acc-drawer');
        let ok2 = true;
        try { await page.locator('.acc-drawer-foot .btn', { hasText: '套餐与积分' }).click({ timeout: 4000 }); await page.waitForSelector('.acc-plans', { timeout: 4000 }); } catch (e) { ok2 = false; console.log('   ', String(e.message).split('\n')[0]); }
        check(ok2, `${tag}：积分抽屉按钮真实点击可达`);
      }
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function narrowShots(page, base) {
  console.log('\n390 宽截图');
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ['darkroom', 'studio']) {
    const tn = theme === 'studio' ? '影楼' : '暗房';
    await open(page, base, `view=account&tab=overview&theme=${theme}`);
    await page.waitForSelector('.acc-overview');
    await settle_(page, 800);
    await shot(page, `09-窄屏-概览-${tn}.png`);
    const overflow = await page.evaluate(() => document.querySelector('.acc-main').scrollWidth > document.querySelector('.acc-main').clientWidth + 1);
    check(!overflow, `${tn} 390 宽：账户中心没有横向溢出`);
    await page.locator('.acc-page-tabs button[data-tab="ledger"]').click();
    await page.waitForSelector('.acc-ledger-table tbody tr');
    await settle_(page, 600);
    await shot(page, `10-窄屏-积分明细-${tn}.png`);
    await page.locator('.acc-page-tabs button[data-tab="plans"]').click();
    await page.waitForSelector('.acc-plan');
    await settle_(page, 700);
    await shot(page, `11-窄屏-套餐-${tn}.png`);
    await page.locator('.acc-chip').click();
    await page.waitForSelector('.acc-drawer');
    await settle_(page, 600);
    await shot(page, `12-窄屏-积分抽屉-${tn}.png`);
    await page.keyboard.press('Escape');
    await page.locator('.acc-avatar').click();
    await settle_(page, 400);
    await shot(page, `13-窄屏-头像菜单-${tn}.png`);
    await page.keyboard.press('Escape');
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function retouchFlow(page, base) {
  console.log('\n模型修图：没登录点「修这一张」弹登录，登录后自动提交，op 与扣费一致');
  await open(page, base, 'view=retouch&theme=darkroom');
  await logout(page);
  await dropSample(page);
  await page.waitForFunction(() => document.querySelector('.app')?.className.includes('is-ready'), null, { timeout: 30000 }).catch(() => {});
  await page.evaluate(() => window.__xhShell.enterRefine());
  await page.waitForSelector('.mr-go-one');
  await page.locator('.mr-guide-go').click().catch(() => {});
  if (!(await page.locator('.mr-foot .mr-check input').isChecked())) await page.locator('.mr-foot .mr-check').click();
  const cost = await page.locator('.mr-go-one .acc-cost').getAttribute('data-credits').catch(() => null);
  check(cost === '15', '「修这一张」上写消耗 15 积分（模型精修 1K）', String(cost));
  await page.locator('.mr-go-one').click();
  await page.waitForSelector('.acc-auth');
  check(S.retouches.length === 0, '没登录不发请求，弹登录');
  await login(page, 'alice', S.users.find((u) => u.username === 'alice').password);
  for (let i = 0; i < 60 && !S.retouches.length; i++) await settle_(page, 250);
  check(S.retouches.length === 1 && S.retouches[0].op === 'mretouch_refined' && S.retouches[0].user === 'alice', '登录后自动提交，op=mretouch_refined', JSON.stringify(S.retouches));
  await page.waitForFunction(() => document.querySelector('.acc-chip b')?.textContent.replace(/\D/g, '') === '280', null, { timeout: 15000 }).catch(() => {});
  check(await chipText(page) === '280', '扣 15 后余额 280', await chipText(page));
  await settle_(page, 600);
  await shot(page, '14-模型修图-消耗提示-暗房.png');
}

async function forcedPassword(page, base) {
  console.log('\n管理员首次登录强制改密码，菜单里有「管理后台」');
  addUser({ username: 'boss', password: 'boot1234', role: 'admin', mustChange: true, gift: 0 });
  await open(page, base, 'view=create&theme=studio');
  await logout(page);
  await login(page, 'boss', 'boot1234');
  await page.waitForSelector('.acc-pw-dialog', { timeout: 5000 }).catch(() => {});
  check(await page.locator('.acc-pw-dialog').count() === 1, '登录后弹「请先改密码」');
  await settle_(page, 500);
  await shot(page, '15-强制改密码-影楼.png');
  await page.fill('#acc-pw-old', 'boot1234');
  await page.fill('#acc-pw-new', 'boss5678x');
  await page.fill('#acc-pw-confirm', 'boss5678x');
  await page.locator('.acc-pw-dialog .acc-submit').click();
  await page.waitForSelector('.acc-pw-dialog', { state: 'detached', timeout: 5000 }).catch(() => {});
  check(S.users.find((u) => u.username === 'boss').mustChange === false, '改完密码，标记清掉');
  let ok = true;
  try { await menuClick(page, 'admin'); await page.waitForFunction(() => document.querySelector('.app')?.className.includes('view-admin'), null, { timeout: 4000 }); } catch { ok = false; }
  check(ok && page.url().includes('view=admin'), '管理员菜单「管理后台」真实点击进入 ?view=admin');
}

async function assetsIsolation(page, base) {
  console.log('\n两个账号的「我的资产」互不可见');
  await open(page, base, 'view=create&theme=darkroom');
  await logout(page);
  await register(page, 'bob');
  await page.waitForSelector('.acc-chip');
  await settle_(page, 800);
  const dbs = await assetDbs(page);
  const alice = S.users.find((u) => u.username === 'alice').id, bob = S.users.find((u) => u.username === 'bob').id;
  check((dbs[`xinghui-txt2img-u${alice}`] ?? 0) >= 2, 'alice 的图在 xinghui-txt2img-u<alice> 库里', JSON.stringify(dbs));
  check(!dbs[`xinghui-txt2img-u${bob}`], 'bob 的库里没有 alice 的图', JSON.stringify(dbs));
  await page.locator('button[title^="我的资产"]:visible').first().click();
  await page.waitForFunction(() => document.querySelector('.t2i')?.getAttribute('data-tab') === 'assets', null, { timeout: 5000 }).catch(() => {});
  check(await page.locator('.t2i').getAttribute('data-tab') === 'assets', '打开了「我的资产」');
  await settle_(page, 800);
  const cards = await page.locator('.t2i-asset').count();
  check(cards === 0, 'bob 打开「我的资产」看不到 alice 的图', String(cards));
  await logout(page);
  await login(page, 'alice', S.users.find((u) => u.username === 'alice').password);
  await page.waitForSelector('.acc-chip');
  await page.waitForFunction(() => document.querySelectorAll('.t2i-asset').length >= 2, null, { timeout: 8000 }).catch(() => {});
  const cardsA = await page.locator('.t2i-asset').count();
  if (cardsA < 2) console.log('    调试：', JSON.stringify(await assetDbs(page)), await page.locator('.t2i').getAttribute('data-tab'), (await page.locator('.t2i-main, main.create').first().innerText()).slice(0, 200).replace(/\s+/g, ' '));
  check(cardsA >= 2, '换回 alice，资产列表重新读出她自己的图', String(cardsA));
}

(async () => {
  mkdirSync(shots, { recursive: true });
  if (!process.env.XH_DIST) {
    console.log('构建前端（vite build → tmp/account-e2e/dist）');
    execSync(`npx vite build --outDir "${dist}" --emptyOutDir --logLevel warn`, { cwd: join(root, 'apps/web'), stdio: 'inherit' });
  }
  if (!existsSync(join(dist, 'index.html'))) throw new Error(`没有构建产物：${dist}`);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(LAUNCH);
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, locale: 'zh-CN' });
    await ctx.addInitScript(() => {
      try { if (!localStorage.getItem('xh.t2i.prefs')) localStorage.setItem('xh.t2i.prefs', JSON.stringify({ complianceAck: true, onboarded: true })); } catch { /* 无所谓 */ }
    });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`[console] ${m.text()}`); });
    const only = (process.env.XH_ONLY || '').split(',').filter(Boolean);
    const skip = (name) => only.length > 0 && !only.includes(name);
    await noAccounts(page, base);
    await signupAndGenerate(page, base);
    await tiersAndShortage(page, base);
    if (!skip('center')) await accountCenter(page, base);
    if (!skip('menus')) await menusOnTop(page, base);
    if (!skip('narrow')) await narrowShots(page, base);
    if (!skip('retouch')) await retouchFlow(page, base);
    if (!skip('assets')) await assetsIsolation(page, base);
    if (!skip('admin')) await forcedPassword(page, base);
    check(errors.length === 0, '全程没有页面报错', errors.slice(0, 3).join(' | '));
  } catch (e) {
    failures++;
    console.error('\n脚本中断：', e);
    if (errors.length) console.error(errors.join('\n'));
  } finally {
    await browser.close();
    server.close();
    server.closeAllConnections?.();
  }
  console.log(failures ? `\n${failures} 项没过` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
