// 管理后台接口（/api/admin/users、orders、stats、pricing、settings）。鉴权在 routes.mjs 里统一做：
// 管理员会话、X-Admin-Token，或（没设令牌时）本机直连。ctx.actor 是做这件事的管理员（令牌 / 本机直连时为 null）。
import { DAY_MS, OPS, PLAN_IDS, opName, planOf } from './plans.mjs';

const NOTE_MAX = 200;

export function makeAdmin({ D, HttpError, credits, orders, validators, hashPassword, killSessions, ledgerView, registrationState, setRegistrationOpen, now = () => Date.now() }) {
  const bad = (code, msg) => new HttpError(400, code, msg);
  const note = (v) => {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v !== 'string') throw bad('bad_note', 'note 必须是文字');
    const s = v.trim();
    if ([...s].length > NOTE_MAX) throw bad('bad_note', `note 不超过 ${NOTE_MAX} 字`);
    return s || null;
  };
  const intParam = (v, dflt, lo, hi) => {
    if (v === undefined || v === null || v === '') return dflt;
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw bad('bad_param', `参数要是 ${lo} 到 ${hi} 之间的整数`);
    return n;
  };
  const userId = (ctx) => {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id < 1) throw new HttpError(404, 'user_not_found', '没有这个用户');
    const u = D.get('SELECT * FROM users WHERE id = ?', id);
    if (!u) throw new HttpError(404, 'user_not_found', '没有这个用户');
    return u;
  };

  /** 列表里的一行：余额只读未过期钱包，不写库 */
  const row = (u) => ({
    id: u.id, username: u.username, nickname: u.nickname, email: u.email ?? null, role: u.role,
    plan: u.plan, periodEnd: u.plan_period_end ?? null, planNext: u.plan_next ?? null,
    balance: credits.totals(u.id).total,
    createdAt: u.created_at, lastLoginAt: u.last_login_at ?? null, disabled: !!u.disabled, note: u.note ?? null,
  });
  /** 详情：先结一遍周期与过期，再给分项 */
  const detail = (id) => {
    credits.refresh(id);
    const u = D.get('SELECT * FROM users WHERE id = ?', id);
    const p = planOf(u.plan);
    return { ...row(u), currency: u.currency, mustChangePassword: !!u.must_change_password, credits: credits.totals(id), limits: { ...p.limits } };
  };

  function listUsers(_b, ctx) {
    const q = ctx.query;
    const where = [], args = [];
    const text = typeof q.get('q') === 'string' ? q.get('q').trim().slice(0, 50) : '';
    if (text) {
      const like = `%${text.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      where.push("(username_key LIKE ? ESCAPE '\\' OR lower(nickname) LIKE ? ESCAPE '\\' OR email_key LIKE ? ESCAPE '\\')"); args.push(like, like, like);
    }
    const plan = q.get('plan');
    if (plan) {
      if (!PLAN_IDS.includes(plan)) throw bad('bad_param', 'plan 只能是 free / lite / pro / studio');
      // 按「现在生效的档位」筛：周期已过的付费档算免费
      if (plan === 'free') { where.push("(plan = 'free' OR plan_period_end <= ?)"); args.push(now()); }
      else { where.push('plan = ? AND plan_period_end > ?'); args.push(plan, now()); }
    }
    const role = q.get('role');
    if (role) { if (!['user', 'staff', 'admin'].includes(role)) throw bad('bad_param', 'role 只能是 user / staff / admin'); where.push('role = ?'); args.push(role); }
    const dis = q.get('disabled');
    if (dis !== null && dis !== '') {
      const v = { 1: 1, true: 1, 0: 0, false: 0 }[dis];
      if (v === undefined) throw bad('bad_param', 'disabled 只能是 0 / 1 / true / false');
      where.push('disabled = ?'); args.push(v);
    }
    const cursor = intParam(q.get('cursor'), 0, 0, Number.MAX_SAFE_INTEGER);
    if (cursor) { where.push('id < ?'); args.push(cursor); }
    const limit = intParam(q.get('limit'), 50, 1, 100);
    const rows = D.all(`SELECT * FROM users ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...args, limit + 1);
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map(row);
    return { status: 200, body: { items, next: more ? String(items[items.length - 1].id) : null } };
  }

  function getUser(_b, ctx) {
    const u = userId(ctx);
    const user = detail(u.id);
    const ledger = D.all('SELECT l.*, o.no AS order_no FROM ledger l LEFT JOIN orders o ON o.id = l.order_id WHERE l.user_id = ? ORDER BY l.id DESC LIMIT 50', u.id).map(ledgerView);
    return { status: 200, body: { user, ledger, orders: orders.ofUser(u.id) } };
  }

  function adjustCredits(b, ctx) {
    const u = userId(ctx);
    if (!Number.isInteger(b.delta) || b.delta === 0 || Math.abs(b.delta) > 1000000) throw bad('bad_delta', 'delta 要是非零整数，绝对值不超过 1,000,000');
    if (b.wallet !== 'gift' && b.wallet !== 'pack') throw bad('bad_wallet', "wallet 只能是 'gift' 或 'pack'");
    credits.adjust(u.id, { wallet: b.wallet, delta: b.delta, note: note(b.note) || (b.delta > 0 ? '管理员加积分' : '管理员扣积分'), actor: ctx.actor?.id ?? null });
    return { status: 200, body: { user: detail(u.id) }, note: `admin_credits uid=${u.id} delta=${b.delta}` };
  }

  function setPlan(b, ctx) {
    const u = userId(ctx);
    if (!PLAN_IDS.includes(b.plan)) throw bad('bad_plan', 'plan 只能是 free / lite / pro / studio');
    const days = b.periodDays === undefined || b.periodDays === null ? 30 : b.periodDays;
    if (!Number.isInteger(days) || days < 1 || days > 3650) throw bad('bad_period', 'periodDays 要是 1 到 3650 的整数');
    credits.setPlan(u.id, b.plan, { days, immediate: true, note: note(b.note) || `管理员开通${planOf(b.plan).name}${b.plan === 'free' ? '' : `（${days} 天）`}`, actor: ctx.actor?.id ?? null });
    return { status: 200, body: { user: detail(u.id) }, note: `admin_plan uid=${u.id} plan=${b.plan}` };
  }

  function updateUser(b, ctx) {
    const u = userId(ctx);
    const self = ctx.actor && ctx.actor.id === u.id;
    const sets = [], args = [];
    let kill = false;
    if (b.disabled !== undefined) {
      if (typeof b.disabled !== 'boolean') throw bad('bad_param', 'disabled 必须是 true 或 false');
      if (self && b.disabled) throw new HttpError(409, 'cannot_modify_self', '不能禁用自己');
      sets.push('disabled = ?'); args.push(b.disabled ? 1 : 0);
      if (b.disabled) kill = true;
    }
    if (b.role !== undefined) {
      if (!['user', 'staff', 'admin'].includes(b.role)) throw bad('bad_param', "role 只能是 'user'、'staff' 或 'admin'");
      if (self && b.role !== 'admin') throw new HttpError(409, 'cannot_modify_self', '不能取消自己的管理员身份');
      sets.push('role = ?'); args.push(b.role);
    }
    if (b.nickname !== undefined) {
      const n = validators.nickname(b.nickname);
      sets.push('nickname = ?'); args.push(n || u.username);
    }
    if (b.note !== undefined) { sets.push('note = ?'); args.push(note(b.note)); }
    if (sets.length) {
      D.tx(() => {
        D.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...args, u.id);
        if (kill) killSessions(u.id);
      });
    }
    return { status: 200, body: { user: detail(u.id) }, note: `admin_update uid=${u.id}` };
  }

  async function resetPassword(b, ctx) {
    const u = userId(ctx);
    const pw = validators.password(b.newPassword, 'newPassword');
    const { hash, salt } = await hashPassword(pw);
    D.tx(() => {
      D.run('UPDATE users SET pass_hash = ?, pass_salt = ?, must_change_password = 1 WHERE id = ?', hash, salt, u.id);
      killSessions(u.id);
    });
    return { status: 200, body: { ok: true, user: detail(u.id) }, note: `admin_password uid=${u.id}` };
  }

  function listOrders(_b, ctx) {
    const q = ctx.query;
    const status = q.get('status') || '';
    if (status && !['pending', 'paid', 'cancelled', 'refunded'].includes(status)) throw bad('bad_param', 'status 只能是 pending / paid / cancelled / refunded');
    const text = (q.get('q') || '').trim().slice(0, 50);
    return { status: 200, body: orders.adminList({ status, q: text, cursor: intParam(q.get('cursor'), 0, 0, Number.MAX_SAFE_INTEGER), limit: intParam(q.get('limit'), 50, 1, 100) }) };
  }

  function markPaid(b, ctx) {
    const r = orders.markPaid(String(ctx.params.no), { note: note(b.note), actor: ctx.actor?.id ?? null });
    return { status: 200, body: r, note: `admin_order_paid granted=${r.granted ? 1 : 0}` };
  }

  function cancelOrder(_b, ctx) {
    return { status: 200, body: { order: orders.adminCancel(String(ctx.params.no)) } };
  }

  /** 统计：按服务器本地日期分天 */
  function stats(_b, ctx) {
    const days = intParam(ctx.query.get('days'), 30, 1, 365);
    const t = now();
    const start = new Date(t); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - (days - 1));
    const since = start.getTime();
    const key = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const daily = [];
    const byDate = new Map();
    for (let i = 0; i < days; i++) {
      const d = new Date(since); d.setDate(d.getDate() + i);
      const e = { date: key(d.getTime()), registrations: 0, images: 0, credits: 0, byOp: {} };
      daily.push(e); byDate.set(e.date, e);
    }
    for (const r of D.all('SELECT created_at FROM users WHERE created_at >= ?', since)) { const e = byDate.get(key(r.created_at)); if (e) e.registrations++; }
    const imagesByOp = Object.fromEntries(OPS.map((o) => [o.op, 0]));
    let images = 0, spent = 0;
    for (const r of D.all("SELECT op, amount, settled_at FROM holds WHERE status = 'settled' AND settled_at >= ?", since)) {
      const e = byDate.get(key(r.settled_at));
      if (!e) continue;
      e.images++; e.credits += r.amount; e.byOp[r.op] = (e.byOp[r.op] || 0) + 1;
      images++; spent += r.amount; imagesByOp[r.op] = (imagesByOp[r.op] || 0) + 1;
    }
    const planCounts = Object.fromEntries(PLAN_IDS.map((p) => [p, 0]));
    for (const r of D.all('SELECT plan, plan_period_end FROM users')) {
      const live = r.plan !== 'free' && r.plan_period_end !== null && r.plan_period_end > t;
      planCounts[live ? r.plan : 'free']++;
    }
    const users = D.get('SELECT COUNT(*) AS n FROM users').n;
    const registrations = daily.reduce((s, e) => s + e.registrations, 0);
    const pendingOrders = D.get("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending'").n;
    const opNames = Object.fromEntries(OPS.map((o) => [o.op, o.name]));
    return { status: 200, body: { days, since, daily, totals: { users, registrations, images, credits: spent }, imagesByOp, opNames, planCounts, pendingOrders } };
  }

  const pricingRows = () => D.all('SELECT op, tier, credits FROM pricing').map((r) => ({ op: r.op, opName: opName(r.op), tier: r.tier, credits: r.credits }))
    .sort((a, b) => (OPS.findIndex((o) => o.op === a.op) - OPS.findIndex((o) => o.op === b.op)) || a.tier.localeCompare(b.tier));

  function getPricing() { return { status: 200, body: { pricing: pricingRows() } }; }

  function setPricing(b) {
    const list = Array.isArray(b.pricing) ? b.pricing : null;
    if (!list || !list.length || list.length > 100) throw bad('bad_pricing', '请求体要是 { pricing: [{ op, tier, credits }] }');
    for (const r of list) {
      if (!r || typeof r !== 'object') throw bad('bad_pricing', 'pricing 里的每一项必须是对象');
      if (!D.get('SELECT 1 AS x FROM pricing WHERE op = ? AND tier = ?', r.op, r.tier)) throw bad('bad_pricing', `没有这一项单价：${String(r.op).slice(0, 30)} / ${String(r.tier).slice(0, 5)}`);
      if (!Number.isInteger(r.credits) || r.credits < 1 || r.credits > 1000) throw bad('bad_pricing', '单价要是 1 到 1000 的整数');
    }
    D.tx(() => { for (const r of list) D.run('UPDATE pricing SET credits = ? WHERE op = ? AND tier = ?', r.credits, r.op, r.tier); });
    return { status: 200, body: { pricing: pricingRows() }, note: `admin_pricing rows=${list.length}` };
  }

  function getSettings() { return { status: 200, body: { settings: registrationState() } }; }

  function setSettings(b) {
    if (b.registrationOpen !== undefined) {
      if (typeof b.registrationOpen !== 'boolean') throw bad('bad_param', 'registrationOpen 必须是 true 或 false');
      setRegistrationOpen(b.registrationOpen);
    }
    return { status: 200, body: { settings: registrationState() } };
  }

  return { listUsers, getUser, adjustCredits, setPlan, updateUser, resetPassword, listOrders, markPaid, cancelOrder, stats, getPricing, setPricing, getSettings, setSettings, pricingRows, DAY_MS };
}
