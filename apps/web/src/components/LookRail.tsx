// 风格栏：四个风格，每个都是当前这张照片的小样。高亮块滑到选中项（Motion Prompt #060）。
// 引擎就绪时，小样是引擎按该风格、当前强度和滑杆真实渲染的：合成着色器直接画到一个很小的目标上（长边约为小样的 2 倍），
// 不是整图合成后再缩小，四张加起来的像素量还不到一张预览档的 1/10。否则是示意调色（有缩略图时用缩略图，不为小样解码整张原图）。
import { useEffect, useRef, type CSSProperties } from 'react';
import { LOOKS, type LookId } from '@xinghui/recipe';
import { getSession, toParams } from '../engine';
import { setLook, store } from '../state';
import { ModeSwitch } from '../mretouch/ModeSwitch';
import { Portrait } from './Portrait';

/** 强度、滑杆停下多久后才刷新小样（毫秒）：拖动中不刷 */
const SETTLE = 200;
/** 小样的渲染长边：取小样画布长边的 2 倍（再由 2D 画布缩一次，够平滑），至少 128 */
const thumbEdge = (c: HTMLCanvasElement) => Math.max(128, 2 * Math.round(Math.max(c.clientWidth, c.clientHeight) * (window.devicePixelRatio || 1)));

/** 把整图按 object-fit: cover 的方式缩进小画布 */
function drawCover(src: HTMLCanvasElement, dst: HTMLCanvasElement) {
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.max(1, Math.round(dst.clientWidth * dpr));
  const ch = Math.max(1, Math.round(dst.clientHeight * dpr));
  if (dst.width !== cw) dst.width = cw;
  if (dst.height !== ch) dst.height = ch;
  const k = Math.max(cw / src.width, ch / src.height);
  const sw = cw / k, sh = ch / k;
  const ctx = dst.getContext('2d');
  if (!ctx) return;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, (src.width - sw) / 2, (src.height - sh) / 2, sw, sh, 0, 0, cw, ch);
}

export function LookRail() {
  const look = store.use((s) => s.look);
  const photo = store.use((s) => s.photo);
  const live = store.use((s) => !!s.photo && s.engine === 'ready');
  const engineId = store.use((s) => s.engineId);
  const strength = store.use((s) => s.strength);
  const adjust = store.use((s) => s.adjust);
  const thumbs = useRef(new Map<LookId, HTMLCanvasElement>());
  const scratch = useRef<HTMLCanvasElement | null>(null);
  const i = LOOKS.findIndex((l) => l.id === look);

  // 会话就绪立刻刷新；强度/滑杆变化停下 SETTLE 毫秒后刷新。四张分四帧画，不一次卡住界面。
  const first = useRef(true);
  useEffect(() => {
    first.current = true;
  }, [engineId]);
  useEffect(() => {
    if (!live) return;
    let raf = 0;
    const run = (n: number) => {
      raf = requestAnimationFrame(() => {
        const s = store.get();
        const session = getSession(s.engineId);
        const l = LOOKS[n];
        if (!session || !l) return;
        const dst = thumbs.current.get(l.id);
        if (dst) {
          const tmp = (scratch.current ??= document.createElement('canvas'));
          try {
            session.render(tmp, toParams(s, l.id), false, thumbEdge(dst));
            drawCover(tmp, dst);
          } catch (e) {
            console.warn('[星绘] 风格小样渲染失败', e);
          }
        }
        run(n + 1);
      });
    };
    const delay = first.current ? 0 : SETTLE;
    first.current = false;
    const t = window.setTimeout(() => run(0), delay);
    return () => {
      window.clearTimeout(t);
      cancelAnimationFrame(raf);
    };
  }, [live, engineId, strength, adjust]);

  // 离开引擎模式时放掉临时画布
  useEffect(() => {
    if (!live && scratch.current) {
      scratch.current.width = scratch.current.height = 0;
      scratch.current = null;
    }
  }, [live]);

  return (
    <aside className="rail" aria-label="风格">
      {/* 修图方式：本机修图 / 模型修图（mretouch/ModeSwitch） */}
      <div className="rail-mode"><ModeSwitch /></div>
      <div className="rail-list" role="radiogroup" style={{ ['--i' as string]: i } as CSSProperties}>
        <span className="rail-hl" />
        {LOOKS.map((l, n) => (
          <button
            key={l.id}
            type="button"
            role="radio"
            aria-checked={l.id === look}
            className={`look ${l.id === look ? 'is-on' : ''}`}
            style={{ animationDelay: `${0.1 + n * 0.12}s` }}
            title={l.hint}
            onClick={() => setLook(l.id)}
          >
            {live ? (
              <span className="look-thumb">
                <canvas
                  key={engineId}
                  data-look={l.id}
                  ref={(c) => {
                    if (c) thumbs.current.set(l.id, c);
                    else thumbs.current.delete(l.id);
                  }}
                />
              </span>
            ) : (
              <span className={`look-thumb look-${l.id}`}>
                <span className="graded">{photo ? <img src={photo.cover ?? photo.url} alt="" draggable={false} /> : <Portrait amount={1} />}</span>
                <span className="grain" />
              </span>
            )}
            <span className="look-name">{l.name}</span>
            <kbd>{n + 1}</kbd>
          </button>
        ))}
      </div>
    </aside>
  );
}
