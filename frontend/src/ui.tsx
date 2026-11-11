import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { ArrowLeftRight, CircleAlert, ImagePlus, LoaderCircle, X } from 'lucide-react';
import type { JobStatus, ReviewStatus } from './types';
import { CountUp7, ripple85 } from './motion';

// Motion Prompt #085 / #160 · MIT (c) 2026 Shohei Ohtaki. Real async busy state;
// the loading arc uses the source .7s turn and .7π arc, never a simulated success.
export function Button({ children, busy, variant = 'primary', className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; children?: ReactNode }) {
  const ref = useRef<HTMLButtonElement>(null), wasBusy = useRef(false), restingWidth = useRef(0);
  useLayoutEffect(() => { const el = ref.current; if (!el) return; let frame = 0, timer = 0;
    if (busy && !wasBusy.current) { restingWidth.current = el.getBoundingClientRect().width; el.style.width = `${restingWidth.current}px`; el.style.minWidth = '0'; el.getBoundingClientRect(); frame = requestAnimationFrame(() => { el.style.width = `${el.offsetHeight}px`; el.style.borderRadius = '999px'; }); }
    else if (!busy && wasBusy.current) { el.style.width = `${restingWidth.current}px`; el.style.borderRadius = ''; timer = window.setTimeout(() => { el.style.width = ''; el.style.minWidth = ''; }, 350); }
    wasBusy.current = Boolean(busy); return () => { cancelAnimationFrame(frame); clearTimeout(timer); };
  }, [busy]);
  return <button {...props} ref={ref} disabled={props.disabled || busy} className={`btn btn-${variant} ${busy ? 'is-busy' : ''} ${className}`} aria-busy={busy || undefined} onPointerDown={e => { ripple85(e.currentTarget, e.clientX, e.clientY); props.onPointerDown?.(e); }} onClick={e => { if (e.detail === 0) ripple85(e.currentTarget); props.onClick?.(e); }} data-motion-source="085 160"><span className="btn-label">{children}</span>{busy && <svg className="button-spinner" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="3" strokeDasharray="19.79 56.55" strokeLinecap="round" /></svg>}</button>;
}
export function PageHeading({ eyebrow, title, description, actions }: { eyebrow?: string; title: string; description?: string; actions?: ReactNode }) { return <header className="page-heading"><div>{eyebrow && <p className="eyebrow">{eyebrow}</p>}<h1>{title}</h1>{description && <p className="subtle">{description}</p>}</div>{actions && <div className="heading-actions">{actions}</div>}</header>; }
export function Empty({ title, text, action, icon }: { title: string; text?: string; action?: ReactNode; icon?: ReactNode }) { return <div className="empty-state"><div className="empty-icon">{icon || <ImagePlus size={27} />}</div><h3>{title}</h3>{text && <p>{text}</p>}{action}</div>; }
export function Notice({ children, kind = 'info' }: { children: ReactNode; kind?: 'info' | 'error' | 'success' }) { return <div className={`notice notice-${kind}`} role={kind === 'error' ? 'alert' : undefined}><CircleAlert size={17} /><div>{children}</div></div>; }
export function Loading({ rows = 3 }: { rows?: number }) { return <div className="skeleton-list" aria-label="正在加载" role="status">{Array.from({ length: rows }, (_, i) => <div className="skeleton" key={i} />)}</div>; }
export function Modal({ title, children, onClose, wide = false, footer }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean; footer?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [closing, setClosing] = useState(false);
  const close = useRef(onClose); close.current = onClose;
  const timer = useRef<number>(0);
  // Only an in-flight form action locks dismissal. Background jobs and image loading
  // also use aria-busy, but must remain dismissible while their work continues.
  const requestClose = () => { if (closing || ref.current?.querySelector('button[aria-busy="true"]')) return; setClosing(true); timer.current = window.setTimeout(() => close.current(), 280); };
  useEffect(() => { const before = document.activeElement as HTMLElement | null; const overflow = document.body.style.overflow; document.body.style.overflow = 'hidden'; ref.current?.showModal(); return () => { document.body.style.overflow = overflow; before?.focus({ preventScroll: true }); }; }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return <dialog ref={ref} className={`modal ${wide ? 'modal-wide' : ''} ${closing ? 'is-closing' : ''}`} aria-label={title} data-motion-source="049" onCancel={e => { e.preventDefault(); requestClose(); }} onClick={e => { if (e.target !== e.currentTarget) return; const r = e.currentTarget.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) requestClose(); }}><header className="modal-header"><h2>{title}</h2><button className="icon-btn" onClick={requestClose} aria-label="关闭对话框"><X size={20} /></button></header><div className="modal-body">{children}</div>{footer && <footer className="modal-footer">{footer}</footer>}</dialog>;
}
const jobLabels: Record<JobStatus, string> = { queued: '排队中', processing: '处理中', succeeded: '生成完成', failed: '生成失败', unknown: '结果待核实', cancelled: '已取消' };
const reviewLabels: Record<ReviewStatus, string> = { pending: '待审片', approved: '已通过', rework: '需返工', rejected: '不采用' };
export function JobBadge({ status, fallback }: { status: JobStatus; fallback?: boolean }) { if (fallback) return <span className="badge badge-rework">已回退底图</span>; return <span className={`badge badge-${status}`}><i />{jobLabels[status] || status}</span>; }
export function ReviewBadge({ status }: { status: ReviewStatus }) { return <span className={`badge badge-${status}`}>{reviewLabels[status] || status}</span>; }
export function Stat({ title, value, note, icon }: { title: string; value: ReactNode; note?: ReactNode; icon?: ReactNode }) { return <div className="stat"><div className="stat-head"><span>{title}</span>{icon}</div><strong>{typeof value === 'number' ? <CountUp7 value={value} /> : value}</strong>{note && <small>{note}</small>}</div>; }

// Motion Prompt #087 · MIT License (c) 2026 Shohei Ohtaki · https://showheyohtaki.github.io/motion-prompt/#087
// Mechanism adapted to real source/output files and native pointer/keyboard input; no synthetic before filter or automatic demonstration cursor.
export function CompareSlider({ original, output, name, originalLabel = '原片' }: { original: string; output: string; name: string; originalLabel?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  return <div className="compare-wrap"><div className="compare" ref={ref} style={{ '--split': '50%' } as React.CSSProperties}><img src={output} alt={`${name} · 修图结果`} draggable={false} /><div className="compare-before"><img src={original} alt={`${name} · ${originalLabel}`} draggable={false} /></div><span className="compare-tag before-tag">{originalLabel}</span><span className="compare-tag after-tag">修图结果</span><div className="compare-divider"><span><ArrowLeftRight size={18} /></span></div><input type="range" min="0" max="100" defaultValue="50" aria-label={`拖动比较${originalLabel}与修图结果`} onInput={e => ref.current?.style.setProperty('--split', `${e.currentTarget.value}%`)} /></div><p className="micro subtle">左右拖动分界查看{originalLabel}与结果，也可以用键盘方向键调整。照片按各自比例完整显示。</p></div>;
}
export const roleNames: Record<string, string> = { owner: '负责人', admin: '门店管理员', operator: '修图操作员', reviewer: '审片员', billing: '财务' };
export const categoryNames: Record<string, string> = { maternity:'孕妇照',children:'儿童照',newborn:'新生儿照',family:'全家福',wedding:'婚纱照',portrait:'个人写真',couple:'情侣照',graduation:'毕业照',business:'商务形象',idphoto:'证件人像',travel:'旅拍人像',senior:'长辈肖像',product:'电商产品',food:'美食摄影',jewelry:'珠宝饰品',fashion:'服装拍摄',beauty:'美妆产品',automobile:'汽车摄影',interior:'室内空间',architecture:'建筑外观',landscape:'自然风光',city:'城市街景',pet:'宠物摄影',plants:'花卉植物',event:'会议活动',sports:'运动摄影',concert:'舞台演出',wedding_report:'婚礼纪实',restoration:'老照片修复',document:'文档与画作' };

