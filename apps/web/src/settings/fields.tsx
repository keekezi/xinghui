// 设置窗口用的表单控件：带标签的字段、文本框、密码框、开关、提示条。
// 按钮、分段选择仍然用 components/controls.tsx 的那一套。
import { useId, useState } from 'react';
import type { InputHTMLAttributes, ReactNode } from 'react';

interface FieldProps {
  label: string;
  /** 标签右侧的小字（如「留空表示不改」） */
  aside?: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  className?: string;
  children: (id: string, describedBy: string | undefined) => ReactNode;
}

/** 一个带标签的字段。错误说明出现时顶掉提示文字。 */
export function Field({ label, aside, hint, error, className = '', children }: FieldProps) {
  const id = useId();
  const noteId = `${id}-note`;
  const note = error || hint;
  return (
    <div className={`set-field ${error ? 'is-error' : ''} ${className}`}>
      <div className="set-field-top">
        <label htmlFor={id}>{label}</label>
        {aside && <span className="set-field-aside">{aside}</span>}
      </div>
      {children(id, note ? noteId : undefined)}
      {note && <p id={noteId} className="set-field-note" role={error ? 'alert' : undefined}>{note}</p>}
    </div>
  );
}

type TextProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> & {
  value: string;
  onChange: (v: string) => void;
  invalid?: boolean;
  /** 输入框右侧的小单位（如「秒」） */
  unit?: string;
};

export function TextInput({ value, onChange, invalid, unit, className = '', ...rest }: TextProps) {
  return (
    <span className={`set-input ${invalid ? 'is-invalid' : ''} ${rest.disabled ? 'is-disabled' : ''} ${className}`}>
      <input type="text" spellCheck={false} autoComplete="off" autoCapitalize="off" value={value} aria-invalid={invalid || undefined} onChange={(e) => onChange(e.target.value)} {...rest} />
      {unit && <em>{unit}</em>}
    </span>
  );
}

/** 密码框：默认遮住，可以点眼睛看一眼。浏览器的密码管理器不该记它。 */
export function SecretInput({ value, onChange, invalid, className = '', ...rest }: TextProps) {
  const [show, setShow] = useState(false);
  return (
    <span className={`set-input set-secret ${invalid ? 'is-invalid' : ''} ${rest.disabled ? 'is-disabled' : ''} ${className}`}>
      <input
        type={show ? 'text' : 'password'} spellCheck={false} autoComplete="new-password" autoCapitalize="off" data-1p-ignore data-lpignore="true"
        value={value} aria-invalid={invalid || undefined} onChange={(e) => onChange(e.target.value)} {...rest}
      />
      <button type="button" className="set-eye" aria-label={show ? '隐藏' : '显示'} aria-pressed={show} title={show ? '隐藏' : '显示'} disabled={rest.disabled} onClick={() => setShow((v) => !v)}>
        <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10z" />
          <circle cx="10" cy="10" r="2.4" />
          <path className="set-eye-slash" d="M3.5 3.5l13 13" pathLength={1} />
        </svg>
      </button>
    </span>
  );
}

interface SwitchProps {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: ReactNode;
  /** 标签下面的说明（置灰时写原因） */
  note?: ReactNode;
  disabled?: boolean;
}

export function Switch({ checked, onChange, label, note, disabled }: SwitchProps) {
  const id = useId();
  return (
    <div className={`set-switch-row ${disabled ? 'is-disabled' : ''}`}>
      <button type="button" role="switch" id={id} className="set-switch" aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}>
        <span />
      </button>
      <label htmlFor={id}>
        {label}
        {note && <small>{note}</small>}
      </label>
    </div>
  );
}

/** 提示条：info 说明、warn 提醒、error 出错、ok 成功 */
export function Notice({ tone = 'info', title, children, action }: { tone?: 'info' | 'warn' | 'error' | 'ok'; title?: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className={`set-notice is-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <span className="set-notice-dot" aria-hidden="true" />
      <div className="set-notice-body">
        {title && <strong>{title}</strong>}
        {children && <div className="set-notice-text">{children}</div>}
      </div>
      {action && <div className="set-notice-act">{action}</div>}
    </div>
  );
}

/** 转圈（按钮里、加载中） */
export function Spinner({ size = 14 }: { size?: number }) {
  return <span className="set-spin" style={{ width: size, height: size }} aria-hidden="true" />;
}
