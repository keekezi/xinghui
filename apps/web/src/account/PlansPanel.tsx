// 套餐与加油包（账户中心第 3 页签）：三档套餐 + 免费档对照、三个加油包、积分单价表。
// 价格按账户币种显示，可切换看另一种。点「开通 / 购买」生成待支付订单（在线支付还没接），弹窗给出订单号，可复制。
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties, ReactNode } from 'react';
import { Btn } from '../components/controls';
import { Dialog } from '../txt2img/ui';
import { createOrder, type Currency, type Order, type Pack, type Plan, type PriceRow } from './api';
import { account, accToast, loadPlans, plansStore } from './store';
import { CURRENCY_NAME, credits, dateText, money, opName, planName } from './format';
import './account.css';

const PLAN_ORDER = ['free', 'lite', 'pro', 'studio'] as const;
const rank = (id: string) => PLAN_ORDER.indexOf(id as (typeof PLAN_ORDER)[number]);

/** 单价表：每个操作一行，1K / 2K / 4K 三列；不分档的（局部重做）写在 1K 列并注明「每次」 */
export function PriceTable({ rows }: { rows: readonly PriceRow[] }): ReactNode {
  const ops = useMemo(() => {
    const seen: string[] = [];
    for (const r of rows) if (!seen.includes(r.op)) seen.push(r.op);
    return seen.map((op) => {
      const list = rows.filter((r) => r.op === op);
      const flat = list.find((r) => r.tier === '-');
      return { op, name: list[0]?.opName || opName(op), flat: flat?.credits ?? null, k1: list.find((r) => r.tier === '1k')?.credits ?? null, k2: list.find((r) => r.tier === '2k')?.credits ?? null, k4: list.find((r) => r.tier === '4k')?.credits ?? null };
    });
  }, [rows]);
  return (
    <div className="acc-table-wrap">
      <table className="acc-table acc-price-table">
        <thead><tr><th scope="col">操作</th><th scope="col">1K</th><th scope="col">2K</th><th scope="col">4K</th></tr></thead>
        <tbody>
          {ops.map((o) => (
            <tr key={o.op} data-op={o.op}>
              <th scope="row">{o.name}</th>
              {o.flat !== null ? (
                <td colSpan={3} className="num">{o.flat} 积分 / 次（不分档）</td>
              ) : (
                <>
                  <td className="num" data-label="1K">{o.k1 ?? '—'}</td>
                  <td className="num" data-label="2K">{o.k2 ?? '—'}</td>
                  <td className="num" data-label="4K">{o.k4 ?? '—'}</td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="acc-muted">文生图、模型修图按张计，局部重做按次计。出图失败全额退回；已经发给模型后再取消的照扣。</p>
    </div>
  );
}

function OrderDone({ order, message, onClose }: { order: Order; message: string; onClose: () => void }): ReactNode {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(order.no);
      setCopied(true);
    } catch {
      // 剪贴板不让写（非 https 等）：选中订单号，让用户自己复制
      const el = document.querySelector<HTMLElement>('.acc-order-no b');
      if (el) { const r = document.createRange(); r.selectNodeContents(el); const s = window.getSelection(); s?.removeAllRanges(); s?.addRange(r); }
      accToast('浏览器不让自动复制，已选中订单号，按 Ctrl + C 复制');
    }
  };
  return (
    <Dialog
      title="订单已生成" size="sm" className="acc-dialog acc-order-done" onClose={onClose}
      footer={<><Btn onClick={copy}>{copied ? '已复制' : '复制订单号'}</Btn><Btn variant="primary" data-autofocus onClick={onClose}>知道了</Btn></>}
    >
      <p className="acc-pay-msg" role="status">{message || '在线支付即将开通，请联系管理员开通'}</p>
      <div className="acc-order-no"><span>订单号</span><b className="num">{order.no}</b></div>
      <dl className="acc-order-meta">
        <div><dt>内容</dt><dd>{order.itemName}</dd></div>
        <div><dt>金额</dt><dd className="num">{money(order.amount, order.currency)}</dd></div>
        <div><dt>状态</dt><dd>待支付</dd></div>
      </dl>
      <p className="acc-muted">把订单号发给管理员，确认收款后积分立即到账。订单可以在「订单」页签里查看或取消。</p>
    </Dialog>
  );
}

export function PlansPanel(): ReactNode {
  const me = account.use((s) => s.me);
  const info = plansStore.use((s) => s.info);
  const loading = plansStore.use((s) => s.loading);
  const error = plansStore.use((s) => s.error);
  const [cur, setCur] = useState<Currency>(me?.currency ?? 'CNY');
  const [busy, setBusy] = useState('');
  const [done, setDone] = useState<{ order: Order; message: string } | null>(null);
  useEffect(() => { if (!info) void loadPlans(); }, [info]);
  useEffect(() => { if (me) setCur(me.currency); }, [me?.currency]);

  const buy = async (item: string) => {
    if (busy) return;
    setBusy(item);
    try {
      const r = await createOrder(item, cur);
      setDone({ order: r.order, message: r.payment?.message ?? '' });
    } catch (e) {
      accToast(e instanceof Error && e.message ? e.message : '订单没有生成，请再试一次');
    } finally {
      setBusy('');
    }
  };

  if (!info) {
    return <div className="acc-panel"><p className="acc-muted">{loading ? '正在读取价目表…' : error || '价目表没拿到'}</p>{!loading && <Btn onClick={() => void loadPlans(true)}>再试一次</Btn>}</div>;
  }
  const myPlan = me?.plan.id ?? 'free';
  const plans = [...info.plans].sort((a, b) => rank(a.id) - rank(b.id));

  const planAction = (p: Plan): ReactNode => {
    if (p.id === myPlan) return <span className="acc-plan-current">当前套餐{me?.plan.periodEnd ? ` · ${dateText(me.plan.periodEnd)} 到期` : ''}</span>;
    if (p.id === 'free') return <span className="acc-plan-note">{myPlan === 'free' ? '' : '套餐到期不续就回到免费'}</span>;
    const up = rank(p.id) > rank(myPlan);
    return (
      <Btn variant={up ? 'primary' : 'ghost'} className="acc-plan-buy" data-item={`plan:${p.id}`} disabled={!!busy} onClick={() => void buy(`plan:${p.id}`)}>
        {busy === `plan:${p.id}` ? '正在生成订单…' : myPlan === 'free' ? '开通' : up ? '升级' : '降级（到期后生效）'}
      </Btn>
    );
  };

  return (
    <div className="acc-panel acc-plans">
      <div className="acc-plans-head">
        <p className="acc-muted">{info.payment.enabled ? '' : `${info.payment.message || '在线支付即将开通，请联系管理员开通'}。现在点「开通」会生成待支付订单。`}</p>
        <div className="acc-seg acc-cur" role="radiogroup" aria-label="价格币种">
          {(['CNY', 'JPY'] as const).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={cur === c} className={cur === c ? 'is-on' : ''} onClick={() => setCur(c)}>
              {CURRENCY_NAME[c]}
            </button>
          ))}
        </div>
      </div>

      <div className="acc-plan-grid">
        {plans.map((p, i) => (
          <article key={p.id} data-plan={p.id} className={`acc-plan ${p.id === myPlan ? 'is-current' : ''} ${p.id === 'pro' ? 'is-pick' : ''}`} style={{ ['--i' as string]: i } as CSSProperties}>
            {p.id === 'pro' && <span className="acc-plan-flag">常用</span>}
            <h3>{p.name || planName(p.id)}</h3>
            <p className="acc-plan-price">
              {p.id === 'free' ? <b>免费</b> : <><b className="num" data-currency={cur}>{money(p.price[cur], cur)}</b><span> / 月</span></>}
            </p>
            <p className="acc-plan-credits">{p.id === 'free' ? '注册一次性送 100 积分' : <>每月 <b className="num">{credits(p.credits)}</b> 积分 · 约 {Math.round(p.credits / 10)} 张</>}</p>
            <ul className="acc-perks">{p.perks.map((x) => <li key={x}>{x}</li>)}</ul>
            <div className="acc-plan-act">{planAction(p)}</div>
          </article>
        ))}
      </div>
      {me?.plan.next && <p className="acc-muted">已安排在 {dateText(me.plan.periodEnd)} 之后改为「{planName(me.plan.next)}」。</p>}

      <h3 className="acc-sub">加油包</h3>
      <p className="acc-muted">单次购买，积分 12 个月有效，任何档位都能买。</p>
      <div className="acc-pack-grid">
        {info.packs.map((k: Pack, i) => (
          <article key={k.id} data-pack={k.id} className="acc-pack" style={{ ['--i' as string]: i } as CSSProperties}>
            <h4>{k.name}</h4>
            <p className="acc-pack-credits"><b className="num">{credits(k.credits)}</b> 积分</p>
            <p className="acc-pack-price num" data-currency={cur}>{money(k.price[cur], cur)}</p>
            <Btn className="acc-pack-buy" data-item={`pack:${k.id}`} disabled={!!busy} onClick={() => void buy(`pack:${k.id}`)}>{busy === `pack:${k.id}` ? '正在生成订单…' : '购买'}</Btn>
          </article>
        ))}
      </div>

      <h3 className="acc-sub">积分单价</h3>
      <PriceTable rows={info.pricing} />

      {/* 页签切换带位移动画，会让里面的 position: fixed 只盖住页签区域；弹窗挂到 body 上铺满整屏 */}
      {done && createPortal(<div className="acc-host"><OrderDone order={done.order} message={done.message} onClose={() => setDone(null)} /></div>, document.body)}
    </div>
  );
}
