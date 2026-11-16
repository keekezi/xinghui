// 局部重做（方案 5.6）：在看片台上拖一个矩形，选专项预设或自己写要求，交给模型只修这一块。
// RegionPicker 是叠在照片上的框选层（只画框）；RegionCatcher 铺满看片区接指针；
// RegionPanel 是要求输入面板，放在看片台的侧栏位（宽屏在照片右边、窄屏在照片下面），照片缩到剩下的地方，不被面板盖住。
// 选区合不合规、碰没碰到脸由 region.ts 判断；裁块、闸门、贴回都在 runner / region 里做，这里只负责交互。
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import * as analyzer from '../analyzer';
import { store as studio, toast } from '../state';
import { Btn } from '../components/controls';
import { REGION_PRESETS } from './catalog';
import { compile } from './compile';
import { askConfirm } from './BatchConfirm';
import { faceOf, zoomFit } from './ModelStage';
import { regionProblem, regionTouchesFace } from './region';
import { submit } from './runner';
import { cancelRegion, mr, setConsent, setRegion, startRegion, versionById } from './store';
import type { Region } from './types';

/** 开始框选：先回到适应窗口（坐标按整张照片算） */
export function beginRegion() {
  const s = mr.get();
  const id = studio.get().currentId;
  const p = s.photos[id];
  zoomFit();
  startRegion(id, p?.currentVersionId ?? null);
}

function sizeOf(photoId: number, baseVersionId: string | null): { w: number; h: number } {
  const v = baseVersionId ? versionById(baseVersionId) : null;
  if (v) return { w: v.width, h: v.height };
  const src = analyzer.sourceSize(photoId);
  if (src) return { w: src.width, h: src.height };
  const r = studio.get().photo?.ratio ?? 0.75;
  return r >= 1 ? { w: 2048, h: Math.round(2048 / r) } : { w: Math.round(2048 * r), h: 2048 };
}

/** 框选层（只负责画框和遮暗框外，叠在照片框里、不接收指针）。指针由 RegionCatcher 在整个看片区接 */
export function RegionPicker(): ReactNode {
  const draft = mr.use((s) => s.regionDraft);
  const photoId = studio.use((s) => s.currentId);
  if (!draft || draft.photoId !== photoId) return null;
  const r = draft.region;
  return (
    <div className="mr-region" aria-hidden="true">
      {r && r.w > 0 && r.h > 0 ? (
        <div className="mr-region-box" style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }}>
          <span className={`mr-region-size num ${r.y < 0.06 ? 'is-in' : ''}`}>{Math.round(r.w * 100)}% × {Math.round(r.h * 100)}%</span>
        </div>
      ) : (
        <p className="mr-region-tip">在照片上拖一个框</p>
      )}
    </div>
  );
}

/**
 * 接指针的透明层：铺满整个看片区（比照片大一圈），坐标按照片框换算并夹到 0..1。
 * 从照片外面开始拖、拖出照片边界都行，底边和四角都能框到。
 */
export function RegionCatcher(): ReactNode {
  const draft = mr.use((s) => s.regionDraft);
  const photoId = studio.use((s) => s.currentId);
  const start = useRef<{ x: number; y: number } | null>(null);
  if (!draft || draft.photoId !== photoId) return null;

  const frameRect = (el: HTMLElement) => {
    const box = el.parentElement?.querySelector<HTMLElement>('.mr-region');
    return (box ?? el).getBoundingClientRect();
  };
  const at = (e: PointerEvent<HTMLDivElement>) => {
    const b = frameRect(e.currentTarget);
    return { x: Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)), y: Math.min(1, Math.max(0, (e.clientY - b.top) / b.height)) };
  };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = at(e);
    setRegion({ x: start.current.x, y: start.current.y, w: 0, h: 0 });
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const s = start.current;
    if (!s) return;
    e.stopPropagation();
    const p = at(e);
    setRegion({ x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), w: Math.abs(p.x - s.x), h: Math.abs(p.y - s.y) });
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    start.current = null;
  };
  return (
    <div
      className="mr-region-catch"
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      aria-label="拖一个框，选出要局部重做的地方"
    />
  );
}

/** 选区与主脸框的重叠：脸框面积有多少落在选区里 */
function faceInside(region: Region, f: { x: number; y: number; w: number; h: number }) {
  const ix = Math.max(0, Math.min(region.x + region.w, f.x + f.w) - Math.max(region.x, f.x));
  const iy = Math.max(0, Math.min(region.y + region.h, f.y + f.h) - Math.max(region.y, f.y));
  return (ix * iy) / Math.max(1e-9, f.w * f.h);
}

export function RegionPanel(): ReactNode {
  const draft = mr.use((s) => s.regionDraft);
  const consent = mr.use((s) => s.consent);
  const service = mr.use((s) => s.service);
  const photoId = studio.use((s) => s.currentId);
  const [text, setText] = useState('');
  const [preset, setPreset] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const r = draft && draft.photoId === photoId ? draft.region : null;
  // 重新框过，上一次的提示（「选区太小」等）就不再成立
  useEffect(() => { setProblem(null); }, [r?.x, r?.y, r?.w, r?.h]);
  if (!draft || draft.photoId !== photoId) return null;
  const size = sizeOf(photoId, draft.baseVersionId);

  const go = async () => {
    if (!r || r.w <= 0) return setProblem('先在照片上拖一个框');
    const bad = regionProblem(r, size.w, size.h);
    if (bad) return setProblem(bad);
    if (!text.trim()) return setProblem('写一句要求，或者点一个预设');
    const spec = { ...mr.get().spec, custom: text.trim() };
    try {
      const c = compile(spec, { region: true });
      if (c.blockers.length) return setProblem(c.blockers[0]!);
    } catch { /* 编译器还没就绪时交给 runner 再查一遍 */ }
    const base = draft.baseVersionId ? versionById(draft.baseVersionId) : null;
    const f = await faceOf(photoId, base);
    const fpx = f ? { x: f.x * size.w, y: f.y * size.h, w: f.w * size.w, h: f.h * size.h } : null;
    if (regionTouchesFace(r, fpx, null, size.w, size.h) || (f && faceInside(r, f) > 0)) {
      const lines = ['这一块里有脸或皮肤，模型可能改动五官。做完会自动比对。'];
      if (f && faceInside(r, f) >= 0.6) lines.push('脸的大部分都在框里，建议改用整张重做。');
      const ok = await askConfirm({ title: '框里有脸', lines, ok: '照样做', cancel: '改选区' });
      if (!ok) return;
    }
    try {
      const id = submit([photoId], spec, { parentVersionId: draft.baseVersionId ?? undefined, region: r, regionPresetId: preset ?? undefined });
      if (id) {
        cancelRegion();
        setText('');
        setPreset(null);
        setProblem(null);
        toast('已交给模型，只修框里这一块');
      }
    } catch (e) {
      setProblem(e instanceof Error ? e.message : '没能提交');
    }
  };

  return (
    <div className="mr-region-panel" role="dialog" aria-label="局部重做">
      <header>
        <h3>局部重做</h3>
        <span className="mr-region-sub">{r && r.w > 0 ? '框好了，写一句要求。框不对可以直接重拖' : '在照片上拖一个框（宽高都不小于 5%），从照片外面拖进来也行'}</span>
      </header>
      <div className="mr-region-presets">
        {REGION_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`mr-chip ${preset === p.id ? 'is-on' : ''}`}
            aria-pressed={preset === p.id}
            onClick={() => { setPreset(p.id); setText(p.text); setProblem(null); }}
          >
            {p.name}
          </button>
        ))}
      </div>
      <textarea
        className="mr-region-text"
        rows={3}
        maxLength={800}
        value={text}
        placeholder="只修框里的什么？例如：把这块衣服的褶皱抚平"
        onChange={(e) => { setText(e.target.value); setPreset(null); setProblem(null); }}
      />
      {!consent && (
        <label className="mr-region-consent">
          <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          <span><b>我知道这一步会把照片发出去。</b>裁出的这一块会发送给生图服务，由模型重新绘制。</span>
        </label>
      )}
      {problem && <p className="mr-region-problem" role="alert">{problem}</p>}
      <footer>
        <Btn variant="quiet" className="mr-region-cancel" onClick={() => { cancelRegion(); setProblem(null); }}>取消</Btn>
        <Btn variant="primary" className="mr-region-go" disabled={!consent || !service?.configured} onClick={() => void go()}>
          开始局部重做<em className="mr-cost">再计一张</em>
        </Btn>
      </footer>
    </div>
  );
}
