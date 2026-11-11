import { useEffect, useLayoutEffect, useRef, type CSSProperties } from 'react';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';

// Motion Prompt · MIT License (c) 2026 Shohei Ohtaki.
// Sources and complete upstream material: ./motion-reference/ and its LICENSE file.
// #095: the four radial gradients, palette, geometry and 4.8-second cycle are copied
// from the actual element. The demonstration frame/text/button are real DOM siblings.
export function Gradient95({ className = '' }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current; if (!canvas) return; const k = canvas.getContext('2d'); if (!k) return;
    let width = 1, height = 1, frame = 0, visible = true, disposed = false;
    const start = performance.now();
    const resize = () => { const r = canvas.getBoundingClientRect(); width = r.width; height = r.height; const dpr = Math.min(window.devicePixelRatio || 1, 2); canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr); };
    const draw = (now: number) => {
      if (disposed || document.hidden || !visible) { frame = 0; return; }
      const dpr = Math.min(window.devicePixelRatio || 1, 2), scale = Math.max(width / 511, height / 168), u = ((now - start) / 1000) % 4.8;
      k.setTransform(dpr, 0, 0, dpr, 0, 0); k.clearRect(0, 0, width, height);
      k.translate((width - 511 * scale) / 2, (height - 168 * scale) / 2); k.scale(scale, scale);
      const a = 2 * Math.PI * u / 4.8;
      const BLOBS: [string, number, number, number, number, number, number][] = [
        ['#FF5A2C',150,60,230,70,30,0], ['#FFB08F',380,40,210,60,40,2.1],
        ['#3B64E8',330,150,240,80,30,4.2], ['#9DB6FB',90,170,200,50,35,1.0],
      ];
      k.fillStyle = '#FFF1EB'; k.fillRect(0, 0, 511, 168);
      for (const [col,x0,y0,r,ax,ay,ph] of BLOBS) {
        const x = x0 + ax * Math.cos(a + ph), y = y0 + ay * Math.sin(a + ph);
        const g = k.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, col); g.addColorStop(1, 'rgba(255,255,255,0)');
        k.globalAlpha = .85; k.fillStyle = g; k.fillRect(0, 0, 511, 168); k.globalAlpha = 1;
      }
      frame = requestAnimationFrame(draw);
    };
    const resume = () => { if (!frame && !document.hidden && visible) frame = requestAnimationFrame(draw); };
    resize(); const ro = new ResizeObserver(() => { resize(); resume(); }); ro.observe(canvas);
    const io = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; resume(); }); io.observe(canvas);
    document.addEventListener('visibilitychange', resume); resume();
    return () => { disposed = true; cancelAnimationFrame(frame); ro.disconnect(); io.disconnect(); document.removeEventListener('visibilitychange', resume); };
  }, []);
  return <canvas ref={ref} className={`gradient95 ${className}`} aria-hidden="true" data-motion-source="095" />;
}

// #085: actual click origin, farthest-corner radius; cubic-out .6 s and .3–.8 s fade.
export function ripple85(button: HTMLButtonElement, clientX?: number, clientY?: number) {
  if (button.disabled) return;
  const box = button.getBoundingClientRect(), x = clientX === undefined ? box.width / 2 : clientX - box.left, y = clientY === undefined ? box.height / 2 : clientY - box.top;
  const r = Math.hypot(Math.max(x, box.width - x), Math.max(y, box.height - y));
  const dot = document.createElement('i'); dot.className = 'ripple85'; dot.style.left = `${x}px`; dot.style.top = `${y}px`; dot.style.width = dot.style.height = `${r * 2}px`; button.appendChild(dot);
  const begin = performance.now(); let raf = 0;
  const tick = (now: number) => { const u = (now - begin) / 1000, p = Math.min(u / .6, 1); dot.style.transform = `translate(-50%,-50%) scale(${1 - Math.pow(1 - p, 3)})`; dot.style.opacity = String(.4 * (1 - Math.min(Math.max((u - .3) / .5, 0), 1))); if (u < .8 && dot.isConnected) raf = requestAnimationFrame(tick); else { cancelAnimationFrame(raf); dot.remove(); } };
  raf = requestAnimationFrame(tick);
}

type Option = { value: string; label: string; count?: number };
// #057/#060: moving indicator, measured real controls, .25 s cubic-in-out.
export function MotionTabs({ options, value, onChange, label, segmented = false }: { options: Option[]; value: string; onChange: (value: string) => void; label: string; segmented?: boolean }) {
  const ref = useRef<HTMLDivElement>(null), marker = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => { const root = ref.current; if (!root) return; const update = () => { const active = root.querySelector<HTMLButtonElement>('[aria-selected="true"]'); if (active && marker.current) { marker.current.style.width = `${active.offsetWidth}px`; marker.current.style.transform = `translateX(${active.offsetLeft}px)`; } }; update(); const ro = new ResizeObserver(update); ro.observe(root); return () => ro.disconnect(); }, [value, options.length]);
  return <div className={`motion-tabs ${segmented ? 'motion-segmented' : ''}`} role="tablist" aria-label={label} ref={ref} data-motion-source={segmented ? '060' : '057'}><span className="tab-indicator" ref={marker} aria-hidden="true" />{options.map((o, i) => <button key={o.value} type="button" role="tab" aria-selected={value === o.value} tabIndex={value === o.value ? 0 : -1} onClick={() => onChange(o.value)} onKeyDown={e => { let next = i; if (e.key === 'ArrowRight') next = (i + 1) % options.length; else if (e.key === 'ArrowLeft') next = (i - 1 + options.length) % options.length; else if (e.key === 'Home') next = 0; else if (e.key === 'End') next = options.length - 1; else return; e.preventDefault(); onChange(options[next].value); ref.current?.querySelectorAll('button')[next]?.focus(); }}>{o.label}{o.count !== undefined && <small>{o.count}</small>}</button>)}</div>;
}

// #061: 34px chips, 18px selected check reveal, .15s cubic-out.
export function FilterChips({ options, value, onChange, label }: { options: Option[]; value: string; onChange: (value: string) => void; label: string }) { return <div className="filter-chips" aria-label={label} data-motion-source="061">{options.map(o => <button key={o.value} className={value === o.value ? 'selected' : ''} aria-pressed={value === o.value} onClick={() => onChange(o.value)}><span className="chip-check"><Check size={14} /></span>{o.label}{o.count !== undefined && <small>{o.count}</small>}</button>)}</div>; }

// #064: 36px blue circular active state, 8px gaps; real bounded page changes.
export function Pagination({ page, total, onChange }: { page: number; total: number; onChange: (page: number) => void }) {
  if (total <= 1) return null; const start = Math.max(1, Math.min(page - 2, total - 4)), pages = Array.from({ length: Math.min(5, total) }, (_, i) => start + i);
  return <nav className="pagination" aria-label="分页" data-motion-source="064"><button disabled={page <= 1} onClick={() => onChange(page - 1)} aria-label="上一页"><ChevronLeft size={17} /></button><div className="page-numbers"><i style={{ transform: `translateX(${(page - start) * 44}px)` }} aria-hidden="true" />{pages.map(n => <button key={n} aria-current={page === n ? 'page' : undefined} onClick={() => onChange(n)}>{n}</button>)}</div><button disabled={page >= total} onClick={() => onChange(page + 1)} aria-label="下一页"><ChevronRight size={17} /></button><span>第 {page} / {total} 页</span></nav>;
}

// #007: quartic-out 2.45 s and exact damped landing bounce. Final server value is
// always in the accessible label; no fabricated business figures or upward arrow.
export function CountUp7({ value }: { value: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => { const el = ref.current; if (!el) return; let raf = 0; const start = performance.now(); const draw = (now: number) => { const t = (now - start) / 1000, p = Math.min(t / 2.45, 1), land = t - 2.45; el.textContent = Math.round(value * (1 - Math.pow(1 - p, 4))).toLocaleString('zh-CN'); el.style.transform = `scale(${1 + (land > 0 ? .07 * Math.exp(-7 * land) * Math.cos(15 * land) : 0)})`; if (t < 3.2) raf = requestAnimationFrame(draw); }; raf = requestAnimationFrame(draw); return () => cancelAnimationFrame(raf); }, [value]);
  return <span aria-label={value.toLocaleString('zh-CN')} className="count-up" data-motion-source="007"><span ref={ref} aria-hidden="true" style={{ fontVariantNumeric: 'tabular-nums' } as CSSProperties}>{value.toLocaleString('zh-CN')}</span></span>;
}
