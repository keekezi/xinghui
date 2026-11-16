// 脸部配准（方案 4.3 第 1 步）：在脸框外扩 15% 的区域里，求 a → b 的相似变换（平移 + 等比缩放）。
// 变换的写法：以脸框中心 c 为原点，b 上的点 = c + scale × (a 上的点 − c) + (dx, dy)。
// 做法：去掉局部均值（高通）后比归一化互相关。先在区域长边 128 的灰度图上穷举（缩放 0.94–1.06 步长 0.01，平移 ±8 格），
// 再在长边 512 上细化（缩放 ±0.005，平移 ±2 格），最后用抛物线插值得到亚像素平移。纯 CPU，不碰 DOM。
import { expandBox, gaussBlur, ncc, resizeGray, sample, toGray, type Px } from './pixels';

export interface FaceBox { x: number; y: number; w: number; h: number }
export interface Alignment { dx: number; dy: number; scale: number; score: number; ok: boolean }

/** 配准与「能不能合成」的门槛（4.3 第 2 步） */
export const ALIGN_RULES = {
  /** 配准区域：脸框外扩 */
  expand: 1.15,
  coarseEdge: 128,
  fineEdge: 512,
  scaleMin: 0.94,
  scaleMax: 1.06,
  scaleStep: 0.01,
  /** 粗配准的平移范围（格） */
  coarseShift: 8,
  fineShift: 2,
  fineScale: 0.005,
  /** 高通的 σ（相对区域长边）：160 格上 σ = 8 */
  hpSigma: 0.05,
  /** 能合成：相关 ≥ 0.62、缩放偏差 ≤ 6%、位移 ≤ 脸宽的 6% */
  minScore: 0.62,
  maxScaleDev: 0.06,
  maxShift: 0.06,
} as const;

/** 变换后的脸框（a 上的框映射到 b 上） */
export function mapBox(box: FaceBox, al: Pick<Alignment, 'dx' | 'dy' | 'scale'>): FaceBox {
  const cx = box.x + box.w / 2 + al.dx, cy = box.y + box.h / 2 + al.dy;
  const w = box.w * al.scale, h = box.h * al.scale;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** b 上的点 (x, y) 在 a 上的位置（配准的逆变换） */
export function inverse(box: FaceBox, al: Pick<Alignment, 'dx' | 'dy' | 'scale'>): (x: number, y: number) => [number, number] {
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2, k = 1 / al.scale;
  return (x, y) => [cx + (x - cx - al.dx) * k, cy + (y - cy - al.dy) * k];
}

interface Level {
  /** 这一层一格等于原图多少像素的倒数（格 / 像素） */
  k: number;
  gw: number; gh: number;
  /** b 在区域上的高通灰度 */
  b: Float32Array;
  bb: number;
}

/** 在一层上：a 按缩放 s、基准平移 d0（原图像素）重采样到带 pad 格边的网格并高通 */
function warpA(ga: Float32Array, W: number, H: number, R: FaceBox, c: [number, number], lv: Level, s: number, d0: [number, number], pad: number, sigma: number): { data: Float32Array; pw: number; ph: number } {
  const pw = lv.gw + 2 * pad, ph = lv.gh + 2 * pad;
  const out = new Float32Array(pw * ph);
  const inv = 1 / s;
  // a 先按这一层的比例缩小（面积平均，免得混叠），再在缩小图上双线性取样
  for (let v = 0; v < ph; v++) {
    const py = R.y + (v - pad + 0.5) / lv.k - 0.5;
    for (let u = 0; u < pw; u++) {
      const px = R.x + (u - pad + 0.5) / lv.k - 0.5;
      const xa = c[0] + (px - c[0] - d0[0]) * inv, ya = c[1] + (py - c[1] - d0[1]) * inv;
      out[v * pw + u] = sample(ga, W, H, xa, ya);
    }
  }
  const lo = gaussBlur(out, pw, ph, sigma);
  for (let i = 0; i < out.length; i++) out[i] = out[i]! - lo[i]!;
  return { data: out, pw, ph };
}

/** 平移 (i, j) 格时 a 窗口与 b 的相关（b 已经去过均值；a 窗口的均值单独扣） */
function corrAt(a: { data: Float32Array; pw: number }, pad: number, lv: Level, i: number, j: number): number {
  const { gw, gh, b } = lv;
  let ab = 0, aa = 0, sa = 0;
  for (let v = 0; v < gh; v++) {
    const ro = (v - j + pad) * a.pw + pad - i, rb = v * gw;
    for (let u = 0; u < gw; u++) {
      const x = a.data[ro + u]!;
      ab += x * b[rb + u]!; aa += x * x; sa += x;
    }
  }
  const n = gw * gh;
  const va = aa - (sa * sa) / n;
  if (va <= 1e-9 || lv.bb <= 1e-9) return 0;
  return ab / Math.sqrt(va * lv.bb);
}

function makeLevel(gb: Float32Array, W: number, H: number, R: FaceBox, edge: number, sigmaRel: number): Level {
  const k = Math.min(1, edge / Math.max(R.w, R.h));
  const gw = Math.max(8, Math.round(R.w * k)), gh = Math.max(8, Math.round(R.h * k));
  const kk = gw / R.w;
  const raw = resizeGray(gb, W, H, gw, gh, R);
  const lo = gaussBlur(raw, gw, gh, sigmaRel * Math.max(gw, gh));
  const b = new Float32Array(gw * gh);
  let sb = 0;
  for (let i = 0; i < b.length; i++) { b[i] = raw[i]! - lo[i]!; sb += b[i]!; }
  const mb = sb / b.length;
  let bb = 0;
  for (let i = 0; i < b.length; i++) { b[i] = b[i]! - mb; bb += b[i]! * b[i]!; }
  return { k: kk, gw, gh, b, bb };
}

/** a、b 先各自缩到 maxEdge 以内（配准只需要区域长边 512），返回缩好的灰度与比例 */
function grayAt(img: Px, scale: number): { g: Float32Array; w: number; h: number } {
  const g = toGray(img);
  if (scale >= 0.999) return { g, w: img.width, h: img.height };
  const w = Math.max(1, Math.round(img.width * scale)), h = Math.max(1, Math.round(img.height * scale));
  return { g: resizeGray(g, img.width, img.height, w, h), w, h };
}

/**
 * a → b 的相似变换，在 box（外扩 15%）里估计。两图尺寸须相同。
 * 返回的 dx、dy 是原图像素；score 是细配准层上的去均值归一化互相关。
 */
export function alignFace(a: Px, b: Px, box: FaceBox): Alignment {
  if (a.width !== b.width || a.height !== b.height) throw new Error('配准的两张图尺寸不同');
  const R0 = expandBox(box, ALIGN_RULES.expand, { width: a.width, height: a.height });
  if (R0.w < 8 || R0.h < 8) return { dx: 0, dy: 0, scale: 1, score: 0, ok: false };
  // 整张图先缩到「区域长边不超过 fineEdge」的比例：后面两层都在这张缩小图上取样
  const pre = Math.min(1, (ALIGN_RULES.fineEdge * 1.25) / Math.max(R0.w, R0.h));
  const A = grayAt(a, pre), B = grayAt(b, pre);
  const sx = A.w / a.width, sy = A.h / a.height;
  const R = { x: R0.x * sx, y: R0.y * sy, w: R0.w * sx, h: R0.h * sy };
  const c: [number, number] = [(box.x + box.w / 2) * sx, (box.y + box.h / 2) * sy];

  // ———— 粗配准：区域长边 128，穷举缩放与整格平移 ————
  const L1 = makeLevel(B.g, B.w, B.h, R, ALIGN_RULES.coarseEdge, ALIGN_RULES.hpSigma);
  const sig1 = ALIGN_RULES.hpSigma * Math.max(L1.gw, L1.gh);
  const P1 = ALIGN_RULES.coarseShift;
  // a 也先缩到这一层（面积平均），在缩小图上取样免得混叠
  const k1 = L1.k;
  const a1w = Math.max(1, Math.round(A.w * k1)), a1h = Math.max(1, Math.round(A.h * k1));
  const ga1 = resizeGray(A.g, A.w, A.h, a1w, a1h);
  const toL1 = (v: number) => v * (a1w / A.w);
  const R1 = { x: toL1(R.x), y: toL1(R.y), w: L1.gw, h: L1.gh };
  const c1: [number, number] = [toL1(c[0]), toL1(c[1])];
  const lv1: Level = { ...L1, k: 1 };
  let best = { s: 1, i: 0, j: 0, r: -2 };
  const nS = Math.round((ALIGN_RULES.scaleMax - ALIGN_RULES.scaleMin) / ALIGN_RULES.scaleStep);
  for (let si = 0; si <= nS; si++) {
    const s = ALIGN_RULES.scaleMin + si * ALIGN_RULES.scaleStep;
    const wa = warpA(ga1, a1w, a1h, R1, c1, lv1, s, [0, 0], P1, sig1);
    // 平移先按 2 格一步扫一遍，再在最好的位置周围逐格补齐（等价于逐格穷举的峰值，相关曲面在 1 格内是平滑的）
    const score = (i: number, j: number) => corrAt(wa, P1, lv1, i, j) - 1e-4 * (Math.abs(i) + Math.abs(j) + Math.abs(s - 1) * 100);
    let loc = { i: 0, j: 0, r: -2 };
    for (let j = -P1; j <= P1; j += 2) for (let i = -P1; i <= P1; i += 2) { const r = score(i, j); if (r > loc.r) loc = { i, j, r }; }
    const ci = loc.i, cj = loc.j;
    for (let j = Math.max(-P1, cj - 1); j <= Math.min(P1, cj + 1); j++) for (let i = Math.max(-P1, ci - 1); i <= Math.min(P1, ci + 1); i++) {
      if (i === ci && j === cj) continue;
      const r = score(i, j); if (r > loc.r) loc = { i, j, r };
    }
    // 同分时偏向更小的变换（不让平的区域把结果带偏）
    if (loc.r > best.r) best = { s, i: loc.i, j: loc.j, r: loc.r };
  }
  // 粗层的平移换回缩小图像素
  let d: [number, number] = [best.i / L1.k, best.j / L1.k];
  let s = best.s;

  // ———— 细配准：区域长边 512 ————
  const L2 = makeLevel(B.g, B.w, B.h, R, ALIGN_RULES.fineEdge, ALIGN_RULES.hpSigma);
  const sig2 = ALIGN_RULES.hpSigma * Math.max(L2.gw, L2.gh);
  const P2 = ALIGN_RULES.fineShift + 1;
  const k2 = L2.k;
  const g2w = Math.max(1, Math.round(A.w * k2)), g2h = Math.max(1, Math.round(A.h * k2));
  const ga2 = k2 < 0.999 ? resizeGray(A.g, A.w, A.h, g2w, g2h) : A.g;
  const W2 = k2 < 0.999 ? g2w : A.w, H2 = k2 < 0.999 ? g2h : A.h;
  const f2 = W2 / A.w;
  const R2 = { x: R.x * f2, y: R.y * f2, w: L2.gw, h: L2.gh };
  const c2: [number, number] = [c[0] * f2, c[1] * f2];
  const lv2: Level = { ...L2, k: 1 };
  let fine = { s, i: 0, j: 0, r: -2, grid: null as null | number[] };
  const d2: [number, number] = [d[0] * f2, d[1] * f2];
  for (const ds of [-ALIGN_RULES.fineScale, -ALIGN_RULES.fineScale / 2, 0, ALIGN_RULES.fineScale / 2, ALIGN_RULES.fineScale]) {
    const sc = s + ds;
    const wa = warpA(ga2, W2, H2, R2, c2, lv2, sc, d2, P2, sig2);
    const grid: number[] = [];
    let local = { i: 0, j: 0, r: -2 };
    for (let j = -P2; j <= P2; j++) for (let i = -P2; i <= P2; i++) {
      const r = corrAt(wa, P2, lv2, i, j);
      grid.push(r);
      if (Math.abs(i) <= ALIGN_RULES.fineShift && Math.abs(j) <= ALIGN_RULES.fineShift && r > local.r) local = { i, j, r };
    }
    if (local.r > fine.r) fine = { s: sc, i: local.i, j: local.j, r: local.r, grid };
  }
  // 亚像素：在最优整格附近沿 x、y 各做一次抛物线插值
  let fi = fine.i, fj = fine.j;
  if (fine.grid) {
    const n = 2 * P2 + 1;
    const at = (i: number, j: number) => fine.grid![(j + P2) * n + (i + P2)]!;
    const para = (m: number, z: number, p: number) => { const den = m - 2 * z + p; return Math.abs(den) > 1e-9 ? Math.max(-0.5, Math.min(0.5, (m - p) / (2 * den))) : 0; };
    if (Math.abs(fine.i) < P2) fi += para(at(fine.i - 1, fine.j), at(fine.i, fine.j), at(fine.i + 1, fine.j));
    if (Math.abs(fine.j) < P2) fj += para(at(fine.i, fine.j - 1), at(fine.i, fine.j), at(fine.i, fine.j + 1));
  }
  // 细层一格就是 ga2 的一个像素（lv2.k = 1），换回缩小图像素要除以 f2，再换回原图像素要除以 sx、sy
  d = [d2[0] / f2 + fi / f2, d2[1] / f2 + fj / f2];
  s = fine.s;
  const dx = d[0] / sx, dy = d[1] / sy;
  const score = Math.max(-1, Math.min(1, fine.r));
  const shift = Math.hypot(dx, dy) / Math.max(1, box.w);
  const ok = score >= ALIGN_RULES.minScore && Math.abs(s - 1) <= ALIGN_RULES.maxScaleDev + 1e-9 && shift <= ALIGN_RULES.maxShift;
  return { dx, dy, scale: s, score, ok };
}

/** 配准后两块的结构相似度（4.2「脸部结构」）：区域缩到 size × size 灰度、去局部均值（σ = 8 / 160 × size），按配准把 a 对到 b 上再算相关 */
export function structureScore(a: Px, b: Px, box: FaceBox, al: Pick<Alignment, 'dx' | 'dy' | 'scale'>, size = 160): number {
  const R = expandBox(box, ALIGN_RULES.expand, { width: a.width, height: a.height });
  if (R.w < 4 || R.h < 4) return 0;
  const k = size / Math.max(R.w, R.h);
  const gw = Math.max(4, Math.round(R.w * k)), gh = Math.max(4, Math.round(R.h * k));
  // 先把两张整图缩到格子比例（面积平均），再取区域
  const pre = Math.min(1, k * 1.5);
  const A = grayAt(a, pre), B = grayAt(b, pre);
  const fx = A.w / a.width, fy = A.h / a.height;
  const gb = resizeGray(B.g, B.w, B.h, gw, gh, { x: R.x * fx, y: R.y * fy, w: R.w * fx, h: R.h * fy });
  const inv = inverse(box, al);
  const ga = new Float32Array(gw * gh);
  for (let v = 0; v < gh; v++) for (let u = 0; u < gw; u++) {
    const [xa, ya] = inv(R.x + ((u + 0.5) / gw) * R.w, R.y + ((v + 0.5) / gh) * R.h);
    ga[v * gw + u] = sample(A.g, A.w, A.h, xa * fx - 0.5 * (1 - fx), ya * fy - 0.5 * (1 - fy));
  }
  const sig = (8 / 160) * Math.max(gw, gh);
  const la = gaussBlur(ga, gw, gh, sig), lb = gaussBlur(gb, gw, gh, sig);
  for (let i = 0; i < ga.length; i++) { ga[i] = ga[i]! - la[i]!; gb[i] = gb[i]! - lb[i]!; }
  return ncc(ga, gb);
}
