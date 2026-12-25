// 用户详情抽屉：基本信息、余额分项、套餐与到期、最近流水、订单；
// 操作：加减积分、开或改套餐、禁用 / 启用、设为管理员 / 取消、重置密码。每个改动都先确认，成功后整页刷新这个用户。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties, ReactNode } from 'react';
import { Btn, Segmented } from '../components/controls';
import { Field, Notice, Spinner, TextInput } from '../settings/fields';
import { useModal } from '../settings/modal';
import {
  KIND_NAME, OP_NAME, PLAN_IDS, PLAN_NAME, ROLE_NAME, STATUS_NAME, TIER_NAME, WALLET_NAME,
  adjustCredits, adminError, dateText, daysLeft, getUser, int, money, resetPassword, setUserPlan, strongPassword, timeText, updateUser,
} from './api';
import type { AdminUser, PlanId, Role, UserDetail, Wallet } from './api';
import { AdmDialog, Badge, ConfirmDialog, ErrorBox, Loading, Pick, PlanBadge, admToast, copyText, useLayer } from './ui';

type Action = null | 'credits' | 'plan' | 'disable' | 'role' | 'password';

const ROLE_CHOICES = [
  { id: 'user', label: '用户' },
  { id: 'staff', label: '员工' },
  { id: 'admin', label: '管理员' },
] as const;

export function UserDrawer({ userId, myId, onClose, onChanged }: { userId: number; myId: number; onClose: () => void; onChanged: (u: AdminUser) => void }) {
  const panel = useRef<HTMLElement>(null);
  const covered = useLayer();
  const [detail, setDetail] = useState<UserDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [action, setAction] = useState<Action>(null);
  const [closing, setClosing] = useState(false);

  const close = useCallback(() => {
    setClosing(true);
    window.setTimeout(onClose, 220);
  }, [onClose]);
  useModal(true, panel, close, { covered });

  const load = useCallback(async () => {
    setBusy(true); setError(null);
    try {
      const d = await getUser(userId);
      setDetail(d);
      onChanged(d.user);
    } catch (e) { setError(adminError(e)); } finally { setBusy(false); }
  }, [userId, onChanged]);
  useEffect(() => { void load(); }, [load]);

  const done = useCallback((text: string) => {
    setAction(null);
    admToast(text);
    void load();
  }, [load]);

  const u = detail?.user;
  const self = u?.id === myId;
  // 挂到 body 上：页面里带位移动效的祖先会把 position: fixed 困在自己里面
  return createPortal(
    <div className={`adm-drawer-scrim ${closing ? 'is-closing' : ''}`} onPointerDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <aside ref={panel} className={`adm-drawer ${closing ? 'is-closing' : ''}`} role="dialog" aria-modal="true" aria-label={u ? `用户 ${u.username}` : '用户详情'} tabIndex={-1}>
        <header className="adm-drawer-head">
          {u ? (
            <>
              <span className="adm-avatar is-lg" aria-hidden="true">{(u.nickname || u.username).slice(0, 1)}</span>
              <div className="adm-drawer-title">
                <h2>{u.username}{self && <em>（你）</em>}</h2>
                <p>
                  {u.role === 'admin' && <Badge tone="accent">管理员</Badge>}
                  <PlanBadge plan={u.plan.id} />
                  {u.disabled ? <Badge tone="danger">已禁用</Badge> : u.mustChangePassword ? <Badge tone="warn">待改密码</Badge> : <Badge tone="ok">正常</Badge>}
                </p>
              </div>
            </>
          ) : <div className="adm-drawer-title"><h2>用户详情</h2></div>}
          <button type="button" className="adm-x" aria-label="关闭详情" onClick={close}>×</button>
        </header>

        <div className="adm-drawer-body">
          {busy && !detail ? <Loading /> : error && !detail ? <ErrorBox text={error} onRetry={() => void load()} /> : u && detail ? (
            <>
              {busy && <div className="adm-drawer-busy" aria-hidden="true" />}
              <section className="adm-sec" style={{ ['--d' as string]: 0 } as CSSProperties}>
                <h3>积分余额</h3>
                <div className="adm-balance">
                  <div className="adm-balance-total"><span className="num" data-balance>{int(u.credits.total)}</span><small>积分</small></div>
                  <Wallets c={u.credits} />
                </div>
                {u.credits.nextExpire && u.credits.nextExpire.amount > 0 && (
                  <p className="adm-muted adm-sec-note">{dateText(u.credits.nextExpire.at)} 有 {int(u.credits.nextExpire.amount)} 积分到期。</p>
                )}
              </section>

              <section className="adm-sec" style={{ ['--d' as string]: 1 } as CSSProperties}>
                <h3>套餐</h3>
                <dl className="adm-dl">
                  <Row k="档位" v={<PlanBadge plan={u.plan.id} />} />
                  <Row k="本期到期" v={u.plan.periodEnd ? <>{timeText(u.plan.periodEnd)}<small className="adm-muted">{daysLeft(u.plan.periodEnd) >= 0 ? `（剩 ${daysLeft(u.plan.periodEnd)} 天）` : '（已过期）'}</small></> : '—'} />
                  {u.plan.next && <Row k="到期后" v={`改为${PLAN_NAME[u.plan.next] ?? u.plan.next}`} />}
                </dl>
              </section>

              <section className="adm-sec" style={{ ['--d' as string]: 2 } as CSSProperties}>
                <h3>操作</h3>
                <div className="adm-actions">
                  <ActionBtn icon="plus" onClick={() => setAction('credits')}>加减积分</ActionBtn>
                  <ActionBtn icon="plan" onClick={() => setAction('plan')}>开或改套餐</ActionBtn>
                  <ActionBtn icon="key" onClick={() => setAction('password')}>重置密码</ActionBtn>
                  <ActionBtn icon="crown" disabled={self} title={self ? '不能改自己的角色' : undefined} onClick={() => setAction('role')}>调整角色</ActionBtn>
                  <ActionBtn icon="ban" danger={!u.disabled} disabled={self} title={self ? '不能禁用自己' : undefined} onClick={() => setAction('disable')}>{u.disabled ? '启用账号' : '禁用账号'}</ActionBtn>
                </div>
                {self && <p className="adm-muted adm-sec-note">这是你自己的账号：角色和禁用状态要由另一位管理员来改。</p>}
              </section>

              <section className="adm-sec" style={{ ['--d' as string]: 3 } as CSSProperties}>
                <h3>基本信息</h3>
                <dl className="adm-dl">
                  <Row k="编号" v={<span className="num">{u.id}</span>} />
                  <Row k="昵称" v={u.nickname} />
                  <Row k="邮箱" v={u.email ?? <span className="adm-muted">没填</span>} />
                  <Row k="角色" v={ROLE_NAME[u.role]} />
                  <Row k="结算币种" v={u.currency === 'JPY' ? '日元' : '人民币'} />
                  <Row k="注册时间" v={timeText(u.createdAt)} />
                  <Row k="最后登录" v={u.lastLoginAt ? timeText(u.lastLoginAt) : '没登录过'} />
                  {u.note && <Row k="备注" v={u.note} />}
                </dl>
              </section>

              <section className="adm-sec" style={{ ['--d' as string]: 4 } as CSSProperties}>
                <h3>最近流水<small>最近 50 条</small></h3>
                {detail.ledger.length === 0 ? <p className="adm-muted">还没有积分变动。</p> : (
                  <table className="adm-table adm-mini-table adm-ledger">
                    <thead><tr><th>时间</th><th>类型</th><th>说明</th><th className="is-num">变动</th><th className="is-num">余额</th></tr></thead>
                    <tbody>
                      {detail.ledger.map((l) => (
                        <tr key={l.id}>
                          <td data-label="时间">{timeText(l.at)}</td>
                          <td data-label="类型">{KIND_NAME[l.kind] ?? l.kind}</td>
                          <td data-label="说明" className="adm-cell-note">{[l.op ? OP_NAME[l.op] ?? l.op : '', l.tier && l.tier !== '-' ? TIER_NAME[l.tier] ?? l.tier : '', l.orderNo ?? '', l.note ?? ''].filter(Boolean).join(' · ') || '—'}</td>
                          <td data-label="变动" className={`is-num num ${l.delta > 0 ? 'is-plus' : l.delta < 0 ? 'is-minus' : ''}`}>{l.delta > 0 ? '+' : ''}{int(l.delta)}</td>
                          <td data-label="余额" className="is-num num">{int(l.balanceAfter)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="adm-sec" style={{ ['--d' as string]: 5 } as CSSProperties}>
                <h3>订单</h3>
                {detail.orders.length === 0 ? <p className="adm-muted">没有订单。</p> : (
                  <ul className="adm-orderlist">
                    {detail.orders.map((o) => (
                      <li key={o.no}>
                        <span className="num adm-mono">{o.no}</span>
                        <span>{o.itemName}</span>
                        <span className="num">{money(o.amount, o.currency)}</span>
                        <Badge tone={o.status === 'pending' ? 'warn' : o.status === 'paid' ? 'ok' : 'mute'}>{STATUS_NAME[o.status] ?? o.status}</Badge>
                        <small className="adm-muted">{timeText(o.createdAt)}</small>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          ) : null}
        </div>
      </aside>

      {u && action === 'credits' && <CreditsDialog user={u} onClose={() => setAction(null)} onDone={done} />}
      {u && action === 'plan' && <PlanDialog user={u} onClose={() => setAction(null)} onDone={done} />}
      {u && action === 'role' && <RoleDialog user={u} onClose={() => setAction(null)} onDone={done} />}
      {u && action === 'disable' && <ToggleDialog user={u} kind="disable" onClose={() => setAction(null)} onDone={done} />}
      {u && action === 'password' && <PasswordDialog user={u} onClose={() => setAction(null)} onDone={() => { void load(); }} />}
    </div>,
    document.body,
  );
}

function Row({ k, v }: { k: string; v: ReactNode }) {
  return <div className="adm-dl-row"><dt>{k}</dt><dd>{v}</dd></div>;
}

function Wallets({ c }: { c: AdminUser['credits'] }) {
  const total = Math.max(1, c.plan + c.pack + c.gift);
  const rows: [string, number][] = [['plan', c.plan], ['pack', c.pack], ['gift', c.gift]];
  return (
    <div className="adm-wallets">
      <div className="adm-wallet-bar" aria-hidden="true">
        {rows.map(([k, v]) => <i key={k} className={`is-${k}`} style={{ flexGrow: v / total }} />)}
      </div>
      {rows.map(([k, v]) => (
        <div key={k} className={`adm-wallet is-${k}`} data-wallet={k}>
          <i aria-hidden="true" /><span>{WALLET_NAME[k]}</span><b className="num">{int(v)}</b>
        </div>
      ))}
    </div>
  );
}

const ICONS: Record<string, ReactNode> = {
  plus: <><circle cx="10" cy="10" r="7" /><path d="M10 6.5v7M6.5 10h7" /></>,
  plan: <><rect x="3.5" y="5" width="13" height="10" rx="2" /><path d="M3.5 8.5h13" /></>,
  key: <><circle cx="7" cy="10" r="3.2" /><path d="M10.2 10H17M14.5 10v2.6" /></>,
  crown: <><path d="M3.5 14.5l1-7 3.5 3 2-4.5 2 4.5 3.5-3 1 7z" /></>,
  ban: <><circle cx="10" cy="10" r="6.5" /><path d="M5.4 14.6l9.2-9.2" /></>,
};
function ActionBtn({ icon, danger, children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; danger?: boolean }) {
  return (
    <button type="button" className={`adm-action ${danger ? 'is-danger' : ''}`} {...rest}>
      <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{ICONS[icon]}</svg>
      <span>{children}</span>
    </button>
  );
}

// ———— 加减积分 ————

function CreditsDialog({ user, onClose, onDone }: { user: AdminUser; onClose: () => void; onDone: (t: string) => void }) {
  const [dir, setDir] = useState<'add' | 'sub'>('add');
  const [wallet, setWallet] = useState<Wallet>('gift');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [step, setStep] = useState<'form' | 'confirm'>('form');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);

  const n = /^\d+$/.test(amount.trim()) ? parseInt(amount.trim(), 10) : NaN;
  const have = wallet === 'gift' ? user.credits.gift : user.credits.pack;
  const amountErr = !amount.trim() ? '填一个正整数' : !Number.isFinite(n) || n <= 0 ? '只能填正整数' : n > 1000000 ? '一次最多 1,000,000' : dir === 'sub' && n > have ? `扣减不能超过这个钱包的余额（${WALLET_NAME[wallet]}钱包现有 ${int(have)}）` : null;
  const noteErr = !note.trim() ? '写一句原因，流水里会显示' : note.length > 200 ? '最多 200 字' : null;
  const ok = !amountErr && !noteErr;

  const submit = async () => {
    setBusy(true); setError(null);
    try {
      await adjustCredits(user.id, dir === 'add' ? n : -n, wallet, note.trim());
      onDone(`已给 ${user.username} ${dir === 'add' ? '加' : '扣'} ${int(n)} 积分`);
    } catch (e) { setError(adminError(e)); setBusy(false); }
  };

  if (step === 'confirm') {
    return (
      <ConfirmDialog
        title={dir === 'add' ? '确认加积分' : '确认扣积分'} ok={dir === 'add' ? `加 ${int(n)} 积分` : `扣 ${int(n)} 积分`} danger={dir === 'sub'} busy={busy} error={error}
        onOk={() => void submit()} onClose={() => (busy ? undefined : setStep('form'))}
        body={
          <dl className="adm-dl adm-dl-tight">
            <Row k="用户" v={user.username} />
            <Row k="钱包" v={`${WALLET_NAME[wallet]}（${wallet === 'gift' ? '90 天有效' : '12 个月有效'}）`} />
            <Row k="变动" v={<b className={`num ${dir === 'add' ? 'is-plus' : 'is-minus'}`}>{dir === 'add' ? '+' : '−'}{int(n)}</b>} />
            <Row k="总余额" v={<span className="num">{int(user.credits.total)} → {int(user.credits.total + (dir === 'add' ? n : -n))}</span>} />
            <Row k="原因" v={note.trim()} />
          </dl>
        }
      />
    );
  }
  return (
    <AdmDialog
      title={`给 ${user.username} 加减积分`} onClose={onClose}
      footer={<><Btn variant="quiet" onClick={onClose}>取消</Btn><Btn variant="primary" className="adm-next" onClick={() => { setTouched(true); if (ok) setStep('confirm'); }}>下一步</Btn></>}
    >
      <div className="adm-form">
        <div className="adm-form-row">
          <span className="adm-form-label">方向</span>
          <Segmented label="加还是扣" value={dir} onChange={setDir} options={[{ id: 'add', label: '加积分' }, { id: 'sub', label: '扣积分' }]} />
        </div>
        <div className="adm-form-row">
          <span className="adm-form-label">钱包</span>
          <Segmented label="钱包" value={wallet} onChange={setWallet} options={[{ id: 'gift', label: `赠送 · ${int(user.credits.gift)}` }, { id: 'pack', label: `加油包 · ${int(user.credits.pack)}` }]} />
        </div>
        <p className="adm-muted adm-form-tip">{wallet === 'gift' ? '赠送积分 90 天有效，最后扣。' : '加油包积分 12 个月有效，在套餐积分之后扣。'}套餐积分跟着套餐走，不在这里改。</p>
        <Field label="数量" error={touched ? amountErr : null} hint="正整数">
          {(id, d) => <TextInput id={id} aria-describedby={d} className="num adm-amount" inputMode="numeric" value={amount} onChange={(v) => setAmount(v.replace(/[^\d]/g, ''))} invalid={touched && !!amountErr} unit="积分" data-autofocus />}
        </Field>
        <Field label="原因" error={touched ? noteErr : null} hint="会写进对方的积分明细">
          {(id, d) => <TextInput id={id} aria-describedby={d} className="adm-note" value={note} onChange={setNote} invalid={touched && !!noteErr} placeholder="如：活动奖励、补偿上游故障" maxLength={200} />}
        </Field>
      </div>
    </AdmDialog>
  );
}

// ———— 开或改套餐 ————

function PlanDialog({ user, onClose, onDone }: { user: AdminUser; onClose: () => void; onDone: (t: string) => void }) {
  const [plan, setPlan] = useState<PlanId>(user.plan.id === 'free' ? 'pro' : user.plan.id);
  const [days, setDays] = useState('30');
  const [note, setNote] = useState('');
  const [step, setStep] = useState<'form' | 'confirm'>('form');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);

  const free = plan === 'free';
  const d = /^\d+$/.test(days.trim()) ? parseInt(days.trim(), 10) : NaN;
  const daysErr = free ? null : !Number.isFinite(d) || d < 1 ? '填 1 以上的整数' : d > 3650 ? '最多 3650 天' : null;
  const noteErr = !note.trim() ? '写一句原因，例如订单号或线下收款说明' : null;
  const ok = !daysErr && !noteErr;
  const end = Date.now() + (Number.isFinite(d) ? d : 0) * 86400000;

  const submit = async () => {
    setBusy(true); setError(null);
    try {
      await setUserPlan(user.id, plan, free ? 30 : d, note.trim());
      onDone(free ? `${user.username} 已改回免费档` : `已给 ${user.username} 开通${PLAN_NAME[plan]} ${d} 天`);
    } catch (e) { setError(adminError(e)); setBusy(false); }
  };

  if (step === 'confirm') {
    return (
      <ConfirmDialog
        title="确认开或改套餐" ok={free ? '改回免费' : `开通${PLAN_NAME[plan]}`} danger={free} busy={busy} error={error}
        onOk={() => void submit()} onClose={() => (busy ? undefined : setStep('form'))}
        body={
          <>
            <dl className="adm-dl adm-dl-tight">
              <Row k="用户" v={user.username} />
              <Row k="档位" v={<>{PLAN_NAME[user.plan.id]} → <b>{PLAN_NAME[plan]}</b></>} />
              {!free && <Row k="本期" v={`今天起 ${d} 天，到 ${dateText(end)}`} />}
              <Row k="原因" v={note.trim()} />
            </dl>
            <p className="adm-muted">立即生效。{free ? '套餐积分清零，加油包和赠送积分不动。' : '套餐钱包重置为新档位的每月积分，上一期没用完的套餐积分作废。'}</p>
          </>
        }
      />
    );
  }
  return (
    <AdmDialog
      title={`给 ${user.username} 开或改套餐`} onClose={onClose}
      footer={<><Btn variant="quiet" onClick={onClose}>取消</Btn><Btn variant="primary" className="adm-next" onClick={() => { setTouched(true); if (ok) setStep('confirm'); }}>下一步</Btn></>}
    >
      <div className="adm-form">
        <div className="adm-form-row">
          <span className="adm-form-label">档位</span>
          <Segmented label="档位" value={plan} onChange={setPlan} options={PLAN_IDS.map((p) => ({ id: p, label: PLAN_NAME[p]! }))} />
        </div>
        <p className="adm-muted adm-form-tip">现在是 {PLAN_NAME[user.plan.id]}{user.plan.periodEnd ? `，${dateText(user.plan.periodEnd)} 到期` : ''}。直接开通不经过订单，不收钱。</p>
        {!free && (
          <Field label="天数" error={touched ? daysErr : null} hint={Number.isFinite(d) && d > 0 ? `到 ${dateText(end)}` : '默认 30 天一个周期'}>
            {(id, dd) => <TextInput id={id} aria-describedby={dd} className="num adm-days" inputMode="numeric" value={days} onChange={(v) => setDays(v.replace(/[^\d]/g, ''))} invalid={touched && !!daysErr} unit="天" />}
          </Field>
        )}
        <Field label="原因" error={touched ? noteErr : null}>
          {(id, dd) => <TextInput id={id} aria-describedby={dd} className="adm-note" value={note} onChange={setNote} invalid={touched && !!noteErr} placeholder="如：线下转账已收、合作赠送" maxLength={200} data-autofocus />}
        </Field>
      </div>
    </AdmDialog>
  );
}

// ———— 禁用 / 启用、设为管理员 / 取消 ————

function ToggleDialog({ user, kind, onClose, onDone }: { user: AdminUser; kind: 'disable' | 'role'; onClose: () => void; onDone: (t: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const disable = kind === 'disable';
  const toAdmin = user.role !== 'admin';
  const run = async () => {
    setBusy(true); setError(null);
    try {
      if (disable) await updateUser(user.id, { disabled: !user.disabled });
      else await updateUser(user.id, { role: toAdmin ? 'admin' : 'user' });
      onDone(disable ? (user.disabled ? `已启用 ${user.username}` : `已禁用 ${user.username}，对方已被登出`) : toAdmin ? `${user.username} 现在是管理员` : `已取消 ${user.username} 的管理员身份`);
    } catch (e) { setError(adminError(e)); setBusy(false); }
  };
  if (disable) {
    return (
      <ConfirmDialog
        title={user.disabled ? `启用 ${user.username}` : `禁用 ${user.username}`} ok={user.disabled ? '启用' : '禁用'} danger={!user.disabled} busy={busy} error={error} onOk={() => void run()} onClose={onClose}
        body={user.disabled ? <p>启用后对方可以重新登录，积分和套餐都还在。</p> : <p>禁用后对方<b>立即被登出</b>，也登录不了。积分、套餐和订单都保留，之后可以再启用。</p>}
      />
    );
  }
  return (
    <ConfirmDialog
      title={toAdmin ? `把 ${user.username} 设为管理员` : `取消 ${user.username} 的管理员`} ok={toAdmin ? '设为管理员' : '取消管理员'} danger={toAdmin} busy={busy} error={error} onOk={() => void run()} onClose={onClose}
      body={toAdmin ? <p>管理员能看所有用户、改积分和套餐、改模型密钥。只给信得过的人。</p> : <p>对方变回普通用户，看不到后台，也进不了「模型与密钥」。</p>}
    />
  );
}

// ———— 调整角色：用户 / 员工 / 管理员 ————

function RoleDialog({ user, onClose, onDone }: { user: AdminUser; onClose: () => void; onDone: (t: string) => void }) {
  const [role, setRole] = useState<Role>(user.role);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = role !== user.role;
  const run = async () => {
    if (!changed) { onClose(); return; }
    setBusy(true); setError(null);
    try {
      await updateUser(user.id, { role });
      onDone(`${user.username} 现在是${ROLE_NAME[role]}`);
    } catch (e) { setError(adminError(e)); setBusy(false); }
  };
  return (
    <AdmDialog
      title={`调整 ${user.username} 的角色`} onClose={busy ? () => {} : onClose}
      footer={
        <>
          <Btn variant="quiet" disabled={busy} onClick={onClose}>取消</Btn>
          <Btn variant="primary" disabled={busy || !changed} onClick={() => void run()}>{busy && <Spinner size={12} />}保存</Btn>
        </>
      }
    >
      <div className="adm-confirm">
        <Pick<Role> label="角色" value={role} options={ROLE_CHOICES} onChange={setRole} />
        <p><b>员工</b>：不受套餐并发上限限制，仍按用量扣积分，进不了管理后台。</p>
        <p><b>管理员</b>：能看所有用户、改积分和套餐、改模型密钥。只给信得过的人。</p>
        <p><b>用户</b>：按套餐限制同时出图数。</p>
      </div>
      {error && <p className="adm-error" role="alert">{error}</p>}
    </AdmDialog>
  );
}

// ———— 重置密码 ————

function PasswordDialog({ user, onClose, onDone }: { user: AdminUser; onClose: () => void; onDone: () => void }) {
  const [pwd, setPwd] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const run = async () => {
    setBusy(true); setError(null);
    const p = strongPassword();
    try {
      await resetPassword(user.id, p);
      setPwd(p);
      onDone();
    } catch (e) { setError(adminError(e)); } finally { setBusy(false); }
  };
  if (!pwd) {
    return (
      <ConfirmDialog
        title={`重置 ${user.username} 的密码`} ok="生成新密码" danger busy={busy} error={error} onOk={() => void run()} onClose={onClose}
        body={<p>会生成一个 16 位随机密码替换旧密码，对方所有设备上的登录都会失效。新密码只显示一次，请当场复制交给对方；对方用它登录后必须马上改密码。</p>}
      />
    );
  }
  return (
    <AdmDialog
      title="新密码（只显示这一次）" onClose={onClose} className="adm-pwd-dialog"
      footer={<Btn variant="primary" data-autofocus onClick={onClose}>我已记下，关闭</Btn>}
    >
      <div className="adm-pwd">
        <code className="adm-pwd-value num" data-password>{pwd}</code>
        <Btn variant="ghost" className={`adm-copy ${copied ? 'is-done' : ''}`} onClick={() => { void copyText(pwd).then((ok) => { setCopied(ok); admToast(ok ? '已复制新密码' : '复制失败，请手动选中复制', ok ? 'ok' : 'error'); }); }}>
          {copied ? '已复制' : '复制'}
        </Btn>
      </div>
      <Notice tone="warn" title="关掉这个窗口后再也看不到它">
        把密码交给 {user.username}。对方下次登录会被要求先改密码；在此之前，对方所有设备都已退出登录。
      </Notice>
      {busy && <Spinner />}
    </AdmDialog>
  );
}
