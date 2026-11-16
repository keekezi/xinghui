// 模型修图模式的看片台（方案 5.3、5.5）：等待态、失败 / 待确认卡、把关徽标、对比（分屏 / 并排 / 只看成片）、
// 同步缩放平移、脸部特写、版本条、保脸切换；局部重做的框选层（RegionPicker）也叠在这里。
// 两侧图片放在同一个变换容器里（并排时两个容器共用同一组缩放平移参数），缩放、拖动天然同步。
// 本文件还放着模型修图界面共用的小状态（view）：缩放、按住看左侧、特写确认、窄屏抽屉。
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type WheelEvent } from 'react';
import * as analyzer from '../analyzer';
import { getSession, toParams } from '../engine';
import { createStore } from '../store';
import { addFiles, setDragging, store as studio, toast } from '../state';
import '../txt2img/ui.css';
import { Select } from '../txt2img/ui';
import { Btn, Segmented } from '../components/controls';
import { ModelRail } from './ModelRail';
import { ModeSwitch } from './ModeSwitch';
import { isMultiFace } from './compile';
import { EngineGuide } from './EngineGuide';
import { GUARD_RULES, guardSource, shiftText } from './guard';
import { RegionCatcher, RegionPanel, RegionPicker } from './RegionPicker';
import { VersionTools } from './ReviewBar';
import { giveUp, keepFaceFor, progressOf, reconcile, retryJob } from './runner';
import { isVersionSource, mr, selectVersion, setCompare, setShow, setSpec, shownGuard } from './store';
import { imageStore, urlOf } from './versions';
import type { CompareSource, GuardReport, MJob, ModelSpec, ModelVersion } from './types';
import './stage.css';

// ───────────── 共用的小状态 ─────────────

export interface FaceRect { x: number; y: number; w: number; h: number }
export const view = createStore<{
  zoom: number; tx: number; ty: number;
  /** 按住空格 / 「看原片」：临时只显示左侧 */
  peek: boolean;
  /** 第一次通过人像时进入特写确认：版本 id */
  faceAsk: string | null;
  /** 窄屏的修图要求抽屉 */
  railOpen: boolean;
  /** 窄屏底栏的「⋯」 */
  moreOpen: boolean;
  guardOpen: boolean;
  /** 引导卡、失败卡被用户收起的任务 id */
  hiddenJobs: readonly string[];
}>({ zoom: 1, tx: 0, ty: 0, peek: false, faceAsk: null, railOpen: false, moreOpen: false, guardOpen: false, hiddenJobs: [] });

export const openRail = (open = true) => view.set({ railOpen: open });
export const setPeek = (peek: boolean) => { if (view.get().peek !== peek) view.set({ peek }); };

const ZOOM_MAX = 8;
function clampPan(z: number, tx: number, ty: number) {
  const m = Math.max(0, (z - 1) / 2);
  return { tx: Math.min(m, Math.max(-m, tx)), ty: Math.min(m, Math.max(-m, ty)) };
}
export function setZoom(z: number, at = { x: 0, y: 0 }) {
  const v = view.get();
  const nz = Math.min(ZOOM_MAX, Math.max(1, z));
  // 缩放中心不动：画面里 at 处的点，缩放前后都在 at
  const qx = (at.x - v.tx) / v.zoom, qy = (at.y - v.ty) / v.zoom;
  view.set({ zoom: nz, ...clampPan(nz, at.x - qx * nz, at.y - qy * nz) });
}
export const zoomBy = (k: number) => setZoom(view.get().zoom * k);
export function zoomFit() {
  view.set({ zoom: 1, tx: 0, ty: 0 });
  if (mr.get().compare.faceZoom) setCompare({ faceZoom: false });
}
/** 1：原始像素（版本的像素对看片台的像素 1:1） */
export function zoomActual() {
  const el = document.querySelector<HTMLElement>('.mr-frame');
  const v = currentVersionOfStage();
  if (!el || !v) return setZoom(2);
  setZoom(v.width / Math.max(1, el.clientWidth));
}
export function toggleFitActual() {
  if (view.get().zoom > 1.01) zoomFit();
  else zoomActual();
}

function currentVersionOfStage(): ModelVersion | null {
  const p = mr.get().photos[studio.get().currentId];
  return p?.versions.find((x) => x.id === p.currentVersionId) ?? null;
}

// ───────────── 脸部特写 ─────────────

const faceCache = new Map<number, FaceRect | null>();
/** 这张照片主脸框（相对坐标 0..1）。先看分析器缓存，没有再让 guard.ts 现取 */
export async function faceOf(photoId: number, v: ModelVersion | null): Promise<FaceRect | null> {
  if (faceCache.has(photoId)) return faceCache.get(photoId)!;
  let out: FaceRect | null = null;
  const a = analyzer.cached(photoId, 'full') ?? analyzer.cached(photoId, 'preview');
  if (a?.faceBox && a.width && a.height) {
    out = { x: a.faceBox.x / a.width, y: a.faceBox.y / a.height, w: a.faceBox.w / a.width, h: a.faceBox.h / a.height };
  } else if (v) {
    try {
      const g = await guardSource(photoId, v.width, v.height);
      if (g.face) out = { x: g.face.x / v.width, y: g.face.y / v.height, w: g.face.w / v.width, h: g.face.h / v.height };
    } catch {
      out = null;
    }
  }
  faceCache.set(photoId, out);
  return out;
}
export const forgetFace = (photoId?: number) => (photoId === undefined ? faceCache.clear() : faceCache.delete(photoId));

/** 放大到主脸框并切到分屏（快捷键 F；强制特写审片也用它）。返回有没有找到脸 */
export async function faceZoom(on = true): Promise<boolean> {
  if (!on) {
    zoomFit();
    return true;
  }
  const v = currentVersionOfStage();
  const f = await faceOf(studio.get().currentId, v);
  const left: CompareSource = mr.get().compare.left;
  setCompare({ faceZoom: true, view: 'split', splitX: 0.5, left });
  if (!f) {
    view.set({ zoom: 2, tx: 0, ty: 0 });
    toast('没找到人脸框，已放大两倍，请自己核对脸部');
    return false;
  }
  const z = Math.min(ZOOM_MAX, Math.max(1.2, Math.min(1 / (f.w * 1.7), 1 / (f.h * 1.7))));
  const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
  view.set({ zoom: z, ...clampPan(z, -(cx - 0.5) * z, -(cy - 0.5) * z) });
  return true;
}

// ───────────── 保脸：手动打开（改脸型的版本默认关） ─────────────

const keeping = createStore<{ id: string | null }>({ id: null });
/** 对一版现做保脸合成（改脸型的版本默认不做；用户手动打开时调 runner.keepFaceFor）。做完切到保脸成片 */
export async function keepFaceNow(versionId: string): Promise<void> {
  if (keeping.get().id) return;
  keeping.set({ id: versionId });
  try {
    const r = await keepFaceFor(versionId);
    if (r === 'ok') toast('已打开保脸：脸部的五官和纹理取自原片');
    else if (r === 'failed') toast('模型把脸画得和原片差别太大，保脸做不了。建议降低强度或换个要求重做');
    else toast('没找到人脸或分析结果，保脸做不了');
  } catch (e) {
    toast(e instanceof Error ? e.message : '保脸没做成');
  } finally {
    keeping.set({ id: null });
  }
}

// ───────────── 改要求 ─────────────

/** 把一套要求填回栏里，焦点移到补充要求（窄屏先打开抽屉） */
export function editSpec(spec: ModelSpec) {
  setSpec(spec);
  openRail(true);
  window.setTimeout(() => {
    const el = document.querySelector<HTMLTextAreaElement>('.mr-railbox textarea');
    el?.focus();
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, 80);
}

// ───────────── 文案 ─────────────

export const GUARD_TEXT: Record<GuardReport['level'], string> = {
  consistent: '与原片一致', review: '有出入，请复核', mismatch: '出入明显', unknown: '没找到人脸，请自己核对', na: '非人像，不做脸部比对',
};
/** 把关结论给人看的话（改脸型的版本 mismatch / review 用中性文案） */
export function guardText(v: ModelVersion): { text: string; tone: string } {
  const g = shownGuard(v);
  if (v.reshape && (g.level === 'mismatch' || g.level === 'review')) return { text: '按你的要求改了脸型 / 身材，请在特写里确认效果', tone: 'neutral' };
  return { text: GUARD_TEXT[g.level], tone: g.level };
}

function compareLabel(c: CompareSource, v: ModelVersion | null, versions: readonly ModelVersion[]): string {
  if (isVersionSource(c)) {
    const o = versions.find((x) => x.id === c.versionId);
    return o ? `v${o.seq}` : '其它版本';
  }
  switch (c) {
    case 'original': return '原片';
    case 'local': return '本机成片';
    case 'raw': return '模型原样';
    case 'base': return v ? `底图（${v.base === 'local' ? '本机成片' : '原片'}）` : '原片';
  }
}
const keyOf = (c: CompareSource) => (isVersionSource(c) ? `v:${c.versionId}` : c);

// ───────────── 小部件 ─────────────

function useTick(on: boolean, ms = 250) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(() => set((n) => n + 1), ms);
    return () => window.clearInterval(t);
  }, [on, ms]);
}

function GuardBadge({ v, multi }: { v: ModelVersion; multi: boolean }) {
  const open = view.use((s) => s.guardOpen);
  const g = shownGuard(v);
  const { text, tone } = guardText(v);
  return (
    <div className={`mr-guard is-${tone}`}>
      <button type="button" className="mr-guard-btn" aria-expanded={open} onClick={() => view.set({ guardOpen: !open })} title="点开看结构比对的各项数值">
        <i className={`mr-sdot is-${tone}`} />
        <span className="mr-guard-text">{text}</span>
        {multi && g.level !== 'na' && <em className="mr-guard-multi">只比对了主要人物，其他人请逐个看</em>}
      </button>
      {open && (
        <div className="mr-guard-pop" role="tooltip">
          <MetricsList g={g} />
          {g.reasons.length > 0 && <ul className="mr-guard-reasons">{g.reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
          <p className="mr-guard-note">五官位移是成片里的脸相对原片挪动的距离占脸宽多少，{GUARD_RULES.shiftOkPct}% 以内算一致。结构比对在本机用 CPU 完成，只看主脸；最终以你看过的特写为准。</p>
        </div>
      )}
    </div>
  );
}

function MetricsList({ g }: { g: GuardReport }) {
  const m = g.metrics;
  const items: [string, string][] = [];
  if (m.faceIou != null) items.push(['脸部位置', m.faceIou.toFixed(2)]);
  if (m.structure != null) items.push(['脸部结构', m.structure.toFixed(2)]);
  if (m.shiftPct != null) items.push(['五官位移（占脸宽）', shiftText(m.shiftPct)]);
  if (m.scale != null) items.push(['脸部缩放', m.scale.toFixed(3)]);
  if (m.hueDeg != null) items.push(['肤色色相', `${m.hueDeg >= 0 ? '+' : ''}${m.hueDeg.toFixed(0)}°`]);
  if (m.ev != null) items.push(['亮度', `${m.ev >= 0 ? '+' : ''}${m.ev.toFixed(2)} EV`]);
  if (m.satRatio != null) items.push(['饱和度', `×${m.satRatio.toFixed(2)}`]);
  if (m.frame != null) items.push(['整体构图', m.frame.toFixed(2)]);
  if (m.weakTiles != null) items.push(['弱块', String(m.weakTiles)]);
  if (!items.length) return <p className="mr-guard-note">这一版没有比对数值。</p>;
  return (
    <dl className="mr-guard-metrics">
      {items.map(([k, val]) => <div key={k} className={k.length > 4 ? 'is-wide' : undefined}><dt>{k}</dt><dd className="num">{val}</dd></div>)}
    </dl>
  );
}

/** 本机成片：用当前会话现画一张（引擎就绪时才有） */
function LocalCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  const engineId = studio.use((s) => s.engineId);
  const rev = studio.use((s) => s.rev);
  const look = studio.use((s) => s.look);
  const strength = studio.use((s) => s.strength);
  const adjust = studio.use((s) => s.adjust);
  useEffect(() => {
    const c = ref.current;
    const session = getSession(studio.get().engineId);
    if (!c || !session) return;
    try {
      session.render(c, toParams(studio.get()));
    } catch (e) {
      console.warn('[星绘] 本机成片渲染失败', e);
    }
  }, [engineId, rev, look, strength, adjust]);
  return <canvas ref={ref} className="mr-img" data-layer="local" />;
}

function Pic({ src, kind, label }: { src: string | 'local' | null; kind: 'left' | 'right'; label: string }) {
  if (src === 'local') return <LocalCanvas />;
  if (!src) return <div className="mr-img mr-img-empty" aria-label={label} />;
  return <img className="mr-img" src={src} alt={label} draggable={false} data-layer={kind} />;
}

// ───────────── 等待、失败、待确认 ─────────────

const STAGE_TEXT = { queue: '排队中', prepare: '准备底图', model: '模型正在重画', check: '正在比对脸部' } as const;

function JobOverlay({ job, idempotent }: { job: MJob; idempotent: boolean }) {
  const open = job.status === 'queued' || job.status === 'preparing' || job.status === 'running' || job.status === 'checking';
  useTick(open);
  const hidden = view.use((s) => s.hiddenJobs.includes(job.id));
  if (hidden) return null;
  if (open) {
    let p = { stage: 'queue' as 'queue' | 'prepare' | 'model' | 'check', fraction: 0, waitedMs: 0, ahead: 0 };
    try {
      p = progressOf(job.id);
    } catch { /* 空壳阶段 */ }
    const stage = job.status === 'queued' ? 'queue' : job.status === 'preparing' ? 'prepare' : job.status === 'checking' ? 'check' : p.stage;
    const sec = Math.round(p.waitedMs / 1000);
    const frac = Math.min(0.995, Math.max(0, p.fraction));
    return (
      <div className={`mr-wait is-${stage}`} role="status" aria-live="polite">
        <div className="mr-wait-card">
          <svg className="mr-ring" viewBox="0 0 44 44" aria-hidden="true">
            <circle cx="22" cy="22" r="19" className="mr-ring-bg" />
            <circle cx="22" cy="22" r="19" className="mr-ring-fg" style={{ strokeDashoffset: 119.4 * (1 - frac) } as CSSProperties} />
          </svg>
          <div className="mr-wait-text">
            <b>{stage === 'queue' ? (p.ahead > 0 ? `排队中，前面还有 ${p.ahead} 张` : '排队中，马上开始') : STAGE_TEXT[stage]}</b>
            {stage !== 'queue' && <span className="num">已等待 {sec} 秒 · {Math.round(frac * 100)}%</span>}
            {stage === 'model' && <span className="mr-wait-tip">可以先去看别的照片，做好了会提示</span>}
          </div>
        </div>
        <div className="mr-wait-bar"><i style={{ transform: `scaleX(${frac})` }} /></div>
      </div>
    );
  }
  const hide = () => view.set({ hiddenJobs: [...view.get().hiddenJobs, job.id] });
  if (job.status === 'failed') {
    return (
      <div className="mr-card mr-fail" role="alert">
        <h3><i className="mr-sdot is-mismatch" />这一张没修成</h3>
        <p>{job.error?.message || '出错了，请再试一次。'}</p>
        {job.error?.maybeBilled && !job.error.message.includes('计费') && <p className="mr-card-sub">这一次有可能已经计费。</p>}
        <div className="mr-card-act">
          <Btn variant="primary" className="mr-fail-retry" onClick={() => retryJob(job.id)}>重做</Btn>
          <Btn onClick={() => editSpec(job.spec)}>改要求</Btn>
          <Btn variant="quiet" onClick={hide}>收起</Btn>
        </div>
      </div>
    );
  }
  if (job.status === 'unconfirmed') {
    return (
      <div className="mr-card mr-unconfirmed" role="status">
        <h3><i className="mr-sdot is-review" />结果待确认</h3>
        {idempotent ? (
          <>
            <p>请求发出后连接断了。正在核对，不会重复生成。</p>
            <div className="mr-card-act">
              <Btn variant="primary" className="mr-reconcile" onClick={() => void reconcile(job.id)}>核对结果</Btn>
              <Btn variant="quiet" className="mr-giveup" onClick={() => giveUp(job.id)}>放弃这一张</Btn>
            </div>
          </>
        ) : (
          <>
            <p>请求发出后连接断了，这个服务端没法取回结果。这一张可能已经计费。</p>
            <div className="mr-card-act">
              <Btn onClick={() => retryJob(job.id)}>重新生成（可能重复计费）</Btn>
              <Btn variant="quiet" className="mr-giveup" onClick={() => giveUp(job.id)}>放弃这一张</Btn>
            </div>
          </>
        )}
      </div>
    );
  }
  if (job.status === 'cancelled') {
    return (
      <div className="mr-pill-note" role="status">
        已取消
        <button type="button" aria-label="收起" onClick={hide}>×</button>
      </div>
    );
  }
  return null;
}

// ───────────── 看片区 ─────────────

function Viewer({ v, versions, base, baseLabel, left, right, leftLabel, rightLabel }: {
  v: ModelVersion | null; versions: readonly ModelVersion[]; base: string | 'local' | null; baseLabel: string;
  left: string | 'local' | null; right: string | null; leftLabel: string; rightLabel: string;
}) {
  const compare = mr.use((s) => s.compare);
  const zoom = view.use((s) => s.zoom);
  const tx = view.use((s) => s.tx);
  const ty = view.use((s) => s.ty);
  const peek = view.use((s) => s.peek);
  const ratio = studio.use((s) => s.photo?.ratio ?? 0.8);
  const drag = useRef<{ mode: 'split' | 'pan'; x: number; y: number; tx: number; ty: number; el: HTMLElement } | null>(null);
  void versions;

  const has = !!v && !!right;
  const mode = has ? compare.view : 'after';
  const transform = `translate(${tx * 100}%, ${ty * 100}%) scale(${zoom})`;
  const showRight = has && !peek;

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || mr.get().regionDraft) return;
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    const nearSplit = mode === 'split' && has && Math.abs(e.clientX - (r.left + r.width * compare.splitX)) < 18;
    if (!nearSplit && zoom <= 1.001) {
      if (mode === 'split' && has) {
        // 没放大时在画面任意处按下就移分屏线（与本机看片台一致）
        el.setPointerCapture(e.pointerId);
        drag.current = { mode: 'split', x: e.clientX, y: e.clientY, tx, ty, el };
        setCompare({ splitX: Math.min(0.98, Math.max(0.02, (e.clientX - r.left) / r.width)) });
      }
      return;
    }
    el.setPointerCapture(e.pointerId);
    drag.current = { mode: nearSplit ? 'split' : 'pan', x: e.clientX, y: e.clientY, tx, ty, el };
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const r = d.el.getBoundingClientRect();
    if (d.mode === 'split') setCompare({ splitX: Math.min(0.98, Math.max(0.02, (e.clientX - r.left) / r.width)) });
    else view.set(clampPan(view.get().zoom, d.tx + (e.clientX - d.x) / r.width, d.ty + (e.clientY - d.y) / r.height));
  };
  const onUp = () => { drag.current = null; };
  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (!has && !base) return;
    const r = e.currentTarget.getBoundingClientRect();
    const at = { x: (e.clientX - r.left) / r.width - 0.5, y: (e.clientY - r.top) / r.height - 0.5 };
    setZoom(view.get().zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), at);
  };

  const frame = (key: string, content: ReactNode, extra?: ReactNode) => (
    <div
      key={key}
      className={`mr-frame ${zoom > 1.001 ? 'is-zoomed' : ''}`}
      style={{ ['--ar' as string]: ratio } as CSSProperties}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
      onWheel={onWheel}
      onDoubleClick={() => { if (!mr.get().regionDraft) toggleFitActual(); }}
    >
      <div className="mr-zoom" style={{ transform }}>{content}</div>
      {extra}
    </div>
  );

  if (mode === 'side') {
    return (
      <div className="mr-viewer is-side">
        {frame('l', <div className="mr-layer"><Pic src={left} kind="left" label={leftLabel} /></div>, <span className="mr-tag mr-tag-l">{leftLabel}</span>)}
        {frame('r', <div className="mr-layer">{showRight ? <Pic src={right} kind="right" label={rightLabel} /> : <Pic src={left} kind="left" label={leftLabel} />}</div>, <><span className="mr-tag mr-tag-r">{peek ? leftLabel : rightLabel}</span><RegionPicker /></>)}
      </div>
    );
  }
  return (
    <div className={`mr-viewer is-${mode}`}>
      {frame(
        'one',
        <>
          <div className="mr-layer"><Pic src={has ? left : base} kind="left" label={has ? leftLabel : baseLabel} /></div>
          {has && (
            <div className="mr-layer mr-layer-after" style={{ opacity: showRight ? 1 : 0, clipPath: mode === 'split' ? `inset(0 0 0 ${compare.splitX * 100}%)` : undefined }}>
              <Pic src={right} kind="right" label={rightLabel} />
            </div>
          )}
        </>,
        <>
          {mode === 'split' && has && (
            <div className="mr-split" style={{ left: `${compare.splitX * 100}%` }} aria-hidden="true">
              <span className="mr-split-handle">
                <svg viewBox="0 0 24 24" width="16" height="16"><path d="M9 6l-5 6 5 6M15 6l5 6-5 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </span>
            </div>
          )}
          {has && mode === 'split' && <><span className="mr-tag mr-tag-l">{leftLabel}</span><span className="mr-tag mr-tag-r">{peek ? leftLabel : rightLabel}</span></>}
          {has && mode === 'after' && <span className="mr-tag mr-tag-r">{peek ? leftLabel : rightLabel}</span>}
          {!has && base === 'local' && <span className="mr-tag mr-tag-l">{baseLabel}</span>}
          <RegionPicker />
        </>,
      )}
    </div>
  );
}

function VersionStrip({ versions, current }: { versions: readonly ModelVersion[]; current: string | null }) {
  const list = useRef<HTMLDivElement>(null);
  imageStore.use((s) => s.rev);
  useEffect(() => {
    const el = list.current?.querySelector<HTMLElement>('.is-on');
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  }, [current]);
  if (!versions.length) return null;
  return (
    <div ref={list} className="mr-versions" role="listbox" aria-label="版本">
      {versions.map((x, n) => {
        const t = x.thumbKey ? urlOf(x.thumbKey) : null;
        const tone = guardText(x).tone;
        return (
          <button
            key={x.id}
            type="button"
            role="option"
            aria-selected={x.id === current}
            className={`mr-ver ${x.id === current ? 'is-on' : ''} is-${x.review}`}
            style={{ animationDelay: `${Math.min(n, 6) * 0.04}s` }}
            title={`第 ${x.seq} 版 · ${x.review === 'approved' ? '已通过' : x.review === 'rejected' ? '不采用' : '待审'} · ${guardText(x).text}`}
            onClick={() => selectVersion(x.photoId, x.id)}
          >
            <span className="mr-ver-thumb">{t && <img src={t} alt="" draggable={false} />}</span>
            <span className="mr-ver-name num">v{x.seq}{x.review === 'approved' && <b aria-label="已通过">✓</b>}</span>
            <i className={`mr-sdot is-${tone}`} />
            {x.region && <em className="mr-ver-region" title="局部重做">局部</em>}
          </button>
        );
      })}
    </div>
  );
}

function KeepToggle({ v }: { v: ModelVersion }) {
  const busy = keeping.use((s) => s.id === v.id);
  if (v.guard.raw.level === 'na') return null;
  if (v.keptKey) {
    return (
      <div className="mr-keep">
        <Segmented label="保脸" value={v.show} options={[{ id: 'kept', label: '保脸成片' }, { id: 'raw', label: '模型原样' }]} onChange={(s) => setShow(v.id, s)} />
      </div>
    );
  }
  return (
    <div className="mr-keep is-off">
      <span className="mr-keep-state">保脸：关</span>
      <span className="mr-keep-why">{v.reshape ? '这一版按你的要求改动脸型或身材，保脸合成自动关闭' : '这一版没有做保脸合成'}</span>
      <button type="button" className="mr-link mr-keep-on" disabled={busy} onClick={() => void keepFaceNow(v.id)}>{busy ? '正在合成…' : '打开保脸'}</button>
    </div>
  );
}

// ───────────── 看片台 ─────────────

export function ModelStage(): ReactNode {
  const photoId = studio.use((s) => s.currentId);
  const photo = studio.use((s) => s.photo);
  const phase = studio.use((s) => s.phase);
  const dragging = studio.use((s) => s.dragging);
  const batch = studio.use((s) => s.photos.length > 0);
  const live = studio.use((s) => !!s.photo && s.engine === 'ready');
  const pm = mr.use((s) => s.photos[photoId]);
  const jobs = mr.use((s) => s.jobs);
  const compare = mr.use((s) => s.compare);
  const service = mr.use((s) => s.service);
  const mode = mr.use((s) => s.mode);
  const faceAsk = view.use((s) => s.faceAsk);
  const regionOn = mr.use((s) => !!s.regionDraft && s.regionDraft.photoId === photoId);
  const specBase = mr.use((s) => s.spec.base);
  // 图片从「我的资产」读回后重新取对象 URL
  imageStore.use((s) => s.rev);

  const versions = pm?.versions ?? [];
  const v = versions.find((x) => x.id === pm?.currentVersionId) ?? null;
  // 这张照片最新的一条任务：没结束的、或比当前版本新的失败 / 待确认 / 已取消
  let job: MJob | null = null;
  for (let i = jobs.length - 1; i >= 0; i--) {
    const j = jobs[i]!;
    if (j.photoId !== photoId) continue;
    if (j.status === 'done') break;
    if (!v || j.queuedAt >= v.createdAt) job = j;
    break;
  }

  // 换照片、换版本时回到适应窗口；版本换了就收起数值浮层
  useEffect(() => {
    view.set({ zoom: 1, tx: 0, ty: 0, guardOpen: false });
    if (mr.get().compare.faceZoom) setCompare({ faceZoom: false });
  }, [photoId, v?.id]);
  // 左侧选的是已经不在的版本、或者本机成片不可用了：退回底图
  useEffect(() => {
    const c = compare.left;
    if ((isVersionSource(c) && !versions.some((x) => x.id === c.versionId)) || (c === 'local' && !live) || (c === 'raw' && !v?.keptKey)) setCompare({ left: 'base' });
  }, [compare.left, versions, live, v?.keptKey]);

  const orig = photo?.url ?? null;
  // 还没有成片时看片台放「将要发出去的底图」：底图选了本机成片且引擎可用，就现画本机成片
  const idleBase: string | 'local' | null = specBase === 'local' && live ? 'local' : orig;
  const idleBaseLabel = idleBase === 'local' ? '本机成片（底图）' : '原片';
  const shown = v ? urlOf(v.show === 'kept' && v.keptKey ? v.keptKey : v.rawKey) : null;
  let left: string | 'local' | null = orig;
  const c = compare.left;
  if (v) {
    if (c === 'base') left = urlOf(v.baseKey) ?? orig;
    else if (c === 'original') left = orig;
    else if (c === 'local') left = live ? 'local' : orig;
    else if (c === 'raw') left = urlOf(v.rawKey);
    else if (isVersionSource(c)) {
      const o = versions.find((x) => x.id === c.versionId);
      left = o ? urlOf(o.show === 'kept' && o.keptKey ? o.keptKey : o.rawKey) : orig;
    }
  }
  const leftLabel = compareLabel(c, v, versions);
  const rightLabel = v ? `v${v.seq} · ${v.show === 'kept' && v.keptKey ? '保脸成片' : '模型原样'}` : '成片';

  const leftOptions: { id: string; label: string; disabled?: boolean }[] = [];
  if (v) {
    leftOptions.push({ id: 'base', label: compareLabel('base', v, versions) });
    if (v.base !== 'original') leftOptions.push({ id: 'original', label: '原片' });
    leftOptions.push({ id: 'local', label: live ? '本机成片' : '本机成片（不可用）', disabled: !live });
    if (v.keptKey && v.show === 'kept') leftOptions.push({ id: 'raw', label: '模型原样' });
    for (const o of versions) if (o.id !== v.id) leftOptions.push({ id: `v:${o.id}`, label: `v${o.seq}${o.review === 'approved' ? ' ✓' : ''}` });
  }
  const pickLeft = (id: string) => setCompare({ left: id.startsWith('v:') ? { versionId: id.slice(2) } : (id as CompareSource) });
  const ratioBad = !!v && !!photo && Math.abs(v.width / v.height - photo.ratio) / photo.ratio > 0.005 && Math.abs(v.sourceRatio.w / v.sourceRatio.h - v.width / v.height) / (v.width / v.height) > 0.005;
  const multi = !!v && (() => { try { return isMultiFace(v.spec); } catch { return false; } })();

  return (
    <main
      className={`stage mr-stage ${dragging ? 'is-dragging' : ''} ${faceAsk ? 'is-face-ask' : ''} ${regionOn ? 'is-region' : ''}`}
      data-mode={mode}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(Array.from(e.dataTransfer.files)); }}
    >
      {phase !== 'empty' && (
        <div className="mr-stage-inner">
          <div className="mr-toolbar">
            <div className="mr-toolbar-l">
              {v ? <GuardBadge v={v} multi={multi} /> : (
                <>
                  <span className="mr-guard is-idle"><i className="mr-sdot is-na" /><span className="mr-guard-text">{idleStatus(job, idleBaseLabel)}</span></span>
                  {/* 下一步的提示放在工具条上，不叠在照片上 */}
                  {!job && !regionOn && <IdleHint />}
                </>
              )}
            </div>
            {v && (
              <div className="mr-toolbar-r">
                <label className="mr-left-pick">
                  <span className="caption">对比</span>
                  <Select label="对比的左侧" value={keyOf(c)} options={leftOptions} onChange={pickLeft} />
                </label>
                <Segmented label="对比方式" value={compare.view} options={[{ id: 'split', label: '分屏' }, { id: 'side', label: '并排' }, { id: 'after', label: '只看成片' }]} onChange={(view) => setCompare({ view })} />
                <Btn
                  variant="quiet"
                  className="mr-peek-btn"
                  title="按住看左侧（也可以按住空格）"
                  onPointerDown={() => setPeek(true)}
                  onPointerUp={() => setPeek(false)}
                  onPointerLeave={() => setPeek(false)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') setPeek(true); }}
                  onKeyUp={() => setPeek(false)}
                >
                  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10z" fill="none" stroke="currentColor" strokeWidth="1.4" /><circle cx="10" cy="10" r="2.4" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
                  <span className="btn-text">看{c === 'original' || (c === 'base' && v.base === 'original') ? '原片' : '左侧'}</span>
                </Btn>
                <Btn variant="quiet" active={compare.faceZoom} className="mr-face-btn" onClick={() => void faceZoom(!compare.faceZoom)} title="放大到主脸、切到分屏（F）">
                  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="10" cy="9" r="5.2" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M8 8.4h.01M12 8.4h.01M8.2 11.2c1 .8 2.6.8 3.6 0" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /><path d="M2.5 6V3.5a1 1 0 0 1 1-1H6M14 2.5h2.5a1 1 0 0 1 1 1V6M17.5 14v2.5a1 1 0 0 1-1 1H14M6 17.5H3.5a1 1 0 0 1-1-1V14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
                  <span className="btn-text">脸部特写</span>
                </Btn>
              </div>
            )}
          </div>
          <div className={`mr-view-row ${regionOn ? 'is-region' : ''}`}>
          <div className="mr-view-wrap">
            {ratioBad && <p className="mr-ratio-bad" role="alert">成片和原片的比例对不上（差超过 0.5%），这一版不能通过。请重做一次，并把诊断信息发给开发。</p>}
            <Viewer v={v} versions={versions} base={idleBase} baseLabel={idleBaseLabel} left={left} right={shown} leftLabel={leftLabel} rightLabel={rightLabel} />
            {job && <JobOverlay job={job} idempotent={!!service?.idempotent} />}
            <ZoomReadout />
            <RegionCatcher />
          </div>
          {/* 引导卡、局部重做面板放在照片旁边（宽屏在右、窄屏在下），照片缩到剩下的地方，任何部分都不被盖住 */}
          <div className="mr-dock">
            {!v && !job && <EngineGuide />}
            <RegionPanel />
          </div>
          </div>
          <div className="mr-under">
            <VersionStrip versions={versions} current={v?.id ?? null} />
            <VersionTools hasVersion={!!v} />
            {v && <KeepToggle v={v} />}
          </div>
        </div>
      )}
      <div className="drop-veil" aria-hidden="true">
        <span>{batch ? '松手，加进这一批' : '松手，开始修图'}</span>
      </div>
    </main>
  );
}

/** 还没有成片时左上角的状态：按这张照片最新任务的真实状态说 */
function idleStatus(job: MJob | null, baseLabel: string): string {
  if (!job) return `${baseLabel} · 还没有模型成片`;
  switch (job.status) {
    case 'queued': return '排队中';
    case 'preparing': case 'running': case 'checking': return '模型修图进行中';
    case 'unconfirmed': return '结果待确认';
    case 'failed': return '这一张没修成';
    case 'cancelled': return '已取消 · 还没有模型成片';
    default: return `${baseLabel} · 还没有模型成片`;
  }
}

function IdleHint() {
  const service = mr.use((s) => s.service);
  const theme = document.documentElement.dataset.theme;
  if (!service?.configured) return null;
  return <span className="mr-idle">在{theme === 'studio' ? '左侧' : '右侧'}选好要求，点「修这一张」</span>;
}

function ZoomReadout() {
  const zoom = view.use((s) => s.zoom);
  if (zoom <= 1.001) return null;
  return (
    <button type="button" className="mr-zoom-readout num" onClick={zoomFit} title="回到适应窗口（0）">
      {Math.round(zoom * 100)}% · 适应窗口
    </button>
  );
}

/** 模型修图栏的外壳：布局钩子（暗房在右、影楼在左、窄屏是底部抽屉）+ 修图方式开关 + A 包的栏 */
export function ModelRailBox(): ReactNode {
  const open = view.use((s) => s.railOpen);
  return (
    <aside className={`mr-railbox ${open ? 'is-open' : ''}`} aria-label="模型修图要求">
      <div className="mr-rail-handle">
        <ModeSwitch />
        <button type="button" className="mr-rail-toggle" aria-expanded={open} onClick={() => openRail(!open)}>
          {open ? '收起修图要求' : '打开修图要求'}
          <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M2.5 7.5L6 4l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      </div>
      <div className="mr-rail-switch"><ModeSwitch /></div>
      <div className="mr-rail-body"><ModelRail /></div>
      <button type="button" className="mr-rail-scrim" aria-label="收起修图要求" tabIndex={-1} onClick={() => openRail(false)} />
    </aside>
  );
}
