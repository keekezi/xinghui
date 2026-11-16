// 基础控件：按钮（带水波）、滑杆、分段选择。全站只用这三样，保证手感一致。
import type { ButtonHTMLAttributes, CSSProperties, PointerEvent, ReactNode } from 'react';

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'quiet'; active?: boolean };

/** 按钮。按下时从落点扩散一圈水波：Motion Prompt #085 Ripple，0.6 s 三次缓出 */
export function Btn({ variant = 'ghost', active, className = '', onPointerDown, children, ...rest }: BtnProps) {
  const down = (e: PointerEvent<HTMLButtonElement>) => {
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    const d = Math.max(r.width, r.height) * 2.2;
    const s = document.createElement('span');
    s.className = 'ripple';
    s.style.width = s.style.height = `${d}px`;
    s.style.left = `${e.clientX - r.left - d / 2}px`;
    s.style.top = `${e.clientY - r.top - d / 2}px`;
    el.appendChild(s);
    s.addEventListener('animationend', () => s.remove());
    onPointerDown?.(e);
  };
  return (
    <button type="button" className={`btn btn-${variant} ${active ? 'is-active' : ''} ${className}`} onPointerDown={down} {...rest}>
      {children}
    </button>
  );
}

interface SliderProps {
  value: number;
  onChange: (v: number) => void;
  /** 开始拖动或按键时触发一次，用来记撤销点 */
  onStart?: () => void;
  onReset?: () => void;
  label: string;
  min?: number;
  max?: number;
  disabled?: boolean;
}

/** 滑杆。双击回到默认值。 */
export function Slider({ value, onChange, onStart, onReset, label, min = 0, max = 100, disabled }: SliderProps) {
  const p = ((value - min) / (max - min)) * 100;
  return (
    <input
      className="slider"
      type="range"
      min={min}
      max={max}
      value={value}
      aria-label={label}
      disabled={disabled}
      style={{ ['--p' as string]: `${p}%` } as CSSProperties}
      onPointerDown={onStart}
      onKeyDown={(e) => {
        if (e.key.startsWith('Arrow') && !e.repeat) onStart?.();
      }}
      onChange={(e) => onChange(Number(e.target.value))}
      onDoubleClick={onReset}
    />
  );
}

interface SegProps<T extends string> {
  value: T;
  /** disabled 的选项照常显示，但点不了 */
  options: readonly { id: T; label: ReactNode; disabled?: boolean; /** 悬停提示（常用来说明为什么点不了） */ title?: string }[];
  onChange: (v: T) => void;
  label: string;
}

/** 分段选择。高亮块滑到选中项：Motion Prompt #060 Segmented，0.25 s 三次缓入缓出 */
export function Segmented<T extends string>({ value, options, onChange, label }: SegProps<T>) {
  const i = Math.max(0, options.findIndex((o) => o.id === value));
  return (
    <div className="seg" role="radiogroup" aria-label={label} style={{ ['--n' as string]: options.length, ['--i' as string]: i } as CSSProperties}>
      <span className="seg-thumb" />
      {options.map((o) => (
        <button key={o.id} type="button" role="radio" aria-checked={o.id === value} className={o.id === value ? 'is-on' : ''} disabled={o.disabled} title={o.title} onClick={() => onChange(o.id)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}
