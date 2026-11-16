// 「AI 微调」小标记：看片台左上角状态行旁边，只在模型的建议真的被应用到这张照片时出现。
// 悬停或点击展开一张小卡片：模型给的一句理由、模型名、改了哪几项、「撤回」（回到规则配方，以后不再对这张应用）。
// 克制：不发光、不闪，和状态行同一个字号；卡片沿用修图单的出现动效。
import { useEffect, useRef, useState } from 'react';
import { revertAi, store } from '../state';

export function AiMark() {
  const applied = store.use((s) => s.phase === 'ready' && s.engine === 'ready' && s.auto.ai === 'applied');
  const auto = store.use((s) => s.auto);
  const [open, setOpen] = useState(false);
  const leave = useRef(0);
  const root = useRef<HTMLSpanElement>(null);

  // 换照片、撤回后收起
  useEffect(() => {
    if (!applied) setOpen(false);
  }, [applied]);
  // 点卡片外面收起
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', away);
    return () => window.removeEventListener('pointerdown', away);
  }, [open]);
  useEffect(() => () => window.clearTimeout(leave.current), []);

  if (!applied) return null;
  const enter = () => {
    window.clearTimeout(leave.current);
    setOpen(true);
  };
  const exit = () => {
    window.clearTimeout(leave.current);
    leave.current = window.setTimeout(() => setOpen(false), 260);
  };
  return (
    <span className="ai" ref={root} onPointerEnter={enter} onPointerLeave={exit}>
      <button type="button" className={`ai-mark ${open ? 'is-open' : ''}`} aria-expanded={open} onClick={() => setOpen(!open)} title="这张照片按模型建议做了微调">
        AI 微调
      </button>
      {open && (
        <span className="ai-pop" role="dialog" aria-label="AI 微调说明">
          <span className="ai-reason">{auto.reason ?? '模型没有给出理由'}</span>
          <span className="ai-meta">
            {auto.changed.length > 0 && <>调了{auto.changed.join('、')}</>}
            {auto.model && <em>{auto.model}</em>}
          </span>
          <button type="button" className="ai-undo" onClick={() => { setOpen(false); revertAi(); }}>撤回</button>
        </span>
      )}
    </span>
  );
}
