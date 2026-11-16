// 账号界面用的显示文字：金额、日期、档位名、流水类型。
import type { Currency, PlanId } from './api';

const moneyFmt = new Map<Currency, Intl.NumberFormat>();
/** 金额：CNY 的 amount 是分，JPY 的 amount 是元。显示如「¥49」「¥129」「￥980」 */
export function money(amount: number, currency: Currency): string {
  let f = moneyFmt.get(currency);
  if (!f) {
    f = new Intl.NumberFormat('zh-CN', { style: 'currency', currency, minimumFractionDigits: 0, maximumFractionDigits: currency === 'CNY' ? 2 : 0 });
    moneyFmt.set(currency, f);
  }
  return f.format(currency === 'CNY' ? amount / 100 : amount);
}
export const CURRENCY_NAME: Record<Currency, string> = { CNY: '人民币', JPY: '日元' };
/** 注册时的默认币种：浏览器语言 ja 开头选日元，其余人民币 */
export function defaultCurrency(): Currency {
  try { return /^ja\b/i.test(navigator.language || '') ? 'JPY' : 'CNY'; } catch { return 'CNY'; }
}

export const credits = (n: number): string => Math.round(n).toLocaleString('zh-CN');
export const signed = (n: number): string => `${n > 0 ? '+' : n < 0 ? '−' : ''}${credits(Math.abs(n))}`;

const two = (n: number) => String(n).padStart(2, '0');
export function dateText(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
export function dateTimeText(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${dateText(ts)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
/** 距今还有几天（向上取整，最少 0） */
export const daysLeft = (ts: number): number => Math.max(0, Math.ceil((ts - Date.now()) / 86400000));

export const PLAN_NAME: Record<PlanId, string> = { free: '免费', lite: '轻享 Lite', pro: '专业 Pro', studio: '影楼 Studio' };
export const planName = (id: string | null | undefined): string => (id && id in PLAN_NAME ? PLAN_NAME[id as PlanId] : id || '—');

export const KIND_NAME: Record<string, string> = {
  gift: '赠送', plan_grant: '套餐发放', plan_reset: '套餐月度重置', pack: '加油包', spend: '消耗', refund: '退回', expire: '过期清零', admin_adjust: '管理员调整',
};
export const kindName = (k: string): string => KIND_NAME[k] ?? k;

export const OP_NAME: Record<string, string> = {
  txt2img: '文生图', txt2img_ref: '文生图带参考图', mretouch_standard: '模型修图·普修', mretouch_refined: '模型修图·精修', mretouch_transform: '模型修图·一键改造', region: '局部重做',
};
export const opName = (op: string | null | undefined): string => (op ? OP_NAME[op] ?? op : '—');
export const tierName = (t: string | null | undefined): string => (!t || t === '-' ? '—' : t.toUpperCase());

export const ORDER_STATUS: Record<string, string> = { pending: '待支付', paid: '已收款', cancelled: '已取消', refunded: '已退款' };
