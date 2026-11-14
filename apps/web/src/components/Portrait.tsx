// 占位人像：设计稿阶段用的手绘示意图，不是真实照片，也不是引擎的输出。
// amount=0 画「原片」（色块、痘印、眼下阴影、油光、偏色），amount=1 画「成片」（这些都收掉，补上光）。
// 看片台把两张叠起来按强度做透明度过渡。引擎在 M1 接入后，这个组件整个换成 WebGL 画布。
import { useId } from 'react';

interface Props {
  /** 0 = 原片，1 = 成片 */
  amount: number;
  className?: string;
}

const FACE = 'M400 236C486 236 544 300 544 402c0 70-22 132-64 176-26 28-54 44-80 44s-54-16-80-44c-42-44-64-106-64-176 0-102 58-166 144-166z';
const BODY = 'M350 590v104c-52 30-150 48-214 102l-22 204h572l-22-204c-64-54-162-72-214-102V590z';
const DRESS = 'M108 1000l24-196c66-40 136-58 196-74l72 128 72-128c60 16 130 34 196 74l24 196z';
const BLEMISHES: [number, number, number][] = [[318, 506, 4.2], [488, 478, 3.4], [452, 330, 3.8], [352, 596, 3.2], [300, 356, 3], [470, 580, 3.6], [424, 292, 2.8]];

export function Portrait({ amount, className }: Props) {
  const id = useId().replace(/:/g, '');
  const u = (n: string) => `url(#${id}-${n})`;
  const a = Math.max(0, Math.min(1, amount));
  return (
    <svg className={className} viewBox="0 0 800 1000" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-bg`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#9a968e" />
          <stop offset="1" stopColor="#55524e" />
        </linearGradient>
        <radialGradient id={`${id}-bgspot`} cx="0.26" cy="0.28" r="0.8">
          <stop offset="0" stopColor="#d6cfc2" stopOpacity="0.9" />
          <stop offset="1" stopColor="#d6cfc2" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}-skin`} x1="0.15" y1="0.05" x2="0.9" y2="0.95">
          <stop offset="0" stopColor="#efd0b8" />
          <stop offset="0.5" stopColor="#dcb096" />
          <stop offset="1" stopColor="#b78368" />
        </linearGradient>
        <linearGradient id={`${id}-body`} x1="0.2" y1="0" x2="0.85" y2="1">
          <stop offset="0" stopColor="#cfa086" />
          <stop offset="1" stopColor="#a87861" />
        </linearGradient>
        <linearGradient id={`${id}-hair`} x1="0.1" y1="0" x2="0.9" y2="1">
          <stop offset="0" stopColor="#4d3c33" />
          <stop offset="0.45" stopColor="#2a201c" />
          <stop offset="1" stopColor="#171211" />
        </linearGradient>
        <linearGradient id={`${id}-dress`} x1="0.1" y1="0" x2="0.95" y2="1">
          <stop offset="0" stopColor="#f6f2eb" />
          <stop offset="0.55" stopColor="#ddd7cd" />
          <stop offset="1" stopColor="#b1aba2" />
        </linearGradient>
        <radialGradient id={`${id}-shade`} cx="0.88" cy="0.62" r="0.62">
          <stop offset="0" stopColor="#4a3024" stopOpacity="0.55" />
          <stop offset="1" stopColor="#4a3024" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}-fill`} cx="0.74" cy="0.56" r="0.6">
          <stop offset="0" stopColor="#f3d2ba" stopOpacity="0.75" />
          <stop offset="1" stopColor="#f3d2ba" stopOpacity="0" />
        </radialGradient>
        <filter id={`${id}-b2`} x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="1.6" /></filter>
        <filter id={`${id}-b6`} x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="6" /></filter>
        <filter id={`${id}-b14`} x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="14" /></filter>
        <filter id={`${id}-b30`} x="-70%" y="-70%" width="240%" height="240%"><feGaussianBlur stdDeviation="30" /></filter>
        {/* 色块：低频噪声 */}
        <filter id={`${id}-blotch`} x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" baseFrequency="0.03" numOctaves="2" seed="11" />
          <feColorMatrix values="0 0 0 0 0.6  0 0 0 0 0.26  0 0 0 0 0.2  1.7 0 0 0 -0.66" />
        </filter>
        {/* 毛孔纹理：高频噪声，原片和成片都保留 */}
        <filter id={`${id}-pore`} x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" baseFrequency="1.3" numOctaves="2" seed="3" />
          <feColorMatrix values="0 0 0 0 0.25  0 0 0 0 0.14  0 0 0 0 0.1  0 0 0 0.8 -0.4" />
        </filter>
        <clipPath id={`${id}-face`}><path d={FACE} /></clipPath>
        <clipPath id={`${id}-skinclip`}><path d={FACE} /><path d={BODY} /></clipPath>
      </defs>

      {/* 背景纸 */}
      <rect width="800" height="1000" fill={u('bg')} />
      <rect width="800" height="1000" fill={u('bgspot')} />

      {/* 后发 */}
      <path d="M400 160C262 160 196 262 202 420c5 132-12 262-34 388 70 26 150 4 182-62h100c32 66 112 88 182 62-22-126-39-256-34-388 6-158-60-260-198-260z" fill={u('hair')} />

      {/* 颈与肩 */}
      <path d={BODY} fill={u('body')} />
      <ellipse cx="406" cy="632" rx="78" ry="30" fill="#5a392c" opacity="0.5" filter={u('b14')} />
      <path d="M300 742q46 14 82 6M500 742q-46 14-82 6" stroke="#8e5f4b" strokeWidth="4" strokeLinecap="round" fill="none" opacity="0.35" filter={u('b2')} />

      {/* 脸 */}
      <path d={FACE} fill={u('skin')} />
      <g clipPath={u('face')}>
        <rect x="250" y="230" width="300" height="400" fill={u('shade')} />
        {/* 腮红 */}
        <ellipse cx="318" cy="492" rx="38" ry="24" fill="#e39a8a" opacity="0.3" filter={u('b14')} />
        <ellipse cx="484" cy="492" rx="36" ry="24" fill="#d98a7a" opacity="0.3" filter={u('b14')} />
        {/* 鼻 */}
        <path d="M398 428c-4 36-12 62-22 80 8 12 30 14 46 4" stroke="#a8745c" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" fill="none" opacity="0.55" filter={u('b2')} />
        {/* 下巴下缘 */}
        <ellipse cx="400" cy="614" rx="56" ry="10" fill="#8a5a46" opacity="0.28" filter={u('b6')} />
      </g>
      {/* 眉 */}
      <path d="M296 392q36-22 74-8-38-4-70 16zM504 392q-36-22-74-8 38-4 70 16z" fill="#3a2a22" opacity="0.82" />
      {/* 垂着的眼：上睑线 + 睫毛 */}
      <g fill="none" stroke="#2b1d18" strokeLinecap="round">
        <path d="M302 430q34 20 68 2M498 430q-34 20-68 2" strokeWidth="4.2" />
        <path d="M306 418q32-12 60-2M494 418q-32-12-60-2" strokeWidth="1.6" opacity="0.3" />
        <path d="M306 434l-7 7M318 440l-4 9M332 444l-2 9M468 444l2 9M482 440l4 9M494 434l7 7" strokeWidth="2" opacity="0.7" />
      </g>
      {/* 唇 */}
      <path d="M362 558q20-12 38-5 18-7 38 5-38 9-76 0z" fill="#b2504d" />
      <path d="M364 560q36 30 72 0-36 8-72 0z" fill="#cc6f68" />
      <path d="M384 574q16 6 32 0" stroke="#f3b8ad" strokeWidth="3" strokeLinecap="round" fill="none" opacity="0.5" filter={u('b2')} />

      {/* 毛孔纹理：始终保留 */}
      <rect width="800" height="1000" filter={u('pore')} clipPath={u('skinclip')} opacity="0.4" style={{ mixBlendMode: 'multiply' }} />

      {/* —— 只属于原片的东西 —— */}
      {a < 1 && (
        <g opacity={1 - a} clipPath={u('skinclip')}>
          <rect width="800" height="1000" filter={u('blotch')} opacity="0.55" style={{ mixBlendMode: 'multiply' }} />
          {/* 眼下与鼻下的阴影 */}
          <ellipse cx="336" cy="452" rx="38" ry="13" fill="#5b3a4a" opacity="0.5" filter={u('b6')} />
          <ellipse cx="464" cy="452" rx="38" ry="13" fill="#523345" opacity="0.55" filter={u('b6')} />
          <ellipse cx="404" cy="530" rx="26" ry="9" fill="#5a382c" opacity="0.5" filter={u('b6')} />
          {/* 额头和鼻梁的油光 */}
          <ellipse cx="376" cy="308" rx="50" ry="20" fill="#fffdf6" opacity="0.55" filter={u('b14')} />
          <ellipse cx="400" cy="470" rx="7" ry="26" fill="#fffdf6" opacity="0.5" filter={u('b6')} />
          {/* 痘印 */}
          {BLEMISHES.map(([x, y, r], i) => (
            <circle key={i} cx={x} cy={y} r={r} fill="#ad4a40" opacity="0.8" filter={u('b2')} />
          ))}
        </g>
      )}

      {/* —— 只属于成片的东西 —— */}
      {a > 0 && (
        <g opacity={a} clipPath={u('face')}>
          <rect x="250" y="230" width="300" height="400" fill={u('fill')} />
          <ellipse cx="398" cy="318" rx="44" ry="40" fill="#fff3e0" opacity="0.4" filter={u('b30')} />
          <ellipse cx="400" cy="466" rx="9" ry="44" fill="#fff3e0" opacity="0.38" filter={u('b14')} />
          <ellipse cx="320" cy="470" rx="34" ry="16" fill="#ffe6d4" opacity="0.45" filter={u('b14')} />
          <ellipse cx="482" cy="470" rx="34" ry="16" fill="#fbd9c6" opacity="0.36" filter={u('b14')} />
          <ellipse cx="400" cy="592" rx="20" ry="10" fill="#fff3e0" opacity="0.3" filter={u('b14')} />
        </g>
      )}

      {/* 痣：身份特征，原片成片都在 */}
      <circle cx="474" cy="536" r="3" fill="#3a2019" opacity="0.88" />

      {/* 礼服 */}
      <path d={DRESS} fill={u('dress')} />
      <path d="M328 730l72 128 72-128" fill="none" stroke="#fffaf1" strokeOpacity="0.85" strokeWidth="3" strokeLinejoin="round" />
      <path d="M210 1000c8-62 34-118 76-162M590 1000c-8-62-34-118-76-162M400 858v142" stroke="#8f897f" strokeOpacity="0.4" strokeWidth="5" fill="none" filter={u('b6')} />

      {/* 前发：偏分的刘海，盖住发际线 */}
      <path d="M400 206c-98 0-156 70-150 196 10-62 44-112 104-140 26-12 50-30 62-52 26 50 92 96 134 192 6-126-52-196-150-196z" fill={u('hair')} />
      <path d="M262 318c22-58 70-94 138-100M452 232c40 20 72 60 84 112" stroke="#b08a66" strokeWidth="9" strokeLinecap="round" fill="none" opacity={0.2 + 0.26 * a} filter={u('b14')} />
      <path d="M214 520c-4 90-16 170-30 250M586 520c4 90 16 170 30 250" stroke="#6b5444" strokeWidth="14" strokeLinecap="round" fill="none" opacity={0.25 + 0.2 * a} filter={u('b14')} />

      {/* 原片的偏黄发灰：罩在整张照片上 */}
      {a < 1 && <rect width="800" height="1000" fill="#75733a" opacity={0.2 * (1 - a)} style={{ mixBlendMode: 'multiply' }} />}
    </svg>
  );
}
