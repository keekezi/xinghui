// 完整补光（球谐光照的无法线近似）。与 reference/relight.py 逐步对应，对照测试见 tests/relight。
//
// 没有法线模型，所以：
//   1. 由人脸框与双眼位置搭一个近似的脸部几何——椭球（脸的整体曲面）+ 三个高斯起伏（两个眼窝凹陷、
//      一个鼻头凸起），按起伏的梯度把椭球法线倾斜，得到近似法线场。坐标系 x 右、y 上、z 朝镜头。
//   2. 皮肤掩膜内对「低频对数亮度」做 2 阶球谐（9 系数）稳健拟合（迭代重加权），得到当前光照 c_src。
//      在 log 域里反照率是加性常数，直接并入 c[0]；增益 exp(L_dst − L_src) 里反照率抵消。
//   3. 目标光 c_dst：抬补光侧（左右一阶分量缩小）、压顶光（上下一阶分量缩小）、二阶项只削一部分、
//      加一点正面光。系数只缩小不变号——主光方向和立体感都留着，不会打成平光。
//   4. 局部遮挡阴影（眼窝、鼻下、下巴下）：球谐模型解释不了、比模型更暗的负残差，补回一部分（软上限）。
//   5. 增益（log）软限幅 ±0.6 EV → 掩膜归一化高斯平滑 → 乘平滑掩膜羽化。
// 全部在缩小图（长边约 256 格）上算，结果是一张小纹理，合成着色器上采样后只乘亮度（RGB 同乘，色度不变）。
// 纯 CPU、纯函数，不依赖 DOM，可在 Node 里直接测试。

const LN2 = Math.LN2;

export interface RelightParams {
  /** 左右光比降低的比例（补光侧抬起） */
  fill: number;
  /** 上下光比降低的比例（压顶光：眼窝、鼻下、下巴下方变浅，额头略压） */
  top: number;
  /** 二阶项削弱比例（只削一部分，保留立体感） */
  second: number;
  /** 正面光（log 单位，乘在 n.z 上） */
  front: number;
  /** 增益为负（主光侧）时只保留这个比例：暗侧抬起，亮侧只轻压 */
  key: number;
  /** 上下分量（顶光）的负增益保留比例：额头、鼻梁这些顶光直射面要实打实压一些（油光感） */
  keyTop: number;
  /** 增益软限幅（EV） */
  limitEv: number;
  /** 增益平滑的高斯 σ（瞳距的倍数） */
  smoothIod: number;
  /** 拟合前对 log 亮度做掩膜平滑的 σ（瞳距倍数），去掉毛孔级纹理 */
  fitBlurIod: number;
  /** 局部遮挡阴影（眼窝、鼻下、法令纹、下巴下）补回的比例：比球谐模型暗出来的部分抬这么多 */
  occl: number;
  /** 局部遮挡阴影的尺度（瞳距倍数）：拟合残差在这个尺度上平滑后取负部分 */
  occIod: number;
  /** 残差比模型暗不到这么多（log）的不算阴影（反照率起伏、纹理） */
  occMargin: number;
  /** 局部补光上限（log，软上限） */
  occCap: number;
  /** 拟合残差（稳健标准差，log 单位）超过它判失败，回退简化补光 */
  maxResid: number;
  /** 掩膜内至少多少格才拟合 */
  minCells: number;
}

export const RELIGHT_DEFAULTS: Readonly<RelightParams> = {
  fill: 0.35, top: 0.55, second: 0.35, front: 0.06, key: 0.35, keyTop: 0.7, limitEv: 0.6,
  smoothIod: 0.14, fitBlurIod: 0.05, occl: 0.4, occIod: 0.08, occMargin: 0.05, occCap: 0.3,
  maxResid: 0.3, minCells: 200,
};

/** 脸部起伏（单位：瞳距；原点为两眼中点，x 沿两眼连线向画面右，y 沿脸向下）：[cx, cy, 高度, σ]，高度为负是凹陷。 */
export const FACE_FEATURES: readonly (readonly [number, number, number, number])[] = [
  [-0.5, -0.08, -0.10, 0.22],   // 眼窝（画面左）
  [0.5, -0.08, -0.10, 0.22],    // 眼窝（画面右）
  [0.0, 0.58, 0.10, 0.20],      // 鼻头
];

/** 几何定位（缩小图坐标）。 */
export interface FaceGeom {
  eyes: readonly [{ x: number; y: number }, { x: number; y: number }];
  iod: number;
  face: { x: number; y: number; w: number; h: number };
}

export interface RelightResult {
  /** 拟合是否可信（格数够、残差不大、系数有限）。false 时管线回退简化补光 */
  ok: boolean;
  /** 已羽化的 log 增益，长度 w*h（掩膜外为 0） */
  gain: Float32Array;
  cSrc: Float64Array;
  cDst: Float64Array;
  /** 拟合残差的稳健标准差（log 单位） */
  resid: number;
  cells: number;
  /** 阴影侧（增益 > 0.01）的平均提亮，EV */
  liftEv: number;
  /** 近似法线场，长度 w*h*3（调试与测试用） */
  normals: Float32Array;
}

/** 二阶球谐基（9 项），与 reference/retouch_core.sh9 相同。 */
export function sh9(x: number, y: number, z: number, out: Float64Array, o = 0): void {
  out[o] = 1; out[o + 1] = y; out[o + 2] = z; out[o + 3] = x;
  out[o + 4] = x * y; out[o + 5] = y * z; out[o + 6] = 3 * z * z - 1; out[o + 7] = x * z; out[o + 8] = x * x - y * y;
}

/** 可分离高斯（半径 floor(4σ+0.5)、镜像边界 -v-1，与着色器 BLUR 一致）。
 *  镜像下标预先算成表（逐行、逐列共用），累加顺序与逐点调用镜像函数时完全相同，结果逐位一致。 */
export function gaussCpu(src: Float64Array, w: number, h: number, sigma: number): Float64Array {
  if (!(sigma > 0)) return src.slice();
  const r = Math.floor(4 * sigma + 0.5);
  const K = 2 * r + 1;
  const k = new Float64Array(K);
  let ks = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-0.5 * i * i / (sigma * sigma)); ks += k[i + r]; }
  for (let i = 0; i < K; i++) k[i] /= ks;
  const idx = (v: number, n: number) => {
    if (v < 0) v = -v - 1;
    if (v >= n) v = 2 * n - v - 1;
    return Math.min(n - 1, Math.max(0, v));
  };
  // ix[x + j + r] = 镜像后的列号（x + j）；iy 同理（乘好行宽）
  const ix = new Int32Array(w + 2 * r), iy = new Int32Array(h + 2 * r);
  for (let t = 0; t < w + 2 * r; t++) ix[t] = idx(t - r, w);
  for (let t = 0; t < h + 2 * r; t++) iy[t] = idx(t - r, h) * w;
  const tmp = new Float64Array(w * h), out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let j = 0; j < K; j++) s += k[j] * src[row + ix[x + j]];
      tmp[row + x] = s;
    }
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (let j = 0; j < K; j++) s += k[j] * tmp[iy[y + j] + x];
    out[y * w + x] = s;
  }
  return out;
}

/** 掩膜归一化高斯：返回 [Σ(img·m)/Σm, Σm]。 */
function maskedGauss(img: Float64Array, mask: Float64Array, w: number, h: number, sigma: number): [Float64Array, Float64Array] {
  const p = new Float64Array(img.length);
  for (let i = 0; i < p.length; i++) p[i] = img[i] * mask[i];
  const num = gaussCpu(p, w, h, sigma), den = gaussCpu(mask, w, h, sigma);
  for (let i = 0; i < num.length; i++) num[i] /= Math.max(den[i], 1e-4);
  return [num, den];
}

/** 中位数（偶数个时取中间两个的平均，与 numpy 一致）。 */
function median(v: Float64Array): number {
  const s = Float64Array.from(v).sort();
  const n = s.length;
  if (n === 0) return 0;
  return n & 1 ? s[n >> 1] : 0.5 * (s[n / 2 - 1] + s[n / 2]);
}

function robustStd(x: Float64Array): number {
  const med = median(x);
  const d = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) d[i] = Math.abs(x[i] - med);
  return 1.4826 * median(d) + 1e-8;
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * 近似法线场（长度 w*h*3）。近似方式：
 *  - 两眼连线定出脸的横轴（允许歪头），两眼中点沿脸向下 0.25 瞳距为椭球中心；
 *  - 横半轴 0.55×脸框宽、纵半轴 0.55×脸框高、深度半轴 = 横半轴；椭圆外的点夹回半径 0.97
 *    （脖子、耳侧得到朝下/朝外的边缘法线，正好对应下巴下方、脸侧的背光面）；
 *  - 眼窝、鼻头各一个高斯起伏，按 z = z_椭球 + h 的梯度倾斜法线（眼窝上缘、鼻下朝下，顶光下偏暗）。
 */
export function faceNormals(w: number, h: number, geom: FaceGeom): Float32Array {
  const [e0, e1] = geom.eyes[0].x <= geom.eyes[1].x ? [geom.eyes[0], geom.eyes[1]] : [geom.eyes[1], geom.eyes[0]];
  const iod = geom.iod;
  const mx = 0.5 * (e0.x + e1.x), my = 0.5 * (e0.y + e1.y);
  const th = Math.atan2(e1.y - e0.y, e1.x - e0.x);
  const ct = Math.cos(th), st = Math.sin(th);
  const a = 0.55 * geom.face.w, b = 0.55 * geom.face.h, cy0 = 0.25 * iod;
  const RMAX = 0.97;
  const out = new Float32Array(w * h * 3);
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) {
    const dx = xx + 0.5 - mx, dy = yy + 0.5 - my;
    const px = ct * dx + st * dy, py = -st * dx + ct * dy;
    let u = px / a, v = (py - cy0) / b;
    const r = Math.sqrt(u * u + v * v);
    if (r > RMAX) { const s = RMAX / Math.max(r, 1e-9); u *= s; v *= s; }
    const wz = Math.sqrt(Math.max(1 - u * u - v * v, 0));
    const nx = u, ny = v * (a / b), nz = wz;
    const nzs = Math.max(nz, 0.15);
    let gx = nx / nzs, gy = ny / nzs;
    for (const [cx, cy, amp, sg] of FACE_FEATURES) {
      const qx = (px - cx * iod) / (sg * iod), qy = (py - cy * iod) / (sg * iod);
      const hh = amp * Math.exp(-0.5 * (qx * qx + qy * qy));
      gx += hh * qx / sg; gy += hh * qy / sg;
    }
    const nrm = Math.sqrt(gx * gx + gy * gy + 1);
    const lx = gx / nrm, ld = gy / nrm, lz = 1 / nrm;
    const i = 3 * (yy * w + xx);
    out[i] = ct * lx - st * ld;
    out[i + 1] = -(st * lx + ct * ld);
    out[i + 2] = lz;
  }
  return out;
}

/** 每格在近似脸椭圆里的归一化半径（不夹取），与 faceNormals 同一套几何。 */
export function faceRadius(w: number, h: number, geom: FaceGeom): Float64Array {
  const [e0, e1] = geom.eyes[0].x <= geom.eyes[1].x ? [geom.eyes[0], geom.eyes[1]] : [geom.eyes[1], geom.eyes[0]];
  const mx = 0.5 * (e0.x + e1.x), my = 0.5 * (e0.y + e1.y);
  const th = Math.atan2(e1.y - e0.y, e1.x - e0.x), ct = Math.cos(th), st = Math.sin(th);
  const a = 0.55 * geom.face.w, b = 0.55 * geom.face.h, cy0 = 0.25 * geom.iod;
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dx = x + 0.5 - mx, dy = y + 0.5 - my;
    const px = ct * dx + st * dy, py = -st * dx + ct * dy;
    out[y * w + x] = Math.hypot(px / a, (py - cy0) / b);
  }
  return out;
}

/** n 元线性方程组（高斯消元、部分主元），与参考实现的 solve_sym 相同。 */
function solve(A: Float64Array, b: Float64Array, n: number): Float64Array {
  const M = new Float64Array(n * (n + 1));
  for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) M[i * (n + 1) + j] = A[i * n + j]; M[i * (n + 1) + n] = b[i]; }
  const W = n + 1;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r * W + i]) > Math.abs(M[p * W + i])) p = r;
    if (p !== i) for (let j = 0; j < W; j++) { const t = M[i * W + j]; M[i * W + j] = M[p * W + j]; M[p * W + j] = t; }
    const d = M[i * W + i];
    for (let j = 0; j < W; j++) M[i * W + j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = M[r * W + i];
      if (f !== 0) for (let j = 0; j < W; j++) M[r * W + j] -= f * M[i * W + j];
    }
  }
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = M[i * W + n];
  return x;
}

/** log 亮度的 9 系数稳健拟合（迭代重加权）。 */
export function fitShLog(L: Float64Array, normals: Float32Array, mask: Float64Array, iters = 4): { c: Float64Array; resid: number; cells: number } {
  const sel: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i] > 0.5) sel.push(i);
  const n = sel.length;
  if (n < 9) return { c: new Float64Array(9), resid: Infinity, cells: n };
  const B = new Float64Array(n * 9), y = new Float64Array(n), mw = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const i = sel[k];
    sh9(normals[3 * i], normals[3 * i + 1], normals[3 * i + 2], B, 9 * k);
    y[k] = L[i]; mw[k] = mask[i];
  }
  const w = Float64Array.from(mw);
  let c: Float64Array = new Float64Array(9);
  const res = new Float64Array(n);
  const residuals = () => {
    for (let k = 0; k < n; k++) {
      let s = 0;
      for (let j = 0; j < 9; j++) s += B[9 * k + j] * c[j];
      res[k] = y[k] - s;
    }
  };
  for (let it = 0; it < iters; it++) {
    const A = new Float64Array(81), rhs = new Float64Array(9);
    let wsum = 0;
    for (let k = 0; k < n; k++) {
      const wk = w[k]; wsum += wk;
      for (let i = 0; i < 9; i++) {
        const bi = B[9 * k + i] * wk;
        rhs[i] += bi * y[k];
        for (let j = 0; j < 9; j++) A[i * 9 + j] += bi * B[9 * k + j];
      }
    }
    // 岭项不加在 c[0] 上（c[0] 是反照率+平均亮度，不应被拉向 0）；只稳住可见半球上条件数差的高阶项
    const lam = 1e-4 * wsum;
    for (let i = 1; i < 9; i++) A[i * 9 + i] += lam;
    c = solve(A, rhs, 9);
    residuals();
    const s = robustStd(res);
    for (let k = 0; k < n; k++) { const t = res[k] / (2.5 * s); w[k] = mw[k] / (1 + t * t); }
  }
  residuals();
  return { c, resid: robustStd(res), cells: n };
}

/**
 * 目标光（log 域）：只缩小系数、不变号，主光方向保留。
 * c[2]（z）与 c[6]（3z²−1）是「中间亮、边缘暗」的体积感，在可见半球上互相共线，单独缩放一个会凭空造出
 * 前后明暗，所以都不动（只加一点正面光 front）。「暗侧抬起、亮侧不压」不靠改 c[0]（会把整张脸一起提亮），
 * 而在增益上做非对称处理（RelightParams.key）。
 */
export function softenLog(c: Float64Array, p: Pick<RelightParams, 'fill' | 'top' | 'second' | 'front'>): Float64Array {
  const d = Float64Array.from(c);
  d[1] *= 1 - p.top;
  d[3] *= 1 - p.fill;
  for (const k of [4, 5, 7, 8]) d[k] *= 1 - p.second;
  d[2] += p.front;
  return d;
}

/**
 * 完整补光的增益图。
 * @param L 缩小图上的 log 亮度（w*h）
 * @param mask 缩小图上的皮肤掩膜 0..1（w*h）
 * @param geom 缩小图坐标下的眼睛、瞳距、脸框
 */
export function relightLogGain(L: Float64Array, mask: Float64Array, w: number, h: number, geom: FaceGeom,
                               params: Partial<RelightParams> = {}): RelightResult {
  const p: RelightParams = { ...RELIGHT_DEFAULTS, ...params };
  const iod = geom.iod;
  const normals = faceNormals(w, h, geom);
  const [Lb] = maskedGauss(L, mask, w, h, p.fitBlurIod * iod);
  const { c: cSrc, resid, cells } = fitShLog(Lb, normals, mask);
  const ok = cells >= p.minCells && resid <= p.maxResid && cSrc.every((v) => Number.isFinite(v));
  const cDst = softenLog(cSrc, p);
  const dc = new Float64Array(9);
  for (let j = 0; j < 9; j++) dc[j] = cDst[j] - cSrc[j];
  const lim = p.limitEv * LN2;
  const d = new Float64Array(w * h), basis = new Float64Array(9);
  for (let i = 0; i < w * h; i++) {
    sh9(normals[3 * i], normals[3 * i + 1], normals[3 * i + 2], basis);
    let s = 0;
    for (let j = 0; j < 9; j++) if (j !== 1) s += basis[j] * dc[j];
    if (s < 0) s *= p.key;   // 主光侧只轻压
    let st = basis[1] * dc[1];   // 上下（顶光）分量单独处理
    if (st < 0) st *= p.keyTop;
    s += st;
    d[i] = lim * Math.tanh(s / lim);
  }
  const [g, den] = maskedGauss(d, mask, w, h, p.smoothIod * iod);
  // 局部遮挡阴影：2 阶球谐（加椭球近似）只描述整体光照，眼窝、鼻下、下巴下这类遮挡阴影它解释不了，
  // 表现为「比模型更暗」的负残差。在 occIod 尺度上取负残差的一部分补回（软上限），单独平滑后叠加。
  const [Lo] = maskedGauss(L, mask, w, h, p.occIod * iod);
  const occ = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) {
    sh9(normals[3 * i], normals[3 * i + 1], normals[3 * i + 2], basis);
    let model = 0;
    for (let j = 0; j < 9; j++) model += basis[j] * cSrc[j];
    const o = Math.max(-(Lo[i] - model) - p.occMargin, 0);
    occ[i] = p.occCap * Math.tanh(p.occl * o / p.occCap);
  }
  const [go] = maskedGauss(occ, mask, w, h, p.occIod * iod);
  const radius = faceRadius(w, h, geom);
  const gain = new Float32Array(w * h);
  let sum = 0, cnt = 0;
  for (let i = 0; i < w * h; i++) {
    // 羽化：外边界收紧、五官小洞放宽。
    //  - 紧权重 smoothstep(0.4, 0.75, den)：直边界上 den≈0.5 → 权重≈0.18，边界外半个 σ 归零，不在背景上留光晕；
    //  - 眼、眉、鼻孔、人中这些被掩膜挖掉（或掩膜偏低）的地方在脸的内部：用近似几何的内椭圆（r < 0.85）
    //    放宽到 smoothstep(0.08, 0.5, den)，让它们跟着周围皮肤一起亮，不留「暗洞」。
    const inner = 1 - smoothstep(0.7, 0.85, radius[i]);
    const feather = smoothstep(0.08, 0.5, den[i]) * Math.max(inner, smoothstep(0.4, 0.75, den[i]));
    gain[i] = lim * Math.tanh((g[i] + go[i]) / lim) * feather;
    if (mask[i] > 0.5 && gain[i] > 0.01) { sum += gain[i]; cnt++; }
  }
  return { ok, gain, cSrc, cDst, resid, cells, liftEv: cnt ? sum / cnt / LN2 : 0, normals };
}

/**
 * 引擎用：从工作分辨率的线性光 RGB 与皮肤掩膜求缩小图上的 log 亮度与掩膜（f×f 方块平均）。
 * step > 1 时每个方块里隔 step 个像素取一个（每像素一次 log 是这里的主要开销；方块有几十个像素，取四分之一求平均足够）。
 */
export function downsampleForRelight(lin: Float32Array, ch: number, skin: Float32Array, width: number, height: number, f: number, step = 1):
    { L: Float64Array; mask: Float64Array; w: number; h: number } {
  const w = Math.ceil(width / f), h = Math.ceil(height / f);
  const sy = new Float64Array(w * h), sm = new Float64Array(w * h), sl = new Float64Array(w * h), cnt = new Float64Array(w * h);
  const col = new Int32Array(width);
  for (let x = 0; x < width; x++) col[x] = Math.floor(x / f);
  for (let y = 0; y < height; y += step) {
    const row = Math.floor(y / f) * w;
    for (let x = 0, i = y * width; x < width; x += step, i += step) {
      const j = row + col[x];
      const Y = 0.2126 * lin[ch * i] + 0.7152 * lin[ch * i + 1] + 0.0722 * lin[ch * i + 2];
      const m = skin[i];
      const lg = Math.log(Y + 1e-4);
      sl[j] += m * lg; sm[j] += m; cnt[j] += 1; sy[j] += lg;
    }
  }
  const L = new Float64Array(w * h), mask = new Float64Array(w * h);
  for (let j = 0; j < w * h; j++) {
    mask[j] = sm[j] / Math.max(cnt[j], 1);
    L[j] = sm[j] > 1e-6 ? sl[j] / sm[j] : sy[j] / Math.max(cnt[j], 1);   // 皮肤加权平均；没有皮肤的格取普通平均
  }
  return { L, mask, w, h };
}
