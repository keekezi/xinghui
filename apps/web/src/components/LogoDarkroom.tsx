// A 版「星核·二创」：给暗房外观。依据星枢星核二创，与它同一家族。
// 从星枢继承：多层花瓣环反向旋转、外层花瓣逐片明灭、球面经纬、倾斜光环带光点、径向泛光呼吸。
// 改成星绘自己的：
//   · 外层六片花瓣换成六笔彩色笔触（绘），笔触按同一方向弯，六笔合起来正好是一圈旋转的光圈叶片（修）；
//   · 颜色取暗房彩色放大机的滤色片：黄（暖金，和界面的钨丝灯强调色同源）→ 品红 → 紫 → 青，深底上每一色都亮；
//   · 中心的球核换成星绘的四芒星，外面加一副取景对焦框，一道光线定时从框里扫过（修）；
//   · 入场时星尘从外面聚进来、笔触一笔笔画出来、对焦框收拢、星最后弹出（从无到有）。
// 泛光全部用径向渐变，不用模糊滤镜；循环动画只动 transform 和 opacity（软件渲染也跑得动）。
// 曲线与时长取自 Motion Prompt（MIT © 2026 Shohei Ohtaki）：#004 Line draw、#010 Overshoot。
import { C, f, polar, seeded, star, vars } from './brandGeom';
import './logo-darkroom.css';

export interface LogoVariantProps {
  size: number;
  mode: 'hero' | 'mark';
  /** 渐变 id 前缀，同一页里多个标志互不串 */
  uid: string;
  className?: string;
}

/** 滤色片光谱：暖金、珊瑚、品红、紫、靛、青 */
export const DARKROOM_SPECTRUM = ['#f5c271', '#ff8a5c', '#ff4f9a', '#a466ff', '#5b7cff', '#4cc9f0'] as const;

// 一笔笔触（朝 +x 方向）：外沿鼓出、笔尖圆收、内沿近直，像一下按笔再提起
const PETAL = 'M120 120C130 90 180 74 212 98Q217 102 210 106C184 114 150 124 120 120Z';
const PETAL_EDGE = 'M120 120C130 90 180 74 212 98';
// 内层：保留星枢原样的透镜形花瓣，作为家族记号
const LENS = 'M120 120Q149 106 178 120Q149 134 120 120Z';

export function LogoDarkroom({ size, mode, uid, className = '' }: LogoVariantProps) {
  const hero = mode === 'hero';
  const id = (s: string) => `${uid}-${s}`;
  const url = (s: string) => `url(#${id(s)})`;
  const on = (c: string) => (hero ? c : undefined);

  const petals = DARKROOM_SPECTRUM.map((_, i) => (
    <g key={i} transform={`rotate(${i * 60} ${C} ${C})`}>
      <g className={on('xd-petal-in')} style={hero ? vars({ '--i': i }) : undefined}>
        <path className="xd-petal" d={PETAL} fill={url(`p${i}`)} />
        {hero && <path className="xd-edge" d={PETAL_EDGE} stroke={DARKROOM_SPECTRUM[i]} pathLength={1} />}
      </g>
    </g>
  ));

  const rnd = seeded(20261115);
  const motes = hero
    ? Array.from({ length: 12 }, (_, i) => {
        const r = 52 + rnd() * 60;
        const a = rnd() * 360;
        const [x, y] = polar(r, a);
        const [ox, oy] = polar(r * 0.9 + 40, a + 25, 0, 0);
        return (
          <circle
            key={i}
            className="xd-mote"
            cx={x}
            cy={y}
            r={f(0.8 + rnd() * 1.1)}
            fill={['#ffe2b0', '#ff9cc8', '#9fe6ff', '#ffffff'][i % 4]}
            style={vars({ '--dx': `${ox}px`, '--dy': `${oy}px`, '--d': `${f(0.05 + i * 0.035)}s` })}
          />
        );
      })
    : null;

  // 对焦框：大号框住星，小号退到四角当外框
  const fd = hero ? 58 : 100;
  const arm = hero ? 15 : 30;
  const corners = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([sx, sy], i) => {
    const x = C + sx * fd;
    const y = C + sy * fd;
    return <path key={i} d={`M${x} ${y - sy * arm}V${y}H${x - sx * arm}`} />;
  });

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      className={`xd xd-${mode} ${className}`}
      width={size}
      height={size}
      viewBox="0 0 240 240"
      role="img"
      aria-label="星绘-image"
    >
      <defs>
        <radialGradient id={id('bloom')}>
          <stop offset="0" stopColor="#ffd9a0" stopOpacity={hero ? 0.34 : 0.5} />
          <stop offset="0.36" stopColor="#ff5fa2" stopOpacity={hero ? 0.15 : 0.22} />
          <stop offset="0.7" stopColor="#7a5cff" stopOpacity="0.07" />
          <stop offset="1" stopColor="#7a5cff" stopOpacity="0" />
        </radialGradient>
        {DARKROOM_SPECTRUM.map((c, i) => (
          <linearGradient key={c} id={id(`p${i}`)} x1="0" y1="0.5" x2="1" y2="0.5">
            <stop offset="0" stopColor={c} stopOpacity={hero ? 0.04 : 0.35} />
            <stop offset="0.55" stopColor={c} stopOpacity={hero ? 0.32 : 0.8} />
            <stop offset="1" stopColor={c} stopOpacity={hero ? 0.85 : 1} />
          </linearGradient>
        ))}
        <radialGradient id={id('halo')}>
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.85" />
          <stop offset="0.25" stopColor="#ffd9a0" stopOpacity="0.45" />
          <stop offset="0.6" stopColor="#ff6fae" stopOpacity="0.16" />
          <stop offset="1" stopColor="#ff6fae" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={id('star')} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="0.38" stopColor="#ffe6bd" />
          <stop offset="0.78" stopColor="#ffa6c9" />
          <stop offset="1" stopColor="#b48bff" />
        </radialGradient>
        {hero && (
          <>
            <linearGradient id={id('lens')} x1="0" y1="0.5" x2="1" y2="0.5">
              <stop offset="0" stopColor="#ffffff" />
              <stop offset="0.5" stopColor="#7fd8ff" />
              <stop offset="1" stopColor="#a47bff" />
            </linearGradient>
            <linearGradient id={id('orbit')} gradientUnits="userSpaceOnUse" x1="14" y1="120" x2="226" y2="120">
              <stop offset="0" stopColor="#7a5cff" stopOpacity="0.05" />
              <stop offset="0.28" stopColor="#ffd08a" stopOpacity="0.9" />
              <stop offset="0.52" stopColor="#ffffff" />
              <stop offset="0.76" stopColor="#ff6fb0" stopOpacity="0.85" />
              <stop offset="1" stopColor="#4cc9f0" stopOpacity="0.05" />
            </linearGradient>
            <radialGradient id={id('node')}>
              <stop offset="0" stopColor="#fff3d6" stopOpacity="0.95" />
              <stop offset="1" stopColor="#ffc46b" stopOpacity="0" />
            </radialGradient>
            <linearGradient id={id('scan')} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" stopColor="#9fe6ff" stopOpacity="0" />
              <stop offset="0.5" stopColor="#ffffff" />
              <stop offset="1" stopColor="#9fe6ff" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={id('trail')} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#4cc9f0" stopOpacity="0" />
              <stop offset="1" stopColor="#4cc9f0" stopOpacity="0.22" />
            </linearGradient>
          </>
        )}
      </defs>

      {/* 1. 外泛光（径向渐变，呼吸） */}
      <g className={on('xd-bloom-in')}>
        <circle className="xd-bloom" cx={C} cy={C} r={hero ? 118 : 116} fill={url('bloom')} />
      </g>

      {/* 2. 球面经纬（星枢家族记号） */}
      {hero && (
        <g className="xd-sphere-in">
          <g className="xd-sphere">
            <circle className="xd-rim" cx={C} cy={C} r="88" pathLength={1} />
            <ellipse className="xd-lat" cx={C} cy={C} rx="88" ry="30" />
            <ellipse className="xd-lat" cx={C} cy={C} rx="88" ry="60" />
            <ellipse className="xd-lat" cx={C} cy={C} rx="30" ry="88" />
            <ellipse className="xd-lat" cx={C} cy={C} rx="60" ry="88" />
          </g>
        </g>
      )}

      {/* 3. 外层：六笔彩色笔触围成的光圈，缓转；单双两组交替明灭 */}
      <g className="xd-ring0">
        {hero ? (
          <>
            <g className="xd-odd">{petals.filter((_, i) => i % 2 === 1)}</g>
            <g className="xd-even">{petals.filter((_, i) => i % 2 === 0)}</g>
          </>
        ) : (
          petals
        )}
      </g>

      {/* 4. 内层：星枢原形的透镜花瓣，反向转 */}
      {hero && (
        <g className="xd-ring1-in">
          <g className="xd-ring1">
            {Array.from({ length: 6 }, (_, i) => (
              <path key={i} className="xd-lens" d={LENS} stroke={url('lens')} transform={`rotate(${i * 60 + 30} ${C} ${C})`} />
            ))}
          </g>
        </g>
      )}

      {/* 5. 倾斜光环：实线是一笔光的轨迹，虚线是一串像素点 */}
      {hero && (
        <g className="xd-orbit">
          <ellipse className="xd-orbit-line" cx={C} cy={C} rx="106" ry="30" stroke={url('orbit')} pathLength={1} />
          <ellipse className="xd-orbit-dots" cx={C} cy={C} rx="96" ry="22" transform={`rotate(38 ${C} ${C})`} />
          <g className="xd-node">
            <circle cx="226" cy={C} r="9" fill={url('node')} />
            <path d={star(6, 1.2, 226, C)} fill="#ffffff" />
          </g>
        </g>
      )}

      {/* 6. 星尘：入场时从外面聚进来 */}
      {hero && <g className="xd-motes">{motes}</g>}

      {/* 7. 取景对焦框 + 扫过的一道光 */}
      <g className={on('xd-finder-in')}>
        <g className={hero ? 'xd-finder' : 'xd-frame'}>{corners}</g>
      </g>
      {hero && (
        <g className="xd-scan">
          <rect x={C - 54} y={C - 14} width="108" height="14" fill={url('trail')} />
          <rect x={C - 56} y={C - 0.8} width="112" height="1.6" rx="0.8" fill={url('scan')} />
        </g>
      )}

      {/* 8. 星：光晕 + 小星（转 45°）+ 主星 + 星心 */}
      <g className="xd-star">
        <circle className={on('xd-halo-in')} cx={C} cy={C} r={hero ? 46 : 54} fill={url('halo')} />
        {hero && (
          <g className="xd-minor-in">
            <path d={star(15, 2.4)} fill="#ffd9a0" fillOpacity="0.55" transform={`rotate(45 ${C} ${C})`} />
          </g>
        )}
        <g className={on('xd-major-in')}>
          <path d={hero ? star(30, 4.6) : star(46, 8)} fill={url('star')} />
        </g>
        <circle className={on('xd-core-in')} cx={C} cy={C} r={hero ? 3.2 : 6} fill="#ffffff" />
      </g>
    </svg>
  );
}
