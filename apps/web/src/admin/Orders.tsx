// 订单：按状态筛选、搜索订单号或用户名；待支付的一键「已收款」（填收款备注）或取消。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Btn, Segmented } from '../components/controls';
import { Field, Spinner, TextInput } from '../settings/fields';
import { STATUS_NAME, adminError, cancelOrderAdmin, int, listOrders, markPaid, money, timeText } from './api';
import type { AdminOrder } from './api';
import { AdmDialog, Badge, ConfirmDialog, EmptyRow, ErrorBox, Loading, SearchInput, admToast, useDebounced } from './ui';

type StatusFilter = 'pending' | 'paid' | 'cancelled' | 'refunded' | 'all';
const STATUS_OPTS: readonly { id: StatusFilter; label: string }[] = [
  { id: 'pending', label: '待支付' }, { id: 'paid', label: '已收款' }, { id: 'cancelled', label: '已取消' }, { id: 'all', label: '全部' },
];
const tone = (s: string) => (s === 'pending' ? 'warn' : s === 'paid' ? 'ok' : 'mute') as 'warn' | 'ok' | 'mute';

export function Orders({ initialStatus }: { initialStatus: string }) {
  const [status, setStatus] = useState<StatusFilter>(STATUS_OPTS.some((o) => o.id === initialStatus) ? (initialStatus as StatusFilter) : 'pending');
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim(), 300);
  const [items, setItems] = useState<AdminOrder[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'more' | 'error'>('loading');
  const [error, setError] = useState('');
  const [paying, setPaying] = useState<AdminOrder | null>(null);
  const [cancelling, setCancelling] = useState<AdminOrder | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (cursor: string | null) => {
    const my = ++seq.current;
    setState(cursor ? 'more' : 'loading');
    try {
      const page = await listOrders({ status: status === 'all' ? '' : status, q: dq, cursor });
      if (my !== seq.current) return;
      setItems((cur) => (cursor ? [...cur, ...page.items.filter((o) => !cur.some((c) => c.no === o.no))] : page.items));
      setNext(page.next);
      setState('ready');
    } catch (e) {
      if (my !== seq.current) return;
      setError(adminError(e)); setState('error');
    }
  }, [status, dq]);
  useEffect(() => { void load(null); }, [load]);

  return (
    <div className="adm-orders">
      <div className="adm-filters">
        <Segmented label="订单状态" value={status} onChange={setStatus} options={STATUS_OPTS} />
        <SearchInput label="搜索订单" placeholder="订单号或用户名" value={q} onChange={setQ} />
        <Btn variant="quiet" className="adm-mini" disabled={state === 'loading'} onClick={() => void load(null)}>刷新</Btn>
      </div>

      {state === 'loading' && !items.length ? <Loading /> : state === 'error' && !items.length ? <ErrorBox text={error} onRetry={() => void load(null)} /> : (
        <div className={`adm-table-wrap ${state === 'loading' ? 'is-busy' : ''}`}>
          {items.length === 0 ? <EmptyRow text={status === 'pending' && !dq ? '没有待收款的订单。' : '没有符合条件的订单。'} /> : (
            <table className="adm-table adm-orders-table">
              <thead><tr><th>订单号</th><th>用户</th><th>项目</th><th className="is-num">金额</th><th>状态</th><th>下单</th><th>收款</th><th className="is-act">操作</th></tr></thead>
              <tbody>
                {items.map((o, i) => (
                  <tr key={o.no} data-order={o.no} style={{ ['--d' as string]: Math.min(i, 12) } as CSSProperties} className={o.status === 'pending' ? 'is-pending' : ''}>
                    <td data-label="订单号" className="adm-mono num">{o.no}</td>
                    <td data-label="用户">{o.user ? <>{o.user.username}{o.user.nickname && o.user.nickname !== o.user.username && <small className="adm-muted"> {o.user.nickname}</small>}</> : '—'}</td>
                    <td data-label="项目">{o.itemName}</td>
                    <td data-label="金额" className="is-num num">{money(o.amount, o.currency)}</td>
                    <td data-label="状态"><Badge tone={tone(o.status)}>{STATUS_NAME[o.status] ?? o.status}</Badge></td>
                    <td data-label="下单">{timeText(o.createdAt)}</td>
                    <td data-label="收款">{o.paidAt ? <>{timeText(o.paidAt)}{o.payNote && <small className="adm-muted adm-paynote" title={o.payNote}>{o.payNote}</small>}</> : <span className="adm-muted">—</span>}</td>
                    <td data-label="操作" className={`is-act ${o.status === 'pending' ? '' : 'is-none'}`}>
                      {o.status === 'pending' ? (
                        <span className="adm-row-acts">
                          <Btn variant="primary" className="adm-mini adm-pay" onClick={() => setPaying(o)}>已收款</Btn>
                          <Btn variant="quiet" className="adm-mini adm-cancel" onClick={() => setCancelling(o)}>取消</Btn>
                        </span>
                      ) : <span className="adm-muted">—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="adm-more">
            <span className="adm-muted">已显示 {int(items.length)} 张</span>
            {next && <Btn variant="ghost" disabled={state === 'more'} onClick={() => void load(next)}>{state === 'more' ? <><Spinner size={12} />正在加载</> : '加载更多'}</Btn>}
          </div>
        </div>
      )}

      {paying && <PaidDialog order={paying} onClose={() => setPaying(null)} onDone={() => { setPaying(null); void load(null); }} />}
      {cancelling && <CancelDialog order={cancelling} onClose={() => setCancelling(null)} onDone={() => { setCancelling(null); void load(null); }} />}
    </div>
  );
}

function PaidDialog({ order, onClose, onDone }: { order: AdminOrder; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const noteErr = !note.trim() ? '写清楚怎么收的款，方便以后对账' : null;
  const run = async () => {
    setTouched(true);
    if (noteErr) return;
    setBusy(true); setError(null);
    try {
      await markPaid(order.no, note.trim());
      admToast(`订单 ${order.no} 已收款，${order.itemName}已发放给 ${order.user?.username ?? '用户'}`);
      onDone();
    } catch (e) { setError(adminError(e)); setBusy(false); }
  };
  return (
    <AdmDialog
      title="确认已收款" onClose={busy ? () => {} : onClose}
      footer={<><Btn variant="quiet" disabled={busy} onClick={onClose}>取消</Btn><Btn variant="primary" className="adm-ok" disabled={busy} onClick={() => void run()}>{busy && <Spinner size={12} />}确认已收款</Btn></>}
    >
      <dl className="adm-dl adm-dl-tight">
        <div className="adm-dl-row"><dt>订单号</dt><dd className="adm-mono num">{order.no}</dd></div>
        <div className="adm-dl-row"><dt>用户</dt><dd>{order.user?.username ?? '—'}</dd></div>
        <div className="adm-dl-row"><dt>项目</dt><dd>{order.itemName}</dd></div>
        <div className="adm-dl-row"><dt>金额</dt><dd className="num"><b>{money(order.amount, order.currency)}</b></dd></div>
      </dl>
      <p className="adm-muted">确认后立即发放：套餐从今天起算 30 天，加油包积分 12 个月有效。这一步撤不回，先核对到账金额。</p>
      <Field label="收款备注" error={touched ? noteErr : null}>
        {(id, d) => <TextInput id={id} aria-describedby={d} className="adm-note" value={note} onChange={setNote} invalid={touched && !!noteErr} placeholder="如：微信转账 11-16 14:20，流水尾号 3821" maxLength={200} data-autofocus />}
      </Field>
      {error && <p className="adm-error" role="alert">{error}</p>}
    </AdmDialog>
  );
}

function CancelDialog({ order, onClose, onDone }: { order: AdminOrder; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true); setError(null);
    try {
      await cancelOrderAdmin(order.no);
      admToast(`订单 ${order.no} 已取消`);
      onDone();
    } catch (e) { setError(adminError(e)); setBusy(false); }
  };
  return (
    <ConfirmDialog
      title="取消这张订单" ok="取消订单" danger busy={busy} error={error} onOk={() => void run()} onClose={onClose}
      body={<p>订单 <b className="adm-mono">{order.no}</b>（{order.user?.username ?? '用户'} · {order.itemName} · {money(order.amount, order.currency)}）会标为「已取消」，不发放任何东西。已经收了钱的话，别取消，点「已收款」。</p>}
    />
  );
}
