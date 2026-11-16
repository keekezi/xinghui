// 导出面板：（两张及以上时）范围、格式、尺寸，一个按钮。
// 引擎就绪时真的写出文件（JPEG / PNG）；手绘示例或引擎没有运行时只演示流程。
// 尺寸：「原尺寸（W × H）」+ 两档缩小。原尺寸在导出分辨率上重新分析与合成（engine.ts 的 exportPhoto），
// 这台电脑的内存 / 显卡放不下原图时自动降到能做的最大尺寸，面板里如实写「这台电脑最大能导出 W × H」。
// 导出期间按钮上有进度条（分析 → 合成 → 编码），合成分块进行、块与块之间让出主线程，界面不卡死。
// 元数据：照片方向已摆正（EXIF 方向写 1），标注 sRGB；相机、镜头、GPS、拍摄时间等原图信息一律不保留。
// 全部导出：逐张处理→下载→释放，显示「3 / 12」，可取消；失败的张跳过，结束时如实报告。
// 模型成片（方案 5.7）：有已通过的模型成片时多一行「导出内容」（本机成片 / 模型成片）。模型成片走 mretouch/exporter.ts，
// 纯画布缩放与编码，1K / 2K / 4K，比例与原片一致，没有显卡也能导；引擎不可用又没有通过的模型成片时如实说没有可导出的。
import { useEffect, useRef, useState } from 'react';
import * as analyzer from '../analyzer';
import { PRIO } from '../analyzer';
import { exportAll, outName, download } from '../batchExport';
import { device, ExportCancelled, exportFailText, exportLimit, exportPhoto, fitSize, getSession, openSession, recordError, releaseSession, toParams, untilCancelled } from '../engine';
import { TIER_LABEL, TIERS, type Tier } from '../api';
import { closePanel, getFile, recipeForExport, resumeAfterExport, store, suspendForExport, toast } from '../state';
import { exportAllModel, exportModel, modelExportSize, modelOutName } from '../mretouch/exporter';
import { approvedVersion, mr } from '../mretouch/store';
import { Btn, Segmented } from './controls';

type Content = 'local' | 'model';
type Missing = 'skip' | 'local';
/** 模型成片的元数据说明 */
const MODEL_META_NOTE = '比例与原片一致；写入 AI 生成标识，不保留相机、GPS 等拍摄信息';

/** 整批导出时，没有模型成片的照片导出本机成片：照 batchExport 的做法逐张建会话、导出、释放（调用方负责暂停 / 恢复当前张的会话） */
async function exportLocalOne(id: number, opts: { type: 'image/jpeg' | 'image/png'; quality: number }, cancelled: () => boolean): Promise<Blob | null> {
  const file = getFile(id);
  const prof = device();
  if (!file || !prof) return null;
  analyzer.configure(prof.previewEdge, prof.fullEdge);
  const a = await untilCancelled(analyzer.want(id, file, 'full', PRIO.export), cancelled);
  if (cancelled()) return null;
  const session = openSession(a, id);
  try {
    await session.measureAsync({ cancelled });
    const item = store.get().photos.find((p) => p.id === id);
    if (!item) return null;
    const params = toParams(recipeForExport(id, session) ?? item.recipe);
    const r = await exportPhoto({ key: id, file, params, type: opts.type, quality: opts.quality, session, cancelled });
    return r.blob;
  } finally {
    releaseSession(session);
  }
}

type Scope = 'one' | 'all';

type Fmt = 'jpg' | 'png';
const FMT = [
  { id: 'jpg', label: 'JPEG' },
  { id: 'png', label: 'PNG' },
] as const;
const DEMO_SIZE = [{ id: 'full', label: '原尺寸' }, { id: '3000', label: '长边 3000' }, { id: '2000', label: '长边 2000' }] as const;
/** 全部导出时的尺寸：各张大小不一，只给长边上限 */
const ALL_SIZE = [{ id: 'full', label: '原尺寸' }, { id: '2000', label: '长边 2000' }, { id: '1600', label: '长边 1600' }] as const;
/** 比原尺寸小的几档长边，列两档 */
const SMALLER = [3000, 2000, 1600, 1200, 800];
const JPEG_QUALITY = 0.92;
/** 面板里写的元数据说明 */
const META_NOTE = '方向已摆正，标注 sRGB；不保留相机、GPS 等拍摄信息';

export function ExportSheet() {
  const open = store.use((s) => s.panel === 'export');
  const name = store.use((s) => s.photo?.name ?? '示例人像.jpg');
  const live = store.use((s) => !!s.photo && s.engine === 'ready');
  const size = store.use((s) => s.fullSize ?? s.size);
  const currentId = store.use((s) => s.currentId);
  const count = store.use((s) => s.photos.length);
  const preset = store.use((s) => s.exportScope);
  const realPhoto = store.use((s) => !!s.photo);
  const photoList = store.use((s) => s.photos);
  mr.use((s) => s.photos);
  const [contentSel, setContent] = useState<Content>('local');
  const [tierSel, setTier] = useState<Tier | null>(null);
  const [missing, setMissing] = useState<Missing>('skip');
  const [fmt, setFmt] = useState<Fmt>('jpg');
  const [sizeId, setSizeId] = useState('full');
  const [scopeSel, setScope] = useState<Scope>('one');
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle');
  const [prog, setProg] = useState<[number, number]>([0, 0]);
  /** 这一张导出的进度 0..1 */
  const [frac, setFrac] = useState(0);
  const timers = useRef<number[]>([]);
  /** 批量导出的取消标记：每次开始换一个新对象，取消只作用于那一次 */
  const run = useRef<{ cancelled: boolean } | null>(null);

  useEffect(() => {
    if (open) {
      setState('idle');
      setScope(preset);
      setProg([0, 0]);
      setFrac(0);
      setContent(mr.get().mode === 'model' ? 'model' : 'local');
      setTier(null);
      setMissing('skip');
    } else if (run.current) {
      // 面板被关掉（Esc、点遮罩）＝取消在途的批量导出
      run.current.cancelled = true;
    }
    return () => timers.current.forEach((t) => window.clearTimeout(t));
  }, [open, preset]);

  if (!open) return null;
  const scope: Scope = count > 1 ? scopeSel : 'one';
  const out = outName(name, fmt);

  // 导出内容：本机成片 / 模型成片（只列已通过的模型成片）
  const approvedCur = approvedVersion(currentId);
  const approvedCount = photoList.filter((p) => !!approvedVersion(p.id)).length;
  const hasModel = scope === 'one' ? !!approvedCur : approvedCount > 0;
  const nothing = !live && realPhoto && !hasModel;
  const content: Content = !hasModel ? 'local' : !live ? 'model' : contentSel;

  // 尺寸选项：引擎模式按原图的真实像素生成（受这台电脑的上限限制）
  let sizes: readonly { id: string; label: string }[] = DEMO_SIZE;
  let maxEdge: number | undefined;
  let dims: [number, number] | null = null;
  let limitNote: string | null = null;
  if (scope === 'all') {
    sizes = ALL_SIZE;
    const pick = sizes.some((o) => o.id === sizeId) ? sizeId : 'full';
    maxEdge = pick === 'full' ? undefined : Number(pick);
  } else if (live && size) {
    const src = analyzer.sourceSize(currentId) ?? size;
    const lim = exportLimit(src.width, src.height);
    const long = Math.max(lim.width, lim.height);
    sizes = [
      // 数字两边用窄不换行空格，免得在分段按钮里折行
      { id: 'full', label: `原尺寸（${lim.width}\u202f×\u202f${lim.height}）` },
      ...SMALLER.filter((e) => e < long).slice(0, 2).map((e) => ({ id: String(e), label: `长边 ${e}` })),
    ];
    const pick = sizes.some((o) => o.id === sizeId) ? sizeId : 'full';
    maxEdge = pick === 'full' ? undefined : Number(pick);
    dims = fitSize(lim.width, lim.height, maxEdge);
    if (lim.limited) limitNote = `这台电脑最大能导出 ${lim.width} × ${lim.height}（原图 ${src.width} × ${src.height}）`;
  }
  const sizeValue = sizes.some((o) => o.id === sizeId) ? sizeId : 'full';

  const finish = (msg: string) => {
    setState('done');
    timers.current.push(
      window.setTimeout(() => {
        closePanel();
        toast(msg);
      }, 900),
    );
  };

  const goAll = async () => {
    const me = { cancelled: false };
    run.current = me;
    setState('busy');
    setProg([1, count]);
    // 先让「正在导出」画出来
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const type = fmt === 'png' ? 'image/png' : 'image/jpeg';
    const r = await exportAll({ type, ext: fmt, quality: JPEG_QUALITY, maxEdge }, (i, n) => { setProg([i, n]); setFrac(0); }, () => me.cancelled, setFrac);
    if (run.current === me) run.current = null;
    if (r.cancelled) {
      closePanel();
      toast(r.ok ? `已取消，导出了 ${r.ok} 张` : '已取消导出');
      return;
    }
    setProg([r.ok + r.failed, r.ok + r.failed]);
    finish(r.failed ? `导出 ${r.ok} 张，${r.failed} 张失败` : `已导出 ${r.ok} 张`);
  };
  const cancel = () => {
    if (run.current) run.current.cancelled = true;
  };

  const go = () => {
    if (state !== 'idle' || nothing) return;
    if (scope === 'all') return void goAll();
    setState('busy');
    if (!live) {
      timers.current = [
        window.setTimeout(() => setState('done'), 1300),
        window.setTimeout(() => {
          closePanel();
          toast(store.get().photo ? '修图引擎没有运行，没有写出文件' : '导出流程演示完毕（设计稿不写出文件）');
        }, 2300),
      ];
      return;
    }
    // 先让「正在导出」画出来
    requestAnimationFrame(() =>
      requestAnimationFrame(async () => {
        const me = { cancelled: false };
        run.current = me;
        try {
          const s = store.get();
          const file = getFile(s.currentId);
          if (!file) return setState('idle');
          const type = fmt === 'png' ? 'image/png' : 'image/jpeg';
          const r = await exportPhoto({
            key: s.currentId, file, params: toParams(s), maxEdge, type, quality: JPEG_QUALITY,
            session: getSession(s.engineId), onProgress: setFrac, cancelled: () => me.cancelled || store.get().currentId !== s.currentId,
          });
          if (run.current === me) run.current = null;
          download(r.blob, out);
          const smaller = dims && (r.width < dims[0] || r.height < dims[1]);
          finish(smaller ? `已导出 ${out}（这台电脑最大只能导出 ${r.width} × ${r.height}）` : r.notes.length ? `已导出 ${out}。${r.notes[0]}` : `已导出 ${out}`);
        } catch (e) {
          if (run.current === me) run.current = null;
          if (e instanceof ExportCancelled) return setState('idle');
          console.warn('[星绘] 导出失败', e);
          setState('idle');
          // 如实说原因（显卡没响应、内存不够…），并记进诊断信息
          recordError('导出', e);
          toast(exportFailText(e));
        }
      }),
    );
  };

  // ───────────── 模型成片 ─────────────
  if (content === 'model') {
    const tier: Tier = tierSel ?? approvedCur?.spec.out ?? '1k';
    const one = scope === 'one' && approvedCur ? approvedCur : null;
    const tierOptions = TIERS.map((t) => {
      if (one) {
        const d = modelExportSize(one.id, t);
        return { id: t, label: `${TIER_LABEL[t]}（${d.width}\u202f×\u202f${d.height}）` };
      }
      return { id: t, label: t === '1k' ? '1K（模型原生）' : `${TIER_LABEL[t]}（长边 ${t === '2k' ? 2048 : 3840}）` };
    });
    const dimsM = one ? modelExportSize(one.id, tier) : null;
    const outM = modelOutName(name, tier, fmt);
    const type = fmt === 'png' ? 'image/png' : 'image/jpeg';
    const without = count - approvedCount;

    const goModel = () => {
      if (state !== 'idle') return;
      const me = { cancelled: false };
      run.current = me;
      setState('busy');
      requestAnimationFrame(() =>
        requestAnimationFrame(async () => {
          try {
            if (scope === 'one' && one) {
              setFrac(0.3);
              const r = await exportModel({ versionId: one.id, tier, type, quality: JPEG_QUALITY });
              if (me.cancelled) return setState('idle');
              setFrac(1);
              download(r.blob, outM);
              finish(r.upscaled ? `已导出 ${outM}（模型原生 ${r.native.width} × ${r.native.height}，已在本机放大）` : `已导出 ${outM}`);
            } else {
              setProg([1, count]);
              const useLocal = missing === 'local' && live;
              if (useLocal) suspendForExport();
              let r;
              try {
                r = await exportAllModel(
                  {
                    tier, type, ext: fmt, quality: JPEG_QUALITY, missing: useLocal ? 'local' : 'skip',
                    exportLocal: useLocal ? (id) => exportLocalOne(id, { type, quality: JPEG_QUALITY }, () => me.cancelled) : undefined,
                    localName: (n, used) => outName(n, fmt, used),
                  },
                  (i, n) => { setProg([i, n]); setFrac(0); },
                  () => me.cancelled,
                );
              } finally {
                if (useLocal) resumeAfterExport();
              }
              if (r.cancelled) {
                closePanel();
                toast(r.ok ? `已取消，导出了 ${r.ok} 张模型成片` : '已取消导出');
                return;
              }
              const parts = [`导出 ${r.ok} 张模型成片`];
              if (r.local) parts.push(`${r.local} 张没有模型成片，导出了本机成片`);
              if (r.skipped) parts.push(`${r.skipped} 张没有模型成片已跳过`);
              if (r.failed) parts.push(`${r.failed} 张失败`);
              setProg([count, count]);
              finish(parts.join('，'));
            }
          } catch (e) {
            console.warn('[星绘] 导出模型成片失败', e);
            setState('idle');
            toast(e instanceof Error && e.message ? `没导出成：${e.message}` : '没导出成，请再试一次');
          } finally {
            if (run.current === me) run.current = null;
          }
        }),
      );
    };

    return (
      <div className="scrim" onPointerDown={closePanel}>
        <div className="export is-model" role="dialog" aria-label="导出" onPointerDown={(e) => e.stopPropagation()}>
          <header className="panel-head">
            <h2>导出</h2>
            <button type="button" className="x" onClick={closePanel} aria-label="关闭">×</button>
          </header>
          {count > 1 && (
            <>
              <label className="caption">范围</label>
              <Segmented label="范围" value={scope} options={[{ id: 'one', label: '这一张', disabled: state !== 'idle' }, { id: 'all', label: `全部 ${count} 张`, disabled: state !== 'idle' }]} onChange={setScope} />
            </>
          )}
          <label className="caption">导出内容</label>
          <Segmented label="导出内容" value={content} options={[{ id: 'local', label: live ? '本机成片' : '本机成片（不可用）', disabled: !live || state !== 'idle' }, { id: 'model', label: '模型成片', disabled: state !== 'idle' }]} onChange={setContent} />
          <label className="caption">格式</label>
          <Segmented label="格式" value={fmt} options={FMT} onChange={setFmt} />
          <label className="caption">尺寸</label>
          <Segmented label="尺寸" value={tier} options={tierOptions} onChange={setTier} />
          {dimsM ? (
            <p className="export-dims num">将导出 {dimsM.width} × {dimsM.height} 像素</p>
          ) : (
            <p className="export-dims num">每张按各自原片的比例，{tier === '1k' ? '用模型原生的像素' : `长边 ${tier === '2k' ? 2048 : 3840}`}</p>
          )}
          {tier !== '1k' && (!dimsM || dimsM.upscaled) && (
            <p className="export-note export-upscale num">
              {dimsM ? `模型原生 ${dimsM.native.width} × ${dimsM.native.height}，已在本机放大；` : '模型原生约 150 万像素，2K、4K 在本机放大；'}放大只让尺寸够用，不增加细节
            </p>
          )}
          {scope === 'all' && without > 0 && (
            <>
              <label className="caption">没有模型成片的照片（{without} 张）</label>
              <Segmented label="没有模型成片的照片" value={live ? missing : 'skip'} options={[{ id: 'skip', label: '跳过' }, { id: 'local', label: live ? '导出本机成片' : '导出本机成片（不可用）', disabled: !live }]} onChange={setMissing} />
            </>
          )}
          <p className="export-note export-meta">{MODEL_META_NOTE}</p>
          <p className="export-name">{scope === 'all' ? <>{approvedCount} 个文件 · 如 {outM}</> : outM}</p>
          <Btn variant="primary" className={`export-go is-${state} ${scope === 'all' ? 'is-batch' : ''}`} onClick={goModel}>
            <span className="export-progress" style={state === 'busy' ? { transform: `scaleX(${scope === 'all' ? (prog[1] ? (prog[0] - 1 + frac) / prog[1] : 0) : frac})` } : undefined} />
            <span className="export-label">
              {state === 'done' ? (
                <>
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path className="tick" d="M3 8.5l3.2 3.2L13 5" pathLength={1} /></svg>
                  好了
                </>
              ) : state === 'busy' ? (
                scope === 'all' ? <>正在导出 <b className="num export-count">{prog[0]} / {prog[1]}</b></> : '正在导出'
              ) : scope === 'all' ? `导出模型成片（${approvedCount} 张）` : '导出模型成片'}
            </span>
          </Btn>
          {scope === 'all' && (
            <div className="export-batch">
              <p>逐张下载。浏览器可能会问是否允许下载多个文件，选「允许」就好。</p>
              {state === 'busy' && <Btn variant="quiet" className="export-cancel" onClick={cancel}>取消</Btn>}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="scrim" onPointerDown={closePanel}>
      <div className="export" role="dialog" aria-label="导出" onPointerDown={(e) => e.stopPropagation()}>
        <header className="panel-head">
          <h2>导出</h2>
          <button type="button" className="x" onClick={closePanel} aria-label="关闭">×</button>
        </header>
        {count > 1 && (
          <>
            <label className="caption">范围</label>
            <Segmented label="范围" value={scope} options={[{ id: 'one', label: '这一张', disabled: state !== 'idle' }, { id: 'all', label: `全部 ${count} 张`, disabled: state !== 'idle' }]} onChange={setScope} />
          </>
        )}
        {hasModel && (
          <>
            <label className="caption">导出内容</label>
            <Segmented label="导出内容" value={content} options={[{ id: 'local', label: '本机成片', disabled: state !== 'idle' }, { id: 'model', label: '模型成片', disabled: state !== 'idle' }]} onChange={setContent} />
          </>
        )}
        {nothing && <p className="export-note export-nothing">还没有可以导出的成片。先用模型修图修一张并通过。</p>}
        <label className="caption">格式</label>
        <Segmented label="格式" value={fmt} options={FMT} onChange={setFmt} />
        <label className="caption">尺寸</label>
        <Segmented label="尺寸" value={sizeValue} options={sizes} onChange={setSizeId} />
        {scope === 'all' ? (
          <p className="export-dims num">{maxEdge ? `长边超过 ${maxEdge} 的缩到 ${maxEdge}，其余按原尺寸` : '每张按各自的原尺寸（超出这台电脑上限的自动缩到能做的最大尺寸）'}</p>
        ) : (
          dims && <p className="export-dims num">将导出 {dims[0]} × {dims[1]} 像素</p>
        )}
        {scope === 'one' && limitNote && <p className="export-note export-limit num">{limitNote}</p>}
        {live && <p className="export-note export-meta">{META_NOTE}</p>}
        <p className="export-name">{scope === 'all' ? <>{count} 个文件 · 如 {out}</> : out}</p>
        <Btn variant="primary" className={`export-go is-${state} ${scope === 'all' ? 'is-batch' : ''}`} disabled={nothing} onClick={go}>
          <span className="export-progress" style={state === 'busy' ? { transform: `scaleX(${scope === 'all' ? (prog[1] ? (prog[0] - 1 + frac) / prog[1] : 0) : frac})` } : undefined} />
          <span className="export-label">
            {state === 'done' ? (
              <>
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path className="tick" d="M3 8.5l3.2 3.2L13 5" pathLength={1} /></svg>
                好了
              </>
            ) : state === 'busy' ? (
              scope === 'all' ? <>正在导出 <b className="num export-count">{prog[0]} / {prog[1]}</b></> : '正在导出'
            ) : scope === 'all' ? `导出全部 ${count} 张` : '导出'}
          </span>
        </Btn>
        {scope === 'one' && state === 'busy' && live && <Btn variant="quiet" className="export-cancel" onClick={cancel}>取消</Btn>}
        {scope === 'all' && (
          <div className="export-batch">
            <p>逐张处理并下载。浏览器可能会问是否允许下载多个文件，选「允许」就好。</p>
            {state === 'busy' && <Btn variant="quiet" className="export-cancel" onClick={cancel}>取消</Btn>}
          </div>
        )}
      </div>
    </div>
  );
}
