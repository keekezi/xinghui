// 画布：本批任务与结果。没有任务时渲染包 A 的空状态。
// 暗房版张数少时把图铺满可用空间（按容器尺寸算出每张的宽度）；影楼版和张数多时是可滚动的网格。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Btn } from '../components/controls';
import { shell } from '../shell';
import type { Id, Job } from './types';
import { openDialog, t2i } from './state';
import { clearFinished, countJobs } from './queue';
import { CanvasEmpty } from './Onboarding';
import { JobCard } from './JobCard';
import { QueueBadge } from './QueuePanel';
import { Icon } from './ui';
import './canvas.css';

/** 铺满模式最多几张；再多就滚动 */
const FIT_MAX = 6;
const GAP = 12;

/** 在 W×H 里放 n 张宽高比为 ar 的图，每张最宽能到多少 */
function bestFit(n: number, ar: number, W: number, H: number): { cols: number; width: number } {
  let best = { cols: 1, width: 0 };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const w = Math.min((W - GAP * (cols - 1)) / cols, ((H - GAP * (rows - 1)) / rows) * ar);
    if (w > best.width) best = { cols, width: w };
  }
  return { cols: best.cols, width: Math.max(80, Math.floor(best.width)) };
}

export function Canvas(): ReactNode {
  const jobs = t2i.use((s) => s.jobs);
  const assets = t2i.use((s) => s.assets);
  const theme = shell.use((s) => s.theme);
  const [whole, setWhole] = useState(false);
  const [picks, setPicks] = useState<Id[] | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });

  // 成片对应的资产进了回收站或被删掉，就不再占画布
  const liveIds = useMemo(() => {
    const set = new Set<Id>();
    for (const a of assets) if (!a.trashedAt) set.add(a.id);
    return set;
  }, [assets]);

  const { shown, batches, total } = useMemo(() => {
    const live = jobs.filter((j) => j.status !== 'done' || (j.assetId ? liveIds.has(j.assetId) : !!j.orphan));
    const groups = new Map<Id, Job[]>();
    for (const j of live) {
      const g = groups.get(j.batchId);
      if (g) g.push(j); else groups.set(j.batchId, [j]);
    }
    const ordered = [...groups.values()].map((g) => g.slice().sort((a, b) => a.index - b.index));
    return { shown: whole ? ordered.flat() : ordered[0] ?? [], batches: ordered.length, total: live.length };
  }, [jobs, liveIds, whole]);

  const n = shown.length;
  // 暗房版 6 张以内铺满画布；影楼版结果卡片矮，只在一两张时按卡片高度放，免得图被卡片下沿裁掉
  const fit = n > 0 && n <= (theme === 'darkroom' ? FIT_MAX : 2) && box.w >= 520 && box.h >= 200;

  useEffect(() => {
    const el = grid.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setBox({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, [n === 0]);

  // 只有一批时「本次全部」没有意义
  useEffect(() => { if (batches <= 1 && whole) setWhole(false); }, [batches, whole]);

  if (!n) return <CanvasEmpty />;

  const doneIds = shown.filter((j) => j.status === 'done' && j.assetId).map((j) => j.assetId!);
  const counts = countJobs(shown);
  const busy = counts.running + counts.queued > 0;
  const ended = jobs.some((j) => j.status === 'done' || j.status === 'cancelled');

  const first = shown[0]!.params.ratio;
  const layout = fit ? bestFit(n, first.w / first.h, box.w, box.h) : null;
  const large = fit && n <= 4;

  const toggle = (id: Id) => {
    const cur = picks ?? [];
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    if (next.length >= 2) {
      setPicks(null);
      openDialog({ type: 'compare', a: next[0]!, b: next[1]! });
    } else setPicks(next);
  };

  return (
    <section className={`t2i-canvas ${busy ? 'is-busy' : ''}`} aria-label="本次结果">
      <header className="t2i-canvas-head">
        <h3>{whole ? '本次全部' : '本批结果'}<span className="num">{n} 张</span></h3>
        {batches > 1 && (
          <button type="button" className="t2i-canvas-switch" onClick={() => setWhole((v) => !v)}>
            {whole ? '只看最新一批' : `看本次全部 ${total} 张`}
          </button>
        )}
        <span className="t2i-canvas-gap" />
        <QueueBadge />
        {picks ? (
          <>
            <span className="t2i-canvas-tip">点两张成片进对比（已选 {picks.length}）</span>
            <Btn variant="quiet" onClick={() => setPicks(null)}>不比了</Btn>
          </>
        ) : (
          <>
            {doneIds.length >= 2 && <Btn variant="quiet" onClick={() => setPicks([])}><Icon name="compare" size={14} />对比</Btn>}
            {doneIds.length >= 1 && <Btn variant="quiet" onClick={() => openDialog({ type: 'export', ids: doneIds })}><Icon name="download" size={14} />{doneIds.length > 1 ? `全部下载（${doneIds.length}）` : '下载'}</Btn>}
            {ended && <Btn variant="quiet" title="把已完成、已取消的任务从画布上清掉，图还在「我的资产」里" onClick={() => clearFinished()}>清空画布</Btn>}
          </>
        )}
      </header>
      <div
        ref={grid} className={`t2i-canvas-grid ${fit ? 'is-fit' : 'is-flow'}`} data-n={Math.min(n, 9)}
        style={layout ? ({ ['--cols' as string]: layout.cols, ['--cw' as string]: `${layout.width}px` } as CSSProperties) : undefined}
      >
        {shown.map((j) => (
          <JobCard key={j.id} job={j} large={large} pick={picks && j.assetId ? { picked: picks.includes(j.assetId), toggle } : undefined} />
        ))}
      </div>
    </section>
  );
}
