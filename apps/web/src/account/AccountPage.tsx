// 账户中心（整页，?view=account）：概览、积分明细、套餐与加油包、订单、安全。
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { ApiError } from '../api';
import { Btn } from '../components/controls';
import { setView } from '../shell';
import { Select } from '../txt2img/ui';
import { cancelOrder, fetchLedger, fetchOrders, logoutOthers, updateProfile, type Currency, type LedgerItem, type Order } from './api';
import { PasswordForm, TermsBlock, emailProblem } from './AuthDialog';
import { PlansPanel } from './PlansPanel';
import { initialOf } from './UserMenu';
import { ACCOUNT_TABS, account, accPage, accToast, openAuth, refreshMe, setAccountTab, setMe, type AccountTab } from './store';
import { CURRENCY_NAME, KIND_NAME, ORDER_STATUS, credits, dateText, dateTimeText, daysLeft, kindName, money, opName, planName, signed, tierName } from './format';
import { PRIVACY_NOTICE, USER_AGREEMENT } from './terms';
import './account.css';

const TAB_NAME: Record<AccountTab, string> = { overview: '概览', ledger: '积分明细', plans: '套餐与加油包', orders: '订单', security: '安全' };

const monthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); };

/** 本月消耗：翻流水直到早于本月 1 号（最多翻 6 页） */
async function spentThisMonth(): Promise<number> {
  const from = monthStart();
  let cursor: string | null = null;
  let sum = 0;
  for (let page = 0; page < 6; page++) {
    const r = await fetchLedger(cursor, 50);
    for (const it of r.items) {
      if (it.at < from) return sum;
      if (it.kind === 'spend') sum += -it.delta;
      else if (it.kind === 'refund') sum -= it.delta;
    }
    if (!r.next) break;
    cursor = r.next;
  }
  return Math.max(0, sum);
}

// ───────────── 概览 ─────────────

function Overview(): ReactNode {
  const me = account.use((s) => s.me)!;
  const [spent, setSpent] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    spentThisMonth().then((n) => { if (alive) setSpent(n); }).catch(() => { if (alive) setSpent(-1); });
    return () => { alive = false; };
  }, [me.credits.total]);
  const c = me.credits;
  const wallets = [
    { id: 'plan', label: '套餐积分', value: c.plan, note: me.plan.id === 'free' ? '免费档没有月度积分' : `周期末（${dateText(me.plan.periodEnd)}）清零` },
    { id: 'pack', label: '加油包积分', value: c.pack, note: '购买起 12 个月有效' },
    { id: 'gift', label: '赠送积分', value: c.gift, note: '90 天有效' },
  ];
  return (
    <div className="acc-panel acc-overview">
      <section className="acc-card acc-hero" style={{ ['--i' as string]: 0 } as CSSProperties}>
        <span className="acc-hero-avatar" aria-hidden="true">{initialOf(me.nickname || me.username)}</span>
        <div className="acc-hero-who">
          <h2>{me.nickname || me.username}</h2>
          <p>@{me.username}{me.email ? ` · ${me.email}` : ''}{me.role === 'admin' ? ' · 管理员' : me.role === 'staff' ? ' · 员工' : ''}</p>
        </div>
        <div className="acc-hero-plan">
          <span className={`acc-plan-badge is-${me.plan.id}`}>{planName(me.plan.id)}</span>
          <small>{me.plan.periodEnd ? `${dateText(me.plan.periodEnd)} 到期（还剩 ${daysLeft(me.plan.periodEnd)} 天）` : '免费档不过期'}</small>
          {me.plan.next && <small>到期后改为「{planName(me.plan.next)}」</small>}
        </div>
      </section>

      <section className="acc-card acc-balance" style={{ ['--i' as string]: 1 } as CSSProperties}>
        <header><h3>积分</h3><Btn variant="quiet" onClick={() => setAccountTab('plans')}>补充积分</Btn></header>
        <div className="acc-balance-total"><b className="num" data-total={c.total}>{credits(c.total)}</b><span>可用积分</span></div>
        <ul className="acc-wallets is-wide">
          {wallets.map((w, i) => (
            <li key={w.id} data-wallet={w.id} style={{ ['--i' as string]: i } as CSSProperties}>
              <div className="acc-wallet-row"><span>{w.label}</span><b className="num">{credits(w.value)}</b></div>
              <span className="acc-bar"><i style={{ transform: `scaleX(${w.value / Math.max(1, c.plan + c.pack + c.gift)})` }} /></span>
              <small>{w.note}</small>
            </li>
          ))}
        </ul>
        {c.nextExpire && c.nextExpire.amount > 0 && (
          <p className="acc-expire" role="status">有 <b className="num">{credits(c.nextExpire.amount)}</b> 积分将在 {dateText(c.nextExpire.at)} 过期（还剩 {daysLeft(c.nextExpire.at)} 天），记得先用掉。</p>
        )}
      </section>

      <div className="acc-stats">
        <section className="acc-card acc-stat" style={{ ['--i' as string]: 2 } as CSSProperties}>
          <span>本月消耗</span>
          <b className="num">{spent === null ? '…' : spent < 0 ? '—' : credits(spent)}</b>
          <small>积分（出图失败退回的已扣掉）</small>
        </section>
        <section className="acc-card acc-stat" style={{ ['--i' as string]: 3 } as CSSProperties}>
          <span>同时出图</span>
          <b className="num">{me.limits.concurrency}</b>
          <small>张（{planName(me.plan.id)}）</small>
        </section>
        <section className="acc-card acc-stat" style={{ ['--i' as string]: 4 } as CSSProperties}>
          <span>批量单次</span>
          <b className="num">{me.limits.batchMax}</b>
          <small>张</small>
        </section>
      </div>
    </div>
  );
}

// ───────────── 积分明细 ─────────────

function csvCell(v: string | number | null): string {
  const s = v === null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function Ledger(): ReactNode {
  const [items, setItems] = useState<LedgerItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [kind, setKind] = useState('');
  const load = useCallback(async (cursor: string | null) => {
    setLoading(true); setErr('');
    try {
      const r = await fetchLedger(cursor, 50);
      setItems((x) => (cursor ? [...x, ...r.items] : r.items));
      setNext(r.next);
    } catch (e) {
      setErr(e instanceof Error && e.message ? e.message : '明细没拿到');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(null); }, [load]);
  const shown = useMemo(() => (kind ? items.filter((i) => i.kind === kind) : items), [items, kind]);
  const exportCsv = () => {
    const head = ['时间', '类型', '操作', '档位', '变动', '余额', '订单号', '备注'];
    const lines = [head.join(',')].concat(shown.map((i) => [dateTimeText(i.at), kindName(i.kind), opName(i.op), tierName(i.tier), i.delta, i.balanceAfter, i.orderNo, i.note].map(csvCell).join(',')));
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const d = new Date();
    a.download = `星绘积分明细-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  const kinds = [{ id: '', label: '全部类型' }, ...Object.entries(KIND_NAME).map(([id, label]) => ({ id, label }))];
  return (
    <div className="acc-panel acc-ledger">
      <div className="acc-toolbar">
        <Select value={kind} options={kinds} onChange={setKind} label="按类型筛选" />
        <span className="acc-muted">{next ? `已读 ${items.length} 条` : `共 ${items.length} 条`}{kind ? `，筛出 ${shown.length} 条` : ''}</span>
        <Btn className="acc-csv" disabled={!shown.length} onClick={exportCsv}>导出 CSV</Btn>
      </div>
      {err && <p className="acc-form-err" role="alert">{err}</p>}
      {!shown.length && !loading ? <p className="acc-empty">还没有{kind ? `「${kindName(kind)}」类的` : ''}积分变动。</p> : (
        <div className="acc-table-wrap">
          <table className="acc-table acc-ledger-table">
            <thead><tr><th scope="col">时间</th><th scope="col">类型</th><th scope="col">操作</th><th scope="col">档位</th><th scope="col" className="is-num">变动</th><th scope="col" className="is-num">余额</th></tr></thead>
            <tbody>
              {shown.map((i) => (
                <tr key={i.id} data-kind={i.kind}>
                  <td data-label="时间" className="num">{dateTimeText(i.at)}</td>
                  <td data-label="类型"><span className={`acc-kind is-${i.kind}`}>{kindName(i.kind)}</span>{i.note ? <small className="acc-note">{i.note}</small> : null}{i.orderNo ? <small className="acc-note num">{i.orderNo}</small> : null}</td>
                  <td data-label="操作">{opName(i.op)}</td>
                  <td data-label="档位">{tierName(i.tier)}</td>
                  <td data-label="变动" className={`num is-num ${i.delta < 0 ? 'is-out' : 'is-in'}`}>{signed(i.delta)}</td>
                  <td data-label="余额" className="num is-num">{credits(i.balanceAfter)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {next && <Btn className="acc-more" disabled={loading} onClick={() => void load(next)}>{loading ? '正在读取…' : '再读 50 条'}</Btn>}
      {loading && !items.length && <p className="acc-muted">正在读取…</p>}
    </div>
  );
}

// ───────────── 订单 ─────────────

function Orders(): ReactNode {
  const [items, setItems] = useState<Order[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const load = useCallback(() => {
    setErr('');
    fetchOrders().then(setItems).catch((e: unknown) => setErr(e instanceof Error && e.message ? e.message : '订单没拿到'));
  }, []);
  useEffect(load, [load]);
  const cancel = async (no: string) => {
    setBusy(no);
    try {
      const o = await cancelOrder(no);
      setItems((x) => (x ? x.map((i) => (i.no === no ? o : i)) : x));
      accToast(`订单 ${no} 已取消`);
    } catch (e) {
      accToast(e instanceof Error && e.message ? e.message : '没能取消');
    } finally {
      setBusy('');
    }
  };
  if (err) return <div className="acc-panel"><p className="acc-form-err" role="alert">{err}</p><Btn onClick={load}>再试一次</Btn></div>;
  if (!items) return <div className="acc-panel"><p className="acc-muted">正在读取…</p></div>;
  if (!items.length) {
    return (
      <div className="acc-panel">
        <p className="acc-empty">还没有订单。</p>
        <Btn variant="primary" onClick={() => setAccountTab('plans')}>看看套餐</Btn>
      </div>
    );
  }
  return (
    <div className="acc-panel acc-orders">
      <p className="acc-muted">在线支付即将开通。待支付的订单请把订单号发给管理员，确认收款后积分立即到账。</p>
      <div className="acc-table-wrap">
        <table className="acc-table acc-order-table">
          <thead><tr><th scope="col">订单号</th><th scope="col">内容</th><th scope="col" className="is-num">金额</th><th scope="col">状态</th><th scope="col">下单时间</th><th scope="col"><span className="acc-sr">操作</span></th></tr></thead>
          <tbody>
            {items.map((o) => (
              <tr key={o.no} data-no={o.no} data-status={o.status}>
                <td data-label="订单号" className="num">{o.no}</td>
                <td data-label="内容">{o.itemName}</td>
                <td data-label="金额" className="num is-num">{money(o.amount, o.currency)}</td>
                <td data-label="状态"><span className={`acc-status is-${o.status}`}>{ORDER_STATUS[o.status] ?? o.status}</span>{o.paidAt ? <small className="acc-note">{dateText(o.paidAt)} 收款</small> : null}</td>
                <td data-label="下单时间" className="num">{dateTimeText(o.createdAt)}</td>
                <td data-label="">{o.status === 'pending' && <Btn variant="quiet" className="acc-order-cancel" disabled={busy === o.no} onClick={() => void cancel(o.no)}>{busy === o.no ? '正在取消…' : '取消'}</Btn>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ───────────── 安全 ─────────────

function Profile(): ReactNode {
  const me = account.use((s) => s.me)!;
  const [f, setF] = useState({ nickname: me.nickname, email: me.email ?? '', currency: me.currency as Currency });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const emailErr = emailProblem(f.email);
  const nickErr = !f.nickname.trim() ? '昵称不能为空' : Array.from(f.nickname.trim()).length > 20 ? '昵称最多 20 个字' : null;
  const dirty = f.nickname.trim() !== me.nickname || f.email.trim() !== (me.email ?? '') || f.currency !== me.currency;
  const save = async () => {
    if (emailErr || nickErr || busy) return;
    setBusy(true); setErr('');
    try {
      const user = await updateProfile({ nickname: f.nickname.trim(), email: f.email.trim(), currency: f.currency });
      setMe(user);
      accToast('资料已保存');
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : '没能保存');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acc-form acc-profile">
      <div className="acc-row">
        <div className={`acc-field ${nickErr ? 'is-bad' : ''}`}>
          <label htmlFor="acc-pf-nick">昵称</label>
          <input id="acc-pf-nick" className={`t2i-input ${nickErr ? 'is-bad' : ''}`} type="text" maxLength={20} value={f.nickname} onChange={(e) => setF({ ...f, nickname: e.target.value })} />
          {nickErr && <p className="acc-field-err">{nickErr}</p>}
        </div>
        <div className={`acc-field ${emailErr ? 'is-bad' : ''}`}>
          <label htmlFor="acc-pf-email">邮箱（选填）</label>
          <input id="acc-pf-email" className={`t2i-input ${emailErr ? 'is-bad' : ''}`} type="email" maxLength={120} value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          {emailErr ? <p className="acc-field-err">{emailErr}</p> : <p className="acc-field-hint">可用来登录，不发验证邮件</p>}
        </div>
      </div>
      <div className="acc-field">
        <span className="acc-label" id="acc-pf-cur">结算币种</span>
        <div className="acc-seg" role="radiogroup" aria-labelledby="acc-pf-cur">
          {(['CNY', 'JPY'] as const).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={f.currency === c} className={f.currency === c ? 'is-on' : ''} onClick={() => setF({ ...f, currency: c })}>{CURRENCY_NAME[c]}</button>
          ))}
        </div>
        <p className="acc-field-hint">只影响价格显示和订单币种</p>
      </div>
      {err && <p className="acc-form-err" role="alert">{err}</p>}
      <Btn variant="primary" className="acc-submit" disabled={!dirty || busy || !!emailErr || !!nickErr} onClick={() => void save()}>{busy ? '正在保存…' : '保存资料'}</Btn>
    </div>
  );
}

function Security(): ReactNode {
  const [busy, setBusy] = useState(false);
  const others = async () => {
    setBusy(true);
    try {
      await logoutOthers();
      accToast('其他设备上的登录都已退出');
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.code === 'not_found')) accToast('服务端还不支持单独退出其他设备。改一次密码，其他设备会全部退出。', 6500);
      else accToast(e instanceof Error && e.message ? e.message : '没有成功');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acc-panel acc-security">
      <section className="acc-card">
        <header><h3>资料</h3></header>
        <Profile />
      </section>
      <section className="acc-card">
        <header><h3>改密码</h3></header>
        <p className="acc-muted">改好以后，其他设备上的登录会全部退出，这台保留。</p>
        <PasswordForm onDone={() => undefined} />
      </section>
      <section className="acc-card">
        <header><h3>登录设备</h3></header>
        <p className="acc-muted">在别人的电脑上登录过、或者怀疑密码泄露时，可以让其他设备全部退出。</p>
        <Btn className="acc-logout-others" disabled={busy} onClick={() => void others()}>{busy ? '正在处理…' : '退出其他设备'}</Btn>
      </section>
      <section className="acc-card acc-legal">
        <header><h3>协议与隐私</h3></header>
        <TermsBlock doc={USER_AGREEMENT} />
        <TermsBlock doc={PRIVACY_NOTICE} />
      </section>
    </div>
  );
}

// ───────────── 页面 ─────────────

export function AccountPage(): ReactNode {
  const ready = account.use((s) => s.ready);
  const me = account.use((s) => s.me);
  const tab = accPage.use((s) => s.tab);
  useEffect(() => { void refreshMe(); }, [tab]);
  useEffect(() => {
    // 账户中心的标签页写进地址栏，刷新还在这一页
    setAccountTab(accPage.get().tab);
  }, []);
  if (!ready) return <div className="acc-page"><p className="acc-muted">正在读取账号…</p></div>;
  if (!me) {
    return (
      <div className="acc-page acc-page-guest">
        <div className="acc-guest">
          <h1>账户中心</h1>
          <p>登录后可以看积分、套餐和订单。</p>
          <div className="acc-guest-act">
            <Btn variant="primary" onClick={() => openAuth('login')}>登录</Btn>
            <Btn onClick={() => openAuth('register')}>注册</Btn>
            <Btn variant="quiet" onClick={() => setView('retouch')}>回修图台</Btn>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="acc-page">
      <header className="acc-page-head">
        <div>
          <h1>账户中心</h1>
          <p className="acc-muted">{me.nickname || me.username} · {planName(me.plan.id)} · 可用 {credits(me.credits.total)} 积分</p>
        </div>
        <Btn variant="quiet" className="acc-back" onClick={() => setView('retouch')}>回到工作台</Btn>
      </header>
      <nav className="acc-page-tabs" role="tablist" aria-label="账户中心" style={{ ['--i' as string]: ACCOUNT_TABS.indexOf(tab), ['--n' as string]: ACCOUNT_TABS.length } as CSSProperties}>
        {ACCOUNT_TABS.map((t) => (
          <button key={t} type="button" role="tab" data-tab={t} aria-selected={tab === t} className={tab === t ? 'is-on' : ''} onClick={() => setAccountTab(t)}>{TAB_NAME[t]}</button>
        ))}
      </nav>
      <div className="acc-page-body" key={tab} role="tabpanel" aria-label={TAB_NAME[tab]}>
        {tab === 'overview' && <Overview />}
        {tab === 'ledger' && <Ledger />}
        {tab === 'plans' && <PlansPanel />}
        {tab === 'orders' && <Orders />}
        {tab === 'security' && <Security />}
      </div>
    </div>
  );
}
