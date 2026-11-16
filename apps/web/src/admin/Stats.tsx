// 概览：今日/本月注册、出图（按操作分）、消耗积分、各档位人数、待处理订单，外加 30 天折线。
// 三个量级差得很远（注册几十、积分上万），所以画成三张小折线、各用各的纵轴，不叠在一张图上。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Btn } from '../components/controls';
import { Spinner } from '../settings/fields';
import { OP_NAME, PLAN_IDS, PLAN_NAME, adminError, getStats, int } from './api';
import type { DayStat, Stats as StatsData } from './api';
import { ErrorBox, Loading } from './ui';

const two = (n: number) => String(n).padStart(2, '0');
const dayKey = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

/** 补齐 30 天：服务端没给的日子按 0 算，图上不断线 */
function fillDays(days: DayStat[], n = 30): DayStat[] {
  const map = new Map(days.map((d) => [d.date.slice(0, 10), d]));
  const out: DayStat[] = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const k = dayKey(d);
    out.push(map.get(k) ?? { date: k, registrations: 0, images: {}, imagesTotal: 0, credits: 0 });
  }
  return out;
}

function sumOps(list: DayStat[]): Record<string, number> {
  const r: Record<string, number> = {};
  for (const d of list) for (const [k, v] of Object.entries(d.images)) r[k] = (r[k] ?? 0) + v;
  return r;
}

export function Stats({ onOpenOrders, onOpenUsers }: { onOpenOrders: () => void; onOpenUsers: () => void }) {
  const [data, setData] = useState<StatsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const load = useCallback(async () => {
    setBusy(true); setError(null);
    try { setData(await getStats(30)); } catch (e) { setError(adminError(e)); } finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const view = useMemo(() => {
    if (!data) return null;
    const days = fillDays(data.days);
    const todayK = dayKey(new Date());
    const monthK = todayK.slice(0, 7);
    const today = days.find((d) => d.date === todayK) ?? days[days.length - 1]!;
    const month = days.filter((d) => d.date.startsWith(monthK));
    const sum = (k: 'registrations' | 'imagesTotal' | 'credits', l: DayStat[]) => l.reduce((a, d) => a + d[k], 0);
    const planTotal = PLAN_IDS.reduce((a, p) => a + (data.plans[p] ?? 0), 0);
    return {
      days, today, todayOps: sumOps([today]), monthOps: sumOps(month),
      reg: [today.registrations, sum('registrations', month)], img: [today.imagesTotal, sum('imagesTotal', month)], cred: [today.credits, sum('credits', month)],
      planTotal,
    };
  }, [data]);

  if (busy && !data) return <Loading text="正在汇总" />;
  if (error && !data) return <ErrorBox text={error} onRetry={() => void load()} />;
  if (!data || !view) return null;
  const opsLine = (ops: Record<string, number>) => {
    const list = Object.entries(ops).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    return list.length ? list.map(([k, v]) => `${OP_NAME[k] ?? k} ${int(v)}`).join(' · ') : '还没有出图';
  };

  return (
    <div className="adm-stats">
      <div className="adm-stats-bar">
        <span className="adm-muted">数字按服务器所在时区的自然日统计；本月只算这个月 1 日以来。</span>
        <Btn variant="quiet" className="adm-mini" disabled={busy} onClick={() => void load()}>{busy ? <><Spinner size={12} />刷新中</> : '刷新'}</Btn>
      </div>

      <div className="adm-cards">
        <StatCard i={0} label="今日注册" value={view.reg[0]!} note={`本月 ${int(view.reg[1]!)}`} testId="reg" />
        <StatCard i={1} label="今日出图" value={view.img[0]!} note={opsLine(view.todayOps)} testId="img" />
        <StatCard i={2} label="今日消耗积分" value={view.cred[0]!} note={`本月 ${int(view.cred[1]!)}`} testId="cred" />
        <button type="button" className={`adm-card adm-card-btn ${data.pendingOrders > 0 ? 'is-alert' : ''}`} style={{ ['--d' as string]: 3 } as CSSProperties} onClick={onOpenOrders} data-stat="pending">
          <span className="adm-card-label">待处理订单</span>
          <span className="adm-card-value num">{int(data.pendingOrders)}</span>
          <span className="adm-card-note">{data.pendingOrders > 0 ? '去订单页收款 →' : '没有待收款的订单'}</span>
        </button>
      </div>

      <div className="adm-cards adm-cards-month">
        <StatCard i={4} label="本月注册" value={view.reg[1]!} note="自然月累计" testId="reg-month" />
        <StatCard i={5} label="本月出图" value={view.img[1]!} note={opsLine(view.monthOps)} testId="img-month" />
        <StatCard i={6} label="本月消耗积分" value={view.cred[1]!} note="已结算的扣费，不含退回" testId="cred-month" />
      </div>

      <section className="adm-block">
        <header className="adm-block-head"><h2>近 30 天</h2><p>鼠标移上去或用方向键看每天的数。</p></header>
        <div className="adm-charts">
          <LineChart title="注册" unit="人" values={view.days.map((d) => d.registrations)} dates={view.days.map((d) => d.date)} />
          <LineChart title="出图" unit="张" values={view.days.map((d) => d.imagesTotal)} dates={view.days.map((d) => d.date)} detail={(i) => opsLine(view.days[i]!.images)} />
          <LineChart title="消耗积分" unit="积分" values={view.days.map((d) => d.credits)} dates={view.days.map((d) => d.date)} />
        </div>
      </section>

      <section className="adm-block">
        <header className="adm-block-head adm-block-head-row">
          <div><h2>各档位人数</h2><p>共 {int(data.totalUsers ?? view.planTotal)} 个账号。</p></div>
          <Btn variant="quiet" className="adm-mini" onClick={onOpenUsers}>去用户页</Btn>
        </header>
        <div className="adm-planbars">
          {PLAN_IDS.map((p, i) => {
            const n = data.plans[p] ?? 0;
            const share = view.planTotal ? n / view.planTotal : 0;
            return (
              <div key={p} className={`adm-planbar is-${p} ${n === 0 ? 'is-zero' : ''}`} style={{ ['--w' as string]: share, ['--d' as string]: i } as CSSProperties} data-plan={p}>
                <span className="adm-planbar-name">{PLAN_NAME[p]}</span>
                <span className="adm-planbar-track"><i /></span>
                <span className="adm-planbar-num num">{int(n)}<small>{view.planTotal ? `${Math.round(share * 100)}%` : ''}</small></span>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

function StatCard({ i, label, value, note, testId }: { i: number; label: string; value: number; note: string; testId: string }) {
  return (
    <div className="adm-card" style={{ ['--d' as string]: i } as CSSProperties} data-stat={testId}>
      <span className="adm-card-label">{label}</span>
      <span className="adm-card-value num"><CountUp value={value} /></span>
      <span className="adm-card-note" title={note}>{note}</span>
    </div>
  );
}

/** 数字从 0 滚到目标值（0.7 s 五次缓出） */
function CountUp({ value }: { value: number }) {
  const [shown, setShown] = useState(0);
  useEffect(() => {
    let raf = 0;
    const start = performance.now();
    const tick = (t: number) => {
      const k = Math.min(1, (t - start) / 700);
      const e = 1 - Math.pow(1 - k, 5);
      setShown(Math.round(value * e));
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{int(shown)}</>;
}

/** 好读的纵轴上限：1、2、5 × 10^n */
function niceMax(v: number): number {
  if (v <= 4) return 4;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

function LineChart({ title, unit, values, dates, detail }: { title: string; unit: string; values: number[]; dates: string[]; detail?: (i: number) => string }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(320);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => { if (e) setW(Math.max(200, Math.round(e.contentRect.width))); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const h = 150, padL = 34, padR = 10, padT = 12, padB = 22;
  const n = values.length;
  const max = niceMax(Math.max(0, ...values));
  const x = (i: number) => padL + (n <= 1 ? 0 : (i / (n - 1)) * (w - padL - padR));
  const y = (v: number) => padT + (1 - v / max) * (h - padT - padB);
  const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const area = `${line}L${x(n - 1).toFixed(1)},${y(0)}L${x(0).toFixed(1)},${y(0)}Z`;
  const total = values.reduce((a, b) => a + b, 0);
  const last = values[n - 1] ?? 0;
  const pick = (clientX: number) => {
    const r = wrap.current?.getBoundingClientRect();
    if (!r || n < 1) return;
    const i = Math.round(((clientX - r.left - padL) / (w - padL - padR)) * (n - 1));
    setHover(Math.max(0, Math.min(n - 1, i)));
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    setHover((cur) => Math.max(0, Math.min(n - 1, (cur ?? n - 1) + (e.key === 'ArrowRight' ? 1 : -1))));
  };
  const md = (s: string) => s.slice(5).replace('-', '/');
  const gid = `adm-grad-${title}`;

  return (
    <figure className="adm-chart" data-chart={title}>
      <figcaption>
        <strong>{title}</strong>
        <span className="num">30 天共 {int(total)} {unit}</span>
      </figcaption>
      <div
        ref={wrap} className="adm-chart-plot" tabIndex={0} role="img" aria-label={`${title}近 30 天折线，共 ${total} ${unit}，今天 ${last} ${unit}`}
        onPointerMove={(e) => pick(e.clientX)} onPointerLeave={() => setHover(null)} onKeyDown={onKey} onBlur={() => setHover(null)}
      >
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
          <defs>
            <linearGradient id={gid} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="var(--accent)" stopOpacity="0.22" />
              <stop offset="1" stopColor="var(--accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[0, 0.5, 1].map((k) => (
            <g key={k}>
              <line className="adm-chart-grid" x1={padL} x2={w - padR} y1={y(max * k)} y2={y(max * k)} />
              <text className="adm-chart-tick" x={padL - 6} y={y(max * k) + 3.5} textAnchor="end">{int(max * k)}</text>
            </g>
          ))}
          <text className="adm-chart-tick" x={x(0)} y={h - 6} textAnchor="start">{md(dates[0] ?? '')}</text>
          <text className="adm-chart-tick" x={x(n - 1)} y={h - 6} textAnchor="end">今天</text>
          <path className="adm-chart-area" d={area} fill={`url(#${gid})`} />
          <path className="adm-chart-line" d={line} pathLength={1} />
          <circle className="adm-chart-last" cx={x(n - 1)} cy={y(last)} r={4} />
          {hover !== null && (
            <g className="adm-chart-hover">
              <line x1={x(hover)} x2={x(hover)} y1={padT} y2={h - padB} />
              <circle cx={x(hover)} cy={y(values[hover] ?? 0)} r={5} />
            </g>
          )}
        </svg>
        {hover !== null && (
          <div className={`adm-chart-tip ${x(hover) > w * 0.6 ? 'is-left' : ''}`} style={{ left: x(hover), top: y(values[hover] ?? 0) } as CSSProperties} role="status">
            <span>{md(dates[hover] ?? '')}</span>
            <b className="num">{int(values[hover] ?? 0)} {unit}</b>
            {detail && (values[hover] ?? 0) > 0 && <small>{detail(hover)}</small>}
          </div>
        )}
      </div>
    </figure>
  );
}
