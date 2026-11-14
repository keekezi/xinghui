// 星绘标志「光圈之星」：全部用 SVG + CSS 动画，分层各自呼吸。
// 结构：对焦刻度环 + 反向虚线环 + 七片光圈叶片 + 一笔光（绘）+ 四芒星（星）+ 光晕 + 星尘。
// 含义：光圈收住一束光，光落下来成为一颗星；外圈那一笔就是「绘」。
// 入场的描线时序取自 Motion Prompt #004 Line draw（三次缓入缓出），星的弹出取自 #010 Overshoot。
import { useId } from 'react';
import './logo.css';

type Mode = 'hero' | 'mark';

interface Props {
  size?: number;
  mode?: Mode;
  /** 改变 key 可以重播入场动画 */
  className?: string;
}

const V = 240;
const C = V / 2;

const polar = (r: number, deg: number): [number, number] => {
  const a = (deg * Math.PI) / 180;
  return [C + r * Math.cos(a), C + r * Math.sin(a)];
};
const f = (n: number) => n.toFixed(2);

/** 圆弧路径，从 a0 到 a1（度，顺时针为正） */
function arc(r: number, a0: number, a1: number): string {
  const [x0, y0] = polar(r, a0);
  const [x1, y1] = polar(r, a1);
  const large = Math.abs(a1 - a0) > 180 ? 1 : 0;
  return `M${f(x0)} ${f(y0)} A${r} ${r} 0 ${large} 1 ${f(x1)} ${f(y1)}`;
}

/** 四芒星：四个尖，边向内凹 */
function star(R: number, k: number): string {
  const p = (x: number, y: number) => `${f(C + x)} ${f(C + y)}`;
  return `M${p(0, -R)} Q${p(k, -k)} ${p(R, 0)} Q${p(k, k)} ${p(0, R)} Q${p(-k, k)} ${p(-R, 0)} Q${p(-k, -k)} ${p(0, -R)}Z`;
}

export function Logo({ size = 120, mode = 'hero', className = '' }: Props) {
  const id = useId().replace(/:/g, '');
  const hero = mode === 'hero';

  // 对焦刻度：72 格，每 6 格一长刻度
  const TICKS = hero ? 72 : 36;
  const ticks = Array.from({ length: TICKS }, (_, i) => {
    const deg = (360 / TICKS) * i;
    const long = i % 6 === 0;
    const [x0, y0] = polar(long ? 99 : 101.5, deg);
    const [x1, y1] = polar(105, deg);
    return <line key={i} x1={f(x0)} y1={f(y0)} x2={f(x1)} y2={f(y1)} className={long ? 'xl-tick xl-tick-long' : 'xl-tick'} />;
  });

  // 光圈叶片：七片，每片从内七边形的一条边旋出到外环
  const BLADES = 7;
  const rIn = 33;
  const rOut = 78;
  const swirl = 58;
  const blades = Array.from({ length: BLADES }, (_, i) => {
    const a = (360 / BLADES) * i - 90;
    const b = a + 360 / BLADES;
    const [p0x, p0y] = polar(rIn, a);
    const [p1x, p1y] = polar(rIn, b);
    const [q0x, q0y] = polar(rOut, a + swirl);
    const [q1x, q1y] = polar(rOut, b + swirl);
    const [cx0, cy0] = polar(rOut * 0.74, a + swirl * 0.42);
    const [cx1, cy1] = polar(rOut * 0.74, b + swirl * 0.42);
    return (
      <g key={i} className="xl-blade" style={{ ['--i' as string]: i }}>
        <path
          className="xl-blade-fill"
          d={`M${f(p0x)} ${f(p0y)} L${f(p1x)} ${f(p1y)} Q${f(cx1)} ${f(cy1)} ${f(q1x)} ${f(q1y)} A${rOut} ${rOut} 0 0 0 ${f(q0x)} ${f(q0y)} Q${f(cx0)} ${f(cy0)} ${f(p0x)} ${f(p0y)}Z`}
          fill={`url(#${id}-blade)`}
        />
        <path className="xl-blade-edge" d={`M${f(p0x)} ${f(p0y)} Q${f(cx0)} ${f(cy0)} ${f(q0x)} ${f(q0y)}`} />
      </g>
    );
  });

  // 星尘：确定性伪随机，位置固定，只让亮度闪烁
  let seed = 20261112;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const motes = Array.from({ length: hero ? 16 : 0 }, (_, i) => {
    const [x, y] = polar(46 + rnd() * 62, rnd() * 360);
    return <circle key={i} className="xl-mote" cx={f(x)} cy={f(y)} r={f(0.5 + rnd() * 1.1)} style={{ ['--d' as string]: `${f(rnd() * 5)}s`, ['--t' as string]: `${f(2.6 + rnd() * 3)}s` }} />;
  });

  return (
    <svg
      className={`xl xl-${mode} ${className}`}
      width={size}
      height={size}
      viewBox={`0 0 ${V} ${V}`}
      role="img"
      aria-label="星绘"
    >
      <defs>
        <radialGradient id={`${id}-glow`}>
          <stop offset="0" stopColor="#ffe9c4" stopOpacity="0.95" />
          <stop offset="0.35" stopColor="#f2c78c" stopOpacity="0.42" />
          <stop offset="1" stopColor="#f2c78c" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}-star`} x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0" stopColor="#fff6e4" />
          <stop offset="0.55" stopColor="#f6d19b" />
          <stop offset="1" stopColor="#d9a35e" />
        </linearGradient>
        <linearGradient id={`${id}-blade`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f2c78c" stopOpacity="0.2" />
          <stop offset="1" stopColor="#f2c78c" stopOpacity="0.02" />
        </linearGradient>
        <linearGradient id={`${id}-brush`} gradientUnits="userSpaceOnUse" x1="30" y1="200" x2="215" y2="60">
          <stop offset="0" stopColor="#f2c78c" stopOpacity="0" />
          <stop offset="0.55" stopColor="#f2c78c" stopOpacity="0.75" />
          <stop offset="1" stopColor="#fff3dc" />
        </linearGradient>
        <filter id={`${id}-soft`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="5" />
        </filter>
        <filter id={`${id}-bloom`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="2.2" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {/* 光晕 */}
      <circle className="xl-glow" cx={C} cy={C} r="64" fill={`url(#${id}-glow)`} filter={`url(#${id}-soft)`} />

      {/* 对焦刻度环 */}
      <g className="xl-ticks">{ticks}</g>
      <circle className="xl-ring xl-draw" cx={C} cy={C} r="94" pathLength={1} />
      {hero && <circle className="xl-ring-dash" cx={C} cy={C} r="86" />}

      {/* 光圈叶片 */}
      <g className="xl-iris">{blades}</g>

      {/* 一笔光：三段叠出由细到粗的笔锋，笔尖带一颗高光 */}
      <g className="xl-brush" filter={`url(#${id}-bloom)`}>
        <path className="xl-stroke xl-stroke-a xl-draw" d={arc(110, 150, 388)} stroke={`url(#${id}-brush)`} pathLength={1} />
        <path className="xl-stroke xl-stroke-b xl-draw" d={arc(110, 262, 388)} stroke={`url(#${id}-brush)`} pathLength={1} />
        <path className="xl-stroke xl-stroke-c xl-draw" d={arc(110, 336, 388)} stroke={`url(#${id}-brush)`} pathLength={1} />
        <circle className="xl-tip" cx={f(polar(110, 28)[0])} cy={f(polar(110, 28)[1])} r="3.4" />
      </g>

      {/* 星尘 */}
      <g>{motes}</g>

      {/* 四芒星 */}
      <g className="xl-star" filter={`url(#${id}-bloom)`}>
        {hero && <path className="xl-star-minor" d={star(15, 2.2)} transform={`rotate(45 ${C} ${C})`} />}
        <path className="xl-star-major" d={star(30, 4.4)} fill={`url(#${id}-star)`} />
        <circle className="xl-core" cx={C} cy={C} r="3.2" />
      </g>
    </svg>
  );
}

/** 标志 + 字标 */
export function Wordmark({ size = 30 }: { size?: number }) {
  return (
    <span className="xl-wordmark">
      <Logo size={size} mode="mark" />
      <span className="xl-word">星绘</span>
    </span>
  );
}
