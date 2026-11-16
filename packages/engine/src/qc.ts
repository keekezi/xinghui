// 质检：成片出来以后，按实测量判断「这张要不要人看一眼」。不阻塞导出，只是提醒。
// 规则全部来自引擎实测的量，阈值集中在 QC_RULES 里（可调），每条都写了依据。
// 结果放在会话的 Report.qc 里：{ level: 'ok' | 'check', reasons: [{ code, text, value }] }。
//
// 与参数有关的几条（肤色色相 / 饱和度 / 亮度变化）要按当前的风格、强度、滑杆实际画一张小图（长边 QC_EDGE）来量，
// 由界面在参数停下来以后调用 session.updateQc(params)；其余几条只看分析结果，任何时候都有。

/** 阈值表 */
export const QC_RULES = {
  /** 纹理保留（修图单的高频能量保留比例）低于它：毛孔、细纹被抹得太多，像磨皮 */
  textureMin: 0.8,
  /** 皮肤平均色相变化超过它（度，HSV 色相、按饱和度加权的圆周平均）：肤色被调偏（发橙、发粉、发青） */
  hueShiftDeg: 6,
  /** 皮肤平均饱和度变化超过它（相对比例，0.3 = 增减 30%）：肤色发灰或发艳 */
  satShift: 0.3,
  /** 皮肤平均亮度变化超过它（档，EV）：提亮或压暗过头 */
  lumaShiftEv: 0.5,
  /** 皮肤掩膜占画面的比例低于它：只找到一小块皮肤，可能找错了 */
  maskAreaMin: 0.02,
  /** 高于它：大半个画面都被当成皮肤（暖色背景、木纹墙） */
  maskAreaMax: 0.6,
  /** 上、左、右任一条边上有这么大比例的像素在皮肤里：可能把背景当皮肤（底边是脖子、肩膀，常见，单独放宽） */
  edgeTouch: 0.3,
  /** 底边的比例上限 */
  edgeTouchBottom: 0.75,
  /** 修掉的斑点超过它：多半把雀斑、胡茬、毛孔当成了痘 */
  spotsMax: 40,
  /** 主脸瞳距低于它（像素，工作分辨率）：脸太小，匀肤、祛瑕的尺度不可靠 */
  iodMin: 40,
  /** 过曝：亮度 ≥ 0.92（线性，约 sRGB 245）的像素占比超过它 */
  clipHi: 0.15,
  /** 欠曝：亮度中位数（线性）低于它（约 sRGB 30 以下） */
  darkMedian: 0.012,
  /** 欠曝：亮度 ≤ 0.004（线性，约 sRGB 13）的像素占比超过它 */
  clipLo: 0.4,
} as const;

export interface QcReason { code: string; text: string; value?: number }
export interface QcResult { level: 'ok' | 'check'; reasons: QcReason[] }

/** 质检要用的实测量 */
export interface QcInput {
  hasFace: boolean;
  /** 找到像脸的肤色块，但没找到成对的眼睛 */
  faceNoEyes: boolean;
  /** 主脸瞳距（工作分辨率） */
  iod: number;
  /** 纹理保留（修图单实测）；还没测时为 undefined */
  textureKept?: number;
  blemishesRemoved: number;
  lightMode?: 'sh' | 'simple' | 'none';
  mask?: MaskStats;
  exposure?: { clipHi: number; clipLo: number; median: number };
  /** 与参数有关的：皮肤在成片与原片之间的变化 */
  skin?: SkinShift;
}

/** 皮肤掩膜的统计（预览档上算） */
export interface MaskStats { area: number; top: number; left: number; right: number; bottom: number }

/** 皮肤（掩膜 > 0.5）在成片与原片之间的变化 */
export interface SkinShift { hueDeg: number; satRatio: number; ev: number; pixels: number }

const pct = (v: number) => `${Math.round(v * 100)}%`;

export function evaluateQc(i: QcInput): QcResult {
  const R = QC_RULES;
  const out: QcReason[] = [];
  if (!i.hasFace) {
    if (i.faceNoEyes) out.push({ code: 'face-no-eyes', text: '找到了像脸的区域，但没找到眼睛，只做了整体调色' });
    else out.push({ code: 'no-face', text: '没有找到人脸，只做了整体调色' });
  } else {
    if (i.iod < R.iodMin) out.push({ code: 'face-small', text: `人脸太小（瞳距 ${Math.round(i.iod)} 像素），皮肤处理可能不准`, value: i.iod });
    if (i.textureKept !== undefined && i.textureKept < R.textureMin) out.push({ code: 'texture-low', text: `皮肤纹理只保留了 ${pct(i.textureKept)}，可能像磨皮`, value: i.textureKept });
    if (i.blemishesRemoved > R.spotsMax) out.push({ code: 'spots-many', text: `修掉了 ${i.blemishesRemoved} 处斑点，可能把雀斑或胡茬当成了痘`, value: i.blemishesRemoved });
    if (i.lightMode === 'simple') out.push({ code: 'light-fallback', text: '立体补光没算成，用的是简化补光' });
    if (i.mask) {
      const m = i.mask;
      if (m.area < R.maskAreaMin) out.push({ code: 'mask-small', text: `皮肤范围只占画面 ${pct(m.area)}，可能没找全`, value: m.area });
      else if (m.area > R.maskAreaMax) out.push({ code: 'mask-large', text: `皮肤范围占了画面 ${pct(m.area)}，可能把背景当成了皮肤`, value: m.area });
      const edge = Math.max(m.top, m.left, m.right);
      if (edge > R.edgeTouch || m.bottom > R.edgeTouchBottom) out.push({ code: 'mask-edge', text: '皮肤范围贴着画面边缘一大片，可能把背景当成了皮肤', value: Math.max(edge, m.bottom) });
    }
    if (i.skin && i.skin.pixels > 50) {
      const s = i.skin;
      if (Math.abs(s.hueDeg) > R.hueShiftDeg) out.push({ code: 'skin-hue', text: `肤色色相变了 ${s.hueDeg.toFixed(1)}°，可能偏色`, value: s.hueDeg });
      if (Math.abs(s.satRatio - 1) > R.satShift) out.push({ code: 'skin-sat', text: `肤色饱和度${s.satRatio > 1 ? '增加' : '降低'}了 ${pct(Math.abs(s.satRatio - 1))}`, value: s.satRatio });
      if (Math.abs(s.ev) > R.lumaShiftEv) out.push({ code: 'skin-luma', text: `皮肤${s.ev > 0 ? '提亮' : '压暗'}了 ${Math.abs(s.ev).toFixed(2)} 档，可能过头`, value: s.ev });
    }
  }
  if (i.exposure) {
    const e = i.exposure;
    if (e.clipHi > R.clipHi) out.push({ code: 'overexposed', text: `原片过曝：${pct(e.clipHi)} 的画面接近纯白`, value: e.clipHi });
    if (e.median < R.darkMedian || e.clipLo > R.clipLo) out.push({ code: 'underexposed', text: '原片欠曝严重，暗部细节有限', value: e.median });
  }
  return { level: out.length ? 'check' : 'ok', reasons: out };
}

/** 皮肤掩膜的面积与贴边比例 */
export function maskStats(skin: Float32Array, w: number, h: number): MaskStats {
  let n = 0;
  for (let i = 0; i < w * h; i++) if (skin[i] > 0.5) n++;
  const row = (y: number) => { let c = 0; for (let x = 0; x < w; x++) if (skin[y * w + x] > 0.5) c++; return c / w; };
  const col = (x: number) => { let c = 0; for (let y = 0; y < h; y++) if (skin[y * w + x] > 0.5) c++; return c / h; };
  return { area: n / (w * h), top: row(0), bottom: row(h - 1), left: col(0), right: col(w - 1) };
}

/** sRGB 编码值（0..1）→ HSV 的色相（度）与饱和度 */
function hueSat(r: number, g: number, b: number): [number, number] {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (mx <= 1e-4 || d <= 1e-4) return [0, 0];
  let H = mx === r ? 60 * ((g - b) / d) : mx === g ? 60 * (2 + (b - r) / d) : 60 * (4 + (r - g) / d);
  if (H < 0) H += 360;
  return [H, d / mx];
}

/**
 * 皮肤在成片与原片之间的变化。before/after 是同样大小的 RGBA8（sRGB），mask 0..1。
 * 色相：按饱和度加权的圆周平均；饱和度：平均值之比；亮度：线性亮度平均值之比的 log2。
 */
export function skinShift(before: ArrayLike<number>, after: ArrayLike<number>, mask: ArrayLike<number>, n: number, lut: Float32Array): SkinShift {
  let cnt = 0, yb = 0, ya = 0, sb = 0, sa = 0, hbx = 0, hby = 0, hax = 0, hay = 0;
  for (let i = 0; i < n; i++) {
    if (!(mask[i] > 0.5)) continue;
    const o = i * 4;
    cnt++;
    yb += 0.2126 * lut[before[o]] + 0.7152 * lut[before[o + 1]] + 0.0722 * lut[before[o + 2]];
    ya += 0.2126 * lut[after[o]] + 0.7152 * lut[after[o + 1]] + 0.0722 * lut[after[o + 2]];
    const [h0, s0] = hueSat(before[o] / 255, before[o + 1] / 255, before[o + 2] / 255);
    const [h1, s1] = hueSat(after[o] / 255, after[o + 1] / 255, after[o + 2] / 255);
    sb += s0; sa += s1;
    hbx += s0 * Math.cos((h0 * Math.PI) / 180); hby += s0 * Math.sin((h0 * Math.PI) / 180);
    hax += s1 * Math.cos((h1 * Math.PI) / 180); hay += s1 * Math.sin((h1 * Math.PI) / 180);
  }
  if (!cnt) return { hueDeg: 0, satRatio: 1, ev: 0, pixels: 0 };
  let dh = (Math.atan2(hay, hax) - Math.atan2(hby, hbx)) * 180 / Math.PI;
  if (dh > 180) dh -= 360;
  if (dh < -180) dh += 360;
  return { hueDeg: dh, satRatio: sb > 1e-6 ? sa / sb : 1, ev: yb > 1e-6 && ya > 1e-6 ? Math.log2(ya / yb) : 0, pixels: cnt };
}
