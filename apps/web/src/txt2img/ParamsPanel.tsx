// 出图参数：画幅、清晰度、张数、参考图、模型、当前项目。ParamsStrip 是暗房版右侧的贴边条，点任一项展开参数抽屉。
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { TIER_LABEL, TIERS, targetSize } from '../api';
import type { Ratio, Tier } from '../api';
import { Segmented } from '../components/controls';
import { nativeGuess, presetOf, ratioText } from './presets';
import { RatioPicker } from './RatioPicker';
import { ReferenceSlot, useRefUrl } from './ReferenceSlot';
import { openDialog, setCount, setPrefs, setProvider, setTier, setUi, t2i } from './state';
import { Field, Icon, Select } from './ui';

export const COUNTS: readonly number[] = [1, 2, 3, 4, 6, 8];

export { nativeGuess };
/** 某档位成片的像素，以及是不是本机放大出来的 */
export function tierSize(ratio: Ratio, tier: Tier): { width: number; height: number; upscaled: boolean } {
  const native = nativeGuess(ratio);
  const s = targetSize(ratio, tier, native);
  return { ...s, upscaled: tier !== '1k' && s.width > native.width + 1 };
}

/** 当前项目：新出的图自动归进去 */
export function ProjectPicker(): ReactNode {
  const projects = t2i.use((s) => s.projects);
  const current = t2i.use((s) => s.prefs.currentProjectId);
  const options = useMemo(() => [
    { id: '', label: '未归档' },
    ...projects.map((p) => ({ id: p.id, label: p.name })),
    { id: '+', label: '新建项目…' },
  ], [projects]);
  const value = projects.some((p) => p.id === current) ? current : '';
  return (
    <Select
      label="当前项目：新出的图自动归进去" value={value} options={options}
      onChange={(v) => { if (v === '+') openDialog({ type: 'project', projectId: null }); else setPrefs({ currentProjectId: v }); }}
    />
  );
}

export function ParamsPanel(): ReactNode {
  const draft = t2i.use((s) => s.draft);
  const health = t2i.use((s) => s.health);
  const preset = presetOf(draft.presetId);
  const tiers = health?.image.tiers;
  const providers = useMemo(() => (health?.image.providers ?? []).filter((p) => p.enabled), [health]);
  const sizes = useMemo(() => TIERS.map((t) => ({ tier: t, ...tierSize(preset.ratio, t) })), [preset]);
  const now = sizes.find((s) => s.tier === draft.tier) ?? sizes[0]!;

  return (
    <div className="t2i-params">
      <Field label="画幅"><RatioPicker /></Field>

      <Field
        label="清晰度"
        hint={now.upscaled
          ? `成片 ${now.width}×${now.height}，已在本机放大：模型原生约 ${sizes[0]!.width}×${sizes[0]!.height}，放大只让尺寸够用，不增加细节。`
          : `成片约 ${now.width}×${now.height}，模型原生尺寸，不放大。`}
      >
        <Segmented
          label="清晰度档位" value={draft.tier} onChange={setTier}
          options={TIERS.map((t) => ({ id: t, label: TIER_LABEL[t], disabled: !!tiers && tiers.length > 0 && !tiers.includes(t) }))}
        />
        <div className="t2i-tier-sizes">
          {sizes.map((s) => (
            <span key={s.tier} className={`${s.tier === draft.tier ? 'is-on' : ''} ${tiers && tiers.length > 0 && !tiers.includes(s.tier) ? 'is-off' : ''}`}>
              <b className="num">{s.upscaled ? '' : '约 '}{s.width}×{s.height}</b>
              <em>{tiers && tiers.length > 0 && !tiers.includes(s.tier) ? '当前模型不支持' : s.upscaled ? '已在本机放大' : '模型原生尺寸'}</em>
            </span>
          ))}
        </div>
      </Field>

      <Field label="张数" hint={draft.batch ? `批量变量有 ${draft.batch.values.length} 行，每行出 ${draft.count} 张。` : undefined}>
        <Segmented label="每次出几张" value={String(draft.count)} onChange={(v) => setCount(Number(v))} options={COUNTS.map((n) => ({ id: String(n), label: String(n) }))} />
      </Field>

      <Field label="参考图"><ReferenceSlot /></Field>

      {providers.length > 1 && (
        <Field label="模型" hint="自动：先用主用模型，失败了换备用。">
          <Select
            label="生图模型" value={draft.provider ?? ''} onChange={(v) => setProvider(v || null)}
            options={[{ id: '', label: '自动（主用，失败换备用）' }, ...providers.map((p) => ({ id: p.id, label: p.label || p.model }))]}
          />
        </Field>
      )}

      <div className="t2i-params-project">
        <Field label="当前项目" hint="新出的图自动归到这个项目。"><ProjectPicker /></Field>
      </div>
    </div>
  );
}

/** 暗房版右侧的贴边条：竖排显示当前画幅、档位、张数、参考图，点任一项展开参数抽屉 */
export function ParamsStrip(): ReactNode {
  const draft = t2i.use((s) => s.draft);
  const open = t2i.use((s) => s.ui.paramsOpen);
  const url = useRefUrl();
  const preset = presetOf(draft.presetId);
  const toggle = () => setUi({ paramsOpen: !open });
  const r = preset.ratio.w / preset.ratio.h;
  return (
    <aside className={`t2i-strip ${open ? 'is-open' : ''}`} aria-label="出图参数">
      <button type="button" className="t2i-strip-item" onClick={toggle} data-tip={`画幅：${preset.name} ${ratioText(preset.ratio)}`} data-tip-side="left">
        <span className="t2i-strip-shape"><i style={{ width: r >= 1 ? 18 : Math.max(6, 18 * r), height: r >= 1 ? Math.max(6, 18 / r) : 18 }} /></span>
        <span className="num" key={preset.id}>{ratioText(preset.ratio)}</span>
      </button>
      <button type="button" className="t2i-strip-item" onClick={toggle} data-tip={`清晰度：${TIER_LABEL[draft.tier]}${draft.tier === '1k' ? '，模型原生尺寸' : '，已在本机放大'}`} data-tip-side="left">
        <b key={draft.tier}>{TIER_LABEL[draft.tier]}</b>
      </button>
      <button type="button" className="t2i-strip-item" onClick={toggle} data-tip={`每次出 ${draft.count} 张`} data-tip-side="left">
        <b className="num" key={draft.count}>×{draft.count}</b>
      </button>
      <button type="button" className={`t2i-strip-item ${draft.reference ? 'has-ref' : ''}`} onClick={toggle} data-tip={draft.reference ? '参考图模式：点开可更换或移除' : '参考图：还没放'} data-tip-side="left">
        {url ? <img src={url} alt="" draggable={false} /> : <Icon name="image" size={16} />}
        <span>参考</span>
      </button>
      <button type="button" className="t2i-strip-toggle" onClick={toggle} aria-expanded={open} aria-label={open ? '收起参数' : '展开参数'} data-tip={open ? '收起参数' : '展开全部参数'} data-tip-side="left">
        <Icon name={open ? 'right' : 'left'} size={14} />
      </button>
    </aside>
  );
}
