// 星绘-image 标志：按当前外观切换两版。
//   暗房 → A 版「星核·二创」（LogoDarkroom.tsx）：依据星枢星核二创，滤色片光谱的六笔笔触围成光圈，中心是星。
//   影楼 → B 版「像素星框」（LogoStudio.tsx）：彩色圆角方块里半像素、半光滑的四芒星，外加取景框。
// 两版都在一个图形里同时说「生图」（笔触 / 像素从无到有）和「修图」（光圈、取景框、扫过的光、对比滑杆）。
// 切换外观时旧标志转着缩走、新标志转着弹进来，约 0.4 s（Motion Prompt #010 Overshoot，MIT © 2026 Shohei Ohtaki）。
// 独立 SVG 文件由 scripts/build-brand-svg.mjs 用这两个组件生成，改了图形记得重跑。
import { useEffect, useId, useState } from 'react';
import { shell, type Theme } from '../shell';
import { LogoDarkroom } from './LogoDarkroom';
import { LogoStudio } from './LogoStudio';
import './logo.css';

type Mode = 'hero' | 'mark';

interface Props {
  size?: number;
  mode?: Mode;
  /** 不跟随外观，固定用某一版 */
  variant?: Theme;
  /** 改变 key 可以重播入场动画 */
  className?: string;
}

const SWAP_MS = 420;

function Variant({ theme, size, mode, uid }: { theme: Theme; size: number; mode: Mode; uid: string }) {
  return theme === 'studio' ? <LogoStudio size={size} mode={mode} uid={`${uid}s`} /> : <LogoDarkroom size={size} mode={mode} uid={`${uid}d`} />;
}

export function Logo({ size = 120, mode = 'hero', variant, className = '' }: Props) {
  const current = shell.use((s) => s.theme);
  const theme = variant ?? current;
  const uid = `xl${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [shown, setShown] = useState<Theme>(theme);
  const [prev, setPrev] = useState<Theme | null>(null);
  // 外观变了：渲染时就把旧的一版留下来做退场，免得空一帧
  if (shown !== theme) {
    setPrev(shown);
    setShown(theme);
  }
  useEffect(() => {
    if (!prev) return;
    const t = window.setTimeout(() => setPrev(null), SWAP_MS);
    return () => window.clearTimeout(t);
  }, [prev, shown]);

  return (
    <span className={`xl xl-${mode} ${prev ? 'is-swapping' : ''} ${className}`} style={{ width: size, height: size }}>
      {prev && (
        <span key={`out-${prev}`} className="xl-layer xl-out" aria-hidden="true">
          <Variant theme={prev} size={size} mode={mode} uid={`${uid}o`} />
        </span>
      )}
      <span key={shown} className="xl-layer xl-in">
        <Variant theme={shown} size={size} mode={mode} uid={uid} />
      </span>
    </span>
  );
}

/** 标志 + 字标「星绘-image」 */
export function Wordmark({ size = 30 }: { size?: number }) {
  return (
    <span className="xl-wordmark">
      <Logo size={size} mode="mark" />
      <span className="xl-word">
        <span className="xl-cn">星绘</span>
        <span className="xl-dash">-</span>
        <span className="xl-en">image</span>
      </span>
    </span>
  );
}
