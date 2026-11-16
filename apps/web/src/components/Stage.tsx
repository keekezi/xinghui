// 看片台：照片、原片/成片两层、按住对比、分屏对比、放大、显影扫光、拖入。
// 用户照片且引擎就绪时，两层是引擎画布：下层原片（会话就绪或换档时画一次），上层成片（参数一变就在下一帧合成一次）。
// 预览档换成精修档（rev 变了）时，两层在同一帧里按新尺寸重画：画布的 CSS 尺寸不变，只是更清晰，不闪。
// 拖滑杆、换风格只改合成着色器的参数：不触发任何 CPU 重算，也不重建纹理。
// 手绘示例时是示意效果：占位人像上叠一层 CSS 调色。
// 真实照片而引擎不可用时：只显示原片本身（不叠假调色），中央是引导卡（mretouch/EngineGuide），系统同时切到模型修图。
import { useEffect, useRef, type CSSProperties, type PointerEvent } from 'react';
import { LOOKS } from '@xinghui/recipe';
import { getSession, toParams } from '../engine';
import { addFiles, DEV_STEPS, setComparing, setDragging, setSplitX, store } from '../state';
import { EngineGuide, SlowHint } from '../mretouch/EngineGuide';
import { AiMark } from './AiMark';
import { EmptyState } from './EmptyState';
import { Portrait } from './Portrait';

export function Stage() {
  const phase = store.use((s) => s.phase);
  const devStep = store.use((s) => s.devStep);
  const look = store.use((s) => s.look);
  const strength = store.use((s) => s.strength);
  const adjust = store.use((s) => s.adjust);
  const personOn = store.use((s) => s.personOn);
  const comparing = store.use((s) => s.comparing);
  const split = store.use((s) => s.split);
  const splitX = store.use((s) => s.splitX);
  const zoomed = store.use((s) => s.zoomed);
  const dragging = store.use((s) => s.dragging);
  const photo = store.use((s) => s.photo);
  const engine = store.use((s) => s.engine);
  const engineId = store.use((s) => s.engineId);
  const rev = store.use((s) => s.rev);
  const engineNote = store.use((s) => s.engineNote);
    const batch = store.use((s) => s.photos.length > 0);

  const frame = useRef<HTMLDivElement>(null);
  const splitting = useRef(false);
  const before = useRef<HTMLCanvasElement>(null);
  const after = useRef<HTMLCanvasElement>(null);
  const raf = useRef(0);

  const ready = phase === 'ready';
  const live = !!photo && engine === 'ready';

  // 原片：会话就绪、换档时画一次
  useEffect(() => {
    if (!live) return;
    const session = getSession(engineId);
    if (session && before.current) session.render(before.current, toParams(store.get()), true);
  }, [live, engineId, rev]);

  // 成片：look / 强度 / 滑杆一变，就在下一帧合成一次（同一帧里的多次变化合并成一次）
  useEffect(() => {
    if (!live || raf.current) return;
    raf.current = requestAnimationFrame(() => {
      raf.current = 0;
      // 取最新的会话编号：排队期间可能已经换了照片
      const s = store.get();
      const session = getSession(s.engineId);
      try {
        if (session && after.current) session.render(after.current, toParams(s));
      } catch (e) {
        console.warn('[星绘] 合成失败', e);
      }
    });
  }, [live, engineId, rev, look, strength, adjust]);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  // 示意模式下，强度到不透明度走一条缓出曲线（只为了让设计稿看得出强弱）；引擎模式下强度交给引擎，上层不透明度固定为 1
  const shown = ready && personOn && !comparing;
  const amount = live ? (shown ? 1 : 0) : shown ? 1 - (1 - strength / 100) ** 2 : 0;
  const lookName = LOOKS.find((l) => l.id === look)!.name;

  const moveSplit = (e: PointerEvent) => {
    const r = frame.current!.getBoundingClientRect();
    setSplitX((e.clientX - r.left) / r.width);
  };
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!ready || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (split) {
      splitting.current = true;
      moveSplit(e);
    } else setComparing(true);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (splitting.current) return moveSplit(e);
    if (zoomed) {
      // 放大后画面跟着鼠标走：鼠标在哪，哪里就是放大中心
      const r = e.currentTarget.getBoundingClientRect();
      e.currentTarget.style.setProperty('--ox', `${((e.clientX - r.left) / r.width) * 100}%`);
      e.currentTarget.style.setProperty('--oy', `${((e.clientY - r.top) / r.height) * 100}%`);
    }
  };
  const onUp = () => {
    splitting.current = false;
    setComparing(false);
  };

  const afterStyle: CSSProperties = live
    ? { opacity: amount, clipPath: split && ready ? `inset(0 0 0 ${splitX * 100}%)` : undefined }
    : {
        opacity: amount,
        clipPath: split && ready ? `inset(0 0 0 ${splitX * 100}%)` : undefined,
        // 「更多调整」里的补光与柔光，在示意效果里只做粗略示意
        ['--light' as string]: 0.94 + (adjust.light / 100) * 0.1,
        ['--glow' as string]: adjust.glow / 100,
      };
  const note = !photo ? '示例为手绘占位图 · 不是真实照片' : null;
  void engineNote;

  return (
    <main
      className={`stage ${dragging ? 'is-dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        addFiles(Array.from(e.dataTransfer.files));
      }}
    >
      {phase === 'empty' ? (
        <EmptyState />
      ) : (
        <div className="stage-inner">
          <div
            ref={frame}
            key={photo?.url ?? 'sample'}
            className={`frame ${zoomed ? 'is-zoomed' : ''} ${split ? 'is-split' : ''} ${ready ? 'is-ready' : 'is-developing'}`}
            style={{ ['--ar' as string]: photo?.ratio ?? 0.8 } as CSSProperties}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
          >
            {live ? (
              // 引擎画布：不叠任何 CSS 调色（.look-*、.glow、.grain、.orton 都不用）。
              // 缩略图垫在最底下：会话刚就绪、画布还没画出来的那一帧不闪空白
              <div className="frame-zoom">
                <div className="layer">
                  {photo?.cover && <img className="cover" src={photo.cover} alt="" draggable={false} decoding="sync" />}
                  <canvas ref={before} data-layer="before" />
                </div>
                <div className="layer layer-after" style={afterStyle}><canvas ref={after} data-layer="after" /></div>
              </div>
            ) : photo && engine === 'failed' ? (
              // 引擎不可用的真实照片：原片本身，没有成片层
              <div className="frame-zoom">
                <div className="layer"><img src={photo.url} alt="" draggable={false} /></div>
              </div>
            ) : photo && engine === 'working' ? (
              // 正在为这一张建会话：只垫缩略图（没有就用原图），不加载成片层，显影扫光照常
              <div className="frame-zoom">
                <div className="layer"><img className={photo.cover ? 'cover' : undefined} src={photo.cover ?? photo.url} alt="" draggable={false} decoding={photo.cover ? 'sync' : undefined} /></div>
              </div>
            ) : (
              <div className="frame-zoom">
                <div className="layer">{photo ? <img src={photo.url} alt="" draggable={false} /> : <Portrait amount={0} />}</div>
                <div className={`layer layer-after look-${look}`} style={afterStyle}>
                  <div className="graded">
                    {photo ? <img src={photo.url} alt="" draggable={false} /> : <Portrait amount={1} />}
                    {photo && <img className="orton" src={photo.url} alt="" draggable={false} />}
                  </div>
                  <div className="glow" />
                  <div className="grain" />
                </div>
              </div>
            )}

            {split && ready && (
              <div className="split" style={{ left: `${splitX * 100}%` }}>
                <span className="split-handle" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="16" height="16"><path d="M9 6l-5 6 5 6M15 6l5 6-5 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </span>
              </div>
            )}
            {split && ready && (
              <>
                <span className="tag tag-l">原片</span>
                <span className="tag tag-r">成片</span>
              </>
            )}
            {!ready && <div className="sweep" />}
          </div>

          {/* 左上角状态：显影时逐步报告，完成后显示当前是原片还是成片；模型建议生效时旁边多一个「AI 微调」 */}
          <div className="status">
            <span className="status-clip" aria-live="polite">
            {ready && photo && engine === 'failed' ? (
              <span className="status-line"><i className="dot" />原片 · 本机修图用不了</span>
            ) : ready ? (
              <span key={comparing ? 'b' : 'a'} className="status-line">
                <i className={comparing || !personOn ? 'dot' : 'dot dot-on'} />
                {comparing || !personOn ? '原片' : <>成片 · {lookName} <b className="num">{strength}</b></>}
              </span>
            ) : (
              <span key={devStep} className="status-line">
                <i className="dot dot-busy" />
                {DEV_STEPS[devStep]}
              </span>
            )}
            </span>
            {live && <AiMark />}
          </div>

          {ready && !split && !(photo && engine === 'failed') && (
            <div className="hint">
              <span className="hint-kbd">按住 <kbd>空格</kbd> 或</span>按住照片 看原片
            </div>
          )}
          {note && <div className="demo-note">{note}</div>}
          {photo && engine === 'failed' && <EngineGuide />}
          <SlowHint />
        </div>
      )}
      <div className="drop-veil" aria-hidden="true">
        <span>{batch ? '松手，加进这一批' : '松手，开始修图'}</span>
      </div>
    </main>
  );
}
