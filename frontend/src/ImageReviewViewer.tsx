import { useEffect, useRef, useState, type Dispatch, type SetStateAction, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeftRight, Expand, ExternalLink, Maximize2, Minimize2, Move, RefreshCw, Scan, X, ZoomIn, ZoomOut } from 'lucide-react';
import { fitImageScale, panImageBy, resolveImageView, zoomImageAt, clamp, type ImagePoint, type ImageSize } from './imageReviewGeometry';
import './image-review.css';

// Motion Prompt #087 / #162 / #160 · MIT License (c) 2026 Shohei Ohtaki.
// https://showheyohtaki.github.io/motion-prompt/#087 · https://showheyohtaki.github.io/motion-prompt/#162
// Real images and shared transforms replace the demo's simulated before/after.
// Modal focus return follows the workspace's native-dialog image-viewer reference.
type ViewMode = 'compare' | 'original' | 'output';
type ViewState = { mode: ViewMode; zoom: 'fit' | number; center: ImagePoint; split: number };
type ImageInfo = ImageSize & { url: string; loaded: boolean; error: boolean };
export type PhotoLoadState = 'loading' | 'ready' | 'error';
export type ImageReviewViewerProps = { original: string; output?: string; name: string; originalLabel?: string; outputLabel?: string; onPhotoLoad?: (state: PhotoLoadState) => void };
const emptySize = { width: 1, height: 1 };

function useImageInfo(url: string, revision: number): ImageInfo {
  const [info, setInfo] = useState<ImageInfo>({ ...emptySize, url, loaded: false, error: false });
  useEffect(() => {
    let alive = true;
    setInfo({ ...emptySize, url, loaded: false, error: false });
    if (!url) return;
    const picture = new Image();
    picture.onload = () => { if (alive) setInfo({ url, width: picture.naturalWidth, height: picture.naturalHeight, loaded: true, error: false }); };
    picture.onerror = () => { if (alive) setInfo({ ...emptySize, url, loaded: false, error: true }); };
    picture.src = url;
    return () => { alive = false; picture.onload = null; picture.onerror = null; };
  }, [url, revision]);
  return info.url === url ? info : { ...emptySize, url, loaded: false, error: false };
}

function LargeImageDialog({ name, origin, onClose, children }: { name: string; origin: DOMRect | null; onClose: () => void; children: React.ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closing = useRef(false), timer = useRef<number>(0);
  const [isClosing, setIsClosing] = useState(false);
  function collapsedTransform(node: HTMLDialogElement) {
    const target = node.getBoundingClientRect();
    if (!origin || !target.width || !target.height) return 'scale(.96)';
    return 'translate(' + (origin.left - target.left) + 'px,' + (origin.top - target.top) + 'px) scale(' + (origin.width / target.width) + ',' + (origin.height / target.height) + ')';
  }
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    const hadParentDialog = Boolean(document.querySelector('dialog[open]'));
    document.body.style.overflow = 'hidden';
    const node = dialog.current!;
    node.showModal();
    const animation = node.animate([{ transform: collapsedTransform(node), opacity: .6 }, { transform: 'none', opacity: 1 }], { duration: 450, easing: 'cubic-bezier(.215,.61,.355,1)' });
    return () => { animation.cancel(); clearTimeout(timer.current); node.close(); document.body.style.overflow = document.querySelector('dialog[open]') ? 'hidden' : hadParentDialog ? '' : overflow; if (before?.isConnected) before.focus({ preventScroll: true }); };
  }, []);
  function close() {
    if (closing.current) return;
    closing.current = true; setIsClosing(true);
    const node = dialog.current!;
    node.animate([{ transform: 'none', opacity: 1 }, { transform: collapsedTransform(node), opacity: 0 }], { duration: 350, easing: 'cubic-bezier(.645,.045,.355,1)', fill: 'forwards' });
    timer.current = window.setTimeout(onClose, 350);
  }
  return createPortal(<dialog ref={dialog} className={'image-review-dialog' + (isClosing ? ' is-closing' : '')} aria-label={'大图审片 · ' + name} data-motion-source="162"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); close(); }}>
    <header className="image-review-dialog-heading"><div><Maximize2 size={17}/><strong title={name}>{name}</strong><span>大图审片</span></div><button type="button" className="image-review-control" onClick={close} aria-label="关闭大图审片"><Minimize2 size={16}/><span>返回审片</span><X size={16}/></button></header>
    {children}
  </dialog>, document.body);
}

export function ImageReviewViewer(props: ImageReviewViewerProps) {
  const wrapper = useRef<HTMLDivElement>(null);
  const [large, setLarge] = useState(false);
  const [origin, setOrigin] = useState<DOMRect | null>(null);
  const [revision, setRevision] = useState(0);
  const before = useImageInfo(props.original, revision), after = useImageInfo(props.output || '', revision);
  const [decodeFailed, setDecodeFailed] = useState(false);
  // Wait for the visible image nodes to decode before a continuous-review dissolve.
  useEffect(() => {
    const notify = props.onPhotoLoad;
    if (!notify) return;
    const required = [before, after].filter(image => image.url);
    if (required.some(image => image.error)) { notify('error'); return; }
    if (!required.length || required.some(image => !image.loaded)) { notify('loading'); return; }
    let alive = true;
    const nodes = Array.from(wrapper.current?.querySelectorAll<HTMLImageElement>('.image-review-layer img') || []);
    Promise.all(nodes.map(image => image.decode?.())).then(
      () => { if (alive) notify('ready'); },
      () => {
        if (!alive) return;
        const available = nodes.every(image => image.complete && image.naturalWidth);
        setDecodeFailed(!available);
        notify(available ? 'ready' : 'error');
      },
    );
    return () => { alive = false; };
  }, [before.url, before.loaded, before.error, after.url, after.loaded, after.error, props.onPhotoLoad]);
  const [view, setView] = useState<ViewState>({ mode: props.original && props.output ? 'compare' : props.output ? 'output' : 'original', zoom: 'fit', center: { x: .5, y: .5 }, split: 50 });
  useEffect(() => { setLarge(false); setView({ mode: props.original && props.output ? 'compare' : props.output ? 'output' : 'original', zoom: 'fit', center: { x: .5, y: .5 }, split: 50 }); }, [props.original, props.output]);
  const asFailed = (info: ImageInfo) => decodeFailed ? { ...info, loaded: false, error: true } : info;
  const shared = { ...props, before: asFailed(before), after: asFailed(after), view, setView, revision, onRetry: () => {
    setDecodeFailed(false);
    setRevision(value => value + 1);
  } };
  return <div className="image-review-container" ref={wrapper}>
    <ReviewSurface {...shared} active={!large} onExpand={() => { setOrigin(wrapper.current?.getBoundingClientRect() || null); setLarge(true); }} />
    {large && <LargeImageDialog name={props.name} origin={origin} onClose={() => setLarge(false)}><ReviewSurface {...shared} active large /></LargeImageDialog>}
  </div>;
}

type SurfaceProps = ImageReviewViewerProps & { before: ImageInfo; after: ImageInfo; view: ViewState; setView: Dispatch<SetStateAction<ViewState>>; revision: number; onRetry: () => void; onExpand?: () => void; active: boolean; large?: boolean };
function ReviewSurface({ original, output, name, originalLabel = '原片', outputLabel = '修图结果', before, after, view, setView, revision, onRetry, onExpand, active, large = false }: SurfaceProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState<ImageSize>({ width: 1, height: 1 });
  const pointers = useRef(new Map<number, ImagePoint>());
  const splitPointer = useRef<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const image = view.mode === 'original' || !output ? before : after;
  const fit = fitImageScale(image, area);
  const scale = view.zoom === 'fit' ? fit : clamp(view.zoom, fit, 4);
  const geometry = resolveImageView(image, area, scale, view.center);
  const ready = view.mode === 'compare' ? before.loaded && after.loaded : image.loaded;
  const failed = view.mode === 'compare' ? before.error || after.error : image.error;
  const aspectMismatch = view.mode === 'compare' && before.loaded && after.loaded && Math.abs(before.width / before.height - after.width / after.height) > .01;
  const transform: CSSProperties = { width: image.width, height: image.height, transform: 'translate3d(' + geometry.left + 'px,' + geometry.top + 'px,0) scale(' + scale + ')' };
  useEffect(() => {
    const node = viewport.current!;
    const measure = () => setArea({ width: node.clientWidth, height: node.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { if (!active) { pointers.current.clear(); setDragging(false); } }, [active]);
  function currentView(previous: ViewState) { return resolveImageView(image, area, previous.zoom === 'fit' ? fit : clamp(previous.zoom, fit, 4), previous.center); }
  function point(event: { clientX: number; clientY: number }): ImagePoint { const rect = viewport.current!.getBoundingClientRect(); return { x: event.clientX - rect.left, y: event.clientY - rect.top }; }
  function applyZoom(factor: number, anchor: ImagePoint, nextAnchor?: ImagePoint, absolute = false) {
    if (!ready) return;
    setView(previous => { const current = currentView(previous); const next = zoomImageAt(image, area, current, absolute ? factor : current.scale * factor, anchor, nextAnchor); return { ...previous, zoom: next.scale, center: next.center }; });
  }
  const wheelAction = useRef<(event: WheelEvent) => void>(() => {});
  wheelAction.current = event => { if (!active || !ready) return; event.preventDefault(); applyZoom(Math.exp(-clamp(event.deltaY, -160, 160) * .003), point(event)); };
  useEffect(() => { const node = viewport.current!; const handle = (event: WheelEvent) => wheelAction.current(event); node.addEventListener('wheel', handle, { passive: false }); return () => node.removeEventListener('wheel', handle); }, []);
  function fitImage() { setView(previous => ({ ...previous, zoom: 'fit', center: { x: .5, y: .5 } })); viewport.current?.focus({ preventScroll: true }); }
  function pixelSize() { applyZoom(1, { x: area.width / 2, y: area.height / 2 }, undefined, true); viewport.current?.focus({ preventScroll: true }); }
  function changeMode(mode: ViewMode) {
    const nextImage = mode === 'original' || !output ? before : after;
    const nextFit = fitImageScale(nextImage, area);
    setView(previous => ({ ...previous, mode, zoom: previous.zoom === 'fit' ? 'fit' : clamp(currentView(previous).scale / fit * nextFit, nextFit, 4) }));
  }
  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (!ready || event.button !== 0) return;
    event.preventDefault(); event.currentTarget.focus({ preventScroll: true }); event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, point(event)); setDragging(true);
  }
  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const old = pointers.current.get(event.pointerId);
    if (!old) return;
    event.preventDefault();
    const positions = Array.from(pointers.current.values()), next = point(event);
    pointers.current.set(event.pointerId, next);
    if (positions.length >= 2) {
      const changed = Array.from(pointers.current.values());
      const oldMid = { x: (positions[0].x + positions[1].x) / 2, y: (positions[0].y + positions[1].y) / 2 };
      const nextMid = { x: (changed[0].x + changed[1].x) / 2, y: (changed[0].y + changed[1].y) / 2 };
      const distance = Math.hypot(positions[0].x - positions[1].x, positions[0].y - positions[1].y);
      const nextDistance = Math.hypot(changed[0].x - changed[1].x, changed[0].y - changed[1].y);
      if (distance > 5) applyZoom(nextDistance / distance, oldMid, nextMid);
    } else {
      setView(previous => { const nextView = panImageBy(image, area, currentView(previous), { x: next.x - old.x, y: next.y - old.y }); return { ...previous, center: nextView.center }; });
    }
  }
  function pointerEnd(event: PointerEvent<HTMLDivElement>) { pointers.current.delete(event.pointerId); if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); setDragging(pointers.current.size > 0); }
  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || !ready || event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === '+' || key === '=') { event.preventDefault(); applyZoom(1.25, { x: area.width / 2, y: area.height / 2 }); }
    else if (key === '-') { event.preventDefault(); applyZoom(.8, { x: area.width / 2, y: area.height / 2 }); }
    else if (key === '0' || key === 'f') { event.preventDefault(); fitImage(); }
    else if (key === '1') { event.preventDefault(); pixelSize(); }
    else if (key.startsWith('arrow')) {
      event.preventDefault();
      const step = event.shiftKey ? 100 : 40;
      const delta = { x: key === 'arrowleft' ? step : key === 'arrowright' ? -step : 0, y: key === 'arrowup' ? step : key === 'arrowdown' ? -step : 0 };
      setView(previous => ({ ...previous, center: panImageBy(image, area, currentView(previous), delta).center }));
    }
  }
  function setSplit(value: number) { setView(previous => ({ ...previous, split: clamp(value, 0, 100) })); }
  function moveSplit(event: PointerEvent<HTMLDivElement>) { if (splitPointer.current === event.pointerId) setSplit(point(event).x / area.width * 100); }
  const source = view.mode === 'original' || !output ? original : output;
  return <div className={'image-review' + (large ? ' image-review-large' : '')} data-review-mode={view.mode} data-review-scale={Math.round(scale * 10000) / 10000}>
    <div className="image-review-toolbar">
      <div className="image-review-modes" role="group" aria-label="照片显示方式">
        {original && output ? <>{([['compare','对比'],['original',originalLabel],['output',outputLabel]] as const).map(([mode,label]) => <button type="button" key={mode} className={view.mode === mode ? 'active' : ''} aria-pressed={view.mode === mode} onClick={() => changeMode(mode)}>{mode === 'compare' && <ArrowLeftRight size={14}/>}<span>{label}</span></button>)}</> : <span>{originalLabel}</span>}
      </div>
      <div className="image-review-zoom" role="group" aria-label="查看缩放">
        <button type="button" className="image-review-control square" aria-label="缩小照片" title="缩小（-）" disabled={!ready || scale <= fit + .0001} onClick={() => applyZoom(.8, { x: area.width / 2, y: area.height / 2 })}><ZoomOut size={16}/></button>
        <output aria-label="当前缩放比例">{ready ? Math.round(scale * 100) + '%' : '—'}</output>
        <button type="button" className="image-review-control square" aria-label="放大照片" title="放大（+）" disabled={!ready || scale >= 4} onClick={() => applyZoom(1.25, { x: area.width / 2, y: area.height / 2 })}><ZoomIn size={16}/></button>
        <button type="button" className="image-review-control" disabled={!ready} onClick={fitImage} title="适应窗口（F 或 0）"><Scan size={14}/><span>适应</span></button>
        <button type="button" className="image-review-control" disabled={!ready} onClick={pixelSize} title="原始像素尺寸（1）">100%</button>
        {onExpand && <button type="button" className="image-review-control image-review-expand" onClick={onExpand} aria-label="放大查看照片"><Expand size={14}/><span>大图</span></button>}
      </div>
    </div>
    <div ref={viewport} className={'image-review-viewport' + (dragging ? ' is-dragging' : '')} tabIndex={0} role="group" aria-label="照片细节查看区，滚轮缩放，拖动或方向键移动"
      onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd} onPointerCancel={pointerEnd} onLostPointerCapture={pointerEnd}
      onKeyDown={keydown} onDoubleClick={event => { if (!ready) return; if (scale > fit + .01) fitImage(); else applyZoom(Math.max(1, fit * 2), point(event), undefined, true); }}>
      <div className="image-review-layer"><div className="image-review-transform" style={transform}><img key={source + revision} src={source} alt={name + ' · ' + (view.mode === 'original' || !output ? originalLabel : outputLabel)} draggable={false}/></div></div>
      {view.mode === 'compare' && output && <div className="image-review-layer image-review-before" style={{ clipPath: 'inset(0 ' + (100 - view.split) + '% 0 0)' }}><div className="image-review-transform" style={transform}><img key={original + revision} src={original} alt={name + ' · ' + originalLabel} draggable={false}/></div></div>}
      {ready && <><span className="image-review-tag left">{view.mode === 'output' ? outputLabel : originalLabel}</span>{view.mode === 'compare' && <span className="image-review-tag right">{outputLabel}</span>}</>}
      {ready && view.mode === 'compare' && <div className="image-review-divider" style={{ left: view.split + '%' }} role="slider" tabIndex={0} aria-label="原片与结果对比分界" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(view.split)} aria-valuetext={originalLabel + '显示' + Math.round(view.split) + '%'}
        onPointerDown={event => { if (event.button !== 0) return; event.stopPropagation(); event.preventDefault(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId); splitPointer.current = event.pointerId; moveSplit(event); }}
        onPointerMove={event => { event.stopPropagation(); moveSplit(event); }}
        onPointerUp={event => { event.stopPropagation(); splitPointer.current = null; if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
        onPointerCancel={() => { splitPointer.current = null; }}
        onDoubleClick={event => event.stopPropagation()}
        onKeyDown={event => { if (['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) { event.stopPropagation(); event.preventDefault(); setSplit(event.key === 'Home' ? 0 : event.key === 'End' ? 100 : view.split + (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 10 : 2)); } }}><span><ArrowLeftRight size={17}/></span></div>}
      {!ready && <div className="image-review-state" role={failed ? 'alert' : 'status'}>{failed ? <><strong>高清图片暂未加载</strong><p>可以重新载入，或打开当前版本检查。</p><button type="button" className="image-review-control" onClick={onRetry}><RefreshCw size={14}/>重新载入</button></> : <><svg className="image-review-loading" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="#dbe3f3" strokeWidth="3"/><circle cx="12" cy="12" r="9" fill="none" stroke="#5677d9" strokeWidth="3" strokeLinecap="round" strokeDasharray="19.79 56.55"/></svg><p>正在载入高清图片</p></>}</div>}
    </div>
    {view.mode === 'compare' && <div className="image-review-split"><span>{originalLabel}</span><input type="range" min={0} max={100} step={1} value={view.split} onChange={event => setSplit(Number(event.target.value))} aria-label="调整原片与结果对比比例" disabled={!ready}/><span>{outputLabel}</span></div>}
    <footer className="image-review-footnote"><span><Move size={13}/>{large ? '滚轮或双指缩放 · 拖动查看 · 双击适应 / 放大' : '滚轮缩放 · 拖动查看 · 双击放大'}{view.mode === 'compare' && ' · 两图同步'}</span><a href={source} target="_blank" rel="noopener noreferrer" className="image-review-source">打开当前原尺寸图<ExternalLink size={12}/></a></footer>
    {aspectMismatch && <p className="image-review-dimension-note">两图比例不同，对比时均按完整画面居中显示；切换单图可检查各自原始像素。</p>}
    {large && <p className="image-review-keyboard">快捷键：+ / − 缩放，1 原始像素，F 适应，方向键移动，Esc 返回审片。{view.mode === 'compare' && '对比缩放百分比以结果图像素为准。'}</p>}
  </div>;
}
