// 管理后台验收（node tests/e2e/run-admin.cjs）：
//   起一个假服务端（Node http 托管前端构建产物，按《账号与积分方案》5.1 与 5.4 实现 /api/me、登录和全部管理接口），
//   用 Playwright 把后台走一遍：
//     非管理员看不到入口、进不去，设置窗口里没有「模型与密钥」；管理员看到概览数字与三张折线；
//     搜索用户 → 加积分（扣减超额被拦）→ 开套餐 → 禁用 → 重置密码只显示一次；不能改自己；翻页；
//     订单「已收款」与取消；改单价（高亮、对比、保存提示）；注册开关；「模型与密钥」可用；
//     两套外观 + 390 宽窄屏截图。
// 构建：默认构建到 tmp/admin-e2e/dist（不碰 apps/web/dist）；XH_DIST=apps/web/dist 直接用已有产物。
// 截图写到 docs/验收/20261116-账号与积分/截图/（文件名带「后台-」前缀）。
// 加 --real：不用假服务端，起真服务端（apps/api/server.mjs；临时数据库与配置文件、本机假上游、不读 .env）跑主流程（realMain）。
const { execSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, statSync } = require('node:fs');
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { extname, join, normalize } = require('node:path');
const { chromium } = require('playwright');

const root = join(__dirname, '../..');
const shots = join(root, 'docs/验收/20261116-账号与积分/截图');
const dist = process.env.XH_DIST ? join(root, process.env.XH_DIST) : join(root, 'tmp/admin-e2e/dist');
const softGl = process.env.XH_SOFT_GL ? process.env.XH_SOFT_GL === '1' : process.platform === 'linux';
const LAUNCH = { args: softGl ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'] : [], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } };

let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}

// ———————————————— 假服务端的数据 ————————————————
const DAY = 86400000;
const now = Date.now();
const two = (n) => String(n).padStart(2, '0');
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
const PLANS = {
  free: { name: '免费', credits: 100, limits: { concurrency: 4, batchMax: 10 } },
  lite: { name: '轻享', credits: 600, limits: { concurrency: 4, batchMax: 20 } },
  pro: { name: '专业', credits: 2000, limits: { concurrency: 4, batchMax: 50 } },
  studio: { name: '影楼', credits: 6000, limits: { concurrency: 4, batchMax: 200 } },
};
const ITEMS = { 'plan:lite': ['轻享月度套餐', 4900], 'plan:pro': ['专业月度套餐', 12900], 'plan:studio': ['影楼月度套餐', 29900], 'pack:s': ['小加油包', 2900], 'pack:m': ['中加油包', 8900], 'pack:l': ['大加油包', 23900] };

function freshState() {
  const users = [];
  const add = (u) => { const id = users.length + 1; users.push({ id, nickname: u.username, email: null, role: 'user', disabled: false, mustChangePassword: false, currency: 'CNY', plan: 'free', periodEnd: null, wallets: { plan: 0, pack: 0, gift: 100 }, createdAt: now - (id * 3 + 1) * DAY, lastLoginAt: null, password: 'Passw0rd!', ...u }); return users[users.length - 1]; };
  add({ username: 'boss', nickname: '老板', role: 'admin', email: 'boss@example.com', wallets: { plan: 0, pack: 0, gift: 0 }, lastLoginAt: now - 3600000, password: 'Admin-Pass-123' });
  add({ username: 'alice', nickname: '爱丽丝', email: 'alice@example.com', lastLoginAt: now - 2 * DAY });
  add({ username: 'bob', nickname: 'Bob', plan: 'pro', periodEnd: now + 12 * DAY, wallets: { plan: 1340, pack: 300, gift: 20 }, lastLoginAt: now - DAY });
  add({ username: 'carol', nickname: '卡萝', disabled: true });
  add({ username: '小影楼', nickname: '城南小影楼', plan: 'studio', periodEnd: now + 2 * DAY, currency: 'JPY', wallets: { plan: 5100, pack: 0, gift: 0 } });
  for (let i = 1; i <= 40; i++) add({ username: `user${two(i)}`, createdAt: now - (60 + i) * DAY });
  const ledger = [
    { id: 1, userId: 2, at: now - 5 * DAY, delta: 100, kind: 'gift', op: null, tier: null, note: '注册赠送', orderNo: null },
    { id: 2, userId: 2, at: now - 4 * DAY, delta: -10, kind: 'spend', op: 'txt2img', tier: '1k', note: null, orderNo: null },
    { id: 3, userId: 2, at: now - 4 * DAY + 1000, delta: 10, kind: 'refund', op: 'txt2img', tier: '1k', note: '上游失败', orderNo: null },
  ];
  const orders = [
    { no: 'XH20261116A1B2C3', userId: 2, item: 'plan:pro', currency: 'CNY', amount: 12900, status: 'pending', createdAt: now - 3 * 3600000, paidAt: null, payNote: null },
    { no: 'XH20261116D4E5F6', userId: 5, item: 'pack:m', currency: 'JPY', amount: 1800, status: 'pending', createdAt: now - 2 * 3600000, paidAt: null, payNote: null },
    { no: 'XH20261115G7H8J9', userId: 3, item: 'plan:pro', currency: 'CNY', amount: 12900, status: 'paid', createdAt: now - 20 * DAY, paidAt: now - 20 * DAY + 600000, payNote: '微信转账' },
    { no: 'XH20261110K1L2M3', userId: 4, item: 'pack:s', currency: 'CNY', amount: 2900, status: 'cancelled', createdAt: now - 6 * DAY, paidAt: null, payNote: null },
  ];
  const pricing = [
    ['txt2img', '1k', 10], ['txt2img', '2k', 12], ['txt2img', '4k', 15],
    ['txt2img_ref', '1k', 12], ['txt2img_ref', '2k', 14], ['txt2img_ref', '4k', 17],
    ['mretouch_standard', '1k', 10], ['mretouch_standard', '2k', 12], ['mretouch_standard', '4k', 15],
    ['mretouch_refined', '1k', 15], ['mretouch_refined', '2k', 17], ['mretouch_refined', '4k', 20],
    ['mretouch_transform', '1k', 12], ['mretouch_transform', '2k', 14], ['mretouch_transform', '4k', 17],
    ['region', '-', 6],
  ].map(([op, tier, credits]) => ({ op, tier, credits }));
  // 30 天统计：注册 = (i*7)%5，出图按操作分，积分 = 出图 × 11
  const days = [];
  for (let i = 29; i >= 0; i--) {
    const t = now - i * DAY;
    const a = (i * 7) % 9, b = (i * 3) % 4, c = i % 3;
    days.push({ date: dayKey(t), registrations: (i * 7) % 5, images: { txt2img: a, mretouch_standard: b, region: c }, credits: (a + b) * 11 + c * 6 });
  }
  return {
    users, ledger, orders, pricing, days, registration: true,
    sessions: new Map(), calls: [], adminPatches: [],
    cfg: { vision: { base: 'https://vision.example/v1', model: 'vision-mini' }, image: { active: 'primary', fallback: false, providers: [{ id: 'primary', label: '主用模型', base: 'https://sub.example/v1', model: 'gpt-image-2.6-sunburst', enabled: true }, { id: 'backup', label: 'Seedream（备用）', base: '', model: '', enabled: false }] }, timeouts: { imageMs: 300000, adviceMs: 20000 } },
  };
}
let S = freshState();

const total = (u) => u.wallets.plan + u.wallets.pack + u.wallets.gift;
const meOf = (u) => ({
  id: u.id, username: u.username, nickname: u.nickname, email: u.email, role: u.role, currency: u.currency, mustChangePassword: u.mustChangePassword,
  plan: { id: u.plan, periodEnd: u.periodEnd, next: null },
  credits: { total: total(u), plan: u.wallets.plan, pack: u.wallets.pack, gift: u.wallets.gift, nextExpire: null },
  limits: PLANS[u.plan].limits,
});
// 字段形状照 apps/api/accounts/admin.mjs、orders.mjs（S 包）的实际输出
const rowOf = (u) => ({ id: u.id, username: u.username, nickname: u.nickname, email: u.email, role: u.role, plan: u.plan, periodEnd: u.periodEnd, planNext: null, balance: total(u), createdAt: u.createdAt, lastLoginAt: u.lastLoginAt, disabled: u.disabled, note: null });
const adminUserOf = (u) => ({ ...rowOf(u), currency: u.currency, mustChangePassword: u.mustChangePassword, credits: meOf(u).credits, limits: PLANS[u.plan].limits });
const orderOf = (o) => { const u = S.users.find((x) => x.id === o.userId); return { no: o.no, item: o.item, itemName: ITEMS[o.item][0], currency: o.currency, amount: o.amount, status: o.status, createdAt: o.createdAt, paidAt: o.paidAt, id: S.orders.indexOf(o) + 1, userId: o.userId, username: u ? u.username : null, paidBy: null, payNote: o.payNote }; };
function addLedger(u, delta, kind, note, extra = {}) {
  S.ledger.push({ id: S.ledger.length + 1, userId: u.id, at: Date.now(), delta, kind, op: null, tier: null, note, orderNo: null, ...extra });
}
const ledgerOf = (u) => {
  let bal = total(u);
  return S.ledger.filter((l) => l.userId === u.id).sort((a, b) => b.at - a.at).slice(0, 50).map((l) => { const r = { id: l.id, at: l.at, delta: l.delta, balanceAfter: bal, kind: l.kind, op: l.op, tier: l.tier, note: l.note, orderNo: l.orderNo }; bal -= l.delta; return r; });
};

// ———————————————— HTTP ————————————————
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.wasm': 'application/wasm' };
const send = (res, status, obj, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(obj)); };
const fail = (res, status, code, message, extra = {}) => send(res, status, { error: { code, message, ...extra } });
const readBody = (req) => new Promise((resolve) => { const parts = []; req.on('data', (c) => parts.push(c)); req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { resolve({}); } }); });
function sessionUser(req) {
  const m = /(?:^|;\s*)xh_session=([^;]+)/.exec(req.headers.cookie || '');
  const id = m && S.sessions.get(m[1]);
  const u = id && S.users.find((x) => x.id === id);
  return u && !u.disabled ? u : null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  const me = sessionUser(req);
  if (path.startsWith('/api/')) S.calls.push(`${req.method} ${path}`);
  // POST 必须是 JSON（方案 3：跨站请求防护）
  if (req.method === 'POST' && path.startsWith('/api/') && !(req.headers['content-type'] || '').includes('application/json')) return fail(res, 415, 'json_required', '只收 JSON');

  if (path === '/api/health') {
    const ps = S.cfg.image.providers;
    return send(res, 200, {
      ok: true, version: '9.9.9-admin-e2e', keyConfigured: true, models: { vision: 'vision-mini', image: ps[0].model },
      image: { configured: true, active: 'primary', fallback: false, providers: ps.map((p) => ({ id: p.id, label: p.label, model: p.model, enabled: p.enabled })), tiers: ['1k', '2k', '4k'], idempotent: true },
      admin: { open: true, tokenRequired: false }, accounts: { enabled: true, registration: S.registration },
    });
  }
  if (path === '/api/me') return send(res, 200, { user: me ? meOf(me) : null });
  if (path === '/api/auth/login' && req.method === 'POST') {
    const b = await readBody(req);
    const u = S.users.find((x) => x.username === b.username || x.email === b.username);
    if (!u || u.password !== b.password || u.disabled) return fail(res, 401, 'bad_credentials', '用户名或密码不对');
    const token = randomBytes(16).toString('hex');
    S.sessions.set(token, u.id);
    u.lastLoginAt = Date.now();
    return send(res, 200, { user: meOf(u) }, { 'Set-Cookie': `xh_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` });
  }
  if (path === '/api/auth/logout') return send(res, 200, { ok: true }, { 'Set-Cookie': 'xh_session=; Path=/; Max-Age=0' });
  if (path === '/api/me/ledger') return me ? send(res, 200, { items: ledgerOf(me), next: null }) : fail(res, 401, 'login_required', '请先登录');
  if (path === '/api/me/orders') return me ? send(res, 200, { items: S.orders.filter((o) => o.userId === me.id).map(orderOf) }) : fail(res, 401, 'login_required', '请先登录');
  if (path === '/api/plans') {
    return send(res, 200, {
      plans: Object.entries(PLANS).map(([id, p]) => ({ id, name: p.name, credits: p.credits, price: { CNY: 0, JPY: 0 }, perks: [], limits: p.limits })),
      packs: [], pricing: S.pricing.map((r) => ({ ...r, opName: r.op })), payment: { enabled: false, message: '在线支付即将开通' },
    });
  }

  if (path.startsWith('/api/admin/')) {
    if (!me) return fail(res, 401, 'login_required', '请先登录');
    if (me.role !== 'admin') return fail(res, 403, 'forbidden', '需要管理员');
  }
  if (path === '/api/admin/config') {
    if (req.method === 'POST') {
      const p = await readBody(req);
      S.adminPatches.push(p);
      for (const it of p.image?.providers || []) { const cur = S.cfg.image.providers.find((x) => x.id === it.id); if (cur) for (const k of ['label', 'base', 'model', 'enabled']) if (k in it) cur[k] = it[k]; }
    }
    return send(res, 200, {
      vision: { ...S.cfg.vision, keySet: true, keyTail: 'wxyz' },
      image: { active: S.cfg.image.active, fallback: S.cfg.image.fallback, providers: S.cfg.image.providers.map((p) => ({ ...p, keySet: p.id === 'primary', keyTail: p.id === 'primary' ? 'abcd' : '' })) },
      timeouts: S.cfg.timeouts, file: '/srv/xinghui/data/config.json',
    });
  }
  if (path === '/api/admin/test') return send(res, 200, { ok: true, ms: 88, modelFound: true, models: ['gpt-image-2.6-sunburst'], detail: null });

  if (path === '/api/admin/users' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const plan = url.searchParams.get('plan'), role = url.searchParams.get('role'), dis = url.searchParams.get('disabled');
    const limit = Math.min(100, +(url.searchParams.get('limit') || 30));
    const cursor = +(url.searchParams.get('cursor') || 0);
    let list = S.users.filter((u) => (!q || [u.username, u.nickname, u.email || ''].some((s) => s.toLowerCase().includes(q))) && (!plan || u.plan === plan) && (!role || u.role === role) && (!dis || String(+u.disabled) === dis));
    list = list.sort((a, b) => b.id - a.id).filter((u) => !cursor || u.id < cursor);
    const page = list.slice(0, limit);
    return send(res, 200, { items: page.map(rowOf), next: list.length > limit ? String(page[page.length - 1].id) : null });
  }
  let m = /^\/api\/admin\/users\/(\d+)(?:\/(credits|plan|update|password))?$/.exec(path);
  if (m) {
    const u = S.users.find((x) => x.id === +m[1]);
    if (!u) return fail(res, 404, 'user_not_found', '没有这个用户');
    if (!m[2]) return send(res, 200, { user: adminUserOf(u), ledger: ledgerOf(u), orders: S.orders.filter((o) => o.userId === u.id).map(orderOf) });
    const b = await readBody(req);
    if (m[2] === 'credits') {
      if (!Number.isInteger(b.delta) || b.delta === 0 || !['gift', 'pack'].includes(b.wallet)) return fail(res, 400, 'bad_request', '参数不对');
      if (u.wallets[b.wallet] + b.delta < 0) return fail(res, 400, 'insufficient_wallet', `这个钱包只有 ${u.wallets[b.wallet]} 积分，不能扣成负数`, { balance: u.wallets[b.wallet] });
      u.wallets[b.wallet] += b.delta;
      addLedger(u, b.delta, 'admin_adjust', b.note);
      return send(res, 200, { user: adminUserOf(u) });
    }
    if (m[2] === 'plan') {
      if (!PLANS[b.plan]) return fail(res, 400, 'bad_request', '没有这个档位');
      u.plan = b.plan;
      if (b.plan === 'free') { u.periodEnd = null; u.wallets.plan = 0; }
      else { u.periodEnd = Date.now() + (b.periodDays || 30) * DAY; u.wallets.plan = PLANS[b.plan].credits; addLedger(u, PLANS[b.plan].credits, 'plan_grant', b.note); }
      return send(res, 200, { user: adminUserOf(u) });
    }
    if (m[2] === 'update') {
      if (u.id === me.id && (b.disabled === true || b.role === 'user')) return fail(res, 409, 'cannot_modify_self', '不能禁用或降级自己');
      if (typeof b.disabled === 'boolean') { u.disabled = b.disabled; if (b.disabled) for (const [k, v] of S.sessions) if (v === u.id) S.sessions.delete(k); }
      if (b.role === 'admin' || b.role === 'staff' || b.role === 'user') u.role = b.role;
      return send(res, 200, { user: adminUserOf(u) });
    }
    if (m[2] === 'password') {
      if (typeof b.newPassword !== 'string' || b.newPassword.length < 8 || !/[a-z]/i.test(b.newPassword) || !/\d/.test(b.newPassword)) return fail(res, 400, 'weak_password', '密码太弱');
      u.password = b.newPassword; u.mustChangePassword = true;
      for (const [k, v] of S.sessions) if (v === u.id) S.sessions.delete(k);
      return send(res, 200, { ok: true });
    }
  }
  if (path === '/api/admin/orders' && req.method === 'GET') {
    const st = url.searchParams.get('status'), q = (url.searchParams.get('q') || '').toLowerCase();
    const list = S.orders.filter((o) => (!st || o.status === st) && (!q || o.no.toLowerCase().includes(q) || (S.users.find((u) => u.id === o.userId)?.username || '').toLowerCase().includes(q))).sort((a, b) => b.createdAt - a.createdAt);
    return send(res, 200, { items: list.map(orderOf), next: null });
  }
  m = /^\/api\/admin\/orders\/([^/]+)\/(paid|cancel)$/.exec(path);
  if (m && req.method === 'POST') {
    const o = S.orders.find((x) => x.no === decodeURIComponent(m[1]));
    if (!o) return fail(res, 404, 'order_not_found', '没有这张订单');
    if (o.status !== 'pending') return fail(res, 409, 'order_not_pending', '不是待支付');
    const b = await readBody(req);
    if (m[2] === 'cancel') { o.status = 'cancelled'; return send(res, 200, { order: orderOf(o) }); }
    o.status = 'paid'; o.paidAt = Date.now(); o.payNote = b.note || null;
    const u = S.users.find((x) => x.id === o.userId);
    const [kind, id] = o.item.split(':');
    if (kind === 'plan') { u.plan = id; u.periodEnd = Date.now() + 30 * DAY; u.wallets.plan = PLANS[id].credits; addLedger(u, PLANS[id].credits, 'plan_grant', null, { orderNo: o.no }); }
    else { const n = { s: 300, m: 1000, l: 3000 }[id]; u.wallets.pack += n; addLedger(u, n, 'pack', null, { orderNo: o.no }); }
    return send(res, 200, { order: orderOf(o) });
  }
  if (path === '/api/admin/stats') {
    const plans = { free: 0, lite: 0, pro: 0, studio: 0 };
    for (const u of S.users) plans[u.plan]++;
    const daily = S.days.map((d) => ({ date: d.date, registrations: d.registrations, images: Object.values(d.images).reduce((a, b) => a + b, 0), credits: d.credits, byOp: d.images }));
    return send(res, 200, { days: 30, since: now - 29 * DAY, daily, totals: { users: S.users.length }, imagesByOp: {}, opNames: {}, planCounts: plans, pendingOrders: S.orders.filter((o) => o.status === 'pending').length });
  }
  if (path === '/api/admin/pricing') {
    if (req.method === 'POST') {
      const b = await readBody(req);
      const rows = b.pricing;
      if (!Array.isArray(rows) || rows.some((r) => !Number.isInteger(r.credits) || r.credits < 1 || r.credits > 1000)) return fail(res, 400, 'bad_request', '单价要是 1–1000 的整数');
      S.lastPricingBody = b;
      for (const r of rows) { const cur = S.pricing.find((x) => x.op === r.op && x.tier === r.tier); if (cur) cur.credits = r.credits; }
    }
    return send(res, 200, { pricing: S.pricing.map((r) => ({ ...r })) });
  }
  if (path === '/api/admin/settings') {
    if (req.method === 'POST') { const b = await readBody(req); if (typeof b.registrationOpen === 'boolean') S.registration = b.registrationOpen; }
    return send(res, 200, { settings: { registration: S.registration, registrationOpen: S.registration, registrationEnv: 'open' } });
  }
  if (path.startsWith('/api/')) return fail(res, 404, 'not_found', '没有这个接口');
  let file = normalize(join(dist, decodeURIComponent(path)));
  if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, 'index.html');
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(readFileSync(file));
});

// ———————————————— 页面小动作 ————————————————
async function skipIntro(page) {
  try { await page.waitForSelector('.intro', { timeout: 2500 }); } catch { return; }
  await page.keyboard.press('Shift');
  await page.waitForSelector('.intro', { state: 'detached', timeout: 15000 }).catch(() => {});
}
const settle = (page, ms = 800) => page.waitForTimeout(ms);
const shot = (page, name, full = false) => page.screenshot({ path: join(shots, `后台-${name}.png`), timeout: 120000, fullPage: full });
async function loginAs(page, base, username, password) {
  const r = await page.request.post(`${base}/api/auth/login`, { data: { username, password } });
  if (!r.ok()) throw new Error(`登录 ${username} 失败：${r.status()}`);
}
async function logout(page, base) { await page.request.post(`${base}/api/auth/logout`, { data: {} }); await page.context().clearCookies(); }
async function openAdmin(page, base, theme = 'darkroom', tab) {
  await page.goto(`${base}/?view=admin&theme=${theme}${tab ? `&tab=${tab}` : ''}`);
  await skipIntro(page);
  await page.waitForSelector('.adm-root:not(.adm-gate) .adm-tabs, .adm-gate-card h2', { timeout: 15000 });
}
const tab = (page, id) => page.locator(`#adm-tab-${id}`).click();
const text = (loc) => loc.innerText().then((t) => t.replace(/\s+/g, ' ').trim());
const user = (name) => S.users.find((u) => u.username === name);

// ———————————————— 流程 ————————————————
async function gateFlow(page, base) {
  console.log('\n非管理员');
  await page.goto(`${base}/?view=admin`);
  await skipIntro(page);
  await page.waitForSelector('.adm-gate-card h2');
  check((await text(page.locator('.adm-gate-card h2'))) === '需要管理员账号', '没登录打开 ?view=admin：显示「需要管理员账号」');
  await page.locator('.adm-gate-login').click();
  const authShown = await page.waitForSelector('[role="dialog"]', { timeout: 5000 }).then(() => true).catch(() => false);
  check(authShown, '点「登录」弹出登录窗口');
  await page.keyboard.press('Escape');

  await loginAs(page, base, 'alice', 'Passw0rd!');
  await page.goto(`${base}/?view=admin`);
  await page.waitForSelector('.adm-gate-card h2');
  check((await text(page.locator('.adm-gate-card'))).includes('不是管理员'), '普通用户进 ?view=admin：说明这个账号不是管理员，进不去');
  check(await page.locator('.adm-tabs').count() === 0, '普通用户看不到后台任何页签');
  const callsBefore = S.calls.filter((c) => c.includes('/api/admin/')).length;
  check(callsBefore === 0, '普通用户没有发出任何 /api/admin 请求');
  await page.goto(`${base}/?view=retouch`);
  await skipIntro(page);
  const avatar = page.locator('.acc-avatar');
  if (await avatar.count()) {
    await avatar.click();
    await page.waitForSelector('.acc-menu-list');
    check(await page.locator('.acc-menu-list [data-id="admin"]').count() === 0, '普通用户的头像菜单里没有「管理后台」');
    await page.keyboard.press('Escape');
  } else check(false, '顶栏有头像按钮（F 包）');
  await page.evaluate(() => window.__xhShell.openSettings('models'));
  await page.waitForSelector('.set-dialog');
  check(await page.locator('#set-tab-models').count() === 0, '普通用户的设置窗口没有「模型与密钥」页签');
  check(await page.locator('#set-tab-look[aria-selected="true"]').count() === 1, '要打开「模型与密钥」时落到「外观」');
  await page.keyboard.press('Escape');
  await logout(page, base);
}

async function statsFlow(page, base) {
  console.log('\n管理员：概览');
  await loginAs(page, base, 'boss', 'Admin-Pass-123');
  await page.goto(`${base}/?view=retouch`);
  await skipIntro(page);
  await page.locator('.acc-avatar').click();
  await page.waitForSelector('.acc-menu-list');
  check(await page.locator('.acc-menu-list [data-id="admin"]').count() === 1, '管理员的头像菜单里有「管理后台」');
  // 真实点击：菜单项必须没被下面的页面盖住（Playwright 会检查落点）
  await page.locator('.acc-menu-list [data-id="admin"]').click({ timeout: 8000 });
  await page.waitForSelector('.adm-tabs');
  check(new URL(page.url()).searchParams.get('view') === 'admin', '点「管理后台」进入 ?view=admin');
  await page.waitForSelector('.adm-card[data-stat="reg"]');
  await settle(page, 1200);
  const today = S.days[S.days.length - 1];
  const monthK = dayKey(now).slice(0, 7);
  const month = S.days.filter((d) => d.date.startsWith(monthK));
  const sum = (f, l) => l.reduce((a, d) => a + f(d), 0);
  const imgs = (d) => Object.values(d.images).reduce((a, b) => a + b, 0);
  const val = (k) => text(page.locator(`.adm-card[data-stat="${k}"] .adm-card-value`)).then((t) => +t.replace(/,/g, ''));
  check(await val('reg') === today.registrations, '今日注册数对', `${await val('reg')}`);
  check(await val('img') === imgs(today), '今日出图数对', `${await val('img')}`);
  check(await val('cred') === today.credits, '今日消耗积分对', `${await val('cred')}`);
  check(await val('reg-month') === sum((d) => d.registrations, month), '本月注册数对', `${await val('reg-month')}`);
  check(await val('img-month') === sum(imgs, month), '本月出图数对');
  check(await val('cred-month') === sum((d) => d.credits, month), '本月消耗积分对');
  check(await val('pending') === 2, '待处理订单 2 张');
  const imgNote = await text(page.locator('.adm-card[data-stat="img"] .adm-card-note'));
  check(imgs(today) === 0 || imgNote.includes('文生图') || imgNote.includes('局部重做') || imgNote.includes('模型修图'), '今日出图按操作分开写', imgNote);
  check(await page.locator('.adm-chart').count() === 3, '三张 30 天折线（注册、出图、消耗积分）');
  const d = await page.locator('.adm-chart[data-chart="出图"] .adm-chart-line').getAttribute('d');
  check(d && (d.match(/[ML]/g) || []).length === 30, '折线有 30 个点', `${(d.match(/[ML]/g) || []).length}`);
  const box = await page.locator('.adm-chart[data-chart="出图"] .adm-chart-plot').boundingBox();
  await page.mouse.move(box.x + box.width - 14, box.y + box.height / 2);
  await page.waitForSelector('.adm-chart-tip');
  check((await text(page.locator('.adm-chart-tip'))).includes(`${imgs(today)} 张`), '鼠标移到最右边，提示今天的出图数', await text(page.locator('.adm-chart-tip')));
  const plans = { free: 0, lite: 0, pro: 0, studio: 0 }; for (const u of S.users) plans[u.plan]++;
  check((await text(page.locator('.adm-planbar[data-plan="studio"] .adm-planbar-num'))).startsWith(String(plans.studio)), '各档位人数对（影楼）');
  await page.mouse.move(5, 5);
  await settle(page);
  await shot(page, '概览-暗房');
  await openAdmin(page, base, 'studio', 'stats');
  await page.waitForSelector('.adm-card[data-stat="reg"]');
  await settle(page, 1300);
  await shot(page, '概览-影楼');
  await page.locator('.adm-card[data-stat="pending"]').click();
  await page.waitForSelector('#adm-tab-orders[aria-selected="true"]');
  check(true, '点「待处理订单」卡片跳到订单页');
}

async function usersFlow(page, base) {
  console.log('\n管理员：用户');
  await openAdmin(page, base, 'darkroom', 'users');
  await tab(page, 'users');
  await page.waitForSelector('.adm-users-table tbody tr');
  check(await page.locator('.adm-users-table tbody tr').count() === 30, '第一页 30 个');
  await page.getByRole('button', { name: '加载更多' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.adm-users-table tbody tr').length === S_TOTAL, null, { timeout: 8000 }).catch(() => {});
  check(await page.locator('.adm-users-table tbody tr').count() === S.users.length, '「加载更多」按 cursor 翻到全部', `${await page.locator('.adm-users-table tbody tr').count()} / ${S.users.length}`);
  check(await page.getByRole('button', { name: '加载更多' }).count() === 0, '翻到底后不再有「加载更多」');

  // 筛选
  await page.locator('.adm-pick', { hasText: '状态' }).locator('select').selectOption('1');
  await page.waitForFunction(() => document.querySelectorAll('.adm-users-table tbody tr').length === 1);
  check((await text(page.locator('.adm-users-table tbody tr').first())).includes('carol'), '按「已禁用」筛出 carol');
  await page.getByRole('button', { name: '清空筛选' }).click();
  // 先等清空生效（列表回到多行），否则下一步等到的「只剩一行」可能还是上一次「已禁用」的结果
  await page.waitForFunction(() => document.querySelectorAll('.adm-users-table tbody tr').length > 1);
  await page.locator('.adm-pick', { hasText: '档位' }).locator('select').selectOption('pro');
  await page.waitForFunction(() => { const rows = document.querySelectorAll('.adm-users-table tbody tr'); return rows.length === 1 && rows[0].textContent.includes('bob'); }, null, { timeout: 10000 }).catch(() => {});
  check((await text(page.locator('.adm-users-table tbody tr').first())).includes('bob'), '按档位「专业」筛出 bob');
  await page.getByRole('button', { name: '清空筛选' }).click();

  // 搜索（邮箱也能搜）
  await page.getByLabel('搜索用户').fill('alice@exa');
  await page.waitForFunction(() => document.querySelectorAll('.adm-users-table tbody tr').length === 1);
  check(true, '按邮箱搜到 alice');
  await page.getByLabel('搜索用户').fill('爱丽');
  await page.waitForFunction(() => document.querySelectorAll('.adm-users-table tbody tr').length === 1 && document.querySelector('.adm-users-table tbody tr').textContent.includes('alice'));
  check(true, '按昵称搜到 alice');
  await settle(page);
  await shot(page, '用户-暗房');

  // 详情抽屉
  await page.locator('tr[data-user="alice"]').click();
  await page.waitForSelector('.adm-drawer [data-balance]');
  check(await text(page.locator('.adm-drawer [data-balance]')) === '100', '抽屉显示余额 100');
  check(await page.locator('.adm-drawer .adm-ledger tbody tr').count() === 3, '最近流水 3 条');
  check((await text(page.locator('.adm-drawer .adm-orderlist'))).includes('XH20261116A1B2C3'), '订单列表里有 alice 的待支付订单');
  await settle(page, 700);
  await shot(page, '用户详情-暗房');

  // 加积分 500
  await page.getByRole('button', { name: '加减积分' }).click();
  await page.waitForSelector('.adm-dialog');
  await page.locator('.adm-dialog .adm-next').click();
  check(await page.locator('.adm-dialog .set-field.is-error').count() === 2, '什么都不填点「下一步」：数量和原因都标错');
  await page.locator('.adm-dialog .adm-amount input').fill('500');
  await page.locator('.adm-dialog .adm-note input').fill('活动奖励');
  await page.locator('.adm-dialog .adm-next').click();
  await page.waitForSelector('.adm-dialog .adm-ok');
  check((await text(page.locator('.adm-dialog'))).includes('100 → 600'), '确认框写明总余额 100 → 600');
  await page.locator('.adm-dialog .adm-ok').click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  await page.waitForFunction(() => document.querySelector('.adm-drawer [data-balance]')?.textContent === '600');
  check(user('alice').wallets.gift === 600, '服务端：alice 赠送钱包 600');
  check((await text(page.locator('.adm-toast'))).includes('加 500 积分'), '提示「已给 alice 加 500 积分」');
  check((await text(page.locator('.adm-drawer .adm-ledger tbody tr').first())).includes('管理员调整'), '流水第一条是「管理员调整」');

  // 扣减超额被拦
  await page.getByRole('button', { name: '加减积分' }).click();
  await page.waitForSelector('.adm-dialog');
  await page.locator('.adm-dialog .seg button', { hasText: '扣积分' }).click();
  await page.locator('.adm-dialog .seg button', { hasText: '加油包' }).click();
  await page.locator('.adm-dialog .adm-amount input').fill('50');
  await page.locator('.adm-dialog .adm-note input').fill('误发收回');
  await page.locator('.adm-dialog .adm-next').click();
  const err = await text(page.locator('.adm-dialog .set-field.is-error .set-field-note'));
  check(err.includes('不能超过') && err.includes('加油包'), '从加油包（0）扣 50：被拦下，说明超过余额', err);
  check(await page.locator('.adm-dialog .adm-ok').count() === 0, '超额时到不了确认那一步');
  await settle(page, 400);
  await shot(page, '扣减超额被拦');
  const callsBefore = S.calls.filter((c) => c.endsWith('/credits')).length;
  await page.locator('.adm-dialog .seg button', { hasText: '赠送' }).click();
  await page.locator('.adm-dialog .adm-amount input').fill('20');
  await page.locator('.adm-dialog .adm-next').click();
  await page.locator('.adm-dialog .adm-ok').click();
  await page.waitForFunction(() => document.querySelector('.adm-drawer [data-balance]')?.textContent === '580');
  check(user('alice').wallets.gift === 580 && S.calls.filter((c) => c.endsWith('/credits')).length === callsBefore + 1, '从赠送扣 20 成功，余额 580');

  // 开套餐
  await page.getByRole('button', { name: '开或改套餐' }).click();
  await page.waitForSelector('.adm-dialog');
  await page.locator('.adm-dialog .seg button', { hasText: '专业' }).click();
  await page.locator('.adm-dialog .adm-days input').fill('30');
  await page.locator('.adm-dialog .adm-note input').fill('线下转账已收');
  await page.locator('.adm-dialog .adm-next').click();
  check((await text(page.locator('.adm-dialog'))).includes('免费 → 专业'), '确认框写明「免费 → 专业」');
  await page.locator('.adm-dialog .adm-ok').click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  await page.waitForFunction(() => document.querySelector('.adm-drawer [data-balance]')?.textContent === '2,580');
  check(user('alice').plan === 'pro' && Math.abs(user('alice').periodEnd - (Date.now() + 30 * DAY)) < 60000, '服务端：alice 开通专业 30 天');
  check((await text(page.locator('.adm-drawer .adm-drawer-title'))).includes('专业'), '抽屉标题档位变成「专业」');

  // 重置密码：显示一次
  await page.getByRole('button', { name: '重置密码' }).click();
  await page.locator('.adm-dialog .adm-ok').click();
  await page.waitForSelector('.adm-dialog [data-password]');
  const pwd = await text(page.locator('.adm-dialog [data-password]'));
  check(pwd.length === 16 && /[a-z]/.test(pwd) && /[A-Z]/.test(pwd) && /\d/.test(pwd), '生成 16 位含大小写和数字的密码', pwd);
  check(user('alice').password === pwd && user('alice').mustChangePassword, '服务端收到的就是显示的这串，并要求对方改密码');
  await settle(page, 500);
  await shot(page, '重置密码-只显示一次');
  await page.getByRole('button', { name: '我已记下，关闭' }).click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  check(!(await page.content()).includes(pwd), '关掉后页面里再也找不到这串密码');
  check(await page.locator('.adm-drawer .adm-badge', { hasText: '待改密码' }).count() === 1, '抽屉里标出「待改密码」');

  // 禁用
  await page.getByRole('button', { name: '禁用账号' }).click();
  check((await text(page.locator('.adm-dialog'))).includes('立即被登出'), '禁用前说明对方立即被登出');
  await page.locator('.adm-dialog .adm-ok').click();
  await page.waitForSelector('.adm-drawer .adm-badge.is-danger');
  check(user('alice').disabled, '服务端：alice 已禁用');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.adm-drawer', { state: 'detached' });
  check(await page.locator('tr[data-user="alice"].is-off').count() === 1, '关掉抽屉后，列表里那一行变成已禁用（不用整页刷新）');

  // 调整角色 / 自己不能改
  await page.getByLabel('搜索用户').fill('bob');
  await page.waitForFunction(() => document.querySelectorAll('.adm-users-table tbody tr').length === 1 && document.querySelector('tr[data-user="bob"]'));
  await page.locator('tr[data-user="bob"]').click();
  await page.getByRole('button', { name: '调整角色' }).click();
  await page.locator('.adm-dialog .adm-pick select').selectOption('admin');
  await page.locator('.adm-dialog button', { hasText: '保存' }).click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  check(user('bob').role === 'admin', '服务端：bob 成了管理员');
  await page.getByRole('button', { name: '调整角色' }).click();
  await page.locator('.adm-dialog .adm-pick select').selectOption('staff');
  await page.locator('.adm-dialog button', { hasText: '保存' }).click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  check(user('bob').role === 'staff', '服务端：bob 成了员工');
  await page.getByRole('button', { name: '调整角色' }).click();
  await page.locator('.adm-dialog .adm-pick select').selectOption('user');
  await page.locator('.adm-dialog button', { hasText: '保存' }).click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  check(user('bob').role === 'user', '再取消，bob 回到普通用户');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.adm-drawer', { state: 'detached' });
  await page.getByLabel('搜索用户').fill('boss');
  await page.waitForSelector('tr[data-user="boss"]');
  await page.locator('tr[data-user="boss"]').click();
  await page.waitForSelector('.adm-drawer [data-balance]');
  check(await page.getByRole('button', { name: '禁用账号' }).isDisabled() && await page.getByRole('button', { name: '调整角色' }).isDisabled(), '自己的账号：禁用和调整角色都是灰的');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.adm-drawer', { state: 'detached' });
}

async function ordersFlow(page, base) {
  console.log('\n管理员：订单');
  await openAdmin(page, base, 'darkroom', 'orders');
  await tab(page, 'orders');
  await page.waitForSelector('.adm-orders-table tbody tr');
  check(await page.locator('.adm-orders-table tbody tr').count() === 2, '默认只看待支付：2 张');
  await settle(page);
  await shot(page, '订单-暗房');
  await page.locator('tr[data-order="XH20261116D4E5F6"] .adm-pay').click();
  await page.waitForSelector('.adm-dialog');
  check((await text(page.locator('.adm-dialog'))).includes('1,800'), '确认框写明金额（日元 1,800）');
  await page.locator('.adm-dialog .adm-ok').click();
  check(await page.locator('.adm-dialog .set-field.is-error').count() === 1, '收款备注没填：拦下');
  await page.locator('.adm-dialog .adm-note input').fill('PayPay 已到账');
  await page.locator('.adm-dialog .adm-ok').click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  await page.waitForFunction(() => document.querySelectorAll('.adm-orders-table tbody tr').length === 1);
  const o = S.orders.find((x) => x.no === 'XH20261116D4E5F6');
  check(o.status === 'paid' && o.payNote === 'PayPay 已到账', '服务端：订单已收款、备注记下');
  check(user('小影楼').wallets.pack === 1000, '服务端：中加油包 1000 积分到账');
  await page.locator('tr[data-order="XH20261116A1B2C3"] .adm-cancel').click();
  await page.locator('.adm-dialog .adm-ok').click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  check(S.orders.find((x) => x.no === 'XH20261116A1B2C3').status === 'cancelled', '取消另一张：服务端状态「已取消」');
  await page.locator('.adm-orders .seg button', { hasText: '全部' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.adm-orders-table tbody tr').length === 4);
  await page.getByLabel('搜索订单').fill('小影楼');
  await page.waitForFunction(() => document.querySelectorAll('.adm-orders-table tbody tr').length === 1);
  check((await text(page.locator('.adm-orders-table tbody tr'))).includes('已收款'), '按用户名搜订单，状态显示已收款');
}

async function pricingFlow(page, base) {
  console.log('\n管理员：积分单价');
  await openAdmin(page, base, 'darkroom', 'pricing');
  await tab(page, 'pricing');
  await page.waitForSelector('.adm-price-table input');
  check(await page.locator('.adm-price-table input').count() === 16, '16 个单价格子（局部重做只有一档）');
  const cell = page.locator('input[data-cell="txt2img|1k"]');
  await cell.fill('12');
  check(await page.locator('.adm-price-cell.is-changed').count() === 1, '改过的格子高亮');
  check((await text(page.locator('.adm-savebar-status'))).includes('改了 1 个'), '底栏写「改了 1 个单价」');
  await page.locator('input[data-cell="region|-"]').fill('0');
  check(await page.locator('.adm-save').isDisabled(), '填 0：保存按钮灰掉');
  check(await page.locator('.set-notice.is-error').count() === 1, '并提示单价要 1–1000');
  await page.locator('input[data-cell="region|-"]').fill('8');
  await settle(page, 500);
  await shot(page, '积分单价-改动高亮');
  await page.locator('.adm-save').click();
  await page.waitForSelector('.adm-diff');
  const diff = await text(page.locator('.adm-diff'));
  check(diff.includes('10 → 12') && diff.includes('6 → 8'), '保存前列出对比', diff);
  await page.locator('.adm-dialog .adm-ok').click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  check(S.pricing.find((r) => r.op === 'txt2img' && r.tier === '1k').credits === 12 && S.pricing.find((r) => r.op === 'region').credits === 8, '服务端单价已改');
  check(Array.isArray(S.lastPricingBody?.pricing) && S.lastPricingBody.pricing.length === 2, '只提交改动的两个', JSON.stringify(S.lastPricingBody));
  check((await text(page.locator('.adm-toast'))).includes('之后的请求按新价扣'), '提示「之后的请求按新价扣」');
  check(await page.locator('.adm-price-cell.is-changed').count() === 0, '保存后高亮清掉');
}

async function siteFlow(page, base) {
  console.log('\n管理员：站点设置与模型');
  await openAdmin(page, base, 'darkroom', 'site');
  await tab(page, 'site');
  await page.waitForSelector('.adm-site .set-switch');
  check(await page.locator('.adm-site .set-switch').getAttribute('aria-checked') === 'true', '注册开关默认打开');
  await page.locator('.adm-site .set-switch').click();
  await page.locator('.adm-dialog .adm-ok').click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  check(S.registration === false, '服务端：注册已关闭');
  check(await text(page.locator('[data-reg-state]')) === '已关闭', '界面显示「已关闭」');
  await settle(page);
  await shot(page, '站点设置-暗房');
  await page.locator('.adm-site .set-switch').click();
  await page.locator('.adm-dialog .adm-ok').click();
  await page.waitForSelector('.adm-dialog', { state: 'detached' });
  check(S.registration === true, '再打开：服务端注册已开放');

  await tab(page, 'models');
  await page.waitForSelector('.adm-models .set-card[data-provider="primary"]');
  check(await page.locator('.adm-models .set-cards .set-card').count() === 2, '「模型与密钥」页签里看到两张生图卡');
  const model = page.locator('.adm-models .set-card[data-provider="primary"] .set-field', { hasText: '模型名' }).locator('input');
  await model.fill('gpt-image-2');
  check(await page.locator('.adm-tab-dot').count() === 1, '有未保存改动时页签上有小圆点');
  await tab(page, 'stats');
  await tab(page, 'models');
  check(await model.inputValue() === 'gpt-image-2', '切走再回来，没保存的改动还在');
  await page.locator('.adm-models .set-save').click();
  await page.waitForSelector('.adm-models .set-bar:not(.is-dirty)');
  check(JSON.stringify(S.adminPatches[S.adminPatches.length - 1]) === JSON.stringify({ image: { providers: [{ id: 'primary', model: 'gpt-image-2' }] } }), '保存的补丁只含改动字段（凭管理员会话，不要令牌）');
  await settle(page);
  await shot(page, '模型与密钥-暗房');

  // 设置窗口里，管理员仍有「模型与密钥」
  await page.evaluate(() => window.__xhShell.openSettings('models'));
  await page.waitForSelector('.set-dialog');
  check(await page.locator('#set-tab-models').count() === 1, '管理员的设置窗口里有「模型与密钥」');
  await page.keyboard.press('Escape');
}

async function themeAndNarrow(page, base) {
  console.log('\n两套外观与窄屏');
  for (const theme of ['studio', 'darkroom']) {
    const name = theme === 'studio' ? '影楼' : '暗房';
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const t of ['users', 'orders', 'pricing', 'site', 'models']) {
      if (theme === 'darkroom' && t !== 'users') continue;
      await openAdmin(page, base, theme, t);
      await page.waitForSelector(t === 'models' ? '.adm-models .set-card' : t === 'site' ? '.adm-site .set-switch' : t === 'pricing' ? '.adm-price-table' : t === 'orders' ? '.adm-orders .seg' : '.adm-users-table');
      await settle(page);
      if (theme === 'studio') await shot(page, `${{ users: '用户', orders: '订单', pricing: '积分单价', site: '站点设置', models: '模型与密钥' }[t]}-影楼`);
    }
    await openAdmin(page, base, theme, 'users');
    await page.getByLabel('搜索用户').fill('b');
    await page.waitForSelector('tr[data-user="bob"]');
    if (theme === 'studio') {
      await page.locator('tr[data-user="bob"]').click();
      await page.waitForSelector('.adm-drawer [data-balance]');
      await settle(page, 800);
      await shot(page, '用户详情-影楼');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.adm-drawer', { state: 'detached' });
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await openAdmin(page, base, theme, 'stats');
    await page.waitForSelector('.adm-card[data-stat="reg"]');
    await settle(page, 1300);
    await shot(page, `窄屏-概览-${name}`, true);
    const overflow = await page.evaluate(() => { const el = document.querySelector('.adm-content'); return el.scrollWidth - el.clientWidth; });
    check(overflow <= 1, `窄屏（${name}）概览没有横向溢出`, `${overflow}px`);
    await tab(page, 'users');
    await page.waitForSelector('.adm-users-table tbody tr');
    await page.getByLabel('搜索用户').fill('b');
    await page.waitForSelector('tr[data-user="bob"]');
    await settle(page);
    const display = await page.locator('.adm-users-table thead').evaluate((el) => getComputedStyle(el).display);
    check(display === 'none', `窄屏（${name}）用户表格变成卡片（表头隐藏）`);
    const tw = await page.locator('.adm-users-table tbody tr').first().boundingBox();
    check(tw.width <= 390 && tw.width > 300, `窄屏（${name}）卡片宽度在屏幕内`, `${Math.round(tw.width)}`);
    await shot(page, `窄屏-用户-${name}`);
    await page.locator('tr[data-user="bob"]').click();
    await page.waitForSelector('.adm-drawer [data-balance]');
    await settle(page, 800);
    await shot(page, `窄屏-用户详情-${name}`);
    await page.getByRole('button', { name: '加减积分' }).click();
    await page.waitForSelector('.adm-dialog');
    await settle(page, 500);
    await shot(page, `窄屏-加减积分-${name}`);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.adm-drawer', { state: 'detached' });
    await tab(page, 'orders');
    await page.locator('.adm-orders .seg button', { hasText: '全部' }).click();
    await page.waitForSelector('.adm-orders-table tbody tr');
    await settle(page);
    await shot(page, `窄屏-订单-${name}`);
    await tab(page, 'pricing');
    await page.waitForSelector('.adm-price-table input');
    await settle(page);
    await shot(page, `窄屏-积分单价-${name}`);
    await tab(page, 'models');
    await page.waitForSelector('.adm-models .set-card');
    await settle(page);
    await shot(page, `窄屏-模型与密钥-${name}`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

let S_TOTAL = 0;
async function fakeMain() {
  mkdirSync(shots, { recursive: true });
  if (!process.env.XH_DIST) {
    console.log('构建前端（vite build → tmp/admin-e2e/dist）');
    execSync(`npx vite build --outDir "${dist}" --emptyOutDir --logLevel warn`, { cwd: join(root, 'apps/web'), stdio: 'inherit' });
  }
  if (!existsSync(join(dist, 'index.html'))) throw new Error(`没有构建产物：${dist}`);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  S_TOTAL = S.users.length;
  const browser = await chromium.launch(LAUNCH);
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    await ctx.addInitScript((n) => { window.S_TOTAL = n; }, S_TOTAL);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`[console] ${m.text()}`); });
    await gateFlow(page, base);
    await statsFlow(page, base);
    await usersFlow(page, base);
    await ordersFlow(page, base);
    await pricingFlow(page, base);
    await siteFlow(page, base);
    await themeAndNarrow(page, base);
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
}

// ———————————————— 真服务端主流程（--real） ————————————————
const { spawn } = require('node:child_process');
const { rmSync } = require('node:fs');
const zlib = require('node:zlib');
function tinyPng(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h, 140);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** 假上游：/v1/images/generations 回一张小图，/v1/models 回列表。不碰任何真实生图服务 */
function fakeUpstream() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'gpt-image-2.6-sunburst' }] }));
      res.end(JSON.stringify({ data: [{ b64_json: tinyPng(96, 96).toString('base64') }] }));
    });
  });
  return { srv, calls };
}

/** 带 Cookie 罐的 Node 端客户端（扮演普通用户） */
function jar(base) {
  let cookie = '';
  const req = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.get('set-cookie');
    if (sc) { const m = /xh_session=([^;]*)/.exec(sc); if (m) cookie = m[1] ? `xh_session=${m[1]}` : ''; }
    let json = null; try { json = await r.json(); } catch { /* 非 JSON */ }
    return { status: r.status, json };
  };
  return { get: (p) => req('GET', p), post: (p, b = {}) => req('POST', p, b) };
}

async function realMain() {
  const work = join(root, 'tmp/admin-e2e/real');
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(shots, { recursive: true });
  if (!process.env.XH_DIST) {
    console.log('构建前端（vite build → tmp/admin-e2e/dist）');
    execSync(`npx vite build --outDir "${dist}" --emptyOutDir --logLevel warn`, { cwd: join(root, 'apps/web'), stdio: 'inherit' });
  }
  const up = fakeUpstream();
  await new Promise((r) => up.srv.listen(0, '127.0.0.1', r));
  const upBase = `http://127.0.0.1:${up.srv.address().port}/v1`;
  const BOSS = 'e2eboss', BOSS_PW = 'Boss-init-111', BOSS_PW2 = 'Boss-new-222';
  const child = spawn(process.execPath, [join(root, 'apps/api/server.mjs')], {
    // 只给测试值：不带 --env-file，不读 .env；密钥是假的，上游指向本机假上游；数据库与配置文件放临时目录
    env: {
      PATH: process.env.PATH, PORT: '0', XH_HOST: '127.0.0.1', XH_DB_FILE: join(work, 'xinghui.db'), XH_CONFIG_FILE: join(work, 'config.json'), XH_STATIC_DIR: dist,
      XH_API_BASE: upBase, XH_API_KEY: 'fake-key-for-e2e', XH_IMAGE_API_BASE: upBase, XH_IMAGE_API_KEY: 'fake-key-for-e2e',
      XH_BOOTSTRAP_ADMIN_USER: BOSS, XH_BOOTSTRAP_ADMIN_PASSWORD: BOSS_PW,
      XH_RATE_BURST: '2000', XH_GEN_RATE_BURST: '2000', XH_ADMIN_RATE_BURST: '2000', XH_STATIC_RATE_BURST: '5000', XH_LOG_STATIC: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const port = await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { out += d; const m = /"msg":"listening".*?"port":(\d+)/.exec(out); if (m) resolve(+m[1]); });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', () => reject(new Error('真服务端没有启动：' + out.slice(-800))));
  });
  const base = `http://127.0.0.1:${port}`;
  console.log(`真服务端：${base}（临时库 tmp/admin-e2e/real/xinghui.db，假上游 ${upBase}）`);
  const browser = await chromium.launch(LAUNCH);
  const errors = [];
  try {
    const mia = jar(base);
    const reg = await mia.post('/api/auth/register', { username: 'mia_e2e', password: 'Passw0rd-x', nickname: '米娅', email: 'mia@example.com' });
    check(reg.status === 200 && reg.json.user.credits.total === 100, '用户 mia_e2e 注册，到账 100 积分', `${reg.status}`);

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`[console] ${m.text()}`); });
    let r = await page.request.post(`${base}/api/auth/login`, { data: { username: BOSS, password: BOSS_PW } });
    check(r.ok() && (await r.json()).user.mustChangePassword === true, '引导管理员首次登录，要求改密码');
    r = await page.request.get(`${base}/api/admin/stats`);
    check(r.status() === 403, '没改密码前管理接口 403', `${r.status()}`);
    r = await page.request.post(`${base}/api/me/password`, { data: { oldPassword: BOSS_PW, newPassword: BOSS_PW2 } });
    check(r.ok(), '管理员改掉初始密码');

    // 概览
    await page.goto(`${base}/?view=admin&tab=stats&theme=darkroom`);
    await skipIntro(page);
    await page.waitForSelector('.adm-card[data-stat="reg"]', { timeout: 20000 });
    await settle(page, 1200);
    const stats = await (await page.request.get(`${base}/api/admin/stats?days=30`)).json();
    const todayStat = stats.daily[stats.daily.length - 1];
    const reg0 = +(await text(page.locator('.adm-card[data-stat="reg"] .adm-card-value'))).replace(/,/g, '');
    check(reg0 === todayStat.registrations && reg0 >= 2, '概览「今日注册」与服务端统计一致（管理员 + mia）', `${reg0}`);
    check(await page.locator('.adm-chart').count() === 3, '三张折线');
    await shot(page, '真服务端-概览');

    // 用户：搜索、加积分、超额被拦、开套餐
    await tab(page, 'users');
    await page.getByLabel('搜索用户').fill('mia');
    await page.waitForSelector('tr[data-user="mia_e2e"]');
    await page.locator('tr[data-user="mia_e2e"]').click();
    await page.waitForSelector('.adm-drawer [data-balance]');
    check(await text(page.locator('.adm-drawer [data-balance]')) === '100', '详情余额 100');
    check((await text(page.locator('.adm-drawer .adm-ledger'))).includes('赠送'), '流水里有注册赠送');
    await page.getByRole('button', { name: '加减积分' }).click();
    await page.locator('.adm-dialog .adm-amount input').fill('500');
    await page.locator('.adm-dialog .adm-note input').fill('真服务端验收：加积分');
    await page.locator('.adm-dialog .adm-next').click();
    await page.locator('.adm-dialog .adm-ok').click();
    await page.waitForFunction(() => document.querySelector('.adm-drawer [data-balance]')?.textContent === '600', null, { timeout: 10000 });
    check((await mia.get('/api/me')).json.user.credits.total === 600, '用户端 /api/me：余额 600');
    await page.getByRole('button', { name: '加减积分' }).click();
    await page.locator('.adm-dialog .seg button', { hasText: '扣积分' }).click();
    await page.locator('.adm-dialog .seg button', { hasText: '加油包' }).click();
    await page.locator('.adm-dialog .adm-amount input').fill('1');
    await page.locator('.adm-dialog .adm-note input').fill('超额');
    await page.locator('.adm-dialog .adm-next').click();
    check(await page.locator('.adm-dialog .set-field.is-error').count() === 1 && await page.locator('.adm-dialog .adm-ok').count() === 0, '从加油包（0）扣 1：前端拦下');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.adm-dialog', { state: 'detached' });
    const over = await page.request.post(`${base}/api/admin/users/${reg.json.user.id}/credits`, { data: { delta: -1, wallet: 'pack', note: 'x' } });
    check(over.status() === 400 && (await over.json()).error.code === 'insufficient_wallet', '绕过前端直接调接口扣成负数：服务端 400 insufficient_wallet');
    await page.getByRole('button', { name: '开或改套餐' }).click();
    await page.locator('.adm-dialog .seg button', { hasText: '专业' }).click();
    await page.locator('.adm-dialog .adm-note input').fill('真服务端验收：开专业');
    await page.locator('.adm-dialog .adm-next').click();
    await page.locator('.adm-dialog .adm-ok').click();
    await page.waitForSelector('.adm-dialog', { state: 'detached' });
    await page.waitForFunction(() => document.querySelector('.adm-drawer [data-balance]')?.textContent === '2,600', null, { timeout: 10000 });
    let me = (await mia.get('/api/me')).json.user;
    check(me.plan.id === 'pro' && me.limits.concurrency === 4 && me.limits.batchMax === 50 && me.credits.total === 2600, '用户端：专业档、余额 2600、并发 4、批量 50', JSON.stringify({ plan: me.plan.id, limits: me.limits, total: me.credits.total }));
    await page.keyboard.press('Escape');
    await page.waitForSelector('.adm-drawer', { state: 'detached' });

    // 订单：用户下单 → 后台已收款
    const ord = await mia.post('/api/orders', { item: 'pack:s' });
    check(ord.status === 200 && ord.json.order.status === 'pending', '用户下了一张小加油包订单（待支付）');
    await tab(page, 'orders');
    await page.waitForSelector(`tr[data-order="${ord.json.order.no}"]`);
    await page.locator(`tr[data-order="${ord.json.order.no}"] .adm-pay`).click();
    await page.locator('.adm-dialog .adm-note input').fill('微信转账 29 元');
    await page.locator('.adm-dialog .adm-ok').click();
    await page.waitForSelector('.adm-dialog', { state: 'detached' });
    me = (await mia.get('/api/me')).json.user;
    check(me.credits.pack === 300 && me.credits.total === 2900, '已收款后加油包 300 积分到账', `${me.credits.pack} / ${me.credits.total}`);

    // 改单价 → 新请求按新价扣
    await tab(page, 'pricing');
    await page.waitForSelector('input[data-cell="txt2img|1k"]');
    await page.locator('input[data-cell="txt2img|1k"]').fill('13');
    await page.locator('.adm-save').click();
    await page.locator('.adm-dialog .adm-ok').click();
    await page.waitForSelector('.adm-dialog', { state: 'detached' });
    const gen = await mia.post('/api/generate', { prompt: '一只陶瓷杯', ratio: { w: 1, h: 1 }, tier: '1k' });
    check(gen.status === 200 && gen.json.billing?.charged === 13 && gen.json.billing.balance === 2887, '改价后文生图 1K 按新价扣 13', JSON.stringify(gen.json?.billing || gen.json?.error));
    check(up.calls.some((c) => c.includes('/images/generations')), '生图请求打到的是本机假上游');

    // 注册开关
    await tab(page, 'site');
    await page.waitForSelector('.adm-site .set-switch');
    await page.locator('.adm-site .set-switch').click();
    await page.locator('.adm-dialog .adm-ok').click();
    await page.waitForSelector('.adm-dialog', { state: 'detached' });
    const closed = await jar(base).post('/api/auth/register', { username: 'late_e2e', password: 'Passw0rd-x' });
    check(closed.status === 403 && closed.json.error.code === 'registration_closed', '关闭注册后新注册 403 registration_closed');
    await page.locator('.adm-site .set-switch').click();
    await page.locator('.adm-dialog .adm-ok').click();
    await page.waitForSelector('.adm-dialog', { state: 'detached' });
    check((await (await page.request.get(`${base}/api/health`)).json()).accounts.registration === true, '再打开，health 里 registration=true');

    // 模型与密钥（凭管理员会话）
    await tab(page, 'models');
    await page.waitForSelector('.adm-models .set-cards .set-card', { timeout: 15000 });
    check(await page.locator('.adm-models .set-cards .set-card').count() === 2, '「模型与密钥」读到两张生图卡');

    // 重置密码 → 旧会话失效、新密码登录要改密码；禁用 → 登录不了
    await tab(page, 'users');
    await page.getByLabel('搜索用户').fill('mia');
    await page.locator('tr[data-user="mia_e2e"]').click();
    await page.getByRole('button', { name: '重置密码' }).click();
    await page.locator('.adm-dialog .adm-ok').click();
    const pwd = await text(page.locator('.adm-dialog [data-password]'));
    await page.getByRole('button', { name: '我已记下，关闭' }).click();
    check((await mia.get('/api/me')).json.user === null, '重置密码后对方原会话失效');
    const relog = await mia.post('/api/auth/login', { username: 'mia_e2e', password: pwd });
    check(relog.status === 200 && relog.json.user.mustChangePassword === true, '用新密码能登录，且被要求先改密码');
    await page.getByRole('button', { name: '禁用账号' }).click();
    await page.locator('.adm-dialog .adm-ok').click();
    await page.waitForSelector('.adm-drawer .adm-badge.is-danger');
    check((await mia.get('/api/me')).json.user === null, '禁用后对方立即被登出');
    check((await mia.post('/api/auth/login', { username: 'mia_e2e', password: pwd })).status === 401, '禁用后登录不了');
    check(await page.getByRole('button', { name: '启用账号' }).count() === 1, '按钮变成「启用账号」');
    await settle(page, 600);
    await shot(page, '真服务端-用户详情');
    check(errors.length === 0, '全程没有页面报错', errors.slice(0, 3).join(' | '));
  } catch (e) {
    failures++;
    console.error('\n脚本中断：', e);
    if (errors.length) console.error(errors.join('\n'));
    console.error(out.split('\n').filter((l) => /"status":(4|5)\d\d/.test(l)).slice(-10).join('\n'));
  } finally {
    await browser.close();
    child.kill();
    up.srv.close();
    await new Promise((r) => setTimeout(r, 300));
    rmSync(work, { recursive: true, force: true });
  }
  console.log(failures ? `\n${failures} 项没过` : '\n全部通过');
  process.exit(failures ? 1 : 0);
}

if (process.argv.includes('--real')) realMain();
else fakeMain();
