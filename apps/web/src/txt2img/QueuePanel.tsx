// 生成队列：影楼版右栏的队列卡片（QueuePanel）、暗房版与窄屏的浮层（QueueDialog）、读数（QueueBadge）。
import type { ReactNode } from 'react';
import { Btn, Segmented } from '../components/controls';
import type { Job } from './types';
import { closeDialog, openDialog, setPrefs, t2i, toast } from './state';
import { again, cancelAll, cancelJob, clearFinished, countJobs, estimateMs, retryFailed, retryJob, setPaused } from './queue';
import { useNow } from './AssetCard';
import { Card, Dialog, Empty, Icon, IconBtn } from './ui';
import './canvas.css';

const CANCEL_ALL_TIP = '进行中和排队的都停掉。已发出的请求上游可能仍然计费';
const CONCURRENCY = [{ id: '1', label: '1' }, { id: '2', label: '2' }, { id: '3', label: '3' }, { id: '4', label: '4' }] as const;

function countsText(c: { running: number; queued: number; failed: number }): string {
  const parts: string[] = [];
  if (c.running) parts.push(`进行 ${c.running}`);
  if (c.queued) parts.push(`排队 ${c.queued}`);
  if (c.failed) parts.push(`失败 ${c.failed}`);
  return parts.join(' · ');
}

function Row({ job, now }: { job: Job; now: number }): ReactNode {
  const est = Math.max(3000, estimateMs());
  const prompt = job.params.prompt;
  let state: ReactNode;
  let act: ReactNode = null;
  if (job.status === 'queued') {
    state = <>排队中 · 已等 {Math.max(0, Math.round((now - job.queuedAt) / 1000))} 秒</>;
    act = <IconBtn icon="close" label="取消这张（还没发出，不计费）" onClick={() => cancelJob(job.id)} />;
  } else if (job.status === 'running') {
    const used = Math.max(0, now - (job.startedAt || now));
    state = <>{used > est * 2 ? '比平时慢，仍在等待' : '显影中'} · {Math.floor(used / 1000)} 秒 / 约 {Math.round(est / 1000)} 秒</>;
    act = <IconBtn icon="close" label="取消这张。已发出的请求上游可能仍然计费" onClick={() => cancelJob(job.id)} />;
  } else if (job.status === 'saving') {
    state = <>正在存进资产库</>;
  } else if (job.status === 'failed') {
    state = <>{job.error?.message || '生成失败'}</>;
    act = <IconBtn icon="retry" label="重试" onClick={() => retryJob(job.id)} />;
  } else {
    state = <>已取消</>;
    act = <IconBtn icon="retry" label="重新排一张" onClick={() => { again(job.params, 1).catch(() => toast('没能加入队列')); }} />;
  }
  return (
    <li className={`t2i-q-row is-${job.status}`}>
      <span className="t2i-q-dot" aria-hidden="true" />
      <div className="t2i-q-text">
        <span className="t2i-q-prompt" title={prompt}>{prompt}</span>
        <span className="t2i-q-state num">{state}</span>
      </div>
      {act}
    </li>
  );
}

/** 队列的正文：读数、整体操作、任务列表。卡片和浮层共用 */
function QueueBody(): ReactNode {
  const jobs = t2i.use((s) => s.jobs);
  const paused = t2i.use((s) => s.paused);
  const concurrency = t2i.use((s) => s.prefs.concurrency);
  const c = countJobs(jobs);
  const open = jobs.filter((j) => j.status !== 'done');
  const live = c.running + c.queued > 0;
  const now = useNow(live);
  const ended = jobs.some((j) => j.status === 'done' || j.status === 'cancelled');

  return (
    <div className="t2i-queue">
      <div className={`t2i-q-stats ${live ? 'is-live' : ''}`}>
        <div><b className="num">{c.running}</b><span>进行</span></div>
        <div><b className="num">{c.queued}</b><span>排队</span></div>
        <div className={c.failed ? 'is-bad' : ''}><b className="num">{c.failed}</b><span>失败</span></div>
        <div><b className="num">{c.done}</b><span>完成</span></div>
      </div>
      {paused && <p className="t2i-q-note"><Icon name="pause" size={12} />已暂停：进行中的会跑完，排队的先不发。</p>}
      <div className="t2i-q-acts">
        <Btn onClick={() => setPaused(!paused)} disabled={!live && !paused}><Icon name={paused ? 'play' : 'pause'} size={14} />{paused ? '继续' : '暂停'}</Btn>
        <Btn onClick={() => cancelAll()} disabled={!live} title={CANCEL_ALL_TIP}><Icon name="stop" size={14} />全部取消</Btn>
        {c.failed > 0 && <Btn onClick={() => retryFailed()}><Icon name="retry" size={14} />全部重试</Btn>}
        {ended && <Btn variant="quiet" title="把已完成、已取消的任务从列表里清掉，图还在「我的资产」里" onClick={() => clearFinished()}>清掉已结束</Btn>}
      </div>
      {open.length ? (
        <ul className="t2i-q-list">{open.map((j) => <Row key={j.id} job={j} now={now} />)}</ul>
      ) : (
        <Empty icon="check" title="队列是空的" desc={c.done ? `本次已出 ${c.done} 张，都在「我的资产」里。` : '点「生成」后任务会排在这里。'} />
      )}
      <div className="t2i-q-conc">
        <span>同时出图</span>
        <Segmented label="同时出图数" value={String(Math.min(4, Math.max(1, concurrency))) as '1' | '2' | '3' | '4'} options={CONCURRENCY} onChange={(v) => setPrefs({ concurrency: Number(v) })} />
      </div>
    </div>
  );
}

/** 影楼版右栏的队列卡片 */
export function QueuePanel(): ReactNode {
  return <Card title="队列" className="t2i-queue-card"><QueueBody /></Card>;
}

/** 暗房版与窄屏：点读数后的浮层 */
export function QueueDialog(): ReactNode {
  return <Dialog title="生成队列" size="sm" className="t2i-queue-dialog" onClose={closeDialog}><QueueBody /></Dialog>;
}

/** 「进行 2 · 排队 5」读数，点了开 QueueDialog */
export function QueueBadge(): ReactNode {
  const jobs = t2i.use((s) => s.jobs);
  const paused = t2i.use((s) => s.paused);
  const c = countJobs(jobs);
  const text = countsText(c);
  const live = c.running + c.queued > 0;
  return (
    <button
      type="button" className={`t2i-q-badge ${live ? 'is-live' : ''} ${c.failed ? 'has-failed' : ''} ${paused ? 'is-paused' : ''}`}
      title="看生成队列" onClick={() => openDialog({ type: 'queue' })}
    >
      <span className="t2i-q-pulse" aria-hidden="true" />
      <span className="num">{paused ? `已暂停${text ? ' · ' + text : ''}` : text || '队列空闲'}</span>
    </button>
  );
}
