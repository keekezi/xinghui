// 管理后台的接口封装（方案 5.4）。同源 fetch，带 Cookie；错误统一变成 ApiError，界面用 explainError 出人话。
// 服务端的字段名以方案为准；个别字段可能有两种写法（如 balance / credits.total），这里先整理成一种再交给界面。
import { ApiError, explainError } from '../api';
import type { Currency, LedgerItem, OrderStatus, PlanId } from '../account/api';

export type { LedgerItem, OrderStatus, PlanId, Currency };
export type Role = 'user' | 'staff' | 'admin';
export type Wallet = 'gift' | 'pack';

export interface Credits { total: number; plan: number; pack: number; gift: number; nextExpire: { amount: number; at: number } | null }
export interface AdminUser {
  id: number; username: string; nickname: string; email: string | null;
  role: Role; disabled: boolean; mustChangePassword: boolean; currency: Currency;
  plan: { id: PlanId; periodEnd: number | null; next: string | null };
  credits: Credits;
  createdAt: number; lastLoginAt: number | null; note: string | null;
}
export interface AdminOrder {
  no: string; item: string; itemName: string; currency: Currency; amount: number; status: OrderStatus;
  createdAt: number; paidAt: number | null; payNote: string | null;
  user: { id: number; username: string; nickname: string } | null;
}
export interface UserDetail { user: AdminUser; ledger: LedgerItem[]; orders: AdminOrder[] }
export interface Page<T> { items: T[]; next: string | null }

export interface DayStat { date: string; registrations: number; images: Record<string, number>; imagesTotal: number; credits: number }
export interface Stats {
  days: DayStat[];
  plans: Record<string, number>;
  pendingOrders: number;
  totalUsers: number | null;
}
export interface PriceCell { op: string; opName: string; tier: string; credits: number }
export interface SiteSettings { registrationOpen: boolean; envLocked: boolean }

// ———— 请求 ————

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (method === 'POST') headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(path, { method, headers, credentials: 'same-origin', body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined });
  } catch (e) {
    throw new ApiError(0, 'offline', e instanceof Error ? e.message : '网络错误');
  }
  let json: unknown = null;
  try { json = await res.json(); } catch { /* 不是 JSON */ }
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string; detail?: string } } | null)?.error;
    throw new ApiError(res.status, err?.code || `http_${res.status}`, err?.message || `服务端返回 ${res.status}`, err?.detail);
  }
  if (json === null) throw new ApiError(res.status, 'bad_response', '服务端返回的不是 JSON');
  return json as T;
}

/** 管理接口的错误说明：先补几个后台常见的码，其余交给全站的 explainError */
export function adminError(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case 'login_required': return '登录过期了，请重新登录。';
      case 'forbidden': case 'admin_required': case 'admin_token_required': return '这个操作需要管理员账号。';
      case 'password_change_required': return '请先改掉初始密码，再用后台。';
      case 'insufficient_credits': case 'insufficient_wallet': return '扣减超过了这个钱包的余额。';
      case 'cannot_modify_self': case 'self': return '不能对自己的账号做这个操作。';
      case 'not_found': case 'user_not_found': return '找不到这个用户，可能已被删除。';
      case 'order_not_found': return '找不到这张订单。';
      case 'order_not_pending': case 'bad_status': return '这张订单已经不是待支付状态，刷新看看。';
      case 'bad_request': case 'invalid': return e.message || '填写的内容不对。';
    }
    if (e.status === 404 && e.code === 'http_404') return '服务端还没有这个管理接口，请先更新服务端。';
  }
  return explainError(e);
}

const qs = (o: Record<string, string | number | null | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

// ———— 字段整理 ————

type Raw = Record<string, unknown>;
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v) ? +v : d);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : num(v, 0));
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : d);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const obj = (v: unknown): Raw => (v && typeof v === 'object' ? (v as Raw) : {});

function normCredits(r: Raw): Credits {
  const c = r.credits;
  if (c && typeof c === 'object') {
    const o = c as Raw;
    const plan = num(o.plan), pack = num(o.pack), gift = num(o.gift);
    const ne = o.nextExpire as Raw | null | undefined;
    return { total: num(o.total, plan + pack + gift), plan, pack, gift, nextExpire: ne ? { amount: num(ne.amount), at: num(ne.at) } : null };
  }
  const total = num(r.balance ?? c);
  return { total, plan: num(r.planCredits), pack: num(r.packCredits), gift: num(r.giftCredits, total - num(r.planCredits) - num(r.packCredits)), nextExpire: null };
}

export function normUser(raw: unknown): AdminUser {
  const r = obj(raw);
  const p = r.plan;
  const plan = p && typeof p === 'object'
    ? { id: str((p as Raw).id, 'free') as PlanId, periodEnd: numOrNull((p as Raw).periodEnd), next: strOrNull((p as Raw).next) }
    : { id: str(p, 'free') as PlanId, periodEnd: numOrNull(r.planPeriodEnd ?? r.periodEnd ?? r.plan_period_end), next: strOrNull(r.planNext ?? r.plan_next) };
  return {
    id: num(r.id), username: str(r.username), nickname: str(r.nickname, str(r.username)), email: strOrNull(r.email),
    role: r.role === 'admin' ? 'admin' : r.role === 'staff' ? 'staff' : 'user', disabled: !!r.disabled, mustChangePassword: !!(r.mustChangePassword ?? r.must_change_password),
    currency: r.currency === 'JPY' ? 'JPY' : 'CNY', plan, credits: normCredits(r),
    createdAt: num(r.createdAt ?? r.created_at), lastLoginAt: numOrNull(r.lastLoginAt ?? r.last_login_at), note: strOrNull(r.note),
  };
}

export function normOrder(raw: unknown): AdminOrder {
  const r = obj(raw);
  const u = r.user && typeof r.user === 'object' ? (r.user as Raw) : null;
  const uid = u ? num(u.id) : numOrNull(r.userId ?? r.user_id);
  const uname = u ? str(u.username) : str(r.username);
  return {
    no: str(r.no), item: str(r.item), itemName: str(r.itemName, str(r.item)), currency: r.currency === 'JPY' ? 'JPY' : 'CNY',
    amount: num(r.amount), status: (str(r.status, 'pending') as OrderStatus), createdAt: num(r.createdAt ?? r.created_at),
    paidAt: numOrNull(r.paidAt ?? r.paid_at), payNote: strOrNull(r.payNote ?? r.pay_note ?? r.note),
    user: uid !== null || uname ? { id: uid ?? 0, username: uname, nickname: u ? str(u.nickname, uname) : str(r.nickname, uname) } : null,
  };
}

function normLedger(raw: unknown): LedgerItem {
  const r = obj(raw);
  return {
    id: num(r.id), at: num(r.at), delta: num(r.delta), balanceAfter: num(r.balanceAfter ?? r.balance_after), kind: str(r.kind),
    op: strOrNull(r.op), tier: strOrNull(r.tier), note: strOrNull(r.note), orderNo: strOrNull(r.orderNo ?? r.order_no),
  };
}

function normStats(raw: unknown): Stats {
  const r = obj(raw);
  const list = Array.isArray(r.days) ? r.days : Array.isArray(r.daily) ? r.daily : [];
  const days: DayStat[] = list.map((d) => {
    const o = obj(d);
    const img = o.images;
    let images: Record<string, number> = {};
    // 服务端：images 是当天总数、byOp 是按操作分的张数
    if (o.byOp && typeof o.byOp === 'object') images = Object.fromEntries(Object.entries(o.byOp as Raw).map(([k, v]) => [k, num(v)]));
    else if (img && typeof img === 'object') images = Object.fromEntries(Object.entries(img as Raw).map(([k, v]) => [k, num(v)]));
    const imagesTotal = typeof img === 'number' ? img : num(o.imagesTotal, Object.values(images).reduce((a, b) => a + b, 0));
    return { date: str(o.date ?? o.day), registrations: num(o.registrations ?? o.signups ?? o.users), images, imagesTotal, credits: num(o.credits ?? o.spent ?? o.creditsSpent) };
  });
  days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const plansRaw = obj(r.plans ?? r.planCounts);
  const plans = Object.fromEntries(Object.entries(plansRaw).map(([k, v]) => [k, num(v)]));
  return { days, plans, pendingOrders: num(r.pendingOrders ?? r.pending), totalUsers: numOrNull(r.totalUsers ?? obj(r.totals).users ?? (typeof r.users === 'number' ? r.users : null)) };
}

// ———— 接口 ————

export interface UserQuery { q?: string; plan?: string; role?: string; disabled?: string; cursor?: string | null; limit?: number }

export async function listUsers(q: UserQuery): Promise<Page<AdminUser>> {
  const r = await call<Raw>('GET', `/api/admin/users${qs({ ...q, limit: q.limit ?? 30 })}`);
  const items = Array.isArray(r.items) ? r.items : Array.isArray(r.users) ? r.users : [];
  return { items: items.map(normUser), next: strOrNull(r.next) ?? (typeof r.next === 'number' ? String(r.next) : null) };
}

export async function getUser(id: number): Promise<UserDetail> {
  const r = await call<Raw>('GET', `/api/admin/users/${id}`);
  const u = r.user ?? r;
  const uo = obj(u);
  const ledger = Array.isArray(r.ledger) ? r.ledger : Array.isArray(uo.ledger) ? uo.ledger : [];
  const orders = Array.isArray(r.orders) ? r.orders : Array.isArray(uo.orders) ? uo.orders : [];
  return { user: normUser(u), ledger: ledger.map(normLedger), orders: orders.map(normOrder) };
}

export const adjustCredits = (id: number, delta: number, wallet: Wallet, note: string) =>
  call<Raw>('POST', `/api/admin/users/${id}/credits`, { delta, wallet, note });
export const setUserPlan = (id: number, plan: PlanId, periodDays: number, note: string) =>
  call<Raw>('POST', `/api/admin/users/${id}/plan`, { plan, periodDays, note });
export const updateUser = (id: number, patch: { disabled?: boolean; role?: Role; nickname?: string; note?: string }) =>
  call<Raw>('POST', `/api/admin/users/${id}/update`, patch);
export const resetPassword = (id: number, newPassword: string) =>
  call<Raw>('POST', `/api/admin/users/${id}/password`, { newPassword });

export async function listOrders(q: { status?: string; q?: string; cursor?: string | null }): Promise<Page<AdminOrder>> {
  const r = await call<Raw>('GET', `/api/admin/orders${qs(q)}`);
  const items = Array.isArray(r.items) ? r.items : Array.isArray(r.orders) ? r.orders : [];
  return { items: items.map(normOrder), next: strOrNull(r.next) ?? (typeof r.next === 'number' ? String(r.next) : null) };
}
export const markPaid = (no: string, note: string) => call<Raw>('POST', `/api/admin/orders/${encodeURIComponent(no)}/paid`, { note });
export const cancelOrderAdmin = (no: string) => call<Raw>('POST', `/api/admin/orders/${encodeURIComponent(no)}/cancel`, {});

export const getStats = (days = 30) => call<Raw>('GET', `/api/admin/stats${qs({ days })}`).then(normStats);

function normPricing(r: unknown): PriceCell[] {
  const o = obj(r);
  const list = Array.isArray(r) ? r : Array.isArray(o.pricing) ? o.pricing : Array.isArray(o.items) ? o.items : [];
  return list.map((x) => {
    const c = obj(x);
    return { op: str(c.op), opName: str(c.opName, str(c.op)), tier: str(c.tier, '-'), credits: num(c.credits) };
  });
}
export const getPricing = () => call<unknown>('GET', '/api/admin/pricing').then(normPricing);
export const savePricing = (rows: { op: string; tier: string; credits: number }[]) =>
  call<unknown>('POST', '/api/admin/pricing', { pricing: rows }).then(normPricing);

function normSettings(r: unknown): SiteSettings {
  const o = obj(r);
  const s = obj(o.settings ?? o);
  // 服务端：registrationOpen 是后台开关，registrationEnv 是环境变量 XH_REGISTRATION（closed 时网页上开了也没用）
  const v = s.registrationOpen ?? s.registration_open ?? s.registration;
  return { registrationOpen: v === true || v === 'open' || v === '1' || v === 1, envLocked: !!(s.envLocked ?? s.registrationLocked) || s.registrationEnv === 'closed' };
}
export const getSiteSettings = () => call<unknown>('GET', '/api/admin/settings').then(normSettings);
export const saveSiteSettings = (p: { registrationOpen: boolean }) => call<unknown>('POST', '/api/admin/settings', p).then(normSettings);

// ———— 显示用的名字与格式 ————

export const PLAN_NAME: Record<string, string> = { free: '免费', lite: '轻享', pro: '专业', studio: '影楼' };
export const PLAN_IDS: readonly PlanId[] = ['free', 'lite', 'pro', 'studio'];
export const ROLE_NAME: Record<Role, string> = { user: '用户', staff: '员工', admin: '管理员' };
export const WALLET_NAME: Record<string, string> = { plan: '套餐', pack: '加油包', gift: '赠送' };
export const OP_NAME: Record<string, string> = {
  txt2img: '文生图', txt2img_ref: '文生图带参考图', mretouch_standard: '模型修图·普修', mretouch_refined: '模型修图·精修',
  mretouch_transform: '模型修图·一键改造', region: '局部重做',
};
export const KIND_NAME: Record<string, string> = {
  gift: '赠送', plan_grant: '开通套餐', plan_reset: '套餐重置', pack: '加油包', spend: '消耗', refund: '退回', expire: '过期清零', admin_adjust: '管理员调整',
};
export const STATUS_NAME: Record<OrderStatus, string> = { pending: '待支付', paid: '已收款', cancelled: '已取消', refunded: '已退款' };
export const TIER_NAME: Record<string, string> = { '1k': '1K', '2k': '2K', '4k': '4K', '-': '—' };

const fmtCache = new Map<string, Intl.NumberFormat>();
export function money(amount: number, currency: Currency): string {
  let f = fmtCache.get(currency);
  if (!f) { f = new Intl.NumberFormat('zh-CN', { style: 'currency', currency }); fmtCache.set(currency, f); }
  return f.format(currency === 'CNY' ? amount / 100 : amount);
}
export const int = (n: number) => n.toLocaleString('zh-CN');
const two = (n: number) => String(n).padStart(2, '0');
export function dateText(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
export function timeText(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${dateText(ts)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
/** 还剩几天（到期时间在过去返回负数） */
export const daysLeft = (ts: number) => Math.ceil((ts - Date.now()) / 86400000);

/** 随机强密码：16 位，必含大小写字母和数字，去掉容易看错的 0 O 1 l I */
export function strongPassword(len = 16): string {
  const lower = 'abcdefghijkmnpqrstuvwxyz', upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ', digit = '23456789', sym = '-_@#';
  const all = lower + upper + digit + sym;
  const rnd = new Uint32Array(len + 4);
  crypto.getRandomValues(rnd);
  const pick = (set: string, i: number) => set[rnd[i]! % set.length]!;
  const out = [pick(lower, 0), pick(upper, 1), pick(digit, 2), pick(digit, 3)];
  for (let i = 4; i < len; i++) out.push(pick(all, i));
  // 打乱顺序（Fisher–Yates）
  for (let i = out.length - 1; i > 0; i--) {
    const j = rnd[len + (i % 4)]! % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out.join('');
}
