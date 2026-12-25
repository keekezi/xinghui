// 账号与积分接口的浏览器端封装。接口定义见 docs/计划/账号与积分方案.md 第 5 节。
// 这些接口自己处理 401（登录窗口里调用），所以都带 noAuthRetry，不触发「弹登录再重试」。
import { call } from '../api';

export type Currency = 'CNY' | 'JPY';
export type PlanId = 'free' | 'lite' | 'pro' | 'studio';

export interface Me {
  id: number;
  username: string;
  nickname: string;
  email: string | null;
  role: 'user' | 'staff' | 'admin';
  currency: Currency;
  mustChangePassword: boolean;
  plan: { id: PlanId; periodEnd: number | null; next: string | null };
  credits: { total: number; plan: number; pack: number; gift: number; nextExpire: { amount: number; at: number } | null };
  limits: { concurrency: number; batchMax: number };
}
export interface LedgerItem { id: number; at: number; delta: number; balanceAfter: number; kind: string; op: string | null; tier: string | null; note: string | null; orderNo: string | null }
export type OrderStatus = 'pending' | 'paid' | 'cancelled' | 'refunded';
export interface Order { no: string; item: string; itemName: string; currency: Currency; amount: number; status: OrderStatus; createdAt: number; paidAt: number | null }
export interface Plan { id: PlanId; name: string; credits: number; price: { CNY: number; JPY: number }; perks: string[]; limits: { concurrency: number; batchMax: number } }
export interface Pack { id: 's' | 'm' | 'l'; name: string; credits: number; price: { CNY: number; JPY: number }; validDays: number }
export interface PriceRow { op: string; opName: string; tier: '1k' | '2k' | '4k' | '-'; credits: number }
export interface PaymentInfo { enabled: boolean; message: string }
export interface PlansInfo { plans: Plan[]; packs: Pack[]; pricing: PriceRow[]; payment: PaymentInfo }

const T = 15000;
const q = { noAuthRetry: true, timeoutMs: T } as const;

export const fetchMe = () => call<{ user: Me | null }>('GET', '/api/me', undefined, q).then((r) => r.user ?? null);
export const register = (b: { username: string; password: string; nickname?: string; email?: string; currency?: Currency }) =>
  call<{ user: Me }>('POST', '/api/auth/register', b, q).then((r) => r.user);
export const login = (username: string, password: string) =>
  call<{ user: Me }>('POST', '/api/auth/login', { username, password }, q).then((r) => r.user);
export const logout = () => call<{ ok: true }>('POST', '/api/auth/logout', {}, q);
export const changePassword = (oldPassword: string, newPassword: string) =>
  call<{ ok: true }>('POST', '/api/me/password', { oldPassword, newPassword }, q);
export const updateProfile = (b: { nickname?: string; email?: string; currency?: Currency }) =>
  call<{ user: Me }>('POST', '/api/me/profile', b, q).then((r) => r.user);
export const fetchLedger = (cursor?: string | null, limit = 50) => {
  const p = new URLSearchParams();
  if (cursor) p.set('cursor', cursor);
  p.set('limit', String(limit));
  return call<{ items: LedgerItem[]; next: string | null }>('GET', `/api/me/ledger?${p}`, undefined, q);
};
export const fetchOrders = () => call<{ items: Order[] }>('GET', '/api/me/orders', undefined, q).then((r) => r.items);
export const fetchPlans = () => call<PlansInfo>('GET', '/api/plans', undefined, q);
export const createOrder = (item: string, currency?: Currency) =>
  call<{ order: Order; payment: PaymentInfo }>('POST', '/api/orders', { item, currency }, q);
export const cancelOrder = (no: string) => call<{ order: Order }>('POST', '/api/orders/cancel', { no }, q).then((r) => r.order);
/** 退出其他设备（当前这台保留）。服务端没有这个接口时抛 404 */
export const logoutOthers = () => call<{ ok: true; count?: number }>('POST', '/api/me/logout-others', {}, q);
