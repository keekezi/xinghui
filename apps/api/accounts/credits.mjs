// 积分：三种钱包（plan 套餐月度 / pack 加油包 / gift 赠送）、冻结与结算、流水、套餐周期。
//
// 约定：
// - 余额 = 未过期钱包之和。扣款顺序 plan → pack（到期早的先扣）→ gift（到期早的先扣），跳过已过期的。
// - 流水只增不改。balance_after 记的是这一条写完后该用户全部钱包的余额之和；任何写流水的操作都先在同一事务里
//   做一次 refresh（套餐周期结算 + 过期清零），所以除了清零那几条，余额之和就等于未过期钱包之和。
// - 生图：hold（冻结，记一条 spend）→ settle（结算，不再记流水）或 refund（退回，记一条 refund）。
//   settle / refund 只对 status='held' 的冻结起作用，重复调用是空操作，所以取消、断线、出图完成几路同时到也只结一次。
import { DAY_MS, GIFT_DAYS, PACK_DAYS, PLAN_IDS, planOf, planRank } from './plans.mjs';

const KIND_ORDER = { plan: 0, pack: 1, gift: 2 };

export function makeCredits({ D, HttpError, now = () => Date.now() }) {
  const rawTotal = (uid) => D.get('SELECT COALESCE(SUM(balance), 0) AS s FROM wallets WHERE user_id = ?', uid).s;

  function ledger(uid, delta, kind, x = {}) {
    D.run('INSERT INTO ledger(user_id, at, delta, balance_after, kind, op, tier, request_id, order_id, note, actor_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      uid, x.at ?? now(), delta, rawTotal(uid), kind, x.op ?? null, x.tier ?? null, x.requestId ?? null, x.orderId ?? null, x.note ?? null, x.actor ?? null);
  }

  /** 把一个钱包清零并记 expire 流水 */
  function zeroWallet(w, note, x = {}) {
    if (w.balance <= 0) return;
    D.run('UPDATE wallets SET balance = 0 WHERE id = ?', w.id);
    ledger(w.user_id, -w.balance, 'expire', { ...x, note });
  }

  function addWallet(uid, kind, amount, expiresAt, source) {
    const r = D.run('INSERT INTO wallets(user_id, kind, balance, expires_at, source, created_at) VALUES(?,?,?,?,?,?)', uid, kind, amount, expiresAt, source ?? null, now());
    return Number(r.lastInsertRowid);
  }

  /** 套餐周期：到期且有 plan_next 就换到它并开新周期；没有就回到免费。套餐钱包在周期末清零 */
  function syncPlan(uid) {
    const t = now();
    let u = D.get('SELECT id, plan, plan_period_end, plan_next FROM users WHERE id = ?', uid);
    if (!u) return;
    while (u.plan !== 'free' && u.plan_period_end !== null && u.plan_period_end <= t) {
      const ending = u.plan_period_end;
      for (const w of D.all("SELECT * FROM wallets WHERE user_id = ? AND kind = 'plan' AND balance > 0", uid)) zeroWallet(w, '套餐周期结束，本期剩余的套餐积分清零');
      if (u.plan_next && u.plan_next !== 'free' && PLAN_IDS.includes(u.plan_next)) {
        const p = planOf(u.plan_next);
        const end = ending + 30 * DAY_MS;
        D.run('UPDATE users SET plan = ?, plan_started_at = ?, plan_period_end = ?, plan_next = NULL WHERE id = ?', p.id, ending, end, uid);
        if (p.credits > 0) { addWallet(uid, 'plan', p.credits, end, `plan:${p.id}`); ledger(uid, p.credits, 'plan_reset', { note: `${p.name} 新周期开始` }); }
      } else {
        D.run("UPDATE users SET plan = 'free', plan_started_at = NULL, plan_period_end = NULL, plan_next = NULL WHERE id = ?", uid);
        ledger(uid, 0, 'plan_reset', { note: '套餐到期，回到免费档' });
      }
      u = D.get('SELECT id, plan, plan_period_end, plan_next FROM users WHERE id = ?', uid);
    }
  }

  /** 过期清零：每个过期且还有余额的钱包记一条 expire */
  function expireUser(uid) {
    const t = now();
    const rows = D.all('SELECT * FROM wallets WHERE user_id = ? AND balance > 0 AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at, id', uid, t);
    const names = { plan: '套餐积分', pack: '加油包积分', gift: '赠送积分' };
    for (const w of rows) zeroWallet(w, `${names[w.kind] || '积分'}到期清零`);
  }

  /** 读余额前都先做这一步 */
  const refresh = (uid) => D.tx(() => { syncPlan(uid); expireUser(uid); });

  /** 未过期钱包的分项（不写库；调用方需要准确时先 refresh） */
  function totals(uid) {
    const t = now();
    const rows = D.all('SELECT kind, balance, expires_at FROM wallets WHERE user_id = ? AND balance > 0 AND (expires_at IS NULL OR expires_at > ?)', uid, t);
    const out = { total: 0, plan: 0, pack: 0, gift: 0, nextExpire: null };
    for (const w of rows) { out.total += w.balance; if (w.kind in out) out[w.kind] += w.balance; }
    const dated = rows.filter((w) => w.expires_at !== null);
    if (dated.length) {
      const at = Math.min(...dated.map((w) => w.expires_at));
      out.nextExpire = { amount: dated.filter((w) => w.expires_at === at).reduce((s, w) => s + w.balance, 0), at };
    }
    return out;
  }

  const summary = (uid) => { refresh(uid); return totals(uid); };

  const priceOf = (op, tier) => D.get('SELECT credits FROM pricing WHERE op = ? AND tier = ?', op, tier)?.credits ?? null;

  /**
   * 冻结：按扣款顺序从钱包里扣下 amount，记一条 spend。余额不足抛 402 insufficient_credits（带 need、balance）。
   * 同一个 requestId 已经有冻结记录时抛 409（计费键只能用一次）。
   */
  function hold(uid, { rid, op, tier, amount }) {
    return D.tx(() => {
      syncPlan(uid); expireUser(uid);
      if (D.get('SELECT 1 AS x FROM holds WHERE request_id = ?', rid)) {
        throw new HttpError(409, 'request_conflict', '这个 requestId 已经用过，请换一个新的', undefined, 'request_conflict billing');
      }
      const t = now();
      const ws = D.all('SELECT id, kind, balance, expires_at FROM wallets WHERE user_id = ? AND balance > 0 AND (expires_at IS NULL OR expires_at > ?)', uid, t)
        .sort((a, b) => (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || ((a.expires_at ?? Infinity) - (b.expires_at ?? Infinity)) || (a.id - b.id));
      const balance = ws.reduce((s, w) => s + w.balance, 0);
      if (balance < amount) {
        throw new HttpError(402, 'insufficient_credits', `积分不够：这次要 ${amount} 积分，现在有 ${balance}`, { need: amount, balance }, `insufficient_credits need=${amount} balance=${balance}`);
      }
      const parts = [];
      let left = amount;
      for (const w of ws) {
        if (left <= 0) break;
        const take = Math.min(left, w.balance);
        D.run('UPDATE wallets SET balance = balance - ? WHERE id = ?', take, w.id);
        parts.push({ walletId: w.id, amount: take });
        left -= take;
      }
      D.run("INSERT INTO holds(request_id, user_id, amount, parts, op, tier, status, created_at) VALUES(?,?,?,?,?,?, 'held', ?)", rid, uid, amount, JSON.stringify(parts), op, tier, t);
      ledger(uid, -amount, 'spend', { op, tier, requestId: rid });
      return { amount, balance: balance - amount };
    });
  }

  /** 结算：held → settled。返回 billing（重复结算返回同样的东西；已退回的返回 null） */
  function settle(rid) {
    return D.tx(() => {
      const h = D.get('SELECT * FROM holds WHERE request_id = ?', rid);
      if (!h) return null;
      if (h.status === 'held') D.run("UPDATE holds SET status = 'settled', settled_at = ? WHERE request_id = ?", now(), rid);
      else if (h.status !== 'settled') return null;
      return { charged: h.amount, balance: totals(h.user_id).total, requestId: rid };
    });
  }

  /** 退回：held → refunded，按冻结时的分项原路退回各钱包，记一条 refund。不是 held 的什么都不做，返回 false */
  function refund(rid, note = '出图失败，退回') {
    return D.tx(() => {
      const h = D.get('SELECT * FROM holds WHERE request_id = ?', rid);
      if (!h || h.status !== 'held') return false;
      for (const p of JSON.parse(h.parts)) D.run('UPDATE wallets SET balance = balance + ? WHERE id = ?', p.amount, p.walletId);
      D.run("UPDATE holds SET status = 'refunded', settled_at = ? WHERE request_id = ?", now(), rid);
      ledger(h.user_id, h.amount, 'refund', { op: h.op, tier: h.tier, requestId: rid, note });
      // 退回到的钱包这期间可能已经过期：紧接着清零（流水里先看到退回，再看到到期清零）
      syncPlan(h.user_id); expireUser(h.user_id);
      return true;
    });
  }

  const holdStatus = (rid) => D.get('SELECT status, amount, user_id FROM holds WHERE request_id = ?', rid) || null;

  /** 启动时：上次没结完的冻结一律退回 */
  function refundAllHeld(note) {
    const rows = D.all("SELECT request_id FROM holds WHERE status = 'held'");
    for (const r of rows) refund(r.request_id, note);
    return rows.length;
  }

  /** 发一笔有到期日的积分（注册赠送、加油包、管理员加） */
  function grant(uid, { kind, amount, days, ledgerKind, note, orderId, actor, source }) {
    return D.tx(() => {
      syncPlan(uid); expireUser(uid);
      const expires = now() + days * DAY_MS;
      const id = addWallet(uid, kind, amount, expires, source);
      ledger(uid, amount, ledgerKind, { note, orderId, actor });
      return id;
    });
  }

  const giftDays = GIFT_DAYS, packDays = PACK_DAYS;

  /** 管理员加减积分。加：新增一个 gift（90 天）或 pack（365 天）钱包；扣：只从这一种钱包里按到期早的先扣，不够就拒绝 */
  function adjust(uid, { wallet, delta, note, actor }) {
    return D.tx(() => {
      syncPlan(uid); expireUser(uid);
      if (delta > 0) {
        addWallet(uid, wallet, delta, now() + (wallet === 'pack' ? packDays : giftDays) * DAY_MS, 'admin');
        ledger(uid, delta, 'admin_adjust', { note, actor });
        return;
      }
      const t = now();
      const ws = D.all('SELECT id, balance FROM wallets WHERE user_id = ? AND kind = ? AND balance > 0 AND (expires_at IS NULL OR expires_at > ?) ORDER BY expires_at, id', uid, wallet, t);
      const have = ws.reduce((s, w) => s + w.balance, 0);
      if (have < -delta) throw new HttpError(400, 'insufficient_wallet', `这个钱包只有 ${have} 积分，不能扣成负数`, { balance: have });
      let left = -delta;
      for (const w of ws) {
        if (left <= 0) break;
        const take = Math.min(left, w.balance);
        D.run('UPDATE wallets SET balance = balance - ? WHERE id = ?', take, w.id);
        left -= take;
      }
      ledger(uid, delta, 'admin_adjust', { note, actor });
    });
  }

  /**
   * 开或换套餐。
   * - immediate=true（管理员直接开、或升级 / 从免费开通 / 同档续开）：新周期从现在开始，套餐钱包重置为新档积分，旧周期剩余作废。
   * - 降级（订单发放时新档低于当前生效的档）：记到 plan_next，当前周期结束后生效。
   * 返回 { deferred: boolean }
   */
  function setPlan(uid, planId, { days = 30, immediate = false, note, orderId, actor } = {}) {
    return D.tx(() => {
      syncPlan(uid); expireUser(uid);
      const u = D.get('SELECT plan, plan_period_end FROM users WHERE id = ?', uid);
      const p = planOf(planId);
      if (!immediate && u.plan !== 'free' && planRank(p.id) < planRank(u.plan)) {
        D.run('UPDATE users SET plan_next = ? WHERE id = ?', p.id, uid);
        ledger(uid, 0, 'plan_grant', { note: `${note ? note + '；' : ''}降级到${p.name}，当前周期结束后生效`, orderId, actor });
        return { deferred: true };
      }
      for (const w of D.all("SELECT * FROM wallets WHERE user_id = ? AND kind = 'plan' AND balance > 0", uid)) zeroWallet(w, '换档，上一周期剩余的套餐积分作废', { orderId, actor });
      if (p.id === 'free') {
        D.run("UPDATE users SET plan = 'free', plan_started_at = NULL, plan_period_end = NULL, plan_next = NULL WHERE id = ?", uid);
        ledger(uid, 0, 'plan_grant', { note: note || '改为免费档', orderId, actor });
        return { deferred: false };
      }
      const t = now();
      const end = t + days * DAY_MS;
      D.run('UPDATE users SET plan = ?, plan_started_at = ?, plan_period_end = ?, plan_next = NULL WHERE id = ?', p.id, t, end, uid);
      addWallet(uid, 'plan', p.credits, end, orderId ? `order:${orderId}` : `plan:${p.id}`);
      ledger(uid, p.credits, 'plan_grant', { note: note || `开通${p.name}（${days} 天）`, orderId, actor });
      return { deferred: false };
    });
  }

  /** 每小时一次：所有有过期钱包或套餐到期的用户都结一遍 */
  function sweepAll() {
    const t = now();
    const ids = D.all(`SELECT DISTINCT user_id AS id FROM wallets WHERE balance > 0 AND expires_at IS NOT NULL AND expires_at <= ?
      UNION SELECT id FROM users WHERE plan != 'free' AND plan_period_end IS NOT NULL AND plan_period_end <= ?`, t, t);
    for (const r of ids) refresh(r.id);
    return ids.length;
  }

  return { refresh, totals, summary, priceOf, hold, settle, refund, holdStatus, refundAllHeld, grant, adjust, setPlan, sweepAll, ledger };
}
