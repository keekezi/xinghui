// 任务卡片：排队、显影中、入库中、成片、失败、已取消。
// 上游不给真实进度：进度条按预计耗时走到 95% 停住，文案只写已用秒数和「约 N 秒」。
import type { CSSProperties, ReactNode } from 'react';
import { TIER_LABEL } from '../api';
import { Btn } from '../components/controls';
import type { Id, Job } from './types';
import { openDialog, t2i, toast } from './state';
import { again, cancelJob, estimateMs, retryJob } from './queue';
import { downloadBlob } from './exporter';
import { useImageUrl, useOrphanUrl, useThumbUrl } from './urls';
import { favWithCatch, oneMore, quickDownload, regenFromImage, reuseParams, trashWithCatch, useNow, copyText } from './AssetCard';
import { Icon, IconBtn, Menu } from './ui';
import './canvas.css';

const CANCEL_TIP = '取消这张。已发出的请求上游可能仍然计费';

/** 显影的四个阶段，按预计进度切换 */
const PHASES = [
  { until: 0.14, text: '构图中' },
  { until: 0.42, text: '曝光中' },
  { until: 0.82, text: '显影中' },
  { until: 9, text: '定影中' },
] as const;

const DONE_MENU = [
  { id: 'reuse', label: '微调重生成', icon: 'edit' },
  { id: 'ref', label: '以图再生', icon: 'image' },
  { id: 'copy', label: '复制提示词', icon: 'copy' },
  { id: 'export', label: '导出设置…', icon: 'download' },
  { id: 'trash', label: '移到回收站', icon: 'trash', danger: true },
] as const;

export interface JobPick { picked: boolean; toggle: (assetId: Id) => void }

/**
 * job：任务。large：成片用底片而不是缩略图（画布上张数少、图大时）。
 * pick：画布处在「挑两张对比」状态时传入，点成片改为勾选。
 */
export function JobCard({ job, large, pick }: { job: Job; large?: boolean; pick?: JobPick }): ReactNode {
  const live = job.status === 'queued' || job.status === 'running' || job.status === 'saving';
  const now = useNow(live);
  const asset = t2i.use((s) => (job.assetId ? s.assets.find((a) => a.id === job.assetId) : undefined));
  const ahead = t2i.use((s) => {
    if (job.status !== 'queued') return 0;
    let n = 0;
    for (const j of s.jobs) if (j.status === 'queued' && j.queuedAt <= job.queuedAt && j.id !== job.id) n++;
    return n;
  });
  const paused = t2i.use((s) => s.paused);
  const thumb = useThumbUrl(job.assetId);
  const full = useImageUrl(large && job.assetId ? job.assetId : null);
  const orphan = useOrphanUrl(job.orphan ? job.id : null);

  const r = job.params.ratio;
  const style = { ['--ar' as string]: r.w / r.h } as CSSProperties;
  const head = job.params.prompt.slice(0, 40);

  if (job.status === 'queued') {
    const waited = Math.max(0, Math.round((now - job.queuedAt) / 1000));
    return (
      <article className="t2i-job is-queued" style={style} aria-label={`排队中：${head}`}>
        <div className="t2i-job-wait">
          <span className="t2i-job-dots" aria-hidden="true"><i /><i /><i /></span>
          <strong>{paused ? '已暂停' : '排队中'}</strong>
          <span className="num">{paused ? '点继续后开始' : `前面还有 ${ahead} 张`} · 已等 {waited} 秒</span>
        </div>
        <IconBtn icon="close" label="取消这张（还没发出，不计费）" className="t2i-job-x" onClick={() => cancelJob(job.id)} />
      </article>
    );
  }

  if (job.status === 'running' || job.status === 'saving') {
    const est = Math.max(3000, estimateMs());
    const used = Math.max(0, now - (job.startedAt || now));
    const p = job.status === 'saving' ? 1 : Math.min(0.95, used / est);
    const slow = job.status === 'running' && used > est * 2;
    const phase = job.status === 'saving' ? '正在存进资产库' : PHASES.find((x) => used / est < x.until)!.text;
    return (
      <article className={`t2i-job is-running ${slow ? 'is-slow' : ''}`} style={style} aria-label={`生成中：${head}`}>
        <div className="t2i-job-bath" aria-hidden="true"><i className="t2i-job-blob a" /><i className="t2i-job-blob b" /><i className="t2i-job-blob c" /><i className="t2i-job-sweep" /><i className="t2i-job-grain" /></div>
        <span className="t2i-job-frame" aria-hidden="true" />
        <div className="t2i-job-run">
          <span className="t2i-job-ring" style={{ ['--p' as string]: p } as CSSProperties} aria-hidden="true">
            <b className="num">{Math.floor(used / 1000)}</b>
            <small>秒</small>
          </span>
          <strong key={phase} className="t2i-job-phase">{phase}</strong>
          <span className="num">{slow ? '比平时慢，仍在等待' : `约 ${Math.round(est / 1000)} 秒`}{job.attempts > 1 ? ' · 第 2 次尝试' : ''}</span>
        </div>
        <span className="t2i-job-bar" aria-hidden="true"><i style={{ transform: `scaleX(${p})` }} /></span>
        {job.status === 'running' && <IconBtn icon="close" label={CANCEL_TIP} className="t2i-job-x" onClick={() => cancelJob(job.id)} />}
      </article>
    );
  }

  if (job.status === 'failed') {
    return (
      <article className="t2i-job is-failed" style={style} aria-label={`生成失败：${head}`}>
        <div className="t2i-job-msg">
          <span className="t2i-job-ico"><Icon name="warn" size={18} /></span>
          <strong>没出来</strong>
          <p>{job.error?.message || '生成失败，可以再试一次。'}</p>
          <Btn onClick={() => retryJob(job.id)}><Icon name="retry" size={14} />重试</Btn>
        </div>
      </article>
    );
  }

  if (job.status === 'cancelled') {
    return (
      <article className="t2i-job is-cancelled" style={style} aria-label={`已取消：${head}`}>
        <div className="t2i-job-msg">
          <span className="t2i-job-ico"><Icon name="stop" size={18} /></span>
          <strong>已取消</strong>
          <Btn variant="quiet" onClick={() => { again(job.params, 1).catch(() => toast('没能加入队列')); }}><Icon name="retry" size={14} />重新排一张</Btn>
        </div>
      </article>
    );
  }

  // 成片
  const src = full.url ?? thumb ?? orphan;
  const tier = job.params.tier;
  if (!asset) {
    // 没能入库的成片：只在本次会话的内存里
    return (
      <article className="t2i-job is-done is-orphan" style={style}>
        {src ? <img className="t2i-job-img" src={src} alt={head} draggable={false} /> : <span className="t2i-job-ph" />}
        <div className="t2i-job-tags"><span className="t2i-badge is-warn">没存进资产库</span></div>
        <div className="t2i-job-acts is-always">
          {job.orphan && <Btn variant="primary" onClick={() => downloadBlob(job.orphan!.blob, `星绘-${job.id}.png`)}><Icon name="download" size={14} />立即下载</Btn>}
        </div>
      </article>
    );
  }
  const ids = [asset.id];
  const menu = (id: string) => {
    if (id === 'reuse') void reuseParams(asset);
    else if (id === 'ref') void regenFromImage(asset);
    else if (id === 'copy') void copyText(asset.params.prompt, '提示词已复制');
    else if (id === 'export') openDialog({ type: 'export', ids });
    else if (id === 'trash') void trashWithCatch(ids);
  };
  return (
    <article className={`t2i-job is-done ${pick ? 'is-picking' : ''} ${pick?.picked ? 'is-picked' : ''} ${asset.favorite ? 'is-fav' : ''}`} style={style}>
      <button
        type="button" className="t2i-job-shot" aria-label={pick ? `选这张对比：${asset.title}` : `看大图：${asset.title}`} aria-pressed={pick ? pick.picked : undefined}
        onClick={() => (pick ? pick.toggle(asset.id) : openDialog({ type: 'viewer', assetId: asset.id, scope: 'batch' }))}
      >
        {src ? <img className="t2i-job-img" src={src} alt="" draggable={false} /> : <span className="t2i-job-ph" />}
      </button>
      <div className="t2i-job-tags">
        {tier !== '1k' && <span className="t2i-badge" title="导出时在本机放大到这个档位">{TIER_LABEL[tier]}</span>}
        {asset.fallback && <span className="t2i-badge is-warn" title="主模型失败后由备用模型生成">备用模型</span>}
        {asset.favorite === 1 && <span className="t2i-job-star"><Icon name="star-fill" size={12} /></span>}
      </div>
      {pick ? (
        <span className="t2i-job-pickmark" aria-hidden="true"><Icon name="check" size={14} /></span>
      ) : (
        <div className="t2i-job-acts">
          <IconBtn icon={asset.favorite ? 'star-fill' : 'star'} label={asset.favorite ? '取消收藏' : '收藏'} active={!!asset.favorite} onClick={() => void favWithCatch(ids)} />
          <IconBtn icon="download" label="下载（按上次的导出设置）" onClick={() => void quickDownload(ids)} />
          <IconBtn icon="retry" label="再来一张" onClick={() => void oneMore(asset)} />
          <Menu label="更多操作" trigger={<Icon name="more" />} items={DONE_MENU} onPick={menu} />
        </div>
      )}
    </article>
  );
}
