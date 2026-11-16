// 成片与原片的自动比对（方案 4.2）。结论五档：consistent / review / mismatch / unknown / na，取各项里最差的一档。
// 用词是「结构比对」，不是人脸识别：只比主脸的位置、结构、五官位移、缩放、肤色和整体构图。
// checkIdentity 是纯函数（Node 里也能测）；guardSource 在浏览器里取比对素材（原片像素 + 分析器的人脸框与皮肤掩膜）。
import { parseHeuristic, skinShift } from '@xinghui/engine';
import type { GuardLevel, GuardMetrics, GuardReport } from './types';
import { alignFace, mapBox, structureScore, type Alignment, type FaceBox } from './align';
import { SRGB_TO_LIN, expandBox, frameCorrelation, iou, makeImage, resizeImage, resizeMask, type Px } from './pixels';

/** 阈值（初值，上线前要用不少于 30 组真实客片校准，见方案 10.2 第 1 条） */
export const GUARD_RULES: Readonly<Record<string, number>> = {
  /** 人脸位置：交并比 ≥ 0.60 一致，0.40–0.60 复核，< 0.40 或成片里找不到脸为出入明显 */
  iouOk: 0.6, iouBad: 0.4,
  /** 脸部结构相似度 */
  structureOk: 0.8, structureBad: 0.62,
  /** 五官位移（配准平移 ÷ 脸宽，百分数） */
  shiftOkPct: 3, shiftBadPct: 6,
  /** 脸部缩放：|scale − 1| */
  scaleOk: 0.03, scaleBad: 0.06,
  /** 肤色：色相（度）、亮度（EV）、饱和度比的允许偏离 */
  hueOk: 8, hueBad: 20, evOk: 0.7, satDev: 0.35,
  /** 皮肤像素少于这么多时不算肤色变化 */
  skinMinPixels: 200,
  /** 整体构图（48×48 相关；12×12 小块里低于 0.66 的块数） */
  frameOk: 0.86, frameBad: 0.7, weakBelow: 0.66, weakTilesMax: 3,
  /** 成片上找人脸时缩到的长边 */
  parseEdge: 512,
};

export interface GuardInput {
  /** 与成片同尺寸的原片 */
  original: ImageData;
  result: ImageData;
  /** 原片主脸框（成片坐标）；null 表示没检出 */
  face: FaceBox | null;
  /** 皮肤掩膜 0..255（成片坐标） */
  skin: Uint8Array | null;
  portrait: boolean;
  /** 品类修图为真：要比整体构图；一键改造为假 */
  checkFrame: boolean;
  multiFace: boolean;
  monochrome: boolean;
}

const RANK: Record<GuardLevel, number> = { na: 0, consistent: 0, unknown: 1, review: 2, mismatch: 3 };
const worst = (a: GuardLevel, b: GuardLevel): GuardLevel => (RANK[b] > RANK[a] ? b : a);
const f2 = (v: number) => v.toFixed(2);
const pct = (v: number) => `${v.toFixed(1)}%`;

export const GUARD_REASON = {
  noFace: '原片里没找到人脸，请自己核对。',
  nonPortrait: '非人像，不做脸部比对。',
  multi: '只比对了主要人物，其他人请逐个看。',
  keepFailed: '模型把脸画得和原片差别太大，保脸做不了。建议降低强度或换个要求重做。',
  reshape: '按你的要求改了脸型 / 身材，请在特写里确认效果。',
} as const;

/** 成片上找主脸（缩到长边 512 再解析，坐标换回成片像素） */
export function findFace(img: Px): FaceBox | null {
  const edge = GUARD_RULES.parseEdge!;
  const k = Math.min(1, edge / Math.max(img.width, img.height));
  const w = Math.max(8, Math.round(img.width * k)), h = Math.max(8, Math.round(img.height * k));
  const small = k < 1 ? resizeImage(img, w, h) : img;
  try {
    const r = parseHeuristic(new Uint8ClampedArray(small.data), w, h);
    if (!r.face || r.confidence < 0.3) return null;
    const sx = img.width / w, sy = img.height / h;
    return { x: r.face.x * sx, y: r.face.y * sy, w: r.face.w * sx, h: r.face.h * sy };
  } catch {
    return null;
  }
}

function emptyMetrics(): GuardMetrics {
  return { faceIou: null, structure: null, shiftPct: null, scale: null, hueDeg: null, ev: null, satRatio: null, frame: null, weakTiles: null };
}

/**
 * 比对。alignment 可以传入已经算好的配准（保脸合成时算过一次），免得重算。
 */
export function checkIdentity(input: GuardInput, alignment?: Alignment): GuardReport {
  const R = GUARD_RULES as Record<string, number>;
  const m = emptyMetrics();
  const reasons: string[] = [];
  let level: GuardLevel = 'consistent';
  const { original: O, result: M } = input;
  if (O.width !== M.width || O.height !== M.height) throw new Error('比对的两张图尺寸不同');

  if (input.checkFrame) {
    const f = frameCorrelation(O, M, R.weakBelow);
    m.frame = f.corr; m.weakTiles = f.weakTiles;
    let fl: GuardLevel = 'consistent';
    if (f.corr < R.frameBad!) fl = 'mismatch';
    else if (f.corr < R.frameOk! || f.weakTiles >= R.weakTilesMax!) fl = 'review';
    if (fl !== 'consistent') reasons.push(`整体构图 ${f2(f.corr)}，变化较大的区块 ${f.weakTiles} 块`);
    if (input.portrait) level = worst(level, fl);
  }
  if (!input.portrait) return { level: 'na', metrics: m, reasons: [GUARD_REASON.nonPortrait, ...reasons], multiFace: input.multiFace };

  const face = input.face;
  if (!face || face.w < 8 || face.h < 8) {
    level = worst(level, 'unknown');
    reasons.unshift(GUARD_REASON.noFace);
  } else {
    const al = alignment ?? alignFace(O, M, face);
    // 人脸位置：彩色成片上用解析器重新找脸；黑白成片没有肤色可找，改用配准把原片的脸框映射过去
    const rf = input.monochrome ? mapBox(face, al) : findFace(M);
    m.faceIou = rf ? iou(face, rf) : 0;
    if (!rf) { level = worst(level, 'mismatch'); reasons.push('成片里找不到脸'); }
    else if (m.faceIou < R.iouBad!) { level = worst(level, 'mismatch'); reasons.push(`人脸位置 ${f2(m.faceIou)}`); }
    else if (m.faceIou < R.iouOk!) { level = worst(level, 'review'); reasons.push(`人脸位置 ${f2(m.faceIou)}`); }
    // 结构、位移、缩放
    m.structure = structureScore(O, M, face, al);
    m.shiftPct = (Math.hypot(al.dx, al.dy) / face.w) * 100;
    m.scale = al.scale;
    if (m.structure < R.structureBad!) { level = worst(level, 'mismatch'); reasons.push(`脸部结构 ${f2(m.structure)}`); }
    else if (m.structure < R.structureOk!) { level = worst(level, 'review'); reasons.push(`脸部结构 ${f2(m.structure)}`); }
    if (m.shiftPct > R.shiftBadPct!) { level = worst(level, 'mismatch'); reasons.push(`五官位移 ${pct(m.shiftPct)}`); }
    else if (m.shiftPct > R.shiftOkPct!) { level = worst(level, 'review'); reasons.push(`五官位移 ${pct(m.shiftPct)}`); }
    const sd = Math.abs(al.scale - 1);
    if (sd > R.scaleBad!) { level = worst(level, 'mismatch'); reasons.push(`脸部缩放 ${f2(al.scale)}`); }
    else if (sd > R.scaleOk!) { level = worst(level, 'review'); reasons.push(`脸部缩放 ${f2(al.scale)}`); }
    // 肤色（黑白类风格不算）
    if (!input.monochrome && input.skin) {
      const zone = expandBox(face, 1.15, O);
      const n = O.width * O.height;
      const mask = new Uint8Array(n);
      const x0 = Math.floor(zone.x), y0 = Math.floor(zone.y), x1 = Math.ceil(zone.x + zone.w), y1 = Math.ceil(zone.y + zone.h);
      let cnt = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = y * O.width + x; if (input.skin[i]! > 127) { mask[i] = 1; cnt++; } }
      if (cnt >= R.skinMinPixels!) {
        const s = skinShift(O.data, M.data, mask, n, SRGB_TO_LIN);
        m.hueDeg = s.hueDeg; m.ev = s.ev; m.satRatio = s.satRatio;
        const hue = Math.abs(s.hueDeg);
        if (hue > R.hueBad!) { level = worst(level, 'mismatch'); reasons.push(`肤色色相 ${s.hueDeg > 0 ? '+' : ''}${s.hueDeg.toFixed(0)}°`); }
        else if (hue > R.hueOk! || Math.abs(s.ev) > R.evOk! || Math.abs(s.satRatio - 1) > R.satDev!) {
          level = worst(level, 'review');
          reasons.push(`肤色变化：色相 ${s.hueDeg > 0 ? '+' : ''}${s.hueDeg.toFixed(0)}°，亮度 ${s.ev > 0 ? '+' : ''}${s.ev.toFixed(2)} EV，饱和度 ×${s.satRatio.toFixed(2)}`);
        }
      }
    }
  }
  if (input.multiFace) reasons.push(GUARD_REASON.multi);
  return { level, metrics: m, reasons, multiFace: input.multiFace };
}

/**
 * 五官位移给人看的写法。shiftPct 已经是「配准平移 ÷ 脸宽 × 100」的百分数（0.2 表示脸宽的 0.2%），
 * 展示时不能再乘 100（2026-11-15 验收发现界面把 0.184 显示成「18.4%」，与「与原片一致」看着矛盾）。
 */
export function shiftText(shiftPct: number): string {
  return `${shiftPct < 0.05 ? '不到 0.1' : shiftPct.toFixed(1)}%`;
}

/** 徽标展开时的一行数值（「脸部结构 0.84 · 位移 1.2% · 肤色色相 +3°」） */
export function metricsLine(m: GuardMetrics): string {
  const out: string[] = [];
  if (m.faceIou !== null) out.push(`人脸位置 ${f2(m.faceIou)}`);
  if (m.structure !== null) out.push(`脸部结构 ${f2(m.structure)}`);
  if (m.shiftPct !== null) out.push(`五官位移 ${shiftText(m.shiftPct)}（占脸宽）`);
  if (m.scale !== null) out.push(`缩放 ${f2(m.scale)}`);
  if (m.hueDeg !== null) out.push(`肤色色相 ${m.hueDeg > 0 ? '+' : ''}${m.hueDeg.toFixed(0)}°`);
  if (m.ev !== null) out.push(`亮度 ${m.ev > 0 ? '+' : ''}${m.ev.toFixed(2)} EV`);
  if (m.frame !== null) out.push(`构图 ${f2(m.frame)}`);
  return out.join(' · ');
}

// ———————— 浏览器端：取比对素材 ————————

/** 把一张图（Blob）解码、按 EXIF 摆正，画到 width × height 上取像素 */
export async function decodeTo(blob: Blob, width: number, height: number): Promise<ImageData> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    bmp = await createImageBitmap(blob);
  }
  try {
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(width, height) : Object.assign(document.createElement('canvas'), { width, height });
    const g = c.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!g) throw new Error('取不到 2D 画布');
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(bmp, 0, 0, width, height);
    return g.getImageData(0, 0, width, height);
  } finally {
    bmp.close();
  }
}

/** 测试与特殊场合可以替换的取素材入口（默认读修图台的照片与分析器） */
export const guardEnv: {
  file(photoId: number): Blob | undefined;
  analysis(photoId: number, file: Blob): Promise<{ width: number; height: number; heal: Uint8ClampedArray; faceBox: FaceBox | null } | null>;
} = {
  file: () => undefined,
  analysis: async () => null,
};

/** 提前让分析器算好这张照片的分析结果（任务一开始就调，结果回来时比对不用再等）。失败不报错 */
export function warmGuard(photoId: number): void {
  const file = guardEnv.file(photoId);
  if (file) void guardEnv.analysis(photoId, file).catch(() => {});
}

/**
 * 取这张照片的比对素材，缩到 width × height。拿不到分析结果时 heal / face / skin 为 null。
 * 分析结果来自分析器（Worker 里用 CPU 算，没有显卡也能跑，见 docs/验收/20261115-模型修图/无显卡分析验证.md）。
 */
export async function guardSource(photoId: number, width: number, height: number): Promise<{ original: ImageData; heal: ImageData | null; face: FaceBox | null; skin: Uint8Array | null }> {
  const file = guardEnv.file(photoId);
  if (!file) throw new Error('找不到这张照片的原片');
  const original = await decodeTo(file, width, height);
  let a: Awaited<ReturnType<typeof guardEnv.analysis>> = null;
  try {
    a = await guardEnv.analysis(photoId, file);
  } catch (e) {
    console.warn('[星绘] 模型修图：拿不到分析结果，比对与保脸降级', e);
    a = null;
  }
  if (!a) return { original, heal: null, face: null, skin: null };
  const sx = width / a.width, sy = height / a.height;
  const face = a.faceBox ? { x: a.faceBox.x * sx, y: a.faceBox.y * sy, w: a.faceBox.w * sx, h: a.faceBox.h * sy } : null;
  const src = makeImage(a.width, a.height, a.heal);
  const heal = resizeImage(src, width, height);
  const alpha = new Uint8Array(a.width * a.height);
  for (let i = 0; i < alpha.length; i++) alpha[i] = a.heal[4 * i + 3]!;
  const skin = resizeMask(alpha, a.width, a.height, width, height);
  for (let i = 3; i < heal.data.length; i += 4) heal.data[i] = 255;
  return { original, heal, face, skin };
}
