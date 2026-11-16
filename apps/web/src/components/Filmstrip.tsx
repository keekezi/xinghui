// 胶片条：两张及以上时出现在看片台下方。缩略图（看过的是成片，没看过的是原片）、
// 当前张的高亮块滑过去（与风格栏一样：Motion Prompt #060，0.25 s 三次缓入缓出）、
// 右上角状态点（等待灰、已预处理空心暖色圈、处理中脉动、就绪暖色、失败红）。点击切换；←/→、Delete 见 useShortcuts。
import { useEffect, useRef, type CSSProperties } from 'react';
import { applyToAll, pickFile, refreshDone, selectPhoto, store, type PhotoStatus } from '../state';
import { mr } from '../mretouch/store';
import { imageStore, urlOf } from '../mretouch/versions';
import type { MJob, MRetouchState } from '../mretouch/types';
import { Btn } from './controls';

type Badge = 'queued' | 'busy' | 'unconfirmed' | 'failed' | 'pending' | 'approved' | 'rejected';
const BADGE_TEXT: Record<Badge, string> = { queued: '模型修图：排队中', busy: '模型修图：进行中', unconfirmed: '模型修图：结果待确认', failed: '模型修图：失败', pending: '模型成片：待审', approved: '模型成片：已通过', rejected: '模型成片：不采用' };
const BADGE_MARK: Partial<Record<Badge, string>> = { approved: '✓', failed: '!', unconfirmed: '?' };

/** 胶片条每格的模型角标：排队（空心）、进行（脉动）、待确认（?）、失败（!）、待审（实心蓝）、已通过（✓）、不采用（灰） */
function badgeOf(id: number, s: Pick<MRetouchState, 'photos'>, jobs: readonly MJob[]): Badge | null {
  const p = s.photos[id];
  let job: MJob | null = null;
  for (let i = jobs.length - 1; i >= 0; i--) if (jobs[i]!.photoId === id) { job = jobs[i]!; break; }
  const newest = p?.versions.reduce((t, v) => Math.max(t, v.createdAt), 0) ?? 0;
  if (job && (job.status === 'queued')) return 'queued';
  if (job && (job.status === 'preparing' || job.status === 'running' || job.status === 'checking')) return 'busy';
  if (job && job.status === 'unconfirmed') return 'unconfirmed';
  if (job && job.status === 'failed' && job.queuedAt >= newest) return 'failed';
  if (!p || !p.versions.length) return null;
  if (p.approvedVersionId) return 'approved';
  if (p.versions.some((v) => v.review === 'pending')) return 'pending';
  return 'rejected';
}

/** 模型修图模式下格子里显示的缩略图：已通过的版本，其次当前版本 */
function modelThumb(id: number, s: Pick<MRetouchState, 'photos'>): string | null {
  const p = s.photos[id];
  if (!p) return null;
  const v = p.versions.find((x) => x.id === p.approvedVersionId) ?? p.versions.find((x) => x.id === p.currentVersionId);
  return v?.thumbKey ? urlOf(v.thumbKey) : null;
}

const STATUS_TEXT: Record<PhotoStatus, string> = { waiting: '等待', prepped: '已预处理', working: '处理中', ready: '就绪', failed: '失败' };

/** 配方停下多久后重拍当前张的成片缩略图（毫秒） */
const SETTLE = 900;

export function Filmstrip() {
  const photos = store.use((s) => s.photos);
  const currentId = store.use((s) => s.currentId);
  const phase = store.use((s) => s.phase);
  const live = store.use((s) => s.engine === 'ready');
  const look = store.use((s) => s.look);
  const strength = store.use((s) => s.strength);
  const adjust = store.use((s) => s.adjust);
  const model = mr.use((s) => s.mode === 'model');
  const mPhotos = mr.use((s) => s.photos);
  const jobs = mr.use((s) => s.jobs);
  imageStore.use((s) => s.rev);
  const list = useRef<HTMLDivElement>(null);
  const on = photos.length > 1 && phase !== 'empty';
  const i = Math.max(0, photos.findIndex((p) => p.id === currentId));

  // 当前张滚进可见范围（只滚胶片条自己，不牵动页面）
  useEffect(() => {
    const el = list.current;
    const cell = el?.querySelectorAll<HTMLElement>('.strip-cell')[i];
    if (!el || !cell) return;
    const pad = 24;
    const left = cell.offsetLeft - pad;
    const right = cell.offsetLeft + cell.offsetWidth + pad - el.clientWidth;
    if (el.scrollLeft > left) el.scrollTo({ left, behavior: 'smooth' });
    else if (el.scrollLeft < right) el.scrollTo({ left: right, behavior: 'smooth' });
  }, [i, photos.length]);

  // 调完停一会儿，把当前张的成片缩略图换成新配方（会话刚就绪时 state.ts 已经拍过一张，这里跳过）
  const engineId = store.use((s) => s.engineId);
  const last = useRef({ engineId: 0, key: '' });
  useEffect(() => {
    if (!on || !live) return;
    const key = `${look}|${strength}|${Object.values(adjust).join(',')}`;
    const prev = last.current;
    last.current = { engineId, key };
    if (prev.engineId !== engineId || prev.key === key) return;
    const t = window.setTimeout(refreshDone, SETTLE);
    return () => window.clearTimeout(t);
  }, [on, live, engineId, look, strength, adjust]);

  return (
    <nav className="strip" aria-label="这一批照片" aria-hidden={!on}>
      {on && (
        <>
          <div ref={list} className="strip-list" role="listbox" aria-label="照片" style={{ ['--i' as string]: i } as CSSProperties}>
            <span className="strip-hl" />
            {photos.map((p, n) => {
              const badge = badgeOf(p.id, { photos: mPhotos }, jobs);
              const thumb = (model ? modelThumb(p.id, { photos: mPhotos }) : null) ?? p.done ?? p.thumb;
              return (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={p.id === currentId}
                className={`strip-cell ${p.id === currentId ? 'is-on' : ''}`}
                style={{ animationDelay: `${Math.min(n, 12) * 0.04}s` }}
                title={`${p.name} · ${STATUS_TEXT[p.status]}${badge ? ` · ${BADGE_TEXT[badge]}` : ''}`}
                data-model={badge ?? undefined}
                data-status={p.status}
                onClick={() => selectPhoto(p.id)}
              >
                <span className="strip-thumb">
                  {thumb && <img src={thumb} alt="" draggable={false} decoding="sync" />}
                </span>
                <i className={`strip-dot is-${p.status}`} aria-label={STATUS_TEXT[p.status]} />
                {badge && <i key={badge} className={`mr-badge is-${badge}`} aria-label={BADGE_TEXT[badge]}>{BADGE_MARK[badge] ?? ''}</i>}
              </button>
              );
            })}
          </div>
          <div className="strip-act">
            <Btn variant="quiet" onClick={pickFile} title="追加照片">
              <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M10 4.5v11M4.5 10h11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
              <span className="btn-text">追加</span>
            </Btn>
            {!model && <Btn variant="quiet" onClick={applyToAll} title="把这一张的风格、强度和滑杆用到每一张">
              <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><rect x="2.5" y="5.5" width="9" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M8.5 3.5h7a2 2 0 0 1 2 2v9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
              <span className="btn-text">应用到全部</span>
            </Btn>}
          </div>
        </>
      )}
    </nav>
  );
}
