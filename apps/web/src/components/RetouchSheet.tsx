// 修图单：用人话告诉操作的人，这张照片修了什么、没动什么。
// 引擎就绪时全部来自会话的 Report（实际计算出的数字，不编）；手绘示例时是示例内容。
import { LOOKS } from '@xinghui/recipe';
import type { Report } from '@xinghui/engine';
import { closePanel, store, type Adjust, type AutoInfo } from '../state';

const DEMO_DONE: readonly (readonly [string, string])[] = [
  ['匀肤', '色块匀开了，毛孔纹理原样保留'],
  ['祛瑕', '去掉 7 处痘印'],
  ['补光', '眼窝和鼻下的阴影补亮，面部中轴提了一点光'],
  ['色彩', '去掉偏黄发灰，肤色回正'],
];
const DEMO_KEPT = ['脸型和五官位置', '右脸颊的 1 颗痣', '皮肤纹理'];

const pct = (v: number) => Math.round(v * 100);

/** 由会话的实测数字生成修图单。滑杆关到 0 的项如实写「关了」；数字为 0 的如实写。 */
function fromReport(r: Report, adjust: Adjust, strength: number, lookName: string) {
  const done: [string, string][] = [];
  if (strength === 0) {
    done.push(['强度', '强度为 0，成片就是原片']);
  } else if (!r.hasFace) {
    done.push(['人脸', '没有找到人脸，只做了整体调色']);
    done.push(['色彩', `按「${lookName}」整体调色`]);
  } else {
    if (adjust.even === 0) done.push(['匀肤', '滑杆关到 0，没有匀肤']);
    else if (r.blotchReduction > 0) done.push(['匀肤', `色块匀开约 ${pct(r.blotchReduction)}%，皮肤纹理保留 ${pct(r.textureKept)}%`]);
    else done.push(['匀肤', `没有测到可以匀开的色块，皮肤纹理保留 ${pct(r.textureKept)}%`]);

    if (adjust.blemish === 0) done.push(['祛瑕', '滑杆关到 0，没有祛瑕']);
    else if (r.blemishesRemoved > 0) done.push(['祛瑕', `去掉 ${r.blemishesRemoved} 处痘印`]);
    else done.push(['祛瑕', '没有找到需要去掉的痘印']);

    if (adjust.light > 0) done.push(['补光', '脸上偏暗的地方往平均亮度拉近一点，压了一点油光']);
    done.push(['色彩', `按「${lookName}」调色，肤色有保护，不会被推偏`]);
  }
  const kept = ['脸型和五官位置'];
  if (r.molesKept > 0) kept.push(`保留 ${r.molesKept} 颗痣`);
  return { done, kept };
}

/** AI 微调这一行：如实写模型的建议有没有用上。服务端不可用时不写这一行（这台机器上没有这个功能） */
function aiLine(auto: AutoInfo, enabled: boolean): [string, string] | null {
  switch (auto.ai) {
    case 'applied': return ['AI 微调', `按照片内容微调了${auto.changed.join('、')}（模型建议）`];
    case 'pending': return ['AI 微调', '正在请模型看这张照片，结果出来前用的是规则配方'];
    case 'unchanged': return ['AI 微调', '模型看过这张照片，认为规则配方不用改'];
    case 'kept': return ['AI 微调', `模型建议调${auto.changed.join('、')}，但你已经手动调整过，没有应用`];
    case 'reverted': return ['AI 微调', '模型的建议已撤回，用的是规则配方'];
    case 'failed': return ['AI 微调', '这次没拿到模型建议，用的是规则配方'];
    default: return enabled ? null : ['AI 微调', '已关闭，用的是规则配方'];
  }
}

export function RetouchSheet() {
  const open = store.use((s) => s.panel === 'sheet');
  const look = store.use((s) => s.look);
  const strength = store.use((s) => s.strength);
  const adjust = store.use((s) => s.adjust);
  const photo = store.use((s) => s.photo);
  const engine = store.use((s) => s.engine);
  const report = store.use((s) => s.report);
  const auto = store.use((s) => s.auto);
  const aiAvailable = store.use((s) => s.aiAvailable);
  const aiEnabled = store.use((s) => s.aiEnabled);
  if (!open) return null;
  const meta = LOOKS.find((l) => l.id === look)!;

  let done: readonly (readonly [string, string])[] = DEMO_DONE;
  let kept: readonly string[] = DEMO_KEPT;
  let note = '这是示例内容，引擎接入后按每张照片实际生成。';
  if (photo && engine === 'ready' && report) {
    ({ done, kept } = fromReport(report, adjust, strength, meta.name));
    const ai = aiAvailable ? aiLine(auto, aiEnabled) : null;
    if (ai) done = [...done, ai];
    note = '以上数字是这张照片实际算出来的（匀肤的两个数按滑杆开满时测得）。';
    // 出片用时：从打开这张照片到成片画出来的实测时间（来自调试句柄，读不到就不写）
    const ms = (window as { __xh?: { metrics?: { last?: { firstFrameAt?: number } | null } } }).__xh?.metrics?.last?.firstFrameAt;
    if (typeof ms === 'number' && ms > 0) note += ` 这张出片用时 ${(ms / 1000).toFixed(1)} 秒。`;
  } else if (photo) {
    // 引擎没有运行（失败或还在处理）：不拿示例内容冒充
    done = [['说明', engine === 'working' ? '还在处理这张照片' : '本机修图没有运行，这张照片没有实际修图。可以用模型修图']];
    kept = [];
    note = '';
  }

  return (
    <section className="sheet" aria-label="修图单">
      <header className="panel-head">
        <h2>修图单</h2>
        <button type="button" className="x" onClick={closePanel} aria-label="关闭">×</button>
      </header>
      <p className="sheet-look">
        <b>{meta.name}</b>
        <span className="num">强度 {strength}</span>
        <em>{meta.hint}</em>
      </p>
      <ul className="sheet-list">
        {done.map(([k, v], i) => (
          <li key={k} style={{ animationDelay: `${0.05 + i * 0.07}s` }}>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path className="tick" d="M3 8.5l3.2 3.2L13 5" pathLength={1} style={{ animationDelay: `${0.2 + i * 0.07}s` }} /></svg>
            <span><b>{k}</b>{v}</span>
          </li>
        ))}
      </ul>
      {kept.length > 0 && (
        <>
          <h3 className="caption">没有动</h3>
          <p className="sheet-kept">{kept.join(' · ')}</p>
        </>
      )}
      {note && <p className="sheet-note">{note}</p>}
    </section>
  );
}
