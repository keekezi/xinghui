import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CheckCircle2, CircleAlert } from 'lucide-react';
import { uiText } from './i18n';
import type { JobStatus } from './types';
import { elapsedSeconds, estimatedProgress, formatElapsed, jobProgressState, observeJobProgress, type ProgressAnchor } from './jobProgress';
import './job-loading.css';

// Motion Prompt #015 and kit-motion · MIT © 2026 Shohei Ohtaki.
// Reused: seeded generator, 84 particles, per-particle phase/lifetime, .06s fade-in,
// smooth final-30% fade and 1.15→.7 scale. Adapted: calm gathering/dispersing orbits
// replace celebratory ballistic motion; #095 orange/blue palette; real job lifecycle.
function rand(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const R = rand(15), colors = ['#3B64E8', '#FF5A2C', '#9DB6FB', '#FFB08F'];
const particles = Array.from({ length: 84 }, (_, i) => { const n = R() < .5 ? 2 : 3; return { T: 4.7 / n, ph: R() * 4.7, angle: R() * Math.PI * 2, radius: .25 + R() * .75, sz: .6 + R() * 1.9, col: colors[i % 4], spin: (R() - .5) * .5 }; });
const clamp = (x: number) => Math.max(0, Math.min(1, x)), smooth = (x: number) => x * x * (3 - 2 * x);
function WaitingParticles() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current; if (!canvas) return; const k = canvas.getContext('2d'); if (!k) return;
    let w = 1, h = 1, frame = 0, visible = true, disposed = false; const begin = performance.now();
    const resize = () => { const r = canvas.getBoundingClientRect(), d = Math.min(devicePixelRatio || 1, 2); w = r.width; h = r.height; canvas.width = Math.round(w * d); canvas.height = Math.round(h * d); };
    const draw = (now: number) => { if (disposed || !visible || document.hidden) { frame = 0; return; } const d = Math.min(devicePixelRatio || 1, 2), u = (now - begin) / 1000, gather = .3 + .7 * (.5 + .5 * Math.sin(u * 2 * Math.PI / 4.8)); k.setTransform(d, 0, 0, d, 0, 0); k.clearRect(0, 0, w, h);
      for (const p of particles) { const t = (u + p.ph) % p.T, life = Math.min(p.T, 1.5); if (t > life) continue; const a = Math.min(1, t / .06) * (1 - smooth(clamp((t - life * .7) / (life * .3)))), sc = 1.15 + (.7 - 1.15) * t / life; const angle = p.angle + u * p.spin, radius = p.radius * gather, x = w / 2 + Math.cos(angle) * radius * Math.min(w * .45, 235), y = h * .43 + Math.sin(angle) * radius * Math.min(h * .34, 150); k.globalAlpha = a * .52; k.fillStyle = p.col; k.beginPath(); k.arc(x, y, p.sz * sc, 0, Math.PI * 2); k.fill(); }
      k.globalAlpha = 1; frame = requestAnimationFrame(draw);
    };
    const resume = () => { if (!frame && visible && !document.hidden) frame = requestAnimationFrame(draw); }; resize(); const ro = new ResizeObserver(() => { resize(); resume(); }); ro.observe(canvas); const io = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; resume(); }); io.observe(canvas); document.addEventListener('visibilitychange', resume); resume();
    return () => { disposed = true; cancelAnimationFrame(frame); ro.disconnect(); io.disconnect(); document.removeEventListener('visibilitychange', resume); };
  }, []);
  return <canvas ref={ref} aria-hidden="true" data-motion-source="015 adapted / 095 palette" />;
}
// #070 uses the original 1.35π arc / 1.3 turns per second; deliberately indeterminate.
export function ProgressRing() { return <svg className="progress-ring" viewBox="0 0 36 36" aria-hidden="true"><circle className="ring-track" cx="18" cy="18" r="15" /><circle cx="18" cy="18" r="15" /></svg>; }
export function JobLoading({ jobId, status, progress = 0, compact = false, createdAt }: { jobId: string; status: JobStatus; progress?: number; compact?: boolean; createdAt?: string | null }) {
  const state = jobProgressState(status, progress);
  const [now, setNow] = useState(Date.now);
  const [anchor, setAnchor] = useState<ProgressAnchor>();
  useLayoutEffect(() => {
    const timestamp = Date.now();
    const current = jobProgressState(status, progress);
    setAnchor(current.active ? observeJobProgress(jobId, current, timestamp) : undefined);
    setNow(timestamp);
  }, [jobId, status, progress]);
  const elapsed = elapsedSeconds(createdAt, now);
  useEffect(() => {
    if (!state.active) return;
    let interval: ReturnType<typeof setInterval> | undefined;
    const update = () => setNow(Date.now());
    const visibility = () => {
      if (interval !== undefined) clearInterval(interval);
      interval = undefined;
      if (!document.hidden) { update(); interval = setInterval(update, 250); }
    };
    document.addEventListener('visibilitychange', visibility);
    visibility();
    return () => { if (interval !== undefined) clearInterval(interval); document.removeEventListener('visibilitychange', visibility); };
  }, [state.active, jobId]);
  const estimating = status === 'processing';
  const fill = estimating && anchor ? estimatedProgress(anchor, now) : state.value;
  const percent = fill === null ? null : Math.floor(fill);
  const caption = uiText(estimating ? '预计进度' : '阶段进度');
  const progressText = caption + ' ' + percent + '%';
  const bar = percent !== null && <span className="job-progress-track" role="progressbar" aria-label="图片处理阶段进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={progressText + '，' + uiText(state.label)}><i style={{width: fill + '%'}} /></span>;
  const waitingTime = state.active && elapsed !== null ? <small className="job-progress-elapsed" aria-live="off">已等待 {formatElapsed(elapsed)}</small> : null;
  if (compact) return <span className={'generating-mini job-progress-compact' + (status === 'succeeded' ? ' is-finished' : '')}>
    <span className="job-progress-compact-heading">{state.active && <ProgressRing />}<span>{uiText(state.label)}</span>{percent !== null && <b title={caption}>{estimating && <span>约 </span>}{percent}%</b>}</span>
    {bar}{waitingTime}
  </span>;
  return <div className={'generating-state job-progress-state' + (status === 'succeeded' ? ' is-finished' : '')} aria-busy={state.active}>
    {state.active && <WaitingParticles />}{state.active ? <ProgressRing /> : status === 'succeeded' ? <CheckCircle2 className="job-progress-complete-icon" aria-hidden="true" /> : <CircleAlert className="job-progress-neutral-icon" aria-hidden="true" />}
    <strong className="job-progress-heading" role="status" aria-live="polite">{uiText(state.label)}</strong>
    {percent !== null && <div className="job-progress-block"><div className="job-progress-caption"><span>{caption}</span><b className="job-progress-value">{percent}%</b></div>{bar}<ol className="job-progress-stages" aria-label="处理阶段">{['准备','生成','保存','完成'].map((label,index)=><li key={label} className={index===state.stage?'is-current':index<state.stage?'is-done':''} aria-current={index===state.stage?'step':undefined}>{uiText(label)}</li>)}</ol></div>}
    <p className="job-progress-description">{uiText(state.description)}</p>
    {state.active && <div className="job-progress-footer">{waitingTime}<span>可以离开此页，任务会在后台继续。</span></div>}
  </div>;
}
