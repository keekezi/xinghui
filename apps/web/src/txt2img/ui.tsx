// 文生图工作台的共用小组件：图标、图标按钮、浮层、标签、分组、卡片、菜单、空状态、进度条、搜索框、开关、下拉、
// 提示条与确认框的宿主。包 B、包 C 都从这里取，签名和类名以 docs/计划/文生图工作台方案.md 4.2 为准，只加不改。
// 样式在 ui.css；颜色一律走 tokens.css 的变量。
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { Btn } from '../components/controls';
import { answerConfirm, runToastAction, t2i } from './state';
import './ui.css';

export type IconName =
  | 'create' | 'library' | 'assets' | 'usage' | 'settings' | 'help' | 'search' | 'close' | 'plus' | 'check'
  | 'star' | 'star-fill' | 'trash' | 'download' | 'copy' | 'edit' | 'folder' | 'tag' | 'more' | 'retry'
  | 'pause' | 'play' | 'stop' | 'image' | 'compare' | 'zoom' | 'left' | 'right' | 'down' | 'up' | 'info'
  | 'warn' | 'restore' | 'upload' | 'grid' | 'filter' | 'send';

/** 16px 网格里的线条路径。带 fill 的少数几个（实心星、更多、播放等）单独标 */
const PATHS: Record<IconName, { d: string; fill?: boolean }> = {
  create: { d: 'M8 1.8l1.5 3.9 3.9 1.5-3.9 1.5L8 12.6 6.5 8.7 2.6 7.2l3.9-1.5zM12.6 11.2l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z' },
  library: { d: 'M2.5 3h4.2c.7 0 1.3.5 1.3 1.2V13c0-.6-.6-1-1.3-1H2.5zM13.5 3H9.3C8.6 3 8 3.5 8 4.2V13c0-.6.6-1 1.3-1h4.2z' },
  assets: { d: 'M2.5 2.5h4.6v4.6H2.5zM8.9 2.5h4.6v4.6H8.9zM2.5 8.9h4.6v4.6H2.5zM8.9 8.9h4.6v4.6H8.9z' },
  usage: { d: 'M2.5 13.5h11M4.5 11V7.5M8 11V3.5M11.5 11V6' },
  settings: { d: 'M2.5 4.5h5M10.5 4.5h3M2.5 11.5h3M8.5 11.5h5M7.5 4.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 0 0-3 0zM5.5 11.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 0 0-3 0z' },
  help: { d: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM6.2 6.3a1.9 1.9 0 1 1 2.7 1.8c-.6.3-.9.7-.9 1.3M8 11.4v.2' },
  search: { d: 'M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.3 10.3l3.2 3.2' },
  close: { d: 'M3.5 3.5l9 9M12.5 3.5l-9 9' },
  plus: { d: 'M8 3v10M3 8h10' },
  check: { d: 'M3 8.4l3.2 3.1L13 4.6' },
  star: { d: 'M8 2.2l1.8 3.7 4 .6-2.9 2.8.7 4L8 11.4l-3.6 1.9.7-4-2.9-2.8 4-.6z' },
  'star-fill': { d: 'M8 2.2l1.8 3.7 4 .6-2.9 2.8.7 4L8 11.4l-3.6 1.9.7-4-2.9-2.8 4-.6z', fill: true },
  trash: { d: 'M2.8 4.5h10.4M6.2 4.5V3h3.6v1.5M4.2 4.5l.6 8.5h6.4l.6-8.5M6.7 7v3.8M9.3 7v3.8' },
  download: { d: 'M8 2.5v7.8M4.8 7.4L8 10.5l3.2-3.1M3 13.5h10' },
  copy: { d: 'M5.5 5.5h7.5v8H5.5zM10.5 5.5V2.5H3v8h2.5' },
  edit: { d: 'M2.8 13.2l.6-3L10.6 3l2.4 2.4-7.2 7.2zM9.2 4.4l2.4 2.4' },
  folder: { d: 'M2 4.2c0-.4.3-.7.7-.7h3.1l1.4 1.6h6.1c.4 0 .7.3.7.7v6c0 .4-.3.7-.7.7H2.7a.7.7 0 0 1-.7-.7z' },
  tag: { d: 'M2.5 2.5h5l6 6-5 5-6-6zM5.4 5.4v.1' },
  more: { d: 'M3.5 8a.6.6 0 1 0 0 .01M8 8a.6.6 0 1 0 0 .01M12.5 8a.6.6 0 1 0 0 .01' },
  retry: { d: 'M13 8a5 5 0 1 1-1.6-3.7M13 2.5v2.4h-2.4' },
  pause: { d: 'M5.5 3.5v9M10.5 3.5v9' },
  play: { d: 'M5 3.2l7.5 4.8L5 12.8z' },
  stop: { d: 'M4 4h8v8H4z' },
  image: { d: 'M2.5 3h11v10h-11zM2.5 10.6l3.2-3.1 2.6 2.4 2-1.8 3.2 3M10.6 5.9a.8.8 0 1 0 0 .01' },
  compare: { d: 'M8 1.8v12.4M2.5 3.5h3.3v9H2.5zM10.2 3.5h3.3v9h-3.3' },
  zoom: { d: 'M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.3 10.3l3.2 3.2M7 5.2v3.6M5.2 7h3.6' },
  left: { d: 'M10 3L5 8l5 5' },
  right: { d: 'M6 3l5 5-5 5' },
  down: { d: 'M3 6l5 5 5-5' },
  up: { d: 'M3 10l5-5 5 5' },
  info: { d: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7.3v3.9M8 4.8v.2' },
  warn: { d: 'M8 2.2l6 10.8H2zM8 6.4v3.2M8 11.3v.2' },
  restore: { d: 'M3 8a5 5 0 1 0 1.6-3.7M3 2.5v2.4h2.4M8 5.4V8l1.9 1.2' },
  upload: { d: 'M8 10.5V2.7M4.8 5.8L8 2.7l3.2 3.1M3 13.5h10' },
  grid: { d: 'M2.5 2.5h3v3h-3zM6.5 2.5h3v3h-3zM10.5 2.5h3v3h-3zM2.5 6.5h3v3h-3zM6.5 6.5h3v3h-3zM10.5 6.5h3v3h-3zM2.5 10.5h3v3h-3zM6.5 10.5h3v3h-3zM10.5 10.5h3v3h-3z' },
  filter: { d: 'M2.5 3.5h11L9.4 8.4v4.1l-2.8 1V8.4z' },
  send: { d: 'M13.8 2.2L2.2 7l4.6 1.9 1.9 4.6zM6.8 8.9l3-3' },
};

/** 16px 网格的线性图标，stroke 用 currentColor */
export function Icon({ name, size = 16 }: { name: IconName; size?: number }): ReactNode {
  const p = PATHS[name];
  return (
    <svg className="t2i-icon" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path d={p.d} fill={p.fill ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** 只有图标的按钮，label 同时用作 aria-label 和 title */
export function IconBtn({ icon, label, active, className = '', type, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string; active?: boolean }): ReactNode {
  return (
    <button type={type ?? 'button'} className={`t2i-icon-btn ${active ? 'is-active' : ''} ${className}`} aria-label={label} title={label} aria-pressed={active === undefined ? undefined : active} {...rest}>
      <Icon name={icon} />
    </button>
  );
}

// ---------------------------------------------------------------------------
// 浮层
// ---------------------------------------------------------------------------
/** 当前打开的浮层，后开的在后。Esc 只关最上面那个 */
const dialogStack: object[] = [];
const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** 模态浮层：遮罩、Esc 关闭、焦点圈在里面。size：sm 420、md 640、lg 960、full 铺满 */
export function Dialog({ title, onClose, size = 'md', footer, className = '', children }: { title: string; onClose: () => void; size?: 'sm' | 'md' | 'lg' | 'full'; footer?: ReactNode; className?: string; children: ReactNode }): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const token = {};
    dialogStack.push(token);
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = box.current;
    // 先聚焦到第一个可操作的控件（标了 data-autofocus 的优先），没有就聚焦到浮层本身
    const first = el?.querySelector<HTMLElement>('[data-autofocus]') ?? el?.querySelector<HTMLElement>('.t2i-dialog-body ' + FOCUSABLE.split(', ').join(', .t2i-dialog-body '));
    (first ?? el)?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (dialogStack[dialogStack.length - 1] !== token) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        close.current();
        return;
      }
      if (e.key !== 'Tab' || !el) return;
      const items = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((n) => n.offsetParent !== null);
      if (!items.length) { e.preventDefault(); el.focus(); return; }
      const head = items[0]!, tail = items[items.length - 1]!;
      const cur = document.activeElement;
      if (!el.contains(cur)) { e.preventDefault(); head.focus(); }
      else if (e.shiftKey && cur === head) { e.preventDefault(); tail.focus(); }
      else if (!e.shiftKey && cur === tail) { e.preventDefault(); head.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      const i = dialogStack.indexOf(token);
      if (i >= 0) dialogStack.splice(i, 1);
      if (before && document.contains(before)) before.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div className={`t2i-dialog-scrim is-${size}`} onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      {/* 入场：Motion Prompt #051 Modal，0.3 s 五次缓出 */}
      <div ref={box} className={`t2i-dialog is-${size} ${className}`} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <header className="t2i-dialog-head">
          <h2 id={titleId}>{title}</h2>
          <IconBtn icon="close" label="关闭（Esc）" onClick={onClose} />
        </header>
        <div className="t2i-dialog-body">{children}</div>
        {footer && <footer className="t2i-dialog-foot">{footer}</footer>}
      </div>
    </div>
  );
}

/** 页面上是不是开着浮层（快捷键据此让路） */
export const hasOpenDialog = (): boolean => dialogStack.length > 0;

// ---------------------------------------------------------------------------
// 小控件
// ---------------------------------------------------------------------------
/** 标签。给 onClick 就是可开关的；给 onRemove 就带 × */
export function Chip({ on, onClick, onRemove, title, children }: { on?: boolean; onClick?: () => void; onRemove?: () => void; title?: string; children: ReactNode }): ReactNode {
  const cls = `t2i-chip ${on ? 'is-on' : ''} ${onRemove ? 'has-x' : ''}`;
  const x = onRemove && (
    <button type="button" className="t2i-chip-x" aria-label="移除" onClick={(e) => { e.stopPropagation(); onRemove(); }}>
      <Icon name="close" size={10} />
    </button>
  );
  if (onClick && !onRemove) {
    return <button type="button" className={`${cls} is-btn`} aria-pressed={!!on} title={title} onClick={onClick}>{children}</button>;
  }
  return (
    <span className={`${cls} ${onClick ? 'is-btn' : ''}`} title={title}>
      {onClick ? <button type="button" className="t2i-chip-main" aria-pressed={!!on} onClick={onClick}>{children}</button> : <span className="t2i-chip-main">{children}</span>}
      {x}
    </span>
  );
}

/** 带标题的一组控件 */
export function Field({ label, hint, action, children }: { label: string; hint?: ReactNode; action?: ReactNode; children: ReactNode }): ReactNode {
  return (
    <div className="t2i-field" role="group" aria-label={label}>
      <div className="t2i-field-head">
        <span className="t2i-field-label">{label}</span>
        {action && <span className="t2i-field-action">{action}</span>}
      </div>
      {children}
      {hint && <div className="t2i-field-hint">{hint}</div>}
    </div>
  );
}

/** 卡片（影楼版是白色大圆角卡片，暗房版是无边框的分区） */
export function Card({ title, action, className = '', children }: { title?: string; action?: ReactNode; className?: string; children: ReactNode }): ReactNode {
  return (
    <section className={`t2i-card ${className}`}>
      {(title || action) && (
        <header className="t2i-card-head">
          {title && <h3>{title}</h3>}
          {action && <div className="t2i-card-action">{action}</div>}
        </header>
      )}
      <div className="t2i-card-body">{children}</div>
    </section>
  );
}

/** 下拉菜单 */
export function Menu({ label, trigger, items, onPick }: { label: string; trigger: ReactNode; items: readonly { id: string; label: string; icon?: IconName; danger?: boolean; disabled?: boolean }[]; onPick: (id: string) => void }): ReactNode {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ right: boolean; up: boolean }>({ right: false, up: false });
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !root.current || !list.current) return;
    const a = root.current.getBoundingClientRect();
    const m = list.current.getBoundingClientRect();
    setPlace({ right: a.left + m.width > window.innerWidth - 8, up: a.bottom + m.height + 6 > window.innerHeight - 8 && a.top - m.height - 6 > 8 });
    list.current.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      root.current?.querySelector<HTMLElement>('.t2i-menu-trigger')?.focus();
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);

  const move = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const btns = Array.from(list.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? []);
    const i = btns.indexOf(document.activeElement as HTMLElement);
    btns[(i + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length]?.focus();
  };

  return (
    <div ref={root} className={`t2i-menu ${open ? 'is-open' : ''}`}>
      <button type="button" className="t2i-menu-trigger" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {trigger}
      </button>
      {open && (
        <div ref={list} className={`t2i-menu-list ${place.right ? 'is-right' : ''} ${place.up ? 'is-up' : ''}`} role="menu" aria-label={label} onKeyDown={move}>
          {items.map((it, i) => (
            <button key={it.id} type="button" role="menuitem" className={it.danger ? 'is-danger' : ''} disabled={it.disabled} style={{ ['--i' as string]: i } as CSSProperties} onClick={() => { setOpen(false); onPick(it.id); }}>
              {it.icon && <Icon name={it.icon} size={14} />}
              <span>{it.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 空状态 */
export function Empty({ icon = 'image', title, desc, action }: { icon?: IconName; title: string; desc?: string; action?: { label: string; onClick: () => void } }): ReactNode {
  return (
    <div className="t2i-empty">
      <span className="t2i-empty-icon"><Icon name={icon} size={22} /></span>
      <p className="t2i-empty-title">{title}</p>
      {desc && <p className="t2i-empty-desc">{desc}</p>}
      {action && <Btn className="t2i-empty-act" onClick={action.onClick}>{action.label}</Btn>}
    </div>
  );
}

/** 进度条。value 0–1；null 是不确定进度 */
export function Progress({ value, label }: { value: number | null; label?: string }): ReactNode {
  const v = value === null ? null : Math.max(0, Math.min(1, value));
  return (
    <div className={`t2i-progress ${v === null ? 'is-busy' : ''}`} role="progressbar" aria-label={label ?? '进度'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={v === null ? undefined : Math.round(v * 100)}>
      <span className="t2i-progress-track"><i style={v === null ? undefined : { transform: `scaleX(${v})` }} /></span>
      {label && <span className="t2i-progress-label num">{label}</span>}
    </div>
  );
}

/** 搜索框：带清除按钮，onChange 已做 150ms 防抖 */
export function SearchBox({ value, onChange, placeholder, inputId }: { value: string; onChange: (v: string) => void; placeholder: string; inputId?: string }): ReactNode {
  const [text, setText] = useState(value);
  const sent = useRef(value);
  const timer = useRef(0);
  const cb = useRef(onChange);
  cb.current = onChange;
  // 外面改了值（清除筛选等）时跟上
  useEffect(() => {
    if (value !== sent.current) { sent.current = value; setText(value); }
  }, [value]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const push = (v: string, now = false) => {
    setText(v);
    window.clearTimeout(timer.current);
    const go = () => { sent.current = v; cb.current(v); };
    if (now) go(); else timer.current = window.setTimeout(go, 150);
  };
  return (
    <div className={`t2i-search ${text ? 'has-text' : ''}`}>
      <Icon name="search" size={14} />
      <input
        id={inputId} type="search" value={text} placeholder={placeholder} aria-label={placeholder} autoComplete="off" spellCheck={false}
        onChange={(e) => push(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape' && text) { e.stopPropagation(); push('', true); } }}
      />
      {text && <button type="button" className="t2i-search-x" aria-label="清除搜索" title="清除搜索" onClick={() => push('', true)}><Icon name="close" size={10} /></button>}
    </div>
  );
}

/** 开关（方案签名之外追加）。label 写在右边，整行可点 */
export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean }): ReactNode {
  return (
    <button type="button" role="switch" aria-checked={checked} disabled={disabled} className={`t2i-switch ${checked ? 'is-on' : ''}`} onClick={() => onChange(!checked)}>
      <span className="t2i-switch-track"><i /></span>
      <span className="t2i-switch-label">{label}</span>
    </button>
  );
}

/** 下拉选择（方案签名之外追加）：原生 select 套一层样式 */
export function Select<T extends string>({ value, options, onChange, label }: { value: T; options: readonly { id: T; label: string; disabled?: boolean }[]; onChange: (v: T) => void; label: string }): ReactNode {
  return (
    <span className="t2i-select">
      <select value={value} aria-label={label} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => <option key={o.id} value={o.id} disabled={o.disabled}>{o.label}</option>)}
      </select>
      <Icon name="down" size={12} />
    </span>
  );
}

// ---------------------------------------------------------------------------
// 提示条与确认框
// ---------------------------------------------------------------------------
/** 提示条的宿主：读 t2i.toast。Workbench 渲染一次 */
export function ToastHost(): ReactNode {
  const toast = t2i.use((s) => s.toast);
  // 到点自己收掉（带按钮的多留一会儿），底座若已经清了就什么都不做
  useEffect(() => {
    if (!toast) return;
    const id = toast.id;
    const timer = window.setTimeout(() => { if (t2i.get().toast?.id === id) t2i.set({ toast: null }); }, toast.action ? 7000 : 3600);
    return () => window.clearTimeout(timer);
  }, [toast]);
  if (!toast) return null;
  return (
    // 提示条：Motion Prompt #056 Toast，自下而上滑入
    <div key={toast.id} className={`t2i-toast ${toast.action ? 'has-action' : ''}`} role="status" style={{ ['--life' as string]: toast.action ? '7s' : '3.6s' } as CSSProperties}>
      <span>{toast.text}</span>
      {toast.action && <button type="button" className="t2i-toast-act" onClick={runToastAction}>{toast.action}</button>}
    </div>
  );
}

/** 确认框的宿主：读 t2i.confirm。Workbench 渲染一次 */
export function ConfirmHost(): ReactNode {
  const ask = t2i.use((s) => s.confirm);
  if (!ask) return null;
  return (
    <Dialog
      title={ask.title} size="sm" className="t2i-confirm" onClose={() => answerConfirm(false)}
      footer={
        <>
          <Btn onClick={() => answerConfirm(false)}>取消</Btn>
          <Btn variant="primary" className={ask.danger ? 't2i-btn-danger' : ''} data-autofocus onClick={() => answerConfirm(true)}>{ask.ok}</Btn>
        </>
      }
    >
      <p className="t2i-confirm-body">{ask.body}</p>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 文字
// ---------------------------------------------------------------------------
/** 字节数的显示文字，如 '2.4 MB' */
export function bytesText(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 KB';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 ** 3) { const v = n / 1024 / 1024; return `${v < 10 ? v.toFixed(1) : Math.round(v)} MB`; }
  const g = n / 1024 ** 3;
  return `${g < 10 ? g.toFixed(2) : g.toFixed(1)} GB`;
}

const two = (n: number) => String(n).padStart(2, '0');
/** 时间的显示文字：今天 14:02 / 昨天 14:02 / 11-15 / 2025-11-15 */
export function timeText(ts: number): string {
  const d = new Date(ts), now = new Date();
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (ts >= day0 && ts < day0 + 86400000) return `今天 ${hm}`;
  if (ts >= day0 - 86400000 && ts < day0) return `昨天 ${hm}`;
  const md = `${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}-${md}`;
}
