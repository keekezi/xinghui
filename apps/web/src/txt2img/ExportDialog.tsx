// 导出面板：格式、质量、尺寸（按档位或按平台像素，如实标是否放大）、命名规则带实时预览、提示词信息、AI 生成角标、清单。
// 一张直接下载，多张打成 ZIP。上次的设置由底座记在 prefs.exportOptions 里。
import { useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Tier } from '../api';
import { TIER_LABEL, TIERS } from '../api';
import { Btn, Segmented, Slider } from '../components/controls';
import type { AssetMeta, ExportOptions, Id } from './types';
import { closeDialog, t2i, toast } from './state';
import { PATTERN_TOKENS, downloadAssets, fileName } from './exporter';
import { sizeForExport } from './imaging';
import { platformSizesFor, ratioText } from './presets';
import { Dialog, Field, Icon, Progress, Switch, bytesText } from './ui';
import './assets.css';

const FORMATS = [{ id: 'png', label: 'PNG 无损' }, { id: 'jpeg', label: 'JPEG 小文件' }] as const;
/** 预计总量超过这个数提示分批 */
const HEAVY_BYTES = 500 * 1024 * 1024;

type Size = ExportOptions['size'];
const sizeKey = (s: Size): string => (s.kind === 'asset' ? 'asset' : s.kind === 'tier' ? `tier:${s.tier}` : `px:${s.width}x${s.height}`);

/** 粗估一张导出文件的字节数：只用来提示量级 */
function roughBytes(w: number, h: number, format: 'png' | 'jpeg', quality: number): number {
  return format === 'png' ? w * h * 1.5 : w * h * (0.12 + 0.5 * Math.max(0, quality - 0.6));
}

function scaleNote(a: AssetMeta, size: Size): { text: string; up: boolean } {
  const s = sizeForExport(a, size);
  if (s.upscaled) return { text: `${s.width}×${s.height} · 本机放大`, up: true };
  if (s.width < a.width) return { text: `${s.width}×${s.height} · 缩小`, up: false };
  return { text: `${s.width}×${s.height} · 原生像素`, up: false };
}

export function ExportDialog({ ids, onClose }: { ids: Id[]; onClose?: () => void }): ReactNode {
  const all = t2i.use((s) => s.assets);
  const saved = t2i.use((s) => s.prefs.exportOptions);
  const [opts, setOpts] = useState<ExportOptions>(saved);
  const [run, setRun] = useState<{ done: number; total: number } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const close = onClose ?? closeDialog;

  const assets = useMemo(() => {
    const set = new Set(ids);
    return all.filter((a) => set.has(a.id));
  }, [all, ids]);
  const usable = useMemo(() => assets.filter((a) => a.hasImage), [assets]);
  const slimCount = assets.length - usable.length;
  const first = usable[0];
  const multi = usable.length > 1;

  // 平台像素：只在这批图画幅一致时列出
  const platforms = useMemo(() => {
    if (!first) return [];
    const r = first.params.ratio.w / first.params.ratio.h;
    if (usable.some((a) => Math.abs(a.params.ratio.w / a.params.ratio.h / r - 1) > 0.01)) return [];
    const seen = new Set<string>();
    return platformSizesFor(first.params.ratio).filter((p) => {
      if (!p.px) return false;
      const k = `${p.px.width}x${p.px.height}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }, [usable, first]);

  const choices = useMemo(() => {
    const list: { key: string; size: Size; label: string }[] = [{ key: 'asset', size: { kind: 'asset' }, label: multi ? '各张按生成时选的档位' : `按生成时选的档位（${first ? TIER_LABEL[first.params.tier] : '1K'}）` }];
    for (const t of TIERS) list.push({ key: `tier:${t}`, size: { kind: 'tier', tier: t as Tier }, label: `${TIER_LABEL[t]} 档` });
    for (const p of platforms) list.push({ key: `px:${p.px!.width}x${p.px!.height}`, size: { kind: 'px', width: p.px!.width, height: p.px!.height }, label: `${p.name} ${p.px!.width}×${p.px!.height}` });
    return list;
  }, [platforms, multi, first]);
  // 上次记的平台尺寸和这批图画幅对不上时，退回按档位
  const size: Size = choices.some((c) => c.key === sizeKey(opts.size)) ? opts.size : { kind: 'asset' };
  const eff: ExportOptions = { ...opts, size };
  const set = (patch: Partial<ExportOptions>) => setOpts((o) => ({ ...o, ...patch }));

  const ext = eff.format === 'png' ? 'png' : 'jpg';
  const preview = useMemo(() => {
    if (!first) return '';
    try {
      const s = sizeForExport(first, size);
      return `${fileName(first, eff.pattern, s)}.${ext}`;
    } catch { return ''; }
  }, [first, eff.pattern, ext, sizeKey(size)]);

  const estimate = useMemo(() => usable.reduce((sum, a) => {
    const s = sizeForExport(a, size);
    return sum + roughBytes(s.width, s.height, eff.format, eff.quality);
  }, 0), [usable, sizeKey(size), eff.format, eff.quality]);
  const upCount = useMemo(() => usable.filter((a) => sizeForExport(a, size).upscaled).length, [usable, sizeKey(size)]);

  const start = async () => {
    if (!usable.length || run) return;
    const ctl = new AbortController();
    abort.current = ctl;
    setRun({ done: 0, total: usable.length });
    try {
      const r = await downloadAssets(ids, eff, (done, total) => setRun({ done, total }), ctl.signal);
      if (ctl.signal.aborted) { toast('已停止导出'); setRun(null); return; }
      const parts = [multi ? `已打包下载 ${r.ok} 张` : `已下载 ${r.ok} 张`];
      if (r.skipped) parts.push(`${r.skipped} 张只剩参数已跳过`);
      if (r.failed) parts.push(`${r.failed} 张失败`);
      toast(parts.join('，'));
      close();
    } catch (e) {
      setRun(null);
      if (!ctl.signal.aborted) toast(e instanceof Error && e.message ? e.message : '导出失败');
      else toast('已停止导出');
    }
  };
  const stop = () => abort.current?.abort();

  const addToken = (token: string) => set({ pattern: `${opts.pattern}${opts.pattern && !opts.pattern.endsWith('_') ? '_' : ''}${token}` });

  return (
    <Dialog
      title={multi ? `导出 ${usable.length} 张` : '导出'} size="md" className="t2i-export" onClose={() => { stop(); close(); }}
      footer={
        run ? (
          <>
            <div className="t2i-export-run"><Progress value={run.total ? run.done / run.total : null} label={`${run.done} / ${run.total}`} /></div>
            <Btn onClick={stop}>停止</Btn>
          </>
        ) : (
          <>
            <span className="t2i-export-sum num">{usable.length ? `预计约 ${bytesText(estimate)}` : ''}</span>
            <Btn onClick={close}>取消</Btn>
            <Btn variant="primary" className="t2i-export-go" disabled={!usable.length} onClick={() => void start()}>
              <Icon name="download" size={14} />{multi ? `打包下载 ${usable.length} 张（ZIP）` : '下载'}
            </Btn>
          </>
        )
      }
    >
      <div className={`t2i-export-body ${run ? 'is-running' : ''}`}>
        {slimCount > 0 && <p className="t2i-export-warn"><Icon name="warn" size={14} />有 {slimCount} 张只剩参数（已瘦身），导出时会跳过。可以到大图里按原参数重新生成。</p>}
        {!usable.length && <p className="t2i-export-warn"><Icon name="warn" size={14} />没有可导出的图。</p>}

        <Field label="格式">
          <Segmented label="格式" value={eff.format} options={FORMATS} onChange={(v) => set({ format: v })} />
          {eff.format === 'jpeg' && (
            <div className="t2i-export-q">
              <span>质量</span>
              <Slider label="JPEG 质量" min={60} max={100} value={Math.round(eff.quality * 100)} onChange={(v) => set({ quality: v / 100 })} onReset={() => set({ quality: 0.92 })} />
              <b className="num">{Math.round(eff.quality * 100)}</b>
            </div>
          )}
        </Field>

        <Field label="尺寸" hint={upCount > 0 ? `${multi ? `其中 ${upCount} 张` : '这张'}会在本机放大。放大只是重采样，不含新的细节。` : '按模型给的原生像素导出，不放大。'}>
          <div className="t2i-export-sizes" role="radiogroup" aria-label="尺寸">
            {choices.map((c) => {
              const on = c.key === sizeKey(size);
              const note = first ? scaleNote(first, c.size) : null;
              return (
                <button key={c.key} type="button" role="radio" aria-checked={on} className={`t2i-export-size ${on ? 'is-on' : ''}`} onClick={() => set({ size: c.size })}>
                  <span className="t2i-export-size-name">{c.label}</span>
                  {note && <span className={`t2i-export-size-px num ${note.up ? 'is-up' : ''}`}>{multi && c.size.kind !== 'px' ? `首张 ${note.text}` : note.text}</span>}
                </button>
              );
            })}
          </div>
          {first && platforms.length === 0 && <p className="t2i-export-tip">{multi ? '这批图画幅不一致，没有可套的平台尺寸。' : `${ratioText(first.params.ratio)} 画幅没有对应的平台尺寸。`}</p>}
        </Field>

        <Field label="文件命名" hint={preview ? <>预览：<code className="t2i-export-name">{preview}</code></> : '填好规则后这里显示文件名。'}>
          <input className="t2i-input" value={opts.pattern} maxLength={120} spellCheck={false} aria-label="命名规则" onChange={(e) => set({ pattern: e.target.value })} />
          <div className="t2i-export-tokens">
            {PATTERN_TOKENS.map((t) => (
              <button key={t.token} type="button" className="t2i-export-token" title={t.desc} onClick={() => addToken(t.token)}>{t.token}</button>
            ))}
          </div>
        </Field>

        <div className="t2i-export-switches">
          <Switch checked={eff.embedMeta} onChange={(v) => set({ embedMeta: v })} label="带提示词信息（写进文件元数据：提示词、反向词、画幅、模型、时间）" />
          <Switch checked={eff.aiBadge} onChange={(v) => set({ aiBadge: v })} label="加「AI 生成」角标（右下角，文字高度为短边的 5%）" />
          {multi && <Switch checked={eff.manifest} onChange={(v) => set({ manifest: v })} label="ZIP 里附「清单.csv」（文件名、提示词、尺寸、模型、时间，Excel 可直接打开）" />}
        </div>

        {estimate > HEAVY_BYTES && <p className="t2i-export-warn"><Icon name="warn" size={14} />这一批预计超过 500 MB，建议分几批导出，免得浏览器内存吃紧。</p>}
        <p className="t2i-export-law"><Icon name="info" size={12} />AI 生成标识已写入每个文件的元数据（隐式标识），关掉「带提示词信息」也保留。对外发布请按规定加显式标识，可以打开上面的角标。</p>
      </div>
    </Dialog>
  );
}
