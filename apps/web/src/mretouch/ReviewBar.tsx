// 模型修图模式的底栏（方案 4.4、5.2、5.5）：审片动作、特写确认、改要求再做、队列读数、暂停与全部取消。
// 动作函数（review.*）也给快捷键和命令面板用。
import { useEffect, useState, type ReactNode } from 'react';
import { selectPhoto, store as studio, toast } from '../state';
import '../txt2img/ui.css';
import { Select } from '../txt2img/ui';
import { Btn, Segmented } from '../components/controls';
import { askApproveAll, askConfirm, confirmApplyToRest, pendingCurrent } from './BatchConfirm';
import { downloadVersion } from './exporter';
import { editSpec, faceZoom, guardText, view, zoomFit } from './ModelStage';
import { beginRegion } from './RegionPicker';
import { cancelAll, cancelJob, kick, redo as runRedo, setPaused, submit } from './runner';
import {
  approve as storeApprove, approvedVersion, confirmFaceChecked, countJobs, jobOf, mr, nextPending, photoState,
  reject as storeReject, setConcurrency, shownGuard, unreject, versionById,
} from './store';
import { openVersionInfo } from './VersionInfo';
import { tagApproved } from './versions';
import type { MJob, ModelVersion } from './types';
import { createStore } from '../store';

/** 「改要求再做」进行中：哪一版、从底图重做还是在这一版上继续 */
export const editing = createStore<{ versionId: string | null; from: 'base' | 'version' }>({ versionId: null, from: 'base' });

function cur(): ModelVersion | null {
  const p = photoState(studio.get().currentId);
  return p.versions.find((x) => x.id === p.currentVersionId) ?? null;
}

function ratioBad(v: ModelVersion): boolean {
  const r = v.sourceRatio.w / v.sourceRatio.h;
  return Math.abs(v.width / v.height - r) / r > 0.005;
}

function afterApprove(v: ModelVersion) {
  void tagApproved(v.id, true);
  zoomFit();
  const next = nextPending(v.photoId);
  if (next != null) {
    selectPhoto(next);
    toast(`已通过 v${v.seq}，下一张待审`);
    return;
  }
  toast(`已通过 v${v.seq}。${restAfterApprove(v.photoId)}`);
}

/** 通过一张、又没有别的待审成片时，按真实剩余说下一步：还在做的、还没修的、出错待处理的 */
export function restAfterApprove(photoId: number): string {
  const n = countJobs(mr.get().jobs);
  const working = n.running + n.queued;
  if (working > 0) return `还有 ${working} 张在做，做好了会提示`;
  if (n.unconfirmed > 0) return `还有 ${n.unconfirmed} 张结果待确认`;
  const others = studio.get().photos.filter((p) => p.id !== photoId);
  const notDone = others.filter((p) => !photoState(p.id).approvedVersionId);
  if (!notDone.length) return '这一批都审完了';
  const untouched = notDone.filter((p) => !photoState(p.id).versions.length).length;
  return untouched === notDone.length ? `还有 ${untouched} 张没修` : `还有 ${notDone.length} 张没通过`;
}

/** 审片动作（快捷键：Enter 通过、R 重做、E 改要求再做、X 不采用、F 脸部特写） */
export const review = {
  approve() {
    const v = cur();
    if (!v) return;
    if (view.get().faceAsk === v.id) return review.confirmFace();
    if (v.review === 'approved') return toast('这一版已经通过了');
    if (ratioBad(v)) return toast('成片和原片的比例对不上，这一版不能通过');
    const r = storeApprove(v.id);
    if (r === 'need-face-check') {
      view.set({ faceAsk: v.id });
      void faceZoom(true);
      return;
    }
    afterApprove(v);
  },
  confirmFace() {
    const id = view.get().faceAsk;
    const v = id ? versionById(id) : null;
    view.set({ faceAsk: null });
    if (!v) return;
    confirmFaceChecked(v.id);
    if (storeApprove(v.id) === 'ok') afterApprove(versionById(v.id) ?? v);
  },
  lookAgain() {
    view.set({ faceAsk: null });
  },
  redo() {
    const v = cur();
    if (!v) return;
    try {
      if (runRedo(v.id)) toast('已排进队列，再计一张');
    } catch (e) {
      toast(e instanceof Error ? e.message : '没能提交');
    }
  },
  edit() {
    const v = cur();
    if (!v) return;
    editing.set({ versionId: v.id, from: 'base' });
    editSpec(v.spec);
  },
  reject() {
    const v = cur();
    if (!v) return;
    if (v.review === 'rejected') {
      unreject(v.id);
      toast(`v${v.seq} 撤回了「不采用」`);
      return;
    }
    const was = v.review === 'approved';
    storeReject(v.id);
    if (was) void tagApproved(v.id, false);
    toast(`v${v.seq} 不采用，不会进导出`);
  },
  region() {
    beginRegion();
  },
  info() {
    const v = cur();
    if (v) openVersionInfo(v.id);
  },
  async download() {
    const v = cur();
    if (!v) return;
    try {
      toast(`已下载 ${await downloadVersion(v.id)}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : '下载失败');
    }
  },
  async cancelCurrent() {
    const j = jobOf(studio.get().currentId);
    if (!j) return;
    await cancelWithAsk(j);
  },
  async cancelAll() {
    const n = countJobs(mr.get().jobs);
    if (!n.running && !n.queued && !n.unconfirmed) return;
    if (n.running) {
      const ok = await askConfirm({ title: '全部取消', lines: [`进行中的 ${n.running} 张已经发给模型了，取消后可能仍会计费。`, `排队的 ${n.queued} 张不会发出。已经出来的成片都保留。`], ok: '全部取消', cancel: '继续做', danger: true });
      if (!ok) return;
    }
    cancelAll();
    toast('队列已清空，已经出来的成片都还在');
  },
  togglePause() {
    const p = !mr.get().paused;
    setPaused(p);
    toast(p ? '已暂停：进行中的做完，不再开始新的' : '继续排队');
  },
  approveAll() {
    if (pendingCurrent().length) askApproveAll();
    else toast('没有待审的成片');
  },
};

async function cancelWithAsk(j: MJob) {
  if (j.status === 'queued') {
    cancelJob(j.id);
    toast('已取消这一张，没有发出');
    return;
  }
  if (j.status === 'unconfirmed') return;
  const ok = await askConfirm({ title: '取消这一张', lines: ['已经发给模型了，取消后这一张可能仍会计费。确定取消吗？'], ok: '确定取消', cancel: '继续等', danger: true });
  if (ok) cancelJob(j.id);
}

/** 版本条旁的工具（宽屏）：局部重做、这一版的要求、下载这一版。窄屏收进底栏的「⋯」 */
export function VersionTools({ hasVersion }: { hasVersion: boolean }): ReactNode {
  return (
    <div className="mr-vtools mr-wide-only">
      <Btn variant="quiet" className="mr-region-btn" onClick={review.region} title="框一块，只修这一块">
        <Icon d="M3 7V4a1 1 0 0 1 1-1h3M13 3h3a1 1 0 0 1 1 1v3M17 13v3a1 1 0 0 1-1 1h-3M7 17H4a1 1 0 0 1-1-1v-3" />
        <span className="btn-text">局部重做</span>
      </Btn>
      {hasVersion && (
        <>
          <Btn variant="quiet" className="mr-info-btn" onClick={review.info} title="这一版的要求、模型、耗时和比对数值">
            <Icon d="M10 9v5M10 6.2v.1M17.5 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0z" />
            <span className="btn-text">这一版的要求</span>
          </Btn>
          <Btn variant="quiet" className="mr-dl-btn" onClick={() => void review.download()} title="不经过审片，直接下载这一版">
            <Icon d="M10 3v10M6 9.5l4 4 4-4M4 17h12" />
            <span className="btn-text">下载这一版</span>
          </Btn>
        </>
      )}
    </div>
  );
}

function Icon({ d }: { d: string }) {
  return <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d={d} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

export function ReviewBar(): ReactNode {
  const photoId = studio.use((s) => s.currentId);
  const photos = studio.use((s) => s.photos);
  const pm = mr.use((s) => s.photos[photoId]);
  const jobs = mr.use((s) => s.jobs);
  const paused = mr.use((s) => s.paused);
  const concurrency = mr.use((s) => s.concurrency);
  const spec = mr.use((s) => s.spec);
  const consent = mr.use((s) => s.consent);
  const faceAsk = view.use((s) => s.faceAsk);
  const more = view.use((s) => s.moreOpen);
  const edit = editing.use((s) => s);
  mr.use((s) => s.photos);
  const [, tick] = useState(0);

  const v = pm?.versions.find((x) => x.id === pm.currentVersionId) ?? null;
  const n = countJobs(jobs);
  const active = n.running + n.queued > 0;
  const myJob = jobs.slice().reverse().find((j) => j.photoId === photoId && ['queued', 'preparing', 'running', 'checking', 'unconfirmed'].includes(j.status)) ?? null;
  const approved = approvedVersion(photoId);
  const rest = photos.filter((p) => p.id !== photoId && !photoState(p.id).approvedVersionId).length;
  const pendings = pendingCurrent().length;

  // 改要求再做：切了照片或版本就收起
  useEffect(() => {
    if (edit.versionId && (!v || v.id !== edit.versionId)) editing.set({ versionId: null, from: 'base' });
  }, [photoId, v?.id]);
  useEffect(() => {
    if (!more) return;
    const close = (e: PointerEvent) => { if (!(e.target as HTMLElement).closest('.mr-bar-more, .mr-more-btn')) view.set({ moreOpen: false }); };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [more]);

  const faceVersion = faceAsk ? versionById(faceAsk) : null;
  const level = v ? shownGuard(v).level : null;

  const goEdit = () => {
    const base = edit.versionId ? versionById(edit.versionId) : null;
    if (!base) return;
    if (!consent) return toast('先在修图要求里勾选同意发送照片');
    try {
      if (submit([photoId], mr.get().spec, edit.from === 'version' ? { parentVersionId: base.id } : undefined)) {
        editing.set({ versionId: null, from: 'base' });
        toast(edit.from === 'version' ? '已排进队列：在这一版上继续' : '已排进队列：从底图重做');
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : '没能提交');
    }
  };
  void spec;

  let main: ReactNode;
  if (faceVersion && v && faceVersion.id === v.id) {
    const red = level === 'mismatch' && !v.reshape;
    main = (
      <div className="mr-bar-face">
        <span className={`mr-bar-ask ${red ? 'is-red' : ''}`}>
          {red ? '这一版和原片出入明显，确定要交付吗' : v.reshape ? '按你的要求改了脸型 / 身材，看看效果对不对' : '看一眼脸部：五官、痣、眼神和原片对得上吗'}
        </span>
        <Btn variant="primary" className="mr-face-ok" onClick={review.confirmFace}>脸对得上，通过</Btn>
        <Btn className="mr-face-again" onClick={review.lookAgain}>再看看</Btn>
      </div>
    );
  } else if (edit.versionId && v && edit.versionId === v.id) {
    main = (
      <div className="mr-bar-edit">
        <span className="mr-bar-ask">在栏里改好要求，然后</span>
        <Segmented label="改要求后从哪里做" value={edit.from} options={[{ id: 'base', label: '从底图重做' }, { id: 'version', label: '在这一版上继续' }]} onChange={(from) => editing.set({ ...edit, from })} />
        <Btn variant="primary" className="mr-edit-go" onClick={goEdit}>按新要求做<em className="mr-cost">再计一张</em></Btn>
        <Btn variant="quiet" onClick={() => editing.set({ versionId: null, from: 'base' })}>算了</Btn>
      </div>
    );
  } else if (v) {
    main = (
      <div className="mr-bar-actions">
        <Btn variant="primary" className="mr-approve" disabled={v.review === 'approved' || ratioBad(v)} onClick={review.approve} title="通过（Enter）">
          {v.review === 'approved' ? '已通过' : '通过'}
        </Btn>
        <Btn className="mr-redo" onClick={review.redo} title="同样要求再出一版（R）">重做<em className="mr-cost">再计一张</em></Btn>
        <Btn className="mr-edit" onClick={review.edit} title="把这一版的要求填回栏里（E）">改要求再做</Btn>
        <Btn variant="quiet" className="mr-reject mr-wide-only" active={v.review === 'rejected'} onClick={review.reject} title="不采用（X）">{v.review === 'rejected' ? '撤回不采用' : '不采用'}</Btn>
        {myJob && myJob.status !== 'unconfirmed' && (
          <Btn variant="quiet" className="mr-cancel-one" onClick={() => void cancelWithAsk(myJob)} title="取消这一张正在做的新版本">{myJob.status === 'queued' ? '取消排队' : '取消新版本'}</Btn>
        )}
      </div>
    );
  } else if (myJob) {
    main = (
      <div className="mr-bar-actions">
        <span className="mr-bar-ask">{myJob.status === 'queued' ? '这一张在排队' : myJob.status === 'unconfirmed' ? '这一张的结果待确认' : '这一张正在修'}</span>
        {myJob.status !== 'unconfirmed' && <Btn className="mr-cancel-one" onClick={() => void cancelWithAsk(myJob)}>{myJob.status === 'queued' ? '取消这一张' : '取消'}</Btn>}
      </div>
    );
  } else {
    main = <div className="mr-bar-actions"><span className="mr-bar-ask is-mute">还没有模型成片。选好要求，点「修这一张」</span></div>;
  }

  const secondary = (
    <>
      {v && <Btn variant="quiet" className="mr-reject mr-narrow-only" active={v.review === 'rejected'} onClick={() => { review.reject(); view.set({ moreOpen: false }); }}>{v.review === 'rejected' ? '撤回不采用' : '不采用'}</Btn>}
      <Btn variant="quiet" className="mr-region-btn mr-narrow-only" onClick={() => { review.region(); view.set({ moreOpen: false }); }} title="框一块，只修这一块">
        <Icon d="M3 7V4a1 1 0 0 1 1-1h3M13 3h3a1 1 0 0 1 1 1v3M17 13v3a1 1 0 0 1-1 1h-3M7 17H4a1 1 0 0 1-1-1v-3" />
        <span className="btn-text">局部重做</span>
      </Btn>
      {v && (
        <Btn variant="quiet" className="mr-info-btn mr-narrow-only" onClick={() => { review.info(); view.set({ moreOpen: false }); }} title="这一版的要求、模型、耗时和比对数值">
          <Icon d="M10 9v5M10 6.2v.1M17.5 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0z" />
          <span className="btn-text">这一版的要求</span>
        </Btn>
      )}
      {v && (
        <Btn variant="quiet" className="mr-dl-btn mr-narrow-only" onClick={() => { void review.download(); view.set({ moreOpen: false }); }} title="不经过审片，直接下载这一版">
          <Icon d="M10 3v10M6 9.5l4 4 4-4M4 17h12" />
          <span className="btn-text">下载这一版</span>
        </Btn>
      )}
    </>
  );

  return (
    <footer className="bar mr-bar">
      <div className="mr-bar-l">{main}</div>
      <div className="mr-bar-c">
        <div className={`mr-bar-more ${more ? 'is-open' : ''}`}>
          {approved && rest > 0 && !active && !faceAsk && (
            <Btn className="mr-rest" onClick={() => { view.set({ moreOpen: false }); void confirmApplyToRest(approved.id, rest); }}>同样要求做其余 {rest} 张</Btn>
          )}
          {pendings > 1 && !faceAsk && <Btn variant="quiet" className="mr-approve-all" onClick={() => { view.set({ moreOpen: false }); review.approveAll(); }}>全部通过</Btn>}
          {secondary}
          <div className="mr-queue">
            <span className="mr-queue-read num" aria-live="polite">
              {active || n.unconfirmed ? (
                <>
                  {n.running > 0 && <i className="mr-sdot is-busy" />}
                  {/* 只把有的几项用「 · 」连起来，开头不留孤零零的分隔点 */}
                  {[n.running > 0 && `进行 ${n.running}`, n.queued > 0 && `排队 ${n.queued}`, n.unconfirmed > 0 && `待确认 ${n.unconfirmed}`, paused && '已暂停'].filter(Boolean).join(' · ')}
                </>
              ) : (
                '队列空闲'
              )}
            </span>
            <span className="mr-queue-conc" title="同时做几张">
              <Select label="同时做几张" value={String(concurrency) as '1' | '2' | '3'} options={[{ id: '1', label: '同时 1 张' }, { id: '2', label: '同时 2 张' }, { id: '3', label: '同时 3 张' }]} onChange={(x) => { setConcurrency(Number(x) as 1 | 2 | 3); kick(); }} />
            </span>
            <Btn variant="quiet" className="mr-pause" active={paused} onClick={() => { review.togglePause(); tick((t) => t + 1); }}>{paused ? '继续' : '暂停'}</Btn>
            <Btn variant="quiet" className="mr-cancel-all" disabled={!active && !n.unconfirmed} onClick={() => void review.cancelAll()}>全部取消</Btn>
          </div>
        </div>
        <button type="button" className="mr-more-btn" aria-expanded={more} aria-label="更多" onClick={() => view.set({ moreOpen: !more })}>⋯</button>
      </div>
      {v && <span className={`mr-bar-tone is-${guardText(v).tone}`} aria-hidden="true" />}
    </footer>
  );
}
