// 顶栏的积分胶囊（「✦ 1,240」）和点开后的积分明细抽屉。低于 50 积分时胶囊变提醒色，抽屉里建议买加油包。
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Btn } from '../components/controls';
import { setView } from '../shell';
import { IconBtn } from '../txt2img/ui';
import { fetchLedger, type LedgerItem } from './api';
import { account, accUi, closeCreditsDrawer, openCreditsDrawer, setAccountTab, type AccountTab } from './store';
import { credits, dateText, dateTimeText, daysLeft, kindName, opName, planName, signed } from './format';
import './account.css';

/** 低于这个数提醒 */
export const LOW_CREDITS = 50;

export function CreditsChip(): ReactNode {
  const total = account.use((s) => s.me?.credits.total);
  const open = accUi.use((s) => s.drawer);
  if (total === undefined) return null;
  const low = total < LOW_CREDITS;
  return (
    <button
      type="button" className={`acc-chip ${low ? 'is-low' : ''} ${open ? 'is-open' : ''}`} onClick={() => (open ? closeCreditsDrawer() : openCreditsDrawer())}
      title={low ? `积分只剩 ${credits(total)}，点开看明细和加油包` : `积分余额 ${credits(total)}，点开看明细`} aria-label={`积分余额 ${credits(total)}`} aria-expanded={open}
    >
      <i aria-hidden="true">✦</i>
      <b className="num" key={total}>{credits(total)}</b>
    </button>
  );
}

export function goAccount(tab: AccountTab): void {
  closeCreditsDrawer();
  accUi.set({ short: null });
  setAccountTab(tab);
  setView('account');
}

export function CreditsDrawer(): ReactNode {
  const open = accUi.use((s) => s.drawer);
  const me = account.use((s) => s.me);
  const [items, setItems] = useState<LedgerItem[] | null>(null);
  const [err, setErr] = useState('');
  const total = me?.credits.total;
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setErr('');
    fetchLedger(null, 8).then((r) => { if (alive) setItems(r.items.slice(0, 8)); }).catch(() => { if (alive) setErr('明细暂时没拿到'); });
    return () => { alive = false; };
  }, [open, total]);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); closeCreditsDrawer(); } };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, [open]);
  if (!open || !me) return null;
  const c = me.credits;
  const low = c.total < LOW_CREDITS;
  const parts = [
    { id: 'plan', label: '套餐积分', value: c.plan, note: me.plan.id === 'free' ? '免费档没有月度积分' : `本周期到 ${dateText(me.plan.periodEnd)} 清零` },
    { id: 'pack', label: '加油包积分', value: c.pack, note: '购买起 12 个月有效' },
    { id: 'gift', label: '赠送积分', value: c.gift, note: '注册赠送、管理员发放，90 天有效' },
  ];
  const max = Math.max(1, c.plan + c.pack + c.gift);
  return (
    <div className="acc-drawer-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) closeCreditsDrawer(); }}>
      <aside className="acc-drawer" role="dialog" aria-modal="false" aria-label="积分明细">
        <header className="acc-drawer-head">
          <h2>积分</h2>
          <IconBtn icon="close" label="关闭（Esc）" onClick={closeCreditsDrawer} />
        </header>
        <div className="acc-drawer-body">
          <div className={`acc-total ${low ? 'is-low' : ''}`}>
            <span className="acc-total-label">可用积分</span>
            <b className="num">{credits(c.total)}</b>
            <span className="acc-total-plan">{planName(me.plan.id)}{me.plan.periodEnd ? ` · ${dateText(me.plan.periodEnd)} 到期` : ''}</span>
          </div>
          {low && (
            <div className="acc-low-tip" role="status">
              <p>积分只剩 {credits(c.total)}，大约还能出 {Math.floor(c.total / 10)} 张 1K 图。买一个加油包，或者升级套餐每月自动发积分。</p>
              <Btn variant="primary" onClick={() => goAccount('plans')}>看加油包</Btn>
            </div>
          )}
          <ul className="acc-wallets">
            {parts.map((p, i) => (
              <li key={p.id} style={{ ['--i' as string]: i }}>
                <div className="acc-wallet-row"><span>{p.label}</span><b className="num">{credits(p.value)}</b></div>
                <span className="acc-bar"><i style={{ transform: `scaleX(${p.value / max})` }} /></span>
                <small>{p.note}</small>
              </li>
            ))}
          </ul>
          {c.nextExpire && c.nextExpire.amount > 0 && (
            <p className="acc-expire" role="status">有 <b className="num">{credits(c.nextExpire.amount)}</b> 积分将在 {dateText(c.nextExpire.at)} 过期（还剩 {daysLeft(c.nextExpire.at)} 天）</p>
          )}
          <h3 className="acc-sub">最近的变动</h3>
          {err ? <p className="acc-muted">{err}</p> : items === null ? <p className="acc-muted">正在读取…</p> : !items.length ? <p className="acc-muted">还没有积分变动</p> : (
            <ul className="acc-mini-ledger">
              {items.map((it) => (
                <li key={it.id}>
                  <span className="acc-mini-what">{kindName(it.kind)}{it.op ? ` · ${opName(it.op)}` : ''}</span>
                  <span className="acc-mini-at">{dateTimeText(it.at)}</span>
                  <b className={`num ${it.delta < 0 ? 'is-out' : 'is-in'}`}>{signed(it.delta)}</b>
                </li>
              ))}
            </ul>
          )}
        </div>
        <footer className="acc-drawer-foot">
          <Btn onClick={() => goAccount('ledger')}>全部明细</Btn>
          <Btn variant="primary" onClick={() => goAccount('plans')}>套餐与积分</Btn>
        </footer>
      </aside>
    </div>
  );
}
