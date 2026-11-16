// 存储管理：容量条与预警、持久存储状态、清理（瘦身、清回收站）、备份导出与导入。
// 资产只存在这台电脑的浏览器里，这个面板是防丢的最后一道：能看清占了多少、能腾地方、能整包带走。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import { Btn, Segmented } from '../components/controls';
import { emptyTrash, refreshStorage, requestPersist, slim, slimCandidates } from './assets';
import { exportBackup, importBackup } from './backup';
import { askConfirm, closeDialog, t2i, toast } from './state';
import type { AssetMeta } from './types';
import { Dialog, Icon, Progress, bytesText } from './ui';
import './ledger.css';

type Days = '30' | '60' | '90';
const DAY_OPTIONS: readonly { id: Days; label: string }[] = [{ id: '30', label: '30 天前' }, { id: '60', label: '60 天前' }, { id: '90', label: '90 天前' }];
/** 一张缩略图大概这么大：瘦身后还留着它，估算能腾多少时扣掉 */
const THUMB_GUESS = 40 * 1024;

type Job =
  | { kind: 'export'; done: number; total: number }
  | { kind: 'import'; done: number; total: number }
  | { kind: 'slim' | 'trash' };

const sumBytes = (list: AssetMeta[]) => list.reduce((n, a) => n + a.bytes, 0);

export function StorageDialog(): ReactNode {
  const storage = t2i.use((s) => s.storage);
  const assets = t2i.use((s) => s.assets);
  const selection = t2i.use((s) => s.selection);
  const persistence = t2i.use((s) => s.persistence);
  const [days, setDays] = useState<Days>('30');
  const [job, setJob] = useState<Job | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    refreshStorage().catch(() => { /* 读不到容量就显示上一次的 */ });
    return () => { alive.current = false; abort.current?.abort(); };
  }, []);

  const byId = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);
  const live = useMemo(() => assets.filter((a) => a.trashedAt === 0), [assets]);
  const trashed = useMemo(() => assets.filter((a) => a.trashedAt !== 0), [assets]);
  const slimmed = useMemo(() => live.filter((a) => !a.hasImage).length, [live]);
  // slimCandidates 读的是 t2i.assets，assets 变了要重算
  const oldIds = useMemo(() => slimCandidates(Number(days)), [days, assets]);
  const pickedIds = useMemo(() => selection.filter((id) => { const a = byId.get(id); return !!a && a.hasImage && a.trashedAt === 0; }), [selection, byId]);
  const freeable = (ids: string[]) => ids.reduce((n, id) => n + Math.max(0, (byId.get(id)?.bytes ?? 0) - THUMB_GUESS), 0);

  const full = storage.quota > 0 ? Math.min(1, storage.usage / storage.quota) : 0;
  const mine = storage.quota > 0 ? Math.min(full, storage.assetBytes / storage.quota) : 0;
  const warn = full >= 0.8;
  const busy = job !== null;

  const doSlim = async (ids: string[], what: string) => {
    if (busy || ids.length === 0) return;
    const ok = await askConfirm({
      title: `给 ${ids.length} 张图瘦身？`,
      body: `${what}会删掉原图，只留缩略图和全部参数，预计腾出约 ${bytesText(freeable(ids))}。瘦身后不能再下载这些图，但可以按原参数重新生成。建议先导出备份。`,
      ok: '瘦身', danger: true,
    });
    if (!ok) return;
    setJob({ kind: 'slim' });
    try {
      const freed = await slim(ids);
      toast(`已瘦身 ${ids.length} 张，腾出 ${bytesText(freed)}`);
    } catch { toast('瘦身没做完，请再试一次'); }
    if (alive.current) setJob(null);
  };

  const doEmptyTrash = async () => {
    if (busy || trashed.length === 0) return;
    const ok = await askConfirm({ title: `清空回收站里的 ${trashed.length} 张图？`, body: `彻底删除后找不回来，能腾出约 ${bytesText(sumBytes(trashed))}。`, ok: '清空回收站', danger: true });
    if (!ok) return;
    setJob({ kind: 'trash' });
    try { await emptyTrash(); toast('回收站已清空'); } catch { toast('回收站没清完，请再试一次'); }
    if (alive.current) setJob(null);
  };

  const doExport = async () => {
    if (busy) return;
    const ctrl = new AbortController();
    abort.current = ctrl;
    setResult(null);
    setJob({ kind: 'export', done: 0, total: 0 });
    try {
      const r = await exportBackup((done, total) => { if (alive.current) setJob({ kind: 'export', done, total }); }, ctrl.signal);
      if (alive.current) setResult(`备份好了：${r.assets} 张图，${r.files} 个文件，共 ${bytesText(r.bytes)}。文件在浏览器的下载目录里，建议再拷一份到别的盘。`);
    } catch {
      if (alive.current) setResult(ctrl.signal.aborted ? '已取消备份，没有生成完整的备份文件。' : '备份没做完。空间不够或图太多时，先做瘦身或清回收站再试。');
    }
    abort.current = null;
    if (alive.current) setJob(null);
  };

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || busy) return;
    setResult(null);
    setJob({ kind: 'import', done: 0, total: 0 });
    try {
      const r = await importBackup(file, (done, total) => { if (alive.current) setJob({ kind: 'import', done, total }); });
      if (alive.current) setResult(`导入完成：新增 ${r.assets} 张图、${r.projects} 个项目、${r.templates} 条我的模板${r.skipped ? `；${r.skipped} 张本来就有，已跳过` : ''}。分卷备份请把每一卷都导入一遍。`);
    } catch {
      if (alive.current) setResult('这个文件导不进来。请选从这里导出的备份 ZIP；空间不够时先清理再导入。');
    }
    if (alive.current) setJob(null);
  };

  const persist = async () => {
    const ok = await requestPersist().catch(() => false);
    toast(ok ? '浏览器已同意长期保存这里的图' : '浏览器这次没同意。把本站加入书签或多用几次后再试');
  };

  const progress = job && (job.kind === 'export' || job.kind === 'import') ? job : null;

  return (
    <Dialog title="存储与备份" size="md" className="t2i-storage" onClose={closeDialog} footer={<Btn onClick={closeDialog}>关闭</Btn>}>
      <div className="t2i-storage-body">
        {persistence === 'memory' && (
          <p className="t2i-storage-alert"><Icon name="warn" size={14} />浏览器这次不让本站存数据（常见于隐私窗口）。出的图只在这次打开期间有，关页面前请下载。</p>
        )}

        <section className="t2i-storage-sec">
          <h3>容量</h3>
          <div className={`t2i-cap is-big ${warn ? 'is-warn' : ''}`}>
            <span className="t2i-cap-track" role="img" aria-label={storage.quota > 0 ? `已用 ${Math.round(full * 100)}%` : '配额未知'}>
              <i style={{ transform: `scaleX(${full})` }} />
              <i className="is-mine" style={{ transform: `scaleX(${mine})` }} />
            </span>
            <div className="t2i-cap-legend num">
              <span><i className="is-mine" />图片资产 {bytesText(storage.assetBytes)}</span>
              {storage.quota > 0
                ? <><span><i />本站合计 {bytesText(storage.usage)}</span><span>浏览器给的上限 {bytesText(storage.quota)} · 已用 {Math.round(full * 100)}%</span></>
                : <span>浏览器没有给出配额，无法估算还能存多少</span>}
            </div>
            {warn && <p className="t2i-cap-warn"><Icon name="warn" size={12} />已用超过 80%。再满下去新图会存不进资产库：先导出备份，再瘦身或清回收站。</p>}
          </div>
          <p className="t2i-storage-facts num">
            共 {live.length} 张图{slimmed ? `（其中 ${slimmed} 张仅存参数）` : ''} · 回收站 {trashed.length} 张
          </p>
          <div className="t2i-storage-row">
            <div>
              <strong>{storage.persisted ? '已获准长期保存' : '还没有获准长期保存'}</strong>
              <p>{storage.persisted ? '磁盘紧张时浏览器不会自动清掉这里的图。手动清浏览数据仍然会删，重要的图请备份。' : '磁盘紧张时浏览器可能自动清掉本站数据。点右边申请；浏览器不一定同意。'}</p>
            </div>
            {!storage.persisted && persistence === 'idb' && <Btn onClick={() => { void persist(); }}>申请长期保存</Btn>}
            {storage.persisted && <span className="t2i-badge is-ok"><Icon name="check" size={10} />已开启</span>}
          </div>
        </section>

        <section className="t2i-storage-sec">
          <h3>清理</h3>
          <div className="t2i-storage-row">
            <div>
              <strong>旧图瘦身</strong>
              <p>没收藏的旧图只留缩略图和参数，删掉原图。以后想要可以按原参数重新生成（结果不会一模一样）。</p>
              <div className="t2i-storage-pick"><Segmented value={days} options={DAY_OPTIONS} onChange={setDays} label="多久以前的图" /></div>
            </div>
            <Btn disabled={busy || oldIds.length === 0} onClick={() => { void doSlim(oldIds, `${days} 天前且没收藏的图`); }}>
              {oldIds.length ? `瘦身 ${oldIds.length} 张 · 约 ${bytesText(freeable(oldIds))}` : '没有可瘦身的'}
            </Btn>
          </div>
          {pickedIds.length > 0 && (
            <div className="t2i-storage-row">
              <div>
                <strong>给选中的图瘦身</strong>
                <p>资产页里当前选中的 {pickedIds.length} 张（已瘦身和回收站里的不算）。</p>
              </div>
              <Btn disabled={busy} onClick={() => { void doSlim(pickedIds, '选中的图'); }}>瘦身 {pickedIds.length} 张 · 约 {bytesText(freeable(pickedIds))}</Btn>
            </div>
          )}
          <div className="t2i-storage-row">
            <div>
              <strong>清空回收站</strong>
              <p>回收站里的图保留 7 天后自动清掉，也可以现在就清。{trashed.length > 0 && `现在有 ${trashed.length} 张，占 ${bytesText(sumBytes(trashed))}。`}</p>
            </div>
            <Btn disabled={busy || trashed.length === 0} onClick={() => { void doEmptyTrash(); }}>{trashed.length ? `清空 ${trashed.length} 张` : '回收站是空的'}</Btn>
          </div>
        </section>

        <section className="t2i-storage-sec">
          <h3>备份</h3>
          <div className="t2i-storage-row">
            <div>
              <strong>导出备份</strong>
              <p>把全部图片、项目、我的模板、用量流水和设置打成 ZIP（超过 800 MB 自动分卷）。换电脑、重装浏览器前务必做一次。</p>
            </div>
            <Btn variant="primary" disabled={busy} onClick={() => { void doExport(); }}><Icon name="download" size={14} />导出备份</Btn>
          </div>
          <div className="t2i-storage-row">
            <div>
              <strong>从备份导入</strong>
              <p>按编号合并：已经有的跳过，不会覆盖现有的图。分卷备份一卷一卷地导。</p>
            </div>
            <Btn disabled={busy} onClick={() => fileInput.current?.click()}><Icon name="upload" size={14} />选择备份文件</Btn>
            <input ref={fileInput} type="file" accept=".zip,application/zip" hidden onChange={(e) => { void onFile(e); }} />
          </div>
          {progress && (
            <div className="t2i-storage-progress">
              <Progress value={progress.total > 0 ? progress.done / progress.total : null} label={progress.total > 0 ? `${progress.done} / ${progress.total}` : '准备中'} />
              <span>{progress.kind === 'export' ? '正在打包，请不要关页面' : '正在导入，请不要关页面'}</span>
              {progress.kind === 'export' && <Btn variant="quiet" onClick={() => abort.current?.abort()}>取消</Btn>}
            </div>
          )}
          {job && (job.kind === 'slim' || job.kind === 'trash') && (
            <div className="t2i-storage-progress"><Progress value={null} /><span>{job.kind === 'slim' ? '正在瘦身' : '正在清空回收站'}</span></div>
          )}
          {result && <p className="t2i-storage-result" role="status"><Icon name="info" size={12} />{result}</p>}
        </section>
      </div>
    </Dialog>
  );
}
