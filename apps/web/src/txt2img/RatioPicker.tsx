// 画幅选择：基础比例与平台尺寸（电商、社媒、印刷）分组，选中项写明比例和像素。
import { useEffect, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Segmented } from '../components/controls';
import { PRESET_GROUPS, PRESETS, presetOf, ratioText } from './presets';
import { setPreset, t2i } from './state';
import type { RatioPreset } from './types';
import { Icon } from './ui';

/** 画幅示意框：最长边 22px */
function shapeStyle(p: RatioPreset): CSSProperties {
  const r = p.ratio.w / p.ratio.h;
  const w = r >= 1 ? 22 : Math.max(7, Math.round(22 * r));
  const h = r >= 1 ? Math.max(7, Math.round(22 / r)) : 22;
  return { width: w, height: h };
}

export function RatioPicker(): ReactNode {
  const presetId = t2i.use((s) => s.draft.presetId);
  const current = presetOf(presetId);
  const [group, setGroup] = useState<RatioPreset['group']>(current.group);
  // 套用模板、粘贴配方换了画幅时，跟到它所在的那一组
  useEffect(() => { setGroup(current.group); }, [current.group, presetId]);
  const list = PRESETS.filter((p) => p.group === group);

  return (
    <div className="t2i-ratio">
      {PRESET_GROUPS.length > 1 && (
        <Segmented label="画幅分组" value={group} onChange={setGroup} options={PRESET_GROUPS.map((g) => ({ id: g.id, label: g.name }))} />
      )}
      <div className={`t2i-ratio-grid is-${group}`} role="radiogroup" aria-label="画幅" key={group}>
        {list.map((p, i) => (
          <button
            key={p.id} type="button" role="radio" aria-checked={p.id === current.id} className={`t2i-ratio-item ${p.id === current.id ? 'is-on' : ''}`}
            style={{ ['--i' as string]: i } as CSSProperties} title={p.note ?? `${p.name} ${ratioText(p.ratio)}`} onClick={() => setPreset(p.id)}
          >
            <span className="t2i-ratio-shape"><i style={shapeStyle(p)} /></span>
            <span className="t2i-ratio-name">{group === 'basic' ? ratioText(p.ratio) : p.name}</span>
            {p.px && <span className="t2i-ratio-px num">{p.px.width}×{p.px.height}</span>}
          </button>
        ))}
      </div>
      <p className="t2i-ratio-now" key={current.id}>
        <b>{current.name}</b>
        {!current.name.includes(ratioText(current.ratio)) && <span className="num">{ratioText(current.ratio)}</span>}
        {current.px && <span className="num">平台尺寸 {current.px.width}×{current.px.height}</span>}
        {current.extreme && <span className="t2i-ratio-warn"><Icon name="warn" size={12} />画幅很扁或很长，构图可能被裁切</span>}
      </p>
      {current.note && <p className="t2i-ratio-note">{current.note}</p>}
    </div>
  );
}
