// 订单：用户下单生成 pending；本期没有在线支付，由管理员标「已收款」后发放。
// 「已收款」在一个事务里改状态并发放（UPDATE ... WHERE status='pending' 只会成功一次），重复标记不会重复发放。
import { randomInt } from 'node:crypto';
import { CURRENCIES, PACK_DAYS, itemOf } from './plans.mjs';

const pad = (n, w = 2) => String(n).padStart(w, '0');
/** 订单号：XH + yyyymmdd（服务器本地日期）+ 6 位随机数 */
export function orderNo(t = Date.now()) {
  const d = new Date(t);
  return `XH${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(randomInt(0, 1000000), 6)}`;
}

/** 一个用户同时最多几张待支付订单（防刷） */
const PENDING_MAX = 20;

export function makeOrders({ D, HttpError, credits, now = () => Date.now() }) {
  const view = (o) => ({
    no: o.no, item: o.item, itemName: itemOf(o.item)?.name || o.item, currency: o.currency, amount: o.amount,
    status: o.status, createdAt: o.created_at, paidAt: o.paid_at ?? null,
  });
  const adminView = (o) => ({ ...view(o), id: o.id, userId: o.user_id, username: o.username ?? null, paidBy: o.paid_by ?? null, payNote: o.pay_note ?? null });

  function create(user, { item, currency }) {
    const it = itemOf(item);
    if (!it) throw new HttpError(400, 'bad_item', 'item 只能是 plan:lite / plan:pro / plan:studio / pack:s / pack:m / pack:l');
    if (currency !== undefined && currency !== null && !CURRENCIES.includes(currency)) throw new HttpError(400, 'bad_currency', '币种只能是 CNY 或 JPY');
    const cur = currency || user.currency;
    return D.tx(() => {
      const pending = D.get("SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND status = 'pending'", user.id).n;
      if (pending >= PENDING_MAX) throw new HttpError(429, 'too_many_orders', `待支付的订单已经有 ${pending} 张，先取消一些再下单`);
      let no;
      for (let i = 0; i < 10; i++) { no = orderNo(now()); if (!D.get('SELECT 1 AS x FROM orders WHERE no = ?', no)) break; }
      D.run("INSERT INTO orders(no, user_id, item, currency, amount, status, created_at) VALUES(?,?,?,?,?, 'pending', ?)", no, user.id, it.item, cur, it.price[cur], now());
      return view(D.get('SELECT * FROM orders WHERE no = ?', no));
    });
  }

  const listMine = (uid) => D.all('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 200', uid).map(view);

  function cancelMine(uid, no) {
    if (typeof no !== 'string' || !no) throw new HttpError(400, 'bad_order_no', 'no 必填');
    return D.tx(() => {
      const o = D.get('SELECT * FROM orders WHERE no = ? AND user_id = ?', no, uid);
      if (!o) throw new HttpError(404, 'order_not_found', '没有这张订单');
      if (o.status !== 'pending') throw new HttpError(409, 'order_not_pending', '只有待支付的订单可以取消');
      D.run("UPDATE orders SET status = 'cancelled' WHERE id = ?", o.id);
      return view({ ...o, status: 'cancelled' });
    });
  }

  const byNo = (no) => D.get('SELECT o.*, u.username FROM orders o JOIN users u ON u.id = o.user_id WHERE o.no = ?', no);

  /** 标记已收款并发放。返回 { order, granted }；已经是 paid 的返回 granted=false（不再发放） */
  function markPaid(no, { note, actor }) {
    return D.tx(() => {
      const o = byNo(no);
      if (!o) throw new HttpError(404, 'order_not_found', '没有这张订单');
      if (o.status === 'paid') return { order: adminView(o), granted: false };
      if (o.status !== 'pending') throw new HttpError(409, 'order_not_pending', `订单状态是 ${o.status}，不能标为已收款`);
      const t = now();
      const r = D.run("UPDATE orders SET status = 'paid', paid_at = ?, paid_by = ?, pay_note = ? WHERE id = ? AND status = 'pending'", t, actor ?? null, note ?? null, o.id);
      if (Number(r.changes) !== 1) return { order: adminView(byNo(no)), granted: false };
      const it = itemOf(o.item);
      if (it.kind === 'plan') {
        credits.setPlan(o.user_id, it.id, { days: 30, immediate: false, note: `订单 ${o.no} 已收款`, orderId: o.id, actor });
      } else {
        credits.grant(o.user_id, { kind: 'pack', amount: it.credits, days: PACK_DAYS, ledgerKind: 'pack', note: `订单 ${o.no}：${it.name}`, orderId: o.id, actor, source: `order:${o.id}` });
      }
      return { order: adminView(byNo(no)), granted: true };
    });
  }

  function adminCancel(no) {
    return D.tx(() => {
      const o = byNo(no);
      if (!o) throw new HttpError(404, 'order_not_found', '没有这张订单');
      if (o.status === 'cancelled') return adminView(o);
      if (o.status !== 'pending') throw new HttpError(409, 'order_not_pending', '只有待支付的订单可以取消');
      D.run("UPDATE orders SET status = 'cancelled' WHERE id = ?", o.id);
      return adminView(byNo(no));
    });
  }

  function adminList({ status, q, cursor, limit }) {
    const where = [], args = [];
    if (status) { where.push('o.status = ?'); args.push(status); }
    if (q) { where.push('(o.no LIKE ? ESCAPE \'\\\' OR u.username_key LIKE ? ESCAPE \'\\\')'); const like = `%${q.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c)}%`; args.push(like, like); }   // LIKE 对 ASCII 不分大小写
    if (cursor) { where.push('o.id < ?'); args.push(cursor); }
    const rows = D.all(`SELECT o.*, u.username FROM orders o JOIN users u ON u.id = o.user_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY o.id DESC LIMIT ?`, ...args, limit + 1);
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map(adminView);
    return { items, next: more ? String(items[items.length - 1].id) : null };
  }

  const ofUser = (uid) => D.all('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 100', uid).map(view);

  return { create, listMine, cancelMine, markPaid, adminCancel, adminList, ofUser, view, adminView };
}
