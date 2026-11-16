// 用量页：今日与累计张数、各档位、失败与取消、最近 30 天每日柱状图（纯 CSS）、平均耗时、备用模型占比、
// 点数（为以后计费留的口子：现在每张 1 点，只记账不扣费）、最近流水与 CSV 导出。
// 数字来源：t2i.today / t2i.totals 是底座实时汇总的；30 天明细和流水从库里读，today 一变就重读。
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { TIERS, TIER_LABEL } from '../api';
import type { Tier } from '../api';
import { Btn } from '../components/controls';
import { ledgerBetween } from './db';
import { downloadLedgerCsv } from './exporter';
import { openDialog, setTab, t2i, toast } from './state';
import type { LedgerEntry, LedgerStatus, UsageDay } from './types';
import { UNIT_COST, recentDays } from './usage';
import { Card, Empty, Icon, Select, bytesText, timeText } from './ui';
import './ledger.css';

const DAY = 86400000;
const STATUS: Record<LedgerStatus, { name: string; cls: string }> = {
  ok: { name: '成功', cls: 'is-ok' },
  failed: { name: '失败', cls: 'is-warn' },
  cancelled: { name: '已取消', cls: '' },
};
type Range = 'today' | '7' | '30' | 'all';
const RANGES: readonly { id: Range; label: string }[] = [
  { id: 'today', label: '今天' }, { id: '7', label: '最近 7 天' }, { id: '30', label: '最近 30 天' }, { id: 'all', label: '全部' },
];

const secText = (ms: number) => (ms > 0 ? `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} 秒` : '—');
const pctText = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—');
/** 'YYYY-MM-DD' → '11-15' */
const shortDay = (day: string) => day.slice(5);

function Stat({ label, value, unit, note, hero }: { label: string; value: ReactNode; unit?: string; note?: ReactNode; hero?: boolean }): ReactNode {
  return (
    <div className={`t2i-stat ${hero ? 'is-hero' : ''}`}>
      <span className="t2i-stat-label">{label}</span>
      <span className="t2i-stat-value num">{value}{unit && <small>{unit}</small>}</span>
      {note && <span className="t2i-stat-note">{note}</span>}
    </div>
  );
}

/** 最近 30 天每日成功张数。一个系列，一种颜色；悬停或聚焦看当天明细；可切到表格 */
function DayChart({ days }: { days: UsageDay[] }): ReactNode {
  const [table, setTable] = useState(false);
  const max = Math.max(1, ...days.map((d) => d.ok));
  const total = days.reduce((n, d) => n + d.ok, 0);
  const last = days.length - 1;
  const nonZero = days.filter((d) => d.ok + d.failed + d.cancelled > 0).reverse();
  return (
    <Card
      title="最近 30 天每日成功张数" className="t2i-usage-chart"
      action={<button type="button" className="t2i-link" aria-pressed={table} onClick={() => setTable((v) => !v)}><Icon name={table ? 'usage' : 'grid'} size={12} />{table ? '看柱状图' : '看表格'}</button>}
    >
      {total === 0 && !table ? (
        <p className="t2i-usage-none">这 30 天还没有成功出图的记录。</p>
      ) : table ? (
        <div className="t2i-table-wrap is-tall">
          <table className="t2i-table">
            <thead><tr><th>日期</th><th className="r">成功</th><th className="r">失败</th><th className="r">取消</th><th className="r">点数</th><th className="r">平均耗时</th></tr></thead>
            <tbody>
              {nonZero.length === 0 && <tr><td colSpan={6} className="t2i-table-none">这 30 天没有记录</td></tr>}
              {nonZero.map((d) => (
                <tr key={d.day}><td className="num">{d.day}</td><td className="num r">{d.ok}</td><td className="num r">{d.failed}</td><td className="num r">{d.cancelled}</td><td className="num r">{d.units}</td><td className="num r">{d.ok ? secText(d.msTotal / d.ok) : '—'}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="t2i-bars" role="img" aria-label={`最近 30 天共成功 ${total} 张，单日最多 ${max} 张`}>
          <div className="t2i-bars-scale num" aria-hidden="true"><span>{max}</span><span>{max > 1 ? Math.round(max / 2) : ''}</span><span>0</span></div>
          <div className="t2i-bars-plot">
            {days.map((d, i) => (
              <div key={d.day} className={`t2i-bar ${i === last ? 'is-today' : ''} ${i > last - 6 ? 'is-right' : ''}`} tabIndex={0} style={{ ['--h' as string]: d.ok / max, ['--i' as string]: i } as CSSProperties}>
                <i className={d.ok === 0 ? 'is-zero' : ''} />
                {(d.ok === max && d.ok > 0) || (i === last && d.ok > 0) ? <b className="num">{d.ok}</b> : null}
                <span className="t2i-bar-tip">
                  <strong className="num">{d.day}{i === last ? '（今天）' : ''}</strong>
                  <span className="num">成功 {d.ok} 张</span>
                  <span className="num">失败 {d.failed} · 取消 {d.cancelled}</span>
                  {d.ok > 0 && <span className="num">平均 {secText(d.msTotal / d.ok)}</span>}
                </span>
                {(i === last || (last - i) % 7 === 0) && <em className="num">{i === last ? '今天' : shortDay(d.day)}</em>}
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

export function UsagePage(): ReactNode {
  const today = t2i.use((s) => s.today);
  const totals = t2i.use((s) => s.totals);
  const storage = t2i.use((s) => s.storage);
  const ready = t2i.use((s) => s.ready);
  const [days, setDays] = useState<UsageDay[]>([]);
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [range, setRange] = useState<Range>('30');
  const [exporting, setExporting] = useState(false);

  // today 是底座每记一条流水就换的对象：跟着它重读明细
  useEffect(() => {
    if (!ready) return;
    let alive = true;
    recentDays(30).then((d) => { if (alive) setDays(d); }).catch(() => { /* 读不到就只显示实时汇总 */ });
    const now = Date.now();
    ledgerBetween(now - 7 * DAY, now + DAY)
      .then((rows) => { if (alive) setLedger(rows.slice().sort((a, b) => b.at - a.at).slice(0, 50)); })
      .catch(() => { /* 同上 */ });
    return () => { alive = false; };
  }, [ready, today]);

  const month = useMemo(() => {
    let ok = 0, failed = 0, cancelled = 0, ms = 0, fallback = 0;
    for (const d of days) { ok += d.ok; failed += d.failed; cancelled += d.cancelled; ms += d.msTotal; fallback += d.fallback; }
    return { ok, failed, cancelled, avgMs: ok ? ms / ok : 0, fallback };
  }, [days]);

  const exportCsv = async () => {
    if (exporting) return;
    const now = new Date();
    const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const from = range === 'today' ? day0 : range === '7' ? day0 - 6 * DAY : range === '30' ? day0 - 29 * DAY : 0;
    setExporting(true);
    try { await downloadLedgerCsv(from, Date.now() + 1000); } catch { toast('流水没导出来，请再试一次'); } finally { setExporting(false); }
  };

  const tried = totals.ok + totals.failed + totals.cancelled;
  if (ready && tried === 0 && today.ok + today.failed + today.cancelled === 0) {
    return (
      <div className="t2i-usage is-empty">
        <Empty icon="usage" title="还没有出图记录" desc="每一次生成，成功、失败、取消都会记一条流水，这里按天汇总。" action={{ label: '去创作', onClick: () => setTab('create') }} />
      </div>
    );
  }

  const tierMax = Math.max(1, ...TIERS.map((t) => totals.byTier[t]));
  const full = storage.quota > 0 ? storage.usage / storage.quota : 0;

  return (
    <div className="t2i-usage">
      <header className="t2i-usage-head">
        <div>
          <h2>用量</h2>
          <p>每次生成记一条流水，成功才计点数。取消的请求上游可能仍然计费，对账时单独看「取消」一栏。</p>
        </div>
        <div className="t2i-usage-export">
          <Select value={range} options={RANGES} onChange={setRange} label="导出范围" />
          <Btn disabled={exporting} onClick={() => { void exportCsv(); }}><Icon name="download" size={14} />{exporting ? '导出中…' : '导出流水 CSV'}</Btn>
        </div>
      </header>

      <section className="t2i-stats" aria-label="今日与累计">
        <Stat hero label="今日成功" value={today.ok} unit="张" note={<>失败 {today.failed} · 取消 {today.cancelled}</>} />
        <Stat label="累计成功" value={totals.ok} unit="张" note={totals.days ? `${totals.days} 天有记录` : undefined} />
        <Stat label="累计失败" value={totals.failed} unit="次" note={`成功率 ${pctText(totals.ok, totals.ok + totals.failed)}`} />
        <Stat label="累计取消" value={totals.cancelled} unit="次" note="不计点数" />
        <Stat label="平均耗时" value={secText(month.avgMs)} note="最近 30 天成功的图" />
        <Stat label="备用模型出图" value={pctText(month.fallback, month.ok)} note={`最近 30 天 ${month.fallback} 张`} />
      </section>

      <DayChart days={days} />

      <div className="t2i-usage-cols">
        <Card title="各档位张数与点数" className="t2i-usage-tiers">
          <div className="t2i-table-wrap">
            <table className="t2i-table">
              <thead><tr><th>档位</th><th className="r">今日</th><th className="r">累计</th><th>占比</th><th className="r">每张点数</th><th className="r">累计点数</th></tr></thead>
              <tbody>
                {TIERS.map((t: Tier) => (
                  <tr key={t}>
                    <td>{TIER_LABEL[t]}</td>
                    <td className="num r">{today.byTier[t]}</td>
                    <td className="num r">{totals.byTier[t]}</td>
                    <td><div className="t2i-td-bar"><span className="t2i-share" style={{ ['--w' as string]: totals.byTier[t] / tierMax } as CSSProperties}><i /></span><span className="num">{pctText(totals.byTier[t], totals.ok)}</span></div></td>
                    <td className="num r">{UNIT_COST[t]}</td>
                    <td className="num r">{totals.byTier[t] * UNIT_COST[t]}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr><td>合计</td><td className="num r">{today.ok}</td><td className="num r">{totals.ok}</td><td /><td /><td className="num r">{totals.units}</td></tr>
              </tfoot>
            </table>
          </div>
          <p className="t2i-usage-note">
            <Icon name="info" size={12} />
            <span>点数现在只记账：每张成功的图按档位记点（目前各档都是 1 点），失败和取消记 0。还没有接入额度和扣费，接入后余额与套餐会显示在这里。今日已用 <b className="num">{today.units}</b> 点。</span>
          </p>
        </Card>

        <Card title="存储" className="t2i-usage-storage" action={<button type="button" className="t2i-link" onClick={() => openDialog({ type: 'storage' })}>管理存储与备份</button>}>
          <div className={`t2i-cap ${full >= 0.8 ? 'is-warn' : ''}`}>
            <span className="t2i-cap-track"><i style={{ transform: `scaleX(${Math.min(1, full)})` }} /></span>
            <p className="t2i-cap-text num">
              资产占用 {bytesText(storage.assetBytes)}
              {storage.quota > 0 ? <> · 浏览器已用 {bytesText(storage.usage)} / {bytesText(storage.quota)}（{Math.round(full * 100)}%）</> : ' · 浏览器没有给出配额'}
            </p>
            {full >= 0.8 && <p className="t2i-cap-warn"><Icon name="warn" size={12} />空间快满了，新图可能存不进资产库。先导出备份，再做瘦身或清回收站。</p>}
          </div>
        </Card>
      </div>

      <Card title="最近流水" className="t2i-usage-ledger" action={<span className="t2i-usage-ledger-note">最近 7 天里最新的 {ledger.length} 条；全部请导出 CSV</span>}>
        {ledger.length === 0 ? (
          <p className="t2i-usage-none">最近 7 天没有流水。</p>
        ) : (
          <div className="t2i-table-wrap is-tall">
            <table className="t2i-table">
              <thead><tr><th>时间</th><th>结果</th><th>档位</th><th>模型</th><th className="r">耗时</th><th className="r">点数</th></tr></thead>
              <tbody>
                {ledger.map((e) => (
                  <tr key={e.id}>
                    <td className="num">{timeText(e.at)}</td>
                    <td><span className={`t2i-badge ${STATUS[e.status].cls}`}>{STATUS[e.status].name}</span>{e.errorCode && e.status === 'failed' ? <span className="t2i-ledger-code">{e.errorCode}</span> : null}</td>
                    <td>{TIER_LABEL[e.tier]}</td>
                    <td className="t2i-ledger-model"><span className="t2i-ledger-mname" title={e.model || undefined}>{e.model || '—'}</span>{' '}{e.fallback && <span className="t2i-badge">备用</span>}{e.source === 'aigen' && <span className="t2i-badge" title="旧版修图工作台里「AI 生图」出的">AI 生图</span>}{e.source === 'mretouch' && <span className="t2i-badge" title="在修图工作台用模型修图出的">模型修图</span>}</td>
                    <td className="num r">{secText(e.ms)}</td>
                    <td className="num r">{e.units}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
