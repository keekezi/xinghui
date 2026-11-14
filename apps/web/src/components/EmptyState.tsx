// 空状态：整个看片台就是一个放照片的地方。
import { pickFile, loadSample } from '../state';
import { Btn } from './controls';
import { Logo } from './Logo';

const STEPS = ['拖入', '看一眼', '导出'];

export function EmptyState() {
  return (
    <div className="empty">
      <div className="empty-ring" onClick={pickFile} role="button" tabIndex={0} aria-label="选择照片（可多选）" onKeyDown={(e) => e.key === 'Enter' && pickFile()}>
        <Logo size={132} mode="hero" />
      </div>
      {/* 标题逐字升起：Motion Prompt #005 Mask reveal，0.65 s 五次缓出 */}
      <h1 className="empty-title" aria-label="把照片拖进来">
        {'把照片拖进来'.split('').map((c, i) => (
          <span key={i} className="mask"><span style={{ animationDelay: `${0.15 + i * 0.05}s` }}>{c}</span></span>
        ))}
      </h1>
      <p className="empty-sub">一张或一批都行，松手就开始。光替你修，脸还是那张脸。</p>
      <div className="empty-actions">
        <Btn variant="primary" onClick={pickFile}>选择照片</Btn>
        <Btn onClick={loadSample}>用示例看看</Btn>
      </div>
      {/* 三步依次弹出：Motion Prompt #002 Stagger，间隔 0.12 s，回弹缓出 */}
      <ol className="empty-steps">
        {STEPS.map((s, i) => (
          <li key={s} style={{ animationDelay: `${0.7 + i * 0.12}s` }}>
            <b className="num">{i + 1}</b>
            {s}
          </li>
        ))}
      </ol>
    </div>
  );
}
