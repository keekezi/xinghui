// 开场：标志画出来，字升起来，然后让开。点一下或按任意键可以跳过。
import { useEffect, useState } from 'react';
import { finishIntro, store } from '../state';
import { Logo } from './Logo';

const HOLD = 2200; // 标志入场约 1.8 s，稍停就让开
const LEAVE = 450; // 退场：Motion Prompt #092 Page transition

export function Intro() {
  const intro = store.use((s) => s.intro);
  const run = store.use((s) => s.introRun);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    if (!intro) return;
    setLeaving(false);
    const leave = () => setLeaving(true);
    const t = window.setTimeout(leave, HOLD);
    window.addEventListener('keydown', leave, { once: true });
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('keydown', leave);
    };
  }, [intro, run]);

  useEffect(() => {
    if (!leaving) return;
    const t = window.setTimeout(finishIntro, LEAVE);
    return () => window.clearTimeout(t);
  }, [leaving]);

  if (!intro) return null;
  return (
    <div className={`intro ${leaving ? 'is-leaving' : ''}`} onPointerDown={() => setLeaving(true)}>
      <Logo key={run} size={220} mode="hero" />
      <div className="intro-word" aria-label="星绘-image">
        {['星', '绘'].map((c, i) => (
          <span key={c} className="mask"><span style={{ animationDelay: `${1.1 + i * 0.12}s` }}>{c}</span></span>
        ))}
      </div>
      <p className="intro-tag"><span className="mask"><span style={{ animationDelay: '1.5s' }}>极致美学</span></span></p>
    </div>
  );
}
