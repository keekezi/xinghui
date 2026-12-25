// 当前用户、余额、套餐价目，以及账号相关浮层的开关。
// 管理后台（admin/）也从这里读用户信息；方案第 7 节规定的导出（account、AccountState、refreshMe、openAuth、Me）签名不要改。
//
// 账号系统开没开看 /api/health 的 accounts 字段：缺失或 enabled=false 时一切照旧（不登录、不显示积分、生图不拦）。
// 开着时，这里往 api.ts 的 accountHooks 里登记三件事：
//   - 被 401 拦下：弹登录，登录成功后 api.ts 把同一个请求再发一次（生成、修图、批量都能自动接着做）；
//   - 被 403 password_change_required 拦下：弹改密码，改完同样接着做；
//   - 成功响应里带 billing：立刻用 billing.balance 刷新顶栏余额。
import { createStore } from '../store';
import { accountHooks, ApiError, creditShortage, getHealth, type Billing } from '../api';
import { fetchMe, fetchPlans, logout as apiLogout, type Me, type PlansInfo, type PriceRow } from './api';

export type { Me } from './api';

export interface AccountState {
  /** 已经问过服务端（health + me） */
  ready: boolean;
  /** 服务端开了账号系统 */
  enabled: boolean;
  /** 开放注册 */
  registration: boolean;
  me: Me | null;
}

export const account = createStore<AccountState>({ ready: false, enabled: false, registration: false, me: null });

// ───────────── 当前用户 ─────────────

/** 换了人（登录、退出、换账号）时要做的事：资产库换库等。参数是新用户 id，没登录为 null */
const userChanged = new Set<(id: number | null) => void>();
export function onUserChange(fn: (id: number | null) => void): () => void {
  userChanged.add(fn);
  return () => { userChanged.delete(fn); };
}

/** 换成这个用户（null 表示退出）。id 变了才通知 */
export function setMe(me: Me | null): void {
  const before = account.get().me?.id ?? null;
  account.set({ me });
  const after = me?.id ?? null;
  if (before !== after) userChanged.forEach((fn) => { try { fn(after); } catch (e) { console.warn('[星绘] 账号切换回调出错', e); } });
}

/** 重新拉一次当前用户（账号系统关着时直接返回 null） */
export async function refreshMe(): Promise<Me | null> {
  if (!account.get().enabled) return null;
  try {
    const me = await fetchMe();
    setMe(me);
    return me;
  } catch {
    return account.get().me;
  }
}

/** 只改余额（生图成功响应里的 billing.balance）。三个钱包的分项等下次 /api/me 再对齐 */
export function applyBalance(balance: number): void {
  const me = account.get().me;
  if (!me || !Number.isFinite(balance)) return;
  if (me.credits.total === balance) return;
  account.set({ me: { ...me, credits: { ...me.credits, total: balance } } });
  scheduleSync();
}

let syncTimer = 0;
/** 余额变了以后过一会儿拉一次 /api/me，把钱包分项对齐（连续出图时合并成一次） */
function scheduleSync() {
  window.clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => { void refreshMe(); }, 2500);
}

let booting: Promise<void> | null = null;
/** 启动：问 health 看账号系统开没开，开了再问 /api/me。重复调用返回同一个 Promise */
export function bootAccount(): Promise<void> {
  booting ??= (async () => {
    const h = await getHealth();
    const acc = h?.accounts;
    if (!acc || !acc.enabled) {
      account.set({ ready: true, enabled: false, registration: false, me: null });
      return;
    }
    accountHooks.enabled = true;
    account.set({ enabled: true, registration: !!acc.registration });
    await refreshMe();
    account.set({ ready: true });
    void loadPlans();
  })().catch(() => { account.set({ ready: true }); });
  return booting;
}

/** 账号系统开着且已登录 */
export const signedIn = (): boolean => account.get().enabled && !!account.get().me;

/** 套餐给的同时出图上限；账号系统关着、没登录、管理员和员工不设限（返回 Infinity） */
export function concurrencyCap(): number {
  const st = account.get();
  const me = st.me;
  if (!st.enabled || !me) return Infinity;
  if (me.role === 'admin' || me.role === 'staff') return Infinity;
  return Math.max(1, me.limits.concurrency);
}
/** 套餐给的批量单次上限；账号系统关着或没登录时不设限 */
export function batchCap(): number {
  const me = account.get().me;
  return account.get().enabled && me ? Math.max(1, me.limits.batchMax) : Infinity;
}

export async function signOut(): Promise<void> {
  try { await apiLogout(); } catch { /* 服务端没回也照样在本机退出 */ }
  setMe(null);
  closeAllAccountUi();
  accToast('已退出登录');
}

// ───────────── 套餐与单价 ─────────────

export const plansStore = createStore<{ info: PlansInfo | null; loading: boolean; error: string }>({ info: null, loading: false, error: '' });

let plansLoading: Promise<PlansInfo | null> | null = null;
export function loadPlans(fresh = false): Promise<PlansInfo | null> {
  if (plansLoading && !fresh) return plansLoading;
  plansStore.set({ loading: true, error: '' });
  plansLoading = fetchPlans()
    .then((info) => { plansStore.set({ info, loading: false }); return info; })
    .catch((e: unknown) => {
      plansStore.set({ loading: false, error: e instanceof ApiError ? e.message : '没拿到价目表' });
      plansLoading = null;
      return null;
    });
  return plansLoading;
}

/** 方案第 1 节的默认单价：价目表还没拿到时先按它显示 */
export const DEFAULT_PRICING: readonly PriceRow[] = [
  { op: 'txt2img', opName: '文生图', tier: '1k', credits: 10 }, { op: 'txt2img', opName: '文生图', tier: '2k', credits: 12 }, { op: 'txt2img', opName: '文生图', tier: '4k', credits: 15 },
  { op: 'txt2img_ref', opName: '文生图带参考图', tier: '1k', credits: 12 }, { op: 'txt2img_ref', opName: '文生图带参考图', tier: '2k', credits: 14 }, { op: 'txt2img_ref', opName: '文生图带参考图', tier: '4k', credits: 17 },
  { op: 'mretouch_standard', opName: '模型修图·普修', tier: '1k', credits: 10 }, { op: 'mretouch_standard', opName: '模型修图·普修', tier: '2k', credits: 12 }, { op: 'mretouch_standard', opName: '模型修图·普修', tier: '4k', credits: 15 },
  { op: 'mretouch_refined', opName: '模型修图·精修', tier: '1k', credits: 15 }, { op: 'mretouch_refined', opName: '模型修图·精修', tier: '2k', credits: 17 }, { op: 'mretouch_refined', opName: '模型修图·精修', tier: '4k', credits: 20 },
  { op: 'mretouch_transform', opName: '模型修图·一键改造', tier: '1k', credits: 12 }, { op: 'mretouch_transform', opName: '模型修图·一键改造', tier: '2k', credits: 14 }, { op: 'mretouch_transform', opName: '模型修图·一键改造', tier: '4k', credits: 17 },
  { op: 'region', opName: '局部重做', tier: '-', credits: 6 },
];

/** 一次操作的单价（积分）。不分档的操作（局部重做）只认 '-' 那一行 */
export function unitPrice(op: string, tier: string, rows: readonly PriceRow[] | null | undefined = plansStore.get().info?.pricing): number {
  const list = rows && rows.length ? rows : DEFAULT_PRICING;
  const hit = list.find((r) => r.op === op && r.tier === tier) ?? list.find((r) => r.op === op && r.tier === '-')
    ?? DEFAULT_PRICING.find((r) => r.op === op && (r.tier === tier || r.tier === '-'));
  return hit ? hit.credits : 0;
}

// ───────────── 浮层 ─────────────

type AuthTab = 'login' | 'register';
export interface AuthRequest { tab: AuthTab; then?: () => void; reason?: string }
export interface AccUi {
  auth: AuthRequest | null;
  /** 强制改密码（管理员要求）；then 改完后执行 */
  password: { then?: () => void } | null;
  /** 积分不够卡片 */
  short: { need: number; balance: number } | null;
  /** 积分明细抽屉 */
  drawer: boolean;
  toast: { id: number; text: string } | null;
}
export const accUi = createStore<AccUi>({ auth: null, password: null, short: null, drawer: false, toast: null });

/** 兼容方案第 7 节的旧名：登录窗口开着的请求 */
export const authUi = { get: () => ({ open: accUi.get().auth }) };

/** 打开登录 / 注册窗口；then 在登录成功后执行（接着做刚才被拦下的操作） */
export function openAuth(tab: AuthTab = 'login', then?: () => void, reason?: string): void {
  accUi.set({ auth: { tab, then, reason } });
}
/** 登录窗口关掉（没登录就关了） */
export function closeAuth(): void {
  accUi.set({ auth: null });
  settleWaiters(false);
}
/** 登录或注册成功：关窗、换人、接着做 */
export function authDone(me: Me): void {
  const then = accUi.get().auth?.then;
  setMe(me);
  accUi.set({ auth: null });
  if (me.mustChangePassword) {
    // 管理员第一次登录或被重置过密码：先改密码，改完再接着做
    accUi.set({ password: { then } });
    return;
  }
  settleWaiters(true);
  then?.();
}

export function openPasswordChange(then?: () => void): void { accUi.set({ password: { then } }); }
export function closePasswordChange(): void {
  accUi.set({ password: null });
  settleWaiters(false);
}
export function passwordChanged(): void {
  const then = accUi.get().password?.then;
  const me = account.get().me;
  if (me) account.set({ me: { ...me, mustChangePassword: false } });
  accUi.set({ password: null });
  settleWaiters(true);
  then?.();
}

export function openShortage(need: number, balance: number): void { accUi.set({ short: { need, balance } }); }
export const closeShortage = () => accUi.set({ short: null });
export const openCreditsDrawer = () => accUi.set({ drawer: true });
export const closeCreditsDrawer = () => accUi.set({ drawer: false });

function closeAllAccountUi() {
  accUi.set({ auth: null, password: null, short: null, drawer: false });
  settleWaiters(false);
}

let toastSeq = 0;
let toastTimer = 0;
export function accToast(text: string, ms = 4200): void {
  const id = ++toastSeq;
  accUi.set({ toast: { id, text } });
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { if (accUi.get().toast?.id === id) accUi.set({ toast: null }); }, ms);
}

// ───────────── 账户中心页签 ─────────────

export type AccountTab = 'overview' | 'ledger' | 'plans' | 'orders' | 'security';
export const ACCOUNT_TABS: readonly AccountTab[] = ['overview', 'ledger', 'plans', 'orders', 'security'];
function readTab(): AccountTab {
  try {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t && (ACCOUNT_TABS as readonly string[]).includes(t)) return t as AccountTab;
  } catch { /* 默认概览 */ }
  return 'overview';
}
export const accPage = createStore<{ tab: AccountTab }>({ tab: readTab() });
export function setAccountTab(tab: AccountTab): void {
  accPage.set({ tab });
  try {
    const u = new URL(window.location.href);
    if (u.searchParams.get('view') === 'account') {
      u.searchParams.set('tab', tab);
      window.history.replaceState(window.history.state, '', u.href);
    }
  } catch { /* 地址栏改不了无所谓 */ }
}

// ───────────── 接到 api.ts ─────────────

/** 等着「登录 / 改密码」结果的请求（多个请求同时被拦，只弹一个窗，一起放行） */
let waiters: ((ok: boolean) => void)[] = [];
function settleWaiters(ok: boolean) {
  const list = waiters;
  waiters = [];
  list.forEach((w) => w(ok));
}

accountHooks.resolve = (e: ApiError) => {
  if (!account.get().enabled) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    waiters.push(resolve);
    const ui = accUi.get();
    if (e.mustChangePassword) {
      if (!ui.password) accUi.set({ password: {} });
    } else {
      // 会话过期或在别处退出了：本机也当作没登录
      if (account.get().me) setMe(null);
      if (!ui.auth) accUi.set({ auth: { tab: 'login', reason: '生图要先登录，登录后会接着做刚才这一步。' } });
    }
  });
};
accountHooks.insufficient = (e: ApiError) => {
  const s = creditShortage(e);
  if (!s) return;
  applyBalance(s.balance);
  openShortage(s.need, s.balance);
};
accountHooks.billing = (b: Billing) => applyBalance(b.balance);
