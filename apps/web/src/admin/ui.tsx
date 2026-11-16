// 管理后台的小部件：对话框、提示条、徽标、空状态、表格外壳。类名统一 adm- 前缀。
// 表单控件沿用设置窗口那一套（settings/fields.tsx），按钮与分段选择沿用 components/controls.tsx。
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { createStore } from '../store';
import { useModal } from '../settings/modal';
import { Btn } from '../components/controls';
import { Spinner } from '../settings/fields';

// ———— 提示条 ————

interface ToastState { toast: { id: number; text: string; tone: 'ok' | 'error' | 'info' } | null }
const toastStore = createStore<ToastState>({ toast: null });
let toastTimer = 0;
export function admToast(text: string, tone: 'ok' | 'error' | 'info' = 'ok') {
  window.clearTimeout(toastTimer);
  toastStore.set({ toast: { id: Date.now(), text, tone } });
  toastTimer = window.setTimeout(() => toastStore.set({ toast: null }), tone === 'error' ? 5200 : 3400);
}
export function ToastHost() {
  const t = toastStore.use((s) => s.toast);
  if (!t) return null;
  return createPortal(
    <div key={t.id} className={`adm-toast is-${t.tone}`} role={t.tone === 'error' ? 'alert' : 'status'}>
      <i aria-hidden="true" />
      <span>{t.text}</span>
      <button type="button" aria-label="关闭提示" onClick={() => toastStore.set({ toast: null })}>×</button>
    </div>,
    document.body,
  );
}

// ———— 对话框 ————

/** 两层浮层（抽屉上再开对话框）时，下面那层不管键盘 */
const stack: object[] = [];
export function useLayer(): () => boolean {
  const me = useRef<object>({});
  useEffect(() => {
    const token = me.current;
    stack.push(token);
    return () => { const i = stack.indexOf(token); if (i >= 0) stack.splice(i, 1); };
  }, []);
  return () => stack[stack.length - 1] !== me.current;
}

interface DialogProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  tone?: 'normal' | 'danger';
  wide?: boolean;
  className?: string;
}
export function AdmDialog({ title, onClose, children, footer, tone = 'normal', wide, className = '' }: DialogProps) {
  const box = useRef<HTMLDivElement>(null);
  const covered = useLayer();
  useModal(true, box, onClose, { covered });
  // 挂到 body 上：页面里带位移动效的祖先会把 position: fixed 困在自己里面
  return createPortal(
    <div className="adm-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={box} className={`adm-dialog ${wide ? 'is-wide' : ''} is-${tone} ${className}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        <header className="adm-dialog-head">
          <h3>{title}</h3>
          <button type="button" className="adm-x" aria-label="关闭" onClick={onClose}>×</button>
        </header>
        <div className="adm-dialog-body">{children}</div>
        {footer && <footer className="adm-dialog-foot">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

/** 确认框：确定按钮执行 run，执行中转圈，出错显示在框里不关 */
export function ConfirmDialog({ title, body, ok, danger, busy, error, onOk, onClose }: {
  title: string; body: ReactNode; ok: string; danger?: boolean; busy?: boolean; error?: string | null; onOk: () => void; onClose: () => void;
}) {
  return (
    <AdmDialog
      title={title} onClose={busy ? () => {} : onClose} tone={danger ? 'danger' : 'normal'}
      footer={
        <>
          <Btn variant="quiet" disabled={busy} onClick={onClose}>取消</Btn>
          <Btn variant="primary" className={`adm-ok ${danger ? 'adm-btn-danger' : ''}`} disabled={busy} data-autofocus onClick={onOk}>
            {busy && <Spinner size={12} />}{ok}
          </Btn>
        </>
      }
    >
      <div className="adm-confirm">{body}</div>
      {error && <p className="adm-error" role="alert">{error}</p>}
    </AdmDialog>
  );
}

// ———— 零碎 ————

export function Badge({ tone = 'mute', children }: { tone?: 'mute' | 'accent' | 'ok' | 'warn' | 'danger' | 'plan'; children: ReactNode }) {
  return <span className={`adm-badge is-${tone}`}>{children}</span>;
}

export function PlanBadge({ plan }: { plan: string }) {
  const names: Record<string, string> = { free: '免费', lite: '轻享', pro: '专业', studio: '影楼' };
  return <span className={`adm-plan is-${plan}`}>{names[plan] ?? plan}</span>;
}

export function Loading({ text = '正在读取' }: { text?: string }) {
  return <div className="adm-loading"><Spinner size={16} /><span>{text}</span></div>;
}

export function ErrorBox({ text, onRetry }: { text: string; onRetry?: () => void }) {
  return (
    <div className="adm-errorbox" role="alert">
      <p>{text}</p>
      {onRetry && <Btn variant="ghost" onClick={onRetry}>再试一次</Btn>}
    </div>
  );
}

export function EmptyRow({ text }: { text: string }) {
  return <div className="adm-empty">{text}</div>;
}

/** 下拉选择（筛选用） */
export function Pick<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly { id: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <label className="adm-pick">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
    </label>
  );
}

export function SearchInput({ value, onChange, placeholder, label }: { value: string; onChange: (v: string) => void; placeholder: string; label: string }) {
  return (
    <span className="adm-search">
      <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="9" cy="9" r="5.5" /><path d="M13.2 13.2L17 17" /></svg>
      <input type="search" aria-label={label} placeholder={placeholder} value={value} spellCheck={false} autoComplete="off" onChange={(e) => onChange(e.target.value)} />
      {value && <button type="button" aria-label="清空搜索" onClick={() => onChange('')}>×</button>}
    </span>
  );
}

/** 输入停下来一会儿再生效（搜索框用） */
export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 不在安全上下文时 clipboard 不可用：退回老办法
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}
