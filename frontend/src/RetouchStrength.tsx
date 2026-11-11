import { useId, type CSSProperties } from 'react';
import { RotateCcw } from 'lucide-react';
import { DEFAULT_SKIN_STRENGTH, GENTLE_SKIN_LIMIT, skinStrengthPercent } from './retouchOptions';
import './retouch-strength.css';

export function RetouchStrength({ value, onChange, gentle = false, disabled = false }: {
  value: unknown; onChange: (value: number) => void; gentle?: boolean; disabled?: boolean;
}) {
  const id = useId(), maximum = gentle ? GENTLE_SKIN_LIMIT : 100;
  const strength = Math.min(maximum, skinStrengthPercent(value));
  const caption = strength === 0 ? '肤质整理已关闭' : strength <= 30 ? '轻度自然' : strength <= 60 ? '适中细化' : '细致整理';
  return <div className="retouch-strength-control" data-motion-source="062" data-strength={strength}>
    <div className="retouch-strength-heading">
      <label htmlFor={id}>皮肤修饰强度</label>
      <output htmlFor={id}><strong>{strength}</strong><span>%</span></output>
    </div>
    <div className="retouch-strength-caption"><span>{caption}</span><button type="button" disabled={disabled || strength === DEFAULT_SKIN_STRENGTH} onClick={() => onChange(DEFAULT_SKIN_STRENGTH)} aria-label="将皮肤修饰强度重置为30%">
      <RotateCcw size={12} />重置30%
    </button></div>
    <input id={id} type="range" min={0} max={maximum} step={1} value={strength} disabled={disabled}
      aria-describedby={id + '-hint'} aria-valuetext={strength + '%，' + caption}
      style={{ '--strength-fill': (strength / maximum * 100) + '%' } as CSSProperties}
      onChange={event => onChange(Number(event.target.value))} />
    <div className="retouch-strength-scale" aria-hidden="true"><span>0% · 关闭</span><span>{gentle ? '30% · 轻修上限' : '100% · 细致'}</span></div>
    <p id={id + '-hint'}>{gentle ? '儿童与新生儿上限30%，保留年龄感与自然纹理。' : '保留真实毛孔与面部结构，按强度整理肤质。'}<span>数值表示修饰要求，效果以样片为准。</span></p>
  </div>;
}
