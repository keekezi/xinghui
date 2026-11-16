// 确认框（方案 5.2、4.4）：批量提交的确认框、「全部通过」的确认框，外加一个通用的二次确认（取消进行中的任务等）。
// 都是 txt2img/ui.tsx 的 Dialog；样式变量由 .mr-host 提供（stage.css）。
import type { ReactNode } from 'react';
import { createStore } from '../store';
import { store as studio, toast } from '../state';
import '../txt2img/ui.css';
import { Dialog } from '../txt2img/ui';
import { Btn } from '../components/controls';
import { compile, isPortrait } from './compile';
import { applyToRest, estimateMs, submit } from './runner';
import { approve, BATCH_LIMIT, bulkApprovable, clearBatch, mr, photoState, shownGuard, versionById } from './store';
import { tagApproved } from './versions';
import type { ModelSpec } from './types';
import { account, batchCap, plansStore } from '../account/store';
import { needCredits, retouchCost } from '../account/gate';

// ───────────── 通用二次确认 ─────────────

interface ConfirmReq { title: string; lines: ReactNode[]; ok: string; cancel?: string; danger?: boolean }
const confirmStore = createStore<{ req: ConfirmReq | null }>({ req: null });
let settle: ((v: boolean) => void) | null = null;

/** 弹一个确认框，用户点「ok」返回 true；关掉、点取消返回 false */
export function askConfirm(req: ConfirmReq): Promise<boolean> {
  settle?.(false);
  return new Promise((resolve) => {
    settle = resolve;
    confirmStore.set({ req });
  });
}
function answer(v: boolean) {
  const s = settle;
  settle = null;
  confirmStore.set({ req: null });
  s?.(v);
}

// ───────────── 全部通过 ─────────────

const approveStore = createStore<{ open: boolean }>({ open: false });
export const askApproveAll = () => approveStore.set({ open: true });

/** 当前各张待审的版本（各自照片的当前版本、还没有已通过版本） */
export function pendingCurrent() {
  const s = mr.get();
  const out = [];
  for (const p of studio.get().photos) {
    const st = s.photos[p.id];
    if (!st || st.approvedVersionId) continue;
    const v = st.versions.find((x) => x.id === st.currentVersionId);
    if (v && v.review === 'pending') out.push(v);
  }
  return out;
}

/** 「同样要求做其余 N 张」：先确认再提交（多于 1 张时） */
export async function confirmApplyToRest(versionId: string, rest: number): Promise<void> {
  const v = versionById(versionId);
  const cost = v ? retouchCost(v.spec, rest) : null;
  // 账号这道门：没登录先登录，登录后重新走这一步
  if (cost && !needCredits(cost.unit, () => { void confirmApplyToRest(versionId, rest); })) return;
  if (rest > 1) {
    const ok = await askConfirm({
      title: `用这一版的要求做其余 ${rest} 张`,
      lines: [`每张按一张计费，共 ${rest} 张；${timeLine(rest)}`, ...(cost?.line ? [cost.line] : []), '照片（缩小到长边 2048）会发送给生图服务'],
      ok: `确定，做 ${rest} 张`,
    });
    if (!ok) return;
  }
  if (cost && cost.total > 0 && !needCredits(cost.total, () => { void confirmApplyToRest(versionId, rest); })) return;
  try {
    if (!applyToRest(versionId)) toast('其余照片都已经有通过的成片了');
  } catch (e) {
    toast(e instanceof Error ? e.message : '没能提交');
  }
}

function timeLine(n: number) {
  const c = mr.get().concurrency;
  const ms = estimateMs(n);
  const min = Math.max(1, Math.round(ms / 60000));
  return `同时做 ${c} 张，大约 ${ms < 60000 ? '1 分钟以内' : `${min} 分钟`}`;
}

function specLine(spec: ModelSpec): string {
  try {
    const c = compile(spec);
    return isPortrait(spec) ? `${c.title}，皮肤修饰 ${spec.options.skin}%` : c.title;
  } catch {
    return '当前栏里的要求';
  }
}

export function BatchConfirm(): ReactNode {
  const batch = mr.use((s) => s.pendingBatch);
  const req = confirmStore.use((s) => s.req);
  const approveOpen = approveStore.use((s) => s.open);
  // 订阅这两项，让「全部通过」里的数字跟着变
  mr.use((s) => s.photos);
  const currentId = studio.use((s) => s.currentId);
  account.use((s) => s.me); // 余额变了确认框里的数字跟着变
  plansStore.use((s) => s.info);

  let batchDialog: ReactNode = null;
  if (batch) {
    const limit = Math.min(BATCH_LIMIT, batchCap());
    const ids = batch.photoIds.slice(0, limit);
    const over = batch.photoIds.length > limit;
    const cost = retouchCost(batch.spec, ids.length);
    const sampled = studio.get().photos.some((p) => !!photoState(p.id).approvedVersionId);
    const go = (list: number[]) => {
      // 积分明显不够：弹「积分不够」，确认框留着，补充后可以直接再点
      if (!needCredits(retouchCost(batch.spec, list.length).total, () => go(list))) return;
      clearBatch();
      try {
        submit(list, batch.spec);
      } catch (e) {
        toast(e instanceof Error ? e.message : '没能提交');
      }
    };
    const one = ids.includes(currentId) ? currentId : ids[0]!;
    batchDialog = (
      <Dialog
        title={`把 ${ids.length} 张照片交给模型修图`}
        size="sm"
        className="mr-confirm mr-batch"
        onClose={clearBatch}
        footer={
          <>
            <Btn onClick={() => go([one])}>先修这一张</Btn>
            <Btn variant="primary" className="mr-batch-go" data-autofocus onClick={() => go(ids)}>确定，做 {ids.length} 张</Btn>
          </>
        }
      >
        <ul className="mr-confirm-list">
          <li>要求：{specLine(batch.spec)}</li>
          <li>每张按一张计费，共 {ids.length} 张；{timeLine(ids.length)}</li>
          {cost.line && <li className="mr-batch-credits">{cost.line}</li>}
          <li>{ids.length} 张照片（缩小到长边 2048）会发送给生图服务</li>
        </ul>
        {!sampled && <p className="mr-confirm-tip">建议先修一张看看效果，满意了再做整批。</p>}
        {over && <p className="mr-confirm-warn">{limit < BATCH_LIMIT ? '你的套餐' : ''}一次最多 {limit} 张，这次先做前 {limit} 张，其余的请再提交一次。</p>}
      </Dialog>
    );
  }

  let approveDialog: ReactNode = null;
  if (approveOpen) {
    const pend = pendingCurrent();
    const ok = bulkApprovable();
    const own = pend.length - ok.length;
    const close = () => approveStore.set({ open: false });
    const go = () => {
      close();
      for (const v of ok) {
        if (approve(v.id, { skipFaceCheck: true }) === 'ok') void tagApproved(v.id, true);
      }
      toast(own ? `已通过 ${ok.length} 张，还有 ${own} 张需要你逐张看` : `已通过 ${ok.length} 张`);
    };
    const flagged = pend.filter((v) => !ok.includes(v)).map((v) => shownGuard(v).level);
    approveDialog = (
      <Dialog
        title="全部通过"
        size="sm"
        className="mr-confirm mr-approve-all"
        onClose={close}
        footer={
          <>
            <Btn onClick={close}>再看看</Btn>
            <Btn variant="primary" className="mr-approve-all-go" data-autofocus disabled={!ok.length} onClick={go}>通过 {ok.length} 张</Btn>
          </>
        }
      >
        <p className="mr-confirm-lead">已自动比对 {pend.length} 张，其中 {own} 张需要你自己看。</p>
        <ul className="mr-confirm-list">
          <li>和原片一致的 {ok.length} 张会一起通过</li>
          {own > 0 && <li>有出入、没找到人脸或出入明显的 {own} 张不会被带过，请逐张点开、看过脸部特写再通过{flagged.includes('mismatch') ? '（其中有出入明显的）' : ''}</li>}
        </ul>
      </Dialog>
    );
  }

  return (
    <div className="mr-host">
      {batchDialog}
      {approveDialog}
      {req && (
        <Dialog
          title={req.title}
          size="sm"
          className={`mr-confirm ${req.danger ? 'is-danger' : ''}`}
          onClose={() => answer(false)}
          footer={
            <>
              <Btn onClick={() => answer(false)}>{req.cancel ?? '不了'}</Btn>
              <Btn variant="primary" className="mr-confirm-ok" data-autofocus onClick={() => answer(true)}>{req.ok}</Btn>
            </>
          }
        >
          {req.lines.map((l, i) => <p key={i} className="mr-confirm-line">{l}</p>)}
        </Dialog>
      )}
    </div>
  );
}
