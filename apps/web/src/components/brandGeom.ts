// 两版标志共用的几何小工具。视窗统一 240 × 240，中心 (120, 120)。
import type { CSSProperties } from 'react';

export const V = 240;
export const C = V / 2;

/** 保留两位小数，属性里不出现长尾数 */
export const f = (n: number) => Math.round(n * 100) / 100;

export const polar = (r: number, deg: number, cx = C, cy = C): [number, number] => {
  const a = (deg * Math.PI) / 180;
  return [f(cx + r * Math.cos(a)), f(cy + r * Math.sin(a))];
};

/** 四芒星：四个尖，边向内凹。k 越大星越胖。 */
export function star(R: number, k: number, cx = C, cy = C): string {
  const p = (x: number, y: number) => `${f(cx + x)} ${f(cy + y)}`;
  return `M${p(0, -R)}Q${p(k, -k)} ${p(R, 0)}Q${p(k, k)} ${p(0, R)}Q${p(-k, k)} ${p(-R, 0)}Q${p(-k, -k)} ${p(0, -R)}Z`;
}

/** 点 (dx, dy)（相对星心）是否落在 star(R, k) 里：沿凹边的二次曲线求同一 x 处的 y */
export function inStar(dx: number, dy: number, R: number, k: number): boolean {
  const x = Math.abs(dx);
  const y = Math.abs(dy);
  if (x > R || y > R) return false;
  // 曲线 P0=(0,R) P1=(k,k) P2=(R,0)，R > 2k 时 x(t) 单调递增，二分求 t
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 30; i++) {
    const t = (lo + hi) / 2;
    const xt = 2 * t * (1 - t) * k + t * t * R;
    if (xt < x) lo = t;
    else hi = t;
  }
  const t = (lo + hi) / 2;
  const yt = (1 - t) * (1 - t) * R + 2 * t * (1 - t) * k;
  return y <= yt;
}

/** 确定性伪随机：位置每次渲染都一样，服务端渲染出的独立 SVG 与网站里的一致 */
export function seeded(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

/** 带 CSS 变量的内联样式 */
export const vars = (o: Record<string, string | number>) => o as CSSProperties;
