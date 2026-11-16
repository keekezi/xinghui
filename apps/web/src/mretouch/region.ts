// 局部重做（方案 5.6）：选区校验、裁块、碰没碰到脸、闸门与贴回。
// 闸门的度量沿用旧版局部精修的思路（数值是初值）：画幅、结构、色偏、接缝、没变化。不过关就不贴回。
// compositeRegion、regionProblem、regionTouchesFace 是纯函数（Node 里也能测）；cropRegion 在浏览器里用画布。
import type { Region } from './types';
import type { FaceBox } from './align';
import { clamp, cloneImage, expandBox, frameCorrelation, makeImage, resizeImage, type Px } from './pixels';

export const REGION_MIN_FRAC = 0.05;
export const REGION_MIN_PX = 64;
export const REGION_SEND_MAX = 1024;

/** 闸门阈值 */
export const REGION_RULES = {
  aspectMin: 0.98, aspectMax: 1.02,
  structure: 0.86, structureRelaxed: 0.5, weakBelow: 0.66, weakTilesMax: 3,
  colourShift: 35, colourSpread: 24,
  edgeRing: 3, edgeP90: 46, edgeMean: 22,
  unchangedMax: 2,
  /** 选区与主脸框外扩 25% 相交，或选区内皮肤占比超过 3%，算碰到脸 */
  faceExpand: 1.25, skinFrac: 0.03,
  /** 脸框 60% 以上落在选区内时建议整张重做 */
  wholeFaceFrac: 0.6,
} as const;

export type RegionReject = 'aspect' | 'structure' | 'colour' | 'edge' | 'unchanged';
export const REGION_REJECT_TEXT: Record<RegionReject, string> = {
  aspect: '模型返回的画幅与选区不符，没有贴回。',
  structure: '模型把这一块改得太多，和原图对不上，没有贴回。',
  colour: '这一块的颜色和原图偏差太大，贴回去会很突兀，没有贴回。',
  edge: '选区边缘差异过大，可能出现接缝，没有贴回。',
  unchanged: '模型这次几乎什么都没改，没有生成新版本。',
};

/** 相对坐标的选区换成整数像素框（裁到画面内） */
export function regionBox(region: Region, width: number, height: number): { x: number; y: number; w: number; h: number } {
  const x0 = clamp(Math.round(region.x * width), 0, width), y0 = clamp(Math.round(region.y * height), 0, height);
  const x1 = clamp(Math.round((region.x + region.w) * width), 0, width), y1 = clamp(Math.round((region.y + region.h) * height), 0, height);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

/** 选区不合规时返回给人看的原因，合规返回 null */
export function regionProblem(region: Region, width: number, height: number): string | null {
  if (!(region.w > 0 && region.h > 0) || region.x >= 1 || region.y >= 1 || region.x + region.w <= 0 || region.y + region.h <= 0) return '请先在照片上框选要重做的一块。';
  const b = regionBox(region, width, height);
  if (b.w < Math.max(REGION_MIN_FRAC * width, REGION_MIN_PX) || b.h < Math.max(REGION_MIN_FRAC * height, REGION_MIN_PX)) return '选区太小，请重新框选。';
  return null;
}

/** 裁块并缩到长边不超过 1024（PNG）。box 是选区在底图像素上的位置 */
export async function cropRegion(base: Blob, region: Region): Promise<{ blob: Blob; width: number; height: number; box: { x: number; y: number; w: number; h: number }; imageWidth: number; imageHeight: number }> {
  const bmp = await createImageBitmap(base);
  try {
    const box = regionBox(region, bmp.width, bmp.height);
    if (box.w < 1 || box.h < 1) throw new Error('选区是空的');
    const k = Math.min(1, REGION_SEND_MAX / Math.max(box.w, box.h));
    const w = Math.max(1, Math.round(box.w * k)), h = Math.max(1, Math.round(box.h * k));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d')!;
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(bmp, box.x, box.y, box.w, box.h, 0, 0, w, h);
    const blob = await new Promise<Blob>((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('裁块编码失败'))), 'image/png'));
    return { blob, width: w, height: h, box, imageWidth: bmp.width, imageHeight: bmp.height };
  } finally {
    bmp.close();
  }
}

/** 选区碰没碰到脸（与引擎 touchesFace 同样的判定：选区与主脸框外扩 25% 相交，或选区内皮肤占比超过 3%） */
export function regionTouchesFace(region: Region, face: FaceBox | null, skin: Uint8Array | null, width: number, height: number): boolean {
  const b = regionBox(region, width, height);
  if (b.w < 1 || b.h < 1) return false;
  if (face) {
    const f = expandBox(face, REGION_RULES.faceExpand);
    if (b.x < f.x + f.w && b.x + b.w > f.x && b.y < f.y + f.h && b.y + b.h > f.y) return true;
  }
  if (skin && skin.length === width * height) {
    let n = 0;
    for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) if (skin[y * width + x]! > 127) n++;
    if (n / (b.w * b.h) > REGION_RULES.skinFrac) return true;
  }
  return false;
}

/** 脸框有多少落在选区里（0..1），超过 0.6 时界面建议整张重做 */
export function faceInsideFrac(region: Region, face: FaceBox | null, width: number, height: number): number {
  if (!face || face.w <= 0 || face.h <= 0) return 0;
  const b = regionBox(region, width, height);
  const x0 = Math.max(b.x, face.x), y0 = Math.max(b.y, face.y), x1 = Math.min(b.x + b.w, face.x + face.w), y1 = Math.min(b.y + b.h, face.y + face.h);
  return Math.max(0, x1 - x0) * Math.max(0, y1 - y0) / (face.w * face.h);
}

/** 贴回的羽化宽度（像素）：max(1, min(16, 短边 ÷ 32)) */
export function featherOf(box: { w: number; h: number }): number {
  return Math.max(1, Math.min(16, Math.min(box.w, box.h) / 32));
}

function crop(img: Px, box: { x: number; y: number; w: number; h: number }): ImageData {
  const out = makeImage(box.w, box.h);
  for (let y = 0; y < box.h; y++) {
    const s = 4 * ((box.y + y) * img.width + box.x);
    out.data.set(img.data.subarray(s, s + 4 * box.w), 4 * y * box.w);
  }
  return out;
}

/** 过闸门并贴回。不过关时 base 不变（返回的 image 是新拷贝，base 本身任何时候都不改） */
export function compositeRegion(
  base: ImageData, box: { x: number; y: number; w: number; h: number }, generated: ImageData, opts?: { relaxStructure?: boolean },
): { ok: true; image: ImageData; metrics: Record<string, number> } | { ok: false; reject: RegionReject; metrics: Record<string, number> } {
  const R = REGION_RULES;
  const metrics: Record<string, number> = {};
  const aspect = (generated.width / generated.height) / (box.w / box.h);
  metrics.aspect = aspect;
  if (aspect < R.aspectMin || aspect > R.aspectMax) return { ok: false, reject: 'aspect', metrics };
  const B = crop(base, box);
  const G = generated.width === box.w && generated.height === box.h ? generated : resizeImage(generated, box.w, box.h);
  // 没变化
  let maxErr = 0;
  for (let i = 0; i < B.data.length; i += 4) for (let c = 0; c < 3; c++) { const e = Math.abs(B.data[i + c]! - G.data[i + c]!); if (e > maxErr) maxErr = e; }
  metrics.maxError = maxErr;
  if (maxErr < R.unchangedMax) return { ok: false, reject: 'unchanged', metrics };
  // 结构
  const f = frameCorrelation(B, G, R.weakBelow);
  metrics.structure = f.corr; metrics.weakTiles = f.weakTiles;
  const relax = !!opts?.relaxStructure;
  if (f.corr < (relax ? R.structureRelaxed : R.structure) || (!relax && f.weakTiles >= R.weakTilesMax)) return { ok: false, reject: 'structure', metrics };
  // 色偏：平均色各通道偏移不超过 35，通道之间的偏移差不超过 24
  const sb = [0, 0, 0], sg = [0, 0, 0];
  const n = box.w * box.h;
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) { sb[c]! += B.data[4 * i + c]!; sg[c]! += G.data[4 * i + c]!; }
  const dc = [0, 1, 2].map((c) => (sg[c]! - sb[c]!) / n);
  metrics.colourShift = Math.max(...dc.map(Math.abs));
  metrics.colourSpread = Math.max(...dc) - Math.min(...dc);
  if (metrics.colourShift > R.colourShift || metrics.colourSpread > R.colourSpread) return { ok: false, reject: 'colour', metrics };
  // 接缝：最外圈 3 像素的误差（三通道平均）的 90 分位与均值
  const ring: number[] = [];
  const t = R.edgeRing;
  for (let y = 0; y < box.h; y++) for (let x = 0; x < box.w; x++) {
    if (x >= t && y >= t && x < box.w - t && y < box.h - t) continue;
    const i = 4 * (y * box.w + x);
    ring.push((Math.abs(B.data[i]! - G.data[i]!) + Math.abs(B.data[i + 1]! - G.data[i + 1]!) + Math.abs(B.data[i + 2]! - G.data[i + 2]!)) / 3);
  }
  ring.sort((a, b) => a - b);
  metrics.edgeP90 = ring.length ? ring[Math.min(ring.length - 1, Math.floor(ring.length * 0.9))]! : 0;
  metrics.edgeMean = ring.length ? ring.reduce((a, b) => a + b, 0) / ring.length : 0;
  if (metrics.edgeP90 > R.edgeP90 || metrics.edgeMean > R.edgeMean) return { ok: false, reject: 'edge', metrics };
  // 贴回：羽化，选区外一个像素不动
  const fe = featherOf(box);
  metrics.feather = fe;
  const out = cloneImage(base);
  for (let y = 0; y < box.h; y++) for (let x = 0; x < box.w; x++) {
    const dEdge = Math.min(x + 0.5, y + 0.5, box.w - x - 0.5, box.h - y - 0.5);
    const a = clamp(dEdge / fe, 0, 1);
    const i = 4 * (y * box.w + x), o = 4 * ((box.y + y) * base.width + box.x + x);
    for (let c = 0; c < 3; c++) out.data[o + c] = a * G.data[i + c]! + (1 - a) * B.data[i + c]!;
  }
  return { ok: true, image: out, metrics };
}
