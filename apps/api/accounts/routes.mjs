// 账号系统的入口：建库、管理员引导、会话鉴权、账号 / 套餐 / 订单接口、生图计费、管理接口的路由表。
// server.mjs 只负责挂接：createAccounts(deps) 返回路由与几个钩子（authenticate、adminGate、checkOrigin、billing）。
// XH_ACCOUNTS=0 时 server.mjs 不调用这里，整个账号系统不存在。
import { resolve } from 'node:path';
import { openDb } from './db.mjs';
import {
  BAD_LOGIN, RENEW_AFTER_MS, SESSION_COOKIE, SESSION_TTL_MS, burnPassword, hashPassword, isHttps, makeValidators, makeWindow,
  newToken, originAllowed, readCookie, sessionCookie, tokenHash, usernameKey, verifyPassword,
} from './auth.mjs';
import { makeCredits } from './credits.mjs';
import { makeOrders } from './orders.mjs';
import { makeAdmin } from './admin.mjs';
import { ENDPOINT_OPS, GIFT_DAYS, OPS, PACKS, PAYMENT, PLANS, SIGNUP_GIFT, opName, planOf } from './plans.mjs';

const HOUR = 3600 * 1000;
const MIN = 60 * 1000;
/** 防滥用的阈值（方案第 3 节） */
const LIMITS = {
  regPerHour: 5, regPerDay: 20,
  loginFailMax: 10, loginFailWindow: 15 * MIN, loginLock: 15 * MIN,
  loginPerIpMin: 20,
  pwFailMax: 10,
};

/**
 * deps：{ HttpError, log, env, ROOT, serverConfig: { allowOrigin, trustProxy, adminToken }, clientIp, isLocalDirect, checkAdminToken }
 * checkAdminToken(req) → 'none'（没带）| 'ok' | 'invalid'
 */
export function createAccounts(deps) {
  const { HttpError, log, env, ROOT, serverConfig, clientIp, isLocalDirect, checkAdminToken } = deps;
  const now = () => Date.now();
  const dbFile = env.XH_DB_FILE === ':memory:' ? ':memory:' : resolve(ROOT, env.XH_DB_FILE || 'data/xinghui.db');
  const D = openDb(dbFile);
  const registrationEnvOpen = (env.XH_REGISTRATION || 'open').toLowerCase() !== 'closed';
  const V = makeValidators(HttpError);
  const credits = makeCredits({ D, HttpError, now });
  const orders = makeOrders({ D, HttpError, credits, now });

  const regHour = makeWindow(), regDay = makeWindow(), loginIp = makeWindow(), loginFail = makeWindow(), pwFail = makeWindow();
  const locks = new Map();   // 登录名 key → 锁到什么时候
  const running = new Map(); // 用户 id → 正在上游的生图请求数

  const registrationState = () => {
    const adminOpen = D.setting('registration_open', '1') === '1';
    return { registration: registrationEnvOpen && adminOpen, registrationOpen: adminOpen, registrationEnv: registrationEnvOpen ? 'open' : 'closed' };
  };
  const setRegistrationOpen = (v) => D.setSetting('registration_open', v ? '1' : '0');

  // -------------------------------------------------------------------------
  // 会话
  // -------------------------------------------------------------------------
  const killSessions = (uid, exceptHash = null) => (exceptHash
    ? D.run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', uid, exceptHash)
    : D.run('DELETE FROM sessions WHERE user_id = ?', uid));

  const secureFor = (req) => isHttps(req, serverConfig.trustProxy);

  function issueSession(req, headers, uid) {
    const token = newToken();
    const t = now();
    D.run('INSERT INTO sessions(token_hash, user_id, created_at, expires_at, ip, ua) VALUES(?,?,?,?,?,?)',
      tokenHash(token), uid, t, t + SESSION_TTL_MS, String(clientIp(req)).slice(0, 64), String(req.headers['user-agent'] || '').slice(0, 200));
    headers['Set-Cookie'] = sessionCookie(token, Math.round(SESSION_TTL_MS / 1000), secureFor(req));
  }
  const clearCookie = (req, headers) => { headers['Set-Cookie'] = sessionCookie('', 0, secureFor(req)); };

  /** 读 Cookie 里的会话。过期删掉；用户被禁用当作没登录。距上次续期超过 1 天时滑动续期并重发 Cookie */
  function authenticate(req, headers) {
    const token = readCookie(req, SESSION_COOKIE);
    if (!token || token.length > 100) return null;
    const h = tokenHash(token);
    const s = D.get('SELECT * FROM sessions WHERE token_hash = ?', h);
    if (!s) return null;
    const t = now();
    if (s.expires_at <= t) { D.run('DELETE FROM sessions WHERE token_hash = ?', h); return null; }
    const user = D.get('SELECT * FROM users WHERE id = ?', s.user_id);
    if (!user || user.disabled) { D.run('DELETE FROM sessions WHERE user_id = ?', s.user_id); return null; }
    if (t - (s.expires_at - SESSION_TTL_MS) > RENEW_AFTER_MS) {
      D.run('UPDATE sessions SET expires_at = ? WHERE token_hash = ?', t + SESSION_TTL_MS, h);
      headers['Set-Cookie'] = sessionCookie(token, Math.round(SESSION_TTL_MS / 1000), secureFor(req));
    }
    return { user, tokenHash: h };
  }

  const requireUser = (auth, { allowMustChange = false } = {}) => {
    if (!auth) throw new HttpError(401, 'login_required', '请先登录');
    if (auth.user.must_change_password && !allowMustChange) throw new HttpError(403, 'password_change_required', '请先修改密码');
    return auth.user;
  };

  /**
   * 管理接口的鉴权：管理员会话 → 放行；X-Admin-Token 正确 → 放行；没设令牌且本机直连、又没有登录别的账号 → 放行（旧规则）。
   * 返回 { actor }（令牌 / 本机直连时 actor 为 null）。
   */
  function adminGate(req, auth) {
    const u = auth?.user;
    if (u && u.role === 'admin') {
      if (u.must_change_password) throw new HttpError(403, 'password_change_required', '请先修改密码');
      return { actor: u, via: 'session' };
    }
    const tk = checkAdminToken(req);
    if (tk === 'ok') return { actor: null, via: 'token' };
    if (tk === 'invalid') throw new HttpError(401, 'admin_token_invalid', '管理令牌不对');
    if (u) throw new HttpError(403, 'admin_required', '需要管理员权限');
    if (serverConfig.adminToken) throw new HttpError(401, 'admin_token_required', '管理接口需要管理员登录，或管理令牌（请求头 X-Admin-Token）');
    if (isLocalDirect(req)) return { actor: null, via: 'local' };
    throw new HttpError(401, 'login_required', '管理接口需要管理员登录');
  }

  /** 改状态的请求（POST）校验来源 */
  function checkOrigin(req) {
    if (!originAllowed(req, serverConfig.allowOrigin)) throw new HttpError(403, 'bad_origin', '请求来源不被允许');
  }

  // -------------------------------------------------------------------------
  // Me 与流水的形状（方案 5.1）
  // -------------------------------------------------------------------------
  function meOf(uid) {
    const c = credits.summary(uid);
    const u = D.get('SELECT * FROM users WHERE id = ?', uid);
    const p = planOf(u.plan);
    return {
      id: u.id, username: u.username, nickname: u.nickname, email: u.email ?? null, role: u.role, currency: u.currency,
      mustChangePassword: !!u.must_change_password,
      plan: { id: u.plan, periodEnd: u.plan_period_end ?? null, next: u.plan_next ?? null },
      credits: c,
      limits: { ...p.limits },
    };
  }
  const ledgerView = (l) => ({ id: l.id, at: l.at, delta: l.delta, balanceAfter: l.balance_after, kind: l.kind, op: l.op ?? null, tier: l.tier ?? null, note: l.note ?? null, orderNo: l.order_no ?? null });

  // -------------------------------------------------------------------------
  // 账号接口
  // -------------------------------------------------------------------------
  async function register(b, ctx) {
    if (!registrationState().registration) throw new HttpError(403, 'registration_closed', '暂时关闭了注册');
    const ip = clientIp(ctx.req);
    const { username, key } = V.username(b.username);
    const password = V.password(b.password);
    const nickname = V.nickname(b.nickname) || username;
    const email = V.email(b.email) ?? null;
    let currency = V.currency(b.currency);
    if (!currency) currency = /^ja\b/i.test(String(ctx.req.headers['accept-language'] || '').trim()) ? 'JPY' : 'CNY';
    const t = now();
    if (regHour.count(ip, HOUR, t) >= LIMITS.regPerHour || regDay.count(ip, 24 * HOUR, t) >= LIMITS.regPerDay) {
      throw new HttpError(429, 'register_limited', '这个网络注册的账号太多了，过一会儿再试', undefined, 'register_limited');
    }
    if (D.get('SELECT 1 AS x FROM users WHERE username_key = ?', key)) throw new HttpError(409, 'username_taken', '这个用户名已经有人用了');
    const emailKey = email ? email.toLowerCase() : null;
    if (emailKey && D.get('SELECT 1 AS x FROM users WHERE email_key = ?', emailKey)) throw new HttpError(409, 'email_taken', '这个邮箱已经注册过了');
    const { hash, salt } = await hashPassword(password);
    let uid;
    try {
      uid = D.tx(() => {
        const r = D.run("INSERT INTO users(username, username_key, nickname, email, email_key, pass_hash, pass_salt, role, currency, created_at, last_login_at) VALUES(?,?,?,?,?,?,?, 'user', ?, ?, ?)",
          username, key, nickname, email, emailKey, hash, salt, currency, t, t);
        const id = Number(r.lastInsertRowid);
        credits.grant(id, { kind: 'gift', amount: SIGNUP_GIFT, days: GIFT_DAYS, ledgerKind: 'gift', note: `注册赠送（${GIFT_DAYS} 天有效）`, source: 'signup' });
        return id;
      });
    } catch (e) {
      // 两个请求同时注册同一个名字：唯一约束兜底
      if (/UNIQUE/i.test(String(e?.message))) throw new HttpError(409, /email/i.test(String(e.message)) ? 'email_taken' : 'username_taken', /email/i.test(String(e.message)) ? '这个邮箱已经注册过了' : '这个用户名已经有人用了');
      throw e;
    }
    regHour.add(ip, t); regDay.add(ip, t);
    issueSession(ctx.req, ctx.headers, uid);
    return { status: 200, body: { user: meOf(uid) }, note: `register uid=${uid}` };
  }

  async function login(b, ctx) {
    const ip = clientIp(ctx.req);
    const t = now();
    if (loginIp.count(ip, MIN, t) >= LIMITS.loginPerIpMin) throw new HttpError(429, 'rate_limited', '登录太频繁，过一分钟再试', undefined, 'login_ip_limited');
    loginIp.add(ip, t);
    const name = typeof b.username === 'string' ? b.username : '';
    const password = typeof b.password === 'string' ? b.password : '';
    if (!name.trim() || !password || name.length > 200 || password.length > 200) throw new HttpError(401, 'bad_credentials', BAD_LOGIN);
    const key = usernameKey(name);
    const lockedUntil = locks.get(key) || 0;
    if (lockedUntil > t) {
      const wait = Math.ceil((lockedUntil - t) / 1000);
      ctx.headers['Retry-After'] = String(wait);
      throw new HttpError(429, 'login_locked', `密码错的次数太多，${Math.ceil(wait / 60)} 分钟后再试`, { retryAfter: wait }, 'login_locked');
    }
    const u = key.includes('@') ? D.get('SELECT * FROM users WHERE email_key = ?', key) : D.get('SELECT * FROM users WHERE username_key = ?', key);
    const ok = u ? await verifyPassword(password, u.pass_hash, u.pass_salt) : await burnPassword(password);
    if (!ok || u.disabled) {
      loginFail.add(key, t);
      if (loginFail.count(key, LIMITS.loginFailWindow, t) >= LIMITS.loginFailMax) { locks.set(key, t + LIMITS.loginLock); loginFail.clear(key); }
      throw new HttpError(401, 'bad_credentials', BAD_LOGIN, undefined, 'login_failed');
    }
    loginFail.clear(key);
    D.run('UPDATE users SET last_login_at = ? WHERE id = ?', t, u.id);
    issueSession(ctx.req, ctx.headers, u.id);
    return { status: 200, body: { user: meOf(u.id) }, note: `login uid=${u.id}` };
  }

  function logout(_b, ctx) {
    if (ctx.auth) D.run('DELETE FROM sessions WHERE token_hash = ?', ctx.auth.tokenHash);
    clearCookie(ctx.req, ctx.headers);
    return { status: 200, body: { ok: true }, note: ctx.auth ? `logout uid=${ctx.auth.user.id}` : 'logout' };
  }

  function me(_b, ctx) {
    return { status: 200, body: { user: ctx.auth ? meOf(ctx.auth.user.id) : null } };
  }

  async function changePassword(b, ctx) {
    const u = ctx.user;
    const t = now();
    const k = `u${u.id}`;
    if (pwFail.count(k, LIMITS.loginFailWindow, t) >= LIMITS.pwFailMax) throw new HttpError(429, 'rate_limited', '原密码错的次数太多，过一会儿再试');
    if (typeof b.oldPassword !== 'string' || !b.oldPassword || b.oldPassword.length > 200 || !(await verifyPassword(b.oldPassword, u.pass_hash, u.pass_salt))) {
      pwFail.add(k, t);
      throw new HttpError(400, 'bad_old_password', '原密码不对');
    }
    const pw = V.password(b.newPassword, 'newPassword');
    if (pw.normalize('NFKC') === b.oldPassword.normalize('NFKC')) throw new HttpError(400, 'same_password', '新密码不能和原密码一样');
    pwFail.clear(k);
    const { hash, salt } = await hashPassword(pw);
    D.tx(() => {
      D.run('UPDATE users SET pass_hash = ?, pass_salt = ?, must_change_password = 0 WHERE id = ?', hash, salt, u.id);
      killSessions(u.id, ctx.auth.tokenHash);
    });
    return { status: 200, body: { ok: true }, note: `password uid=${u.id}` };
  }

  function updateProfile(b, ctx) {
    const u = ctx.user;
    const sets = [], args = [];
    if (b.nickname !== undefined) { sets.push('nickname = ?'); args.push(V.nickname(b.nickname) || u.username); }
    const email = V.email(b.email);
    if (email !== undefined) {
      const ek = email ? email.toLowerCase() : null;
      if (ek && D.get('SELECT 1 AS x FROM users WHERE email_key = ? AND id != ?', ek, u.id)) throw new HttpError(409, 'email_taken', '这个邮箱已经注册过了');
      sets.push('email = ?', 'email_key = ?'); args.push(email, ek);
    }
    const cur = V.currency(b.currency);
    if (cur) { sets.push('currency = ?'); args.push(cur); }
    if (sets.length) D.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...args, u.id);
    return { status: 200, body: { user: meOf(u.id) } };
  }

  function myLedger(_b, ctx) {
    const q = ctx.query;
    const cursor = Number(q.get('cursor') || 0);
    const limit = Math.min(50, Math.max(1, Number(q.get('limit') || 50) || 50));
    if (!Number.isInteger(cursor) || cursor < 0) throw new HttpError(400, 'bad_param', 'cursor 不对');
    credits.refresh(ctx.user.id);
    const rows = D.all(`SELECT l.*, o.no AS order_no FROM ledger l LEFT JOIN orders o ON o.id = l.order_id WHERE l.user_id = ? ${cursor ? 'AND l.id < ?' : ''} ORDER BY l.id DESC LIMIT ?`,
      ...(cursor ? [ctx.user.id, cursor] : [ctx.user.id]), Math.floor(limit) + 1);
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map(ledgerView);
    return { status: 200, body: { items, next: more ? String(items[items.length - 1].id) : null } };
  }

  const pricingRows = () => admin.pricingRows();

  function plans() {
    return {
      status: 200,
      body: {
        plans: PLANS.map((p) => ({ id: p.id, name: p.name, credits: p.credits, price: { ...p.price }, perks: [...p.perks], limits: { ...p.limits } })),
        packs: PACKS.map((p) => ({ id: p.id, name: p.name, credits: p.credits, price: { ...p.price }, validDays: p.validDays })),
        pricing: pricingRows(),
        payment: { ...PAYMENT },
      },
    };
  }

  function createOrder(b, ctx) {
    const order = orders.create(ctx.user, { item: b.item, currency: b.currency });
    return { status: 200, body: { order, payment: { ...PAYMENT } }, note: `order uid=${ctx.user.id}` };
  }
  function cancelOrder(b, ctx) {
    return { status: 200, body: { order: orders.cancelMine(ctx.user.id, b.no) } };
  }

  const admin = makeAdmin({ D, HttpError, credits, orders, validators: V, hashPassword, killSessions, ledgerView, registrationState, setRegistrationOpen, now });

  // -------------------------------------------------------------------------
  // 生图计费（方案 5.3）
  // -------------------------------------------------------------------------
  /** 决定这次按哪个 op 计价；op 与接口不匹配时 400 bad_op */
  function resolveOp(endpoint, op, { hasReference = false } = {}) {
    const allowed = ENDPOINT_OPS[endpoint];
    if (endpoint === 'generate') {
      const want = hasReference ? 'txt2img_ref' : 'txt2img';
      if (op !== undefined && op !== null && op !== want) {
        throw new HttpError(400, 'bad_op', allowed.includes(op) ? `op 与请求不符：${hasReference ? '带参考图要用 txt2img_ref' : '没带参考图要用 txt2img'}` : `这个接口的 op 只能是 ${allowed.join(' / ')}`);
      }
      return want;
    }
    if (op === undefined || op === null) return allowed[0];
    if (!allowed.includes(op)) throw new HttpError(400, 'bad_op', `这个接口的 op 只能是 ${allowed.join(' / ')}`);
    return op;
  }

  /** 冻结并占一个「同时出图」名额。返回句柄：settle / refund / release，都可重复调用 */
  function begin(user, { rid, op, tier }) {
    const priceTier = op === 'region' ? '-' : tier;
    const amount = credits.priceOf(op, priceTier);
    if (!amount) throw new HttpError(500, 'pricing_missing', '没有这个操作的单价');
    credits.refresh(user.id);
    const plan = planOf(D.get('SELECT plan FROM users WHERE id = ?', user.id).plan);
    const n = running.get(user.id) || 0;
    if (n >= plan.limits.concurrency) {
      throw new HttpError(429, 'too_many_running', `同时出图最多 ${plan.limits.concurrency} 张，等前面的出完再来`, { limit: plan.limits.concurrency }, `too_many_running uid=${user.id}`);
    }
    credits.hold(user.id, { rid, op, tier: priceTier, amount });
    running.set(user.id, n + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = (running.get(user.id) || 1) - 1;
      if (left > 0) running.set(user.id, left); else running.delete(user.id);
    };
    return {
      rid, amount, release,
      settle: () => credits.settle(rid),
      refund: (note) => credits.refund(rid, note),
    };
  }

  /** 冻结的当前状态（取消接口用）；不是这个用户的当作没有 */
  const holdOf = (rid, uid) => { const h = credits.holdStatus(rid); return h && h.user_id === uid ? h : null; };
  const currentBalance = (uid) => credits.totals(uid).total;

  // -------------------------------------------------------------------------
  // 启动
  // -------------------------------------------------------------------------
  async function init() {
    const out = { db: dbFile === ':memory:' ? ':memory:' : 'ok', migratedFrom: D.migratedFrom, schema: D.version };
    // 上次没结完的冻结（进程被杀、断电）：一律退回
    out.refundedOnBoot = credits.refundAllHeld('服务重启，退回未完成的冻结');
    // 管理员引导：两个变量都有值、且还没有任何管理员时才建
    // 可选 XH_BOOTSTRAP_ADMIN_EMAIL：给管理员绑一个邮箱，登录时可以填邮箱（用户名规则不允许 @，所以邮箱单独一项）
    const bu = env.XH_BOOTSTRAP_ADMIN_USER, bp = env.XH_BOOTSTRAP_ADMIN_PASSWORD, be = env.XH_BOOTSTRAP_ADMIN_EMAIL;
    if (bu && bp && !D.get("SELECT 1 AS x FROM users WHERE role = 'admin'")) {
      try {
        const { username, key } = V.username(bu, { allowReserved: true });
        V.password(bp);
        const email = be ? V.email(be) ?? null : null;
        const emailKey = email ? email.toLowerCase() : null;
        if (D.get('SELECT 1 AS x FROM users WHERE username_key = ?', key)) {
          log({ msg: `管理员用户名 ${username} 已被普通账号占用，没有创建管理员（换一个 XH_BOOTSTRAP_ADMIN_USER）` });
        } else if (emailKey && D.get('SELECT 1 AS x FROM users WHERE email_key = ?', emailKey)) {
          log({ msg: '管理员邮箱已被普通账号占用，没有创建管理员（换一个 XH_BOOTSTRAP_ADMIN_EMAIL）' });
        } else {
          const { hash, salt } = await hashPassword(bp);
          const t = now();
          D.run("INSERT INTO users(username, username_key, nickname, email, email_key, pass_hash, pass_salt, role, must_change_password, created_at) VALUES(?,?,?,?,?,?,?, 'admin', 1, ?)", username, key, username, email, emailKey, hash, salt, t);
          log({ msg: `已创建管理员 ${username}${email ? '（已绑定邮箱，可用邮箱登录）' : ''}` });
          out.bootstrap = 'created';
        }
      } catch (e) {
        log({ msg: `管理员引导没有执行：${e instanceof HttpError ? e.message : '内部错误'}` });
      }
    }
    // 每小时一次：过期清零、套餐到期回免费；顺带清理过期会话与防滥用计数
    const timer = setInterval(() => {
      try {
        credits.sweepAll();
        D.run('DELETE FROM sessions WHERE expires_at <= ?', now());
        for (const w of [regHour, regDay, loginIp, loginFail, pwFail]) w.sweep(24 * HOUR);
        for (const [k, until] of locks) if (until <= now()) locks.delete(k);
      } catch { /* 下一轮再来 */ }
    }, HOUR);
    timer.unref();
    return out;
  }

  // -------------------------------------------------------------------------
  // 路由表：auth = 'none' | 'optional' | 'user' | 'admin'；mustChangeOk 为真时改密码前也能调
  // -------------------------------------------------------------------------
  const R = (run, auth, limiter = 'api', extra = {}) => ({ run, auth, limiter, ...extra });
  const routes = {
    'POST /api/auth/register': R(register, 'optional'),
    'POST /api/auth/login': R(login, 'optional'),
    'POST /api/auth/logout': R(logout, 'optional'),
    'GET /api/me': R(me, 'optional'),
    'POST /api/me/password': R(changePassword, 'user', 'api', { mustChangeOk: true }),
    'POST /api/me/profile': R(updateProfile, 'user'),
    'GET /api/me/ledger': R(myLedger, 'user'),
    'GET /api/me/orders': R((_b, ctx) => ({ status: 200, body: { items: orders.listMine(ctx.user.id) } }), 'user'),
    'GET /api/plans': R(plans, 'none'),
    'POST /api/orders': R(createOrder, 'user'),
    'POST /api/orders/cancel': R(cancelOrder, 'user'),
    'GET /api/admin/users': R(admin.listUsers, 'admin', 'admin'),
    'GET /api/admin/orders': R(admin.listOrders, 'admin', 'admin'),
    'GET /api/admin/stats': R(admin.stats, 'admin', 'admin'),
    'GET /api/admin/pricing': R(admin.getPricing, 'admin', 'admin'),
    'POST /api/admin/pricing': R(admin.setPricing, 'admin', 'admin'),
    'GET /api/admin/settings': R(admin.getSettings, 'admin', 'admin'),
    'POST /api/admin/settings': R(admin.setSettings, 'admin', 'admin'),
  };
  /** 带参数的路由：path 模板里 :id 只认数字、:no 只认订单号的字符 */
  const patterns = [
    ['GET', '/api/admin/users/:id', R(admin.getUser, 'admin', 'admin')],
    ['POST', '/api/admin/users/:id/credits', R(admin.adjustCredits, 'admin', 'admin')],
    ['POST', '/api/admin/users/:id/plan', R(admin.setPlan, 'admin', 'admin')],
    ['POST', '/api/admin/users/:id/update', R(admin.updateUser, 'admin', 'admin')],
    ['POST', '/api/admin/users/:id/password', R(admin.resetPassword, 'admin', 'admin')],
    ['POST', '/api/admin/orders/:no/paid', R(admin.markPaid, 'admin', 'admin')],
    ['POST', '/api/admin/orders/:no/cancel', R(admin.cancelOrder, 'admin', 'admin')],
  ].map(([method, tpl, route]) => {
    const keys = [];
    const re = new RegExp('^' + tpl.replace(/:(\w+)/g, (_m, k) => { keys.push(k); return k === 'id' ? '(\\d{1,15})' : '([A-Za-z0-9]{1,40})'; }) + '$');
    return { method, tpl, re, keys, route };
  });

  return {
    enabled: true, dbFile, routes, patterns, authenticate, requireUser, adminGate, checkOrigin, registrationState,
    billing: { resolveOp, begin, holdOf, currentBalance, settle: (rid) => credits.settle(rid), refund: (rid, note) => credits.refund(rid, note) },
    health: () => ({ enabled: true, registration: registrationState().registration }),
    init, close: () => D.close(), opName, OPS, _db: D,
  };
}
