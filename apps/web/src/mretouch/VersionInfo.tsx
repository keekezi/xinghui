// 「这一版的要求」弹出层（方案 5.5）：模板名、整段提示词、底图、模型与槽位、耗时、尺寸、把关各项数值、同意时间。
import type { ReactNode } from 'react';
import { createStore } from '../store';
import { toast } from '../state';
import '../txt2img/ui.css';
import { Dialog } from '../txt2img/ui';
import { Btn } from '../components/controls';
import { shiftText } from './guard';
import { mr, versionById } from './store';
import type { GuardReport, ModelVersion } from './types';

const infoStore = createStore<{ id: string | null }>({ id: null });
export const openVersionInfo = (id: string) => infoStore.set({ id });
export const closeVersionInfo = () => infoStore.set({ id: null });
export const versionInfoOpen = () => infoStore.get().id !== null;

const LEVEL_TEXT: Record<GuardReport['level'], string> = {
  consistent: '与原片一致', review: '有出入，请复核', mismatch: '出入明显', unknown: '没找到人脸，请自己核对', na: '非人像，不做脸部比对',
};

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
/** 把关数值的一行话：「脸部结构 0.84 · 位移 1.2% · 肤色色相 +3°」 */
export function metricsLine(g: GuardReport): string {
  const m = g.metrics;
  const out: string[] = [];
  if (m.faceIou != null) out.push(`脸部位置 ${m.faceIou.toFixed(2)}`);
  if (m.structure != null) out.push(`脸部结构 ${m.structure.toFixed(2)}`);
  if (m.shiftPct != null) out.push(`五官位移 ${shiftText(m.shiftPct)}（占脸宽）`);
  if (m.scale != null) out.push(`缩放 ${m.scale.toFixed(3)}`);
  if (m.hueDeg != null) out.push(`肤色色相 ${m.hueDeg >= 0 ? '+' : ''}${m.hueDeg.toFixed(0)}°`);
  if (m.ev != null) out.push(`亮度 ${m.ev >= 0 ? '+' : ''}${m.ev.toFixed(2)} EV`);
  if (m.satRatio != null) out.push(`饱和度 ×${m.satRatio.toFixed(2)}`);
  if (m.frame != null) out.push(`整体构图 ${m.frame.toFixed(2)}`);
  if (m.weakTiles != null) out.push(`弱块 ${m.weakTiles}`);
  return out.join(' · ') || '没有数值';
}

function when(ts: number) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function Rows({ v }: { v: ModelVersion }) {
  const rows: [string, ReactNode][] = [
    ['模板', v.title],
    ['版本', `第 ${v.seq} 版${v.region ? ' · 局部重做' : ''}${v.parentId ? ' · 在上一版上继续' : ''}`],
    ['底图', `${v.base === 'local' ? '本机成片' : '原片'}${v.baseFellBack ? '（要的是本机成片，渲染失败，这次发的是原片）' : ''}`],
    ['模型', `${v.model}（${v.provider === 'backup' || v.fallback ? '备用' : '主用'}槽位 ${v.provider}）${v.fallback ? ' · 主用失败后由备用出图' : ''}`],
    ['上游耗时', `${(v.ms / 1000).toFixed(1)} 秒`],
    ['原生尺寸', `${v.native.width} × ${v.native.height}`],
    ['成片尺寸', `${v.width} × ${v.height}（与原片 ${v.sourceRatio.w} × ${v.sourceRatio.h} 同比例）`],
    ['把关 · 模型原样', `${LEVEL_TEXT[v.guard.raw.level]} · ${metricsLine(v.guard.raw)}`],
  ];
  if (v.guard.kept) rows.push(['把关 · 保脸成片', `${LEVEL_TEXT[v.guard.kept.level]} · ${metricsLine(v.guard.kept)}`]);
  rows.push(['保脸合成', v.keptKey ? (v.show === 'kept' ? '开（当前展示保脸成片）' : '开（当前展示模型原样）') : v.reshape ? '关：这一版按要求改动了脸型或身材' : '关']);
  if (v.reshape && v.reshapeTerms.length) rows.push(['识别到的改动', v.reshapeTerms.join('、')]);
  if (v.region) rows.push(['选区', `x ${pct(v.region.x)} · y ${pct(v.region.y)} · 宽 ${pct(v.region.w)} · 高 ${pct(v.region.h)}`]);
  rows.push(['同意发送', when(v.consentAt)]);
  rows.push(['我的资产', v.assetId ? '已存入' : '没有存进「我的资产」']);
  return (
    <dl className="mr-info-rows">
      {rows.map(([k, val]) => (
        <div key={k} className="mr-info-row">
          <dt>{k}</dt>
          <dd>{val}</dd>
        </div>
      ))}
    </dl>
  );
}

export function VersionInfo(): ReactNode {
  const id = infoStore.use((s) => s.id);
  mr.use((s) => s.photos);
  const v = id ? versionById(id) : null;
  if (!id || !v) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(v.prompt);
      toast('提示词已复制');
    } catch {
      toast('没能写进剪贴板');
    }
  };
  return (
    <div className="mr-host">
      <Dialog title={`这一版的要求 · v${v.seq}`} size="md" className="mr-info" onClose={closeVersionInfo} footer={<Btn onClick={closeVersionInfo}>关闭</Btn>}>
        <Rows v={v} />
        <div className="mr-info-prompt-head">
          <span className="caption">整段提示词 · {v.prompt.length} 字</span>
          <button type="button" className="mr-link" onClick={() => void copy()}>复制</button>
        </div>
        <pre className="mr-info-prompt">{v.prompt}</pre>
      </Dialog>
    </div>
  );
}
