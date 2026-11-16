// B 版「像素星框」：给影楼外观。独立原创，按应用图标来做。
// 一块彩色圆角方块（影楼的蓝 #3b64e8 经紫、品红过渡到橙 #ff5a2c），里面一颗白色四芒星，外面一副取景框。
// 星从中线劈成两半：左半是一格格像素（生图：像素汇聚成形），右半是光滑的整面（修图：修好的样子），
// 中线就是修图软件里「修图前 / 修图后」的对比滑杆，橙色圆钮是滑杆把手，也是星心。
// 一颗暖黄小星在右上角闪（生成的提示），一道高光定时斜扫过方块（光线扫过）。
// 浅底上靠方块自己的颜色站住，不需要深色垫底；深底上同样成立，所以网站图标也用它。
// 曲线与时长取自 Motion Prompt（MIT © 2026 Shohei Ohtaki）：#010 Overshoot、#005 Mask reveal。
import { C, f, inStar, seeded, star, vars } from './brandGeom';
import './logo-studio.css';

export interface LogoStudioProps {
  size: number;
  /** icon：网站图标用的静态版 */
  mode: 'hero' | 'mark' | 'icon';
  uid: string;
  className?: string;
}

/** 方块的四个色标：影楼蓝 → 紫 → 品红 → 影楼橙 */
export const STUDIO_STOPS = ['#3b64e8', '#6a56f0', '#d04aa8', '#ff5a2c'] as const;

const SPEC = {
  //   方块内边距 圆角  框距 框臂 框线宽 星半径 星胖度 像素格 像素缝 钮半径 钮描边
  hero: { pad: 26, rx: 52, fd: 62, arm: 24, fw: 9, R: 52, k: 18, cell: 10, gap: 1.8, knob: 8, kw: 3 },
  mark: { pad: 14, rx: 56, fd: 70, arm: 32, fw: 16, R: 64, k: 21, cell: 24, gap: 4.5, knob: 12, kw: 5 },
  icon: { pad: 4, rx: 58, fd: 76, arm: 36, fw: 19, R: 70, k: 23, cell: 30, gap: 5.5, knob: 14, kw: 6 },
};

interface Cell { x: number; y: number; o: number; dust: boolean }

function pixelCells(R: number, k: number, cell: number, dust: boolean): Cell[] {
  const out: Cell[] = [];
  const rnd = seeded(5262);
  const cols = Math.ceil((R + cell) / cell);
  const rows = Math.ceil((R + cell) / cell);
  for (let j = 0; j < cols; j++) {
    for (let i = -rows; i <= rows; i++) {
      const x = C - (j + 0.5) * cell;
      const y = C + i * cell; // 行以星的横轴为中心，左尖正好落在一行的中间
      // 3×3 取样，有两点落在星里就算一格；整格在星里的最亮，压边的格子按覆盖多少变淡，像没抗锯齿的像素边
      let hit = 0;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) if (inStar(x - C + (a * cell) / 3, y - C + (b * cell) / 3, R, k)) hit++;
      const r = rnd();
      if (hit >= 2) out.push({ x, y, o: hit === 9 ? f(0.92 + r * 0.08) : f(0.66 + hit * 0.03 + r * 0.1), dust: false });
      else if (dust && hit === 0 && Math.abs(x - C) < R + 4 && Math.abs(y - C) < R + 4 && r < 0.09) out.push({ x, y, o: f(0.26 + r * 2), dust: true });
    }
  }
  return out;
}

export function LogoStudio({ size, mode, uid, className = '' }: LogoStudioProps) {
  const s = SPEC[mode];
  const hero = mode === 'hero';
  const live = mode !== 'icon';
  const id = (n: string) => `${uid}-${n}`;
  const url = (n: string) => `url(#${id(n)})`;
  const on = (c: string) => (hero ? c : undefined);
  const x0 = s.pad;
  const w = 240 - 2 * s.pad;

  const rnd = seeded(77);
  const q = s.cell - s.gap;
  const cells = pixelCells(s.R, s.k, s.cell, hero).map((c, n) => {
    const rect = (
      <rect
        key={n}
        className={on('xs-px')}
        x={f(c.x - q / 2)}
        y={f(c.y - q / 2)}
        width={f(q)}
        height={f(q)}
        rx={f(q * 0.22)}
        fill="#ffffff"
        fillOpacity={c.o}
        style={hero ? vars({ '--dx': `${f((c.x - C) * 0.9 - 24 + rnd() * 30)}px`, '--dy': `${f((c.y - C) * 0.9 + rnd() * 40 - 20)}px`, '--d': `${f(0.55 + rnd() * 0.45)}s` }) : undefined}
      />
    );
    return { rect, a: (Math.round((c.x - C) / s.cell) + Math.round((c.y - C) / s.cell)) % 2 === 0 };
  });

  // 取景框四角
  const corners = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([sx, sy], i) => {
    const x = C + sx * s.fd;
    const y = C + sy * s.fd;
    return <path key={i} d={`M${x} ${y - sy * s.arm}V${y}H${x - sx * s.arm}`} />;
  });

  const R = s.R;
  const k = s.k;
  const half = `M${C} ${C - R}Q${C + k} ${C - k} ${C + R} ${C}Q${C + k} ${C + k} ${C} ${C + R}Z`;
  const outline = `M${C} ${C - R}Q${C - k} ${C - k} ${C - R} ${C}Q${C - k} ${C + k} ${C} ${C + R}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      className={`xs xs-${mode} ${className}`}
      width={size}
      height={size}
      viewBox="0 0 240 240"
      role="img"
      aria-label="星绘-image"
    >
      <defs>
        <linearGradient id={id('tile')} x1="0" y1="0" x2="1" y2="1">
          {STUDIO_STOPS.map((c, i) => (
            <stop key={c} offset={[0, 0.4, 0.72, 1][i]} stopColor={c} />
          ))}
        </linearGradient>
        <radialGradient id={id('gloss')} cx="0.22" cy="0.12" r="0.75">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.38" />
          <stop offset="1" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
        {live && (
          <>
            <clipPath id={id('clip')}>
              <rect x={x0} y={x0} width={w} height={w} rx={s.rx} />
            </clipPath>
            <linearGradient id={id('sheen')} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" stopColor="#ffffff" stopOpacity="0" />
              <stop offset="0.5" stopColor="#ffffff" stopOpacity="0.34" />
              <stop offset="1" stopColor="#ffffff" stopOpacity="0" />
            </linearGradient>
          </>
        )}
        {hero && (
          <>
            <radialGradient id={id('glow-a')}>
              <stop offset="0" stopColor="#3b64e8" stopOpacity="0.26" />
              <stop offset="1" stopColor="#3b64e8" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={id('glow-b')}>
              <stop offset="0" stopColor="#ff5a2c" stopOpacity="0.22" />
              <stop offset="1" stopColor="#ff5a2c" stopOpacity="0" />
            </radialGradient>
          </>
        )}
      </defs>

      {/* 投影：蓝、橙两团径向渐变，浅底上托起方块 */}
      {hero && (
        <g className="xs-glow-in">
          <ellipse cx="96" cy="150" rx="112" ry="96" fill={url('glow-a')} />
          <ellipse cx="148" cy="160" rx="104" ry="90" fill={url('glow-b')} />
        </g>
      )}

      <g className={on('xs-tile-in')}>
        {/* 方块 + 左上高光 + 内描边 */}
        <rect x={x0} y={x0} width={w} height={w} rx={s.rx} fill={url('tile')} />
        <rect x={x0} y={x0} width={w} height={w} rx={s.rx} fill={url('gloss')} />
        {hero && <rect className="xs-rim" x={x0 + 1} y={x0 + 1} width={w - 2} height={w - 2} rx={s.rx - 1} />}

        {/* 斜扫的高光 */}
        {live && (
          <g clipPath={url('clip')}>
            <g transform={`rotate(24 ${C} ${C})`}>
              <rect className="xs-sheen" x="-40" y="-60" width={hero ? 46 : 60} height="360" fill={url('sheen')} />
            </g>
          </g>
        )}

        {/* 取景框 */}
        <g className={on('xs-frame-in')}>
          <g className={hero ? 'xs-frame xs-focus' : 'xs-frame'} fill="none" stroke="#ffffff" strokeWidth={s.fw} strokeLinecap="round" strokeLinejoin="round">
            {corners}
          </g>
        </g>

        {/* 左半：像素。大号多一条虚线轮廓，是还没长满的那半颗星 */}
        {hero && <path className="xs-outline" d={outline} />}
        {hero ? (
          <>
            <g className="xs-px-a">{cells.filter((c) => c.a).map((c) => c.rect)}</g>
            <g className="xs-px-b">{cells.filter((c) => !c.a).map((c) => c.rect)}</g>
          </>
        ) : (
          <g>{cells.map((c) => c.rect)}</g>
        )}

        {/* 右半：光滑的整面 */}
        <g className={on('xs-half-in')}>
          <path d={half} fill="#ffffff" />
        </g>

        {/* 对比滑杆 + 把手（星心） */}
        {hero && (
          <g className="xs-bar-in">
            <rect x={C - 1.5} y={C - R - 12} width="3" height={2 * R + 24} rx="1.5" fill="#ffffff" />
          </g>
        )}
        <g className={on('xs-knob-in')}>
          <g className={on('xs-knob')}>
            <circle cx={C} cy={C} r={s.knob} fill="#ff5a2c" stroke="#ffffff" strokeWidth={s.kw} />
          </g>
        </g>

        {/* 生成提示的小星 */}
        {hero && (
          <g className="xs-spark-in">
            <g className="xs-spark">
              <path d={star(12, 2.6, 158, 82)} fill="#ffe08a" />
              <circle cx="158" cy="82" r="2" fill="#ffffff" />
            </g>
          </g>
        )}
      </g>
    </svg>
  );
}
