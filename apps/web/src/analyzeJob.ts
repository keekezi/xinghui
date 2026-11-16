// 一次分析任务：解码照片 → 缩到预览档 / 精修档 / 导出档 → 跑引擎的 CPU 分析。
// Worker（analyze.worker.ts）和主线程回退（analyzer.ts，Worker 不可用时）共用这份代码。
// 不碰 React、不碰 store。
//
// 解码的回退（浏览器支持不全时）：
//   1. createImageBitmap(blob, { imageOrientation: 'from-image' })（按 EXIF 方向摆正）
//   2. 失败且在主线程：<img> 解码（所有现代浏览器的 <img> 默认按 EXIF 方向摆正，drawImage 也一样）
//   3. Worker 里第 1 步因为「不认识这个选项」失败，或 Worker 里没有 OffscreenCanvas 的 2D：抛 EngineError('browser', …)，
//      主线程改为自己解码、缩好，把像素（transfer，不拷贝）交给 Worker 分析（JobRequest.pre）。
// 缩放用 2D 画布：OffscreenCanvas（有且能取 2D 时）→ document 画布（主线程）→ 都没有就报「浏览器太旧」。
import { analyzeFull, analyzePreview, EngineError, type Analysis, type AnalysisCore, type Checkpoint, type Tier } from '@xinghui/engine';

/** 主线程已经解码并缩好的像素（Worker 自己解不了码时用） */
export interface PreDecoded { srcW: number; srcH: number; images: { w: number; h: number; rgba: Uint8ClampedArray }[] }

export interface JobRequest {
  id: number;
  key: number;
  blob: Blob;
  tier: Tier;
  previewEdge: number;
  fullEdge: number;
  /** 导出档的长边（tier = 'export' 时） */
  exportEdge?: number;
  /** 做完就关掉解码好的位图（不再需要这张的另一档时） */
  close: boolean;
  pre?: PreDecoded;
}

/** 一档结果。single：这张图小到预览档就是精修档（不用再算精修档） */
export interface JobResult { key: number; analysis: Analysis; single: boolean; srcW: number; srcH: number }

/** 任务被取消时由检查点抛出 */
export class Aborted extends Error {
  constructor() {
    super('任务已取消');
  }
}

/** 等比缩到长边不超过 edge（不放大） */
export function fitEdge(w: number, h: number, edge: number): [number, number] {
  const s = Math.min(1, edge / Math.max(w, h));
  return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
}

/** 这个任务需要哪些尺寸的像素（主线程替 Worker 解码时按它准备） */
export function sizesFor(req: Pick<JobRequest, 'tier' | 'previewEdge' | 'fullEdge' | 'exportEdge'>, srcW: number, srcH: number): [number, number][] {
  const out: [number, number][] = [fitEdge(srcW, srcH, req.previewEdge)];
  if (req.tier === 'full') out.push(fitEdge(srcW, srcH, req.fullEdge));
  if (req.tier === 'export') out.push(fitEdge(srcW, srcH, req.exportEdge ?? Math.max(srcW, srcH)));
  return out;
}

type Canvas2D = OffscreenCanvas | HTMLCanvasElement;
type Ctx2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
/** 2D 画布：OffscreenCanvas → document 画布 → 报「浏览器太旧」 */
function canvas2d(w: number, h: number): { c: Canvas2D; ctx: Ctx2D } {
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const c = new OffscreenCanvas(w, h);
      const ctx = c.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | null;
      if (ctx) return { c, ctx };
    } catch {
      // 有构造函数但不支持 2D（Safari 16.4 之前）：往下走
    }
  }
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (ctx) return { c, ctx };
    throw new EngineError('memory', 'canvas-2d', '取不到 2D 画布（可能是画布内存超限）');
  }
  throw new EngineError('browser', 'worker-no-offscreen', '这个浏览器的 Worker 里没有可用的 OffscreenCanvas 2D');
}

/** 一张解码好的图：能按任意尺寸取像素 */
export interface Source { w: number; h: number; ms: number; pixels(w: number, h: number): Uint8ClampedArray; close(): void }
type Drawable = ImageBitmap | HTMLImageElement;

function drawableSource(img: Drawable, w: number, h: number, ms: number, close: () => void): Source {
  return {
    w, h, ms, close,
    pixels(dw, dh) {
      const { c, ctx } = canvas2d(dw, dh);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, dw, dh);
      const data = ctx.getImageData(0, 0, dw, dh).data;
      c.width = c.height = 0;
      return data;
    },
  };
}

const looksLikeOptionError = (e: unknown) => e instanceof TypeError;

/**
 * 解码。allowElement：可以用 <img>（主线程）。
 * 失败分类：选项不认识 / 没有接口 → browser；图片本身坏了 → decode。
 */
export async function decode(blob: Blob, allowElement: boolean): Promise<Source> {
  const t = performance.now();
  let first: unknown = null;
  if (typeof createImageBitmap === 'function') {
    try {
      const bm = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      return drawableSource(bm, bm.width, bm.height, performance.now() - t, () => bm.close());
    } catch (e) {
      first = e;
    }
  }
  if (allowElement && typeof Image !== 'undefined' && typeof URL !== 'undefined') {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      if (!img.naturalWidth || !img.naturalHeight) throw new Error('尺寸为 0');
      return drawableSource(img, img.naturalWidth, img.naturalHeight, performance.now() - t, () => {});
    } catch (e) {
      throw new EngineError('decode', 'decode', `照片打不开（${e instanceof Error ? e.message : String(e)}；createImageBitmap：${first instanceof Error ? first.message : String(first)}）`);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  if (first === null) throw new EngineError('browser', 'no-create-image-bitmap', '这个浏览器没有 createImageBitmap');
  if (looksLikeOptionError(first)) throw new EngineError('browser', 'worker-bitmap-options', `createImageBitmap 不支持需要的选项：${first instanceof Error ? first.message : String(first)}`);
  throw new EngineError('decode', 'decode', `照片打不开：${first instanceof Error ? first.message : String(first)}`);
}

/** 主线程替 Worker 解码：按任务要的尺寸取好像素 */
export async function predecode(req: JobRequest): Promise<PreDecoded> {
  const src = await decode(req.blob, true);
  try {
    const images = sizesFor(req, src.w, src.h).map(([w, h]) => ({ w, h, rgba: src.pixels(w, h) }));
    return { srcW: src.w, srcH: src.h, images };
  } finally {
    src.close();
  }
}

function preSource(pre: PreDecoded): Source {
  return {
    w: pre.srcW, h: pre.srcH, ms: 0, close() {},
    pixels(w, h) {
      const im = pre.images.find((i) => i.w === w && i.h === h);
      if (!im) throw new Error(`主线程没有准备 ${w}×${h} 的像素`);
      return im.rgba;
    },
  };
}

/** 最近一张解码好的图（只留一张；ms 为还没记进结果的解码耗时） */
export interface BitmapHolder { cur: { key: number; src: Source; ms: number } | null }

/**
 * 跑一个任务。精修档 / 导出档需要预览档的核心结果：没有时先算预览档（也作为一个结果交出去）。
 * @param cores 核心结果缓存（按照片），由调用方持有
 * @param bitmaps 最近一张解码好的图，换照片时关掉旧的
 * @param emit 每算完一档就交出一档
 * @param allowElement 解码可以用 <img>（只在主线程）
 */
export async function runJob(
  req: JobRequest,
  cores: Map<number, AnalysisCore>,
  bitmaps: BitmapHolder,
  cp: Checkpoint,
  emit: (r: JobResult) => void,
  allowElement = false,
): Promise<void> {
  let decoded = bitmaps.cur && bitmaps.cur.key === req.key && !req.pre ? bitmaps.cur : null;
  if (!decoded) {
    bitmaps.cur?.src.close();
    bitmaps.cur = null;
    const src = req.pre ? preSource(req.pre) : await decode(req.blob, allowElement);
    decoded = { key: req.key, src, ms: src.ms };
    if (!req.pre) bitmaps.cur = decoded;
  }
  const { src } = decoded;
  const [pw, ph] = fitEdge(src.w, src.h, req.previewEdge);
  const [fw, fh] = fitEdge(src.w, src.h, req.tier === 'export' ? (req.exportEdge ?? Math.max(src.w, src.h)) : req.fullEdge);
  const single = req.tier !== 'export' && pw === fw && ph === fh;
  let core = cores.get(req.key);
  if (req.tier === 'preview' || !core || core.width !== pw || core.height !== ph) {
    await cp('parse');
    const t = performance.now();
    const rgba = src.pixels(pw, ph);
    const { core: c, analysis } = await analyzePreview(req.pre ? rgba.slice() : rgba, pw, ph, cp, decoded.ms + performance.now() - t);
    decoded.ms = 0;   // 解码只算一次
    core = c;
    cores.set(req.key, core);
    while (cores.size > 24) cores.delete(cores.keys().next().value!);
    emit({ key: req.key, analysis, single, srcW: src.w, srcH: src.h });
    if (req.tier === 'preview' || single) {
      if (req.close || single) release(bitmaps);
      return;
    }
  }
  await cp('parse');
  const t = performance.now();
  const rgba = src.pixels(fw, fh);
  const analysis = await analyzeFull(core, rgba, fw, fh, cp, decoded.ms + performance.now() - t, req.tier === 'export' ? 'export' : 'full');
  decoded.ms = 0;
  emit({ key: req.key, analysis, single: false, srcW: src.w, srcH: src.h });
  release(bitmaps);
}

function release(b: BitmapHolder): void {
  b.cur?.src.close();
  b.cur = null;
}

/**
 * 预热用的合成人像（384×512）：灰背景、肤色椭圆脸和脖子、两只深色眼睛、眉毛、嘴、几颗红点、轻微的纹理噪声。
 * 让解析、检测、修补、补光、统计的代码各跑一遍，JIT 编译好；第一张真照片就不用在解释器里慢慢跑。
 */
export function warmupImage(): { rgba: Uint8ClampedArray; w: number; h: number } {
  const w = 384, h = 512;
  const rgba = new Uint8ClampedArray(w * h * 4);
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5;
  const inEll = (x: number, y: number, cx: number, cy: number, rx: number, ry: number) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 128, g = 130, b = 136;
    const face = inEll(x, y, 0.5 * w, 0.42 * h, 0.2 * w, 0.17 * h);
    const neck = Math.abs(x - 0.5 * w) < 0.09 * w && y > 0.55 * h && y < 0.75 * h;
    if (face < 1 || neck) {
      const shade = 1 - 0.12 * Math.max(0, (x - 0.5 * w) / (0.2 * w));
      r = 226 * shade; g = 182 * shade; b = 158 * shade;
    }
    for (const ex of [0.43, 0.57]) {
      if (inEll(x, y, ex * w, 0.39 * h, 0.035 * w, 0.012 * h) < 1) { r = 45; g = 35; b = 35; }
      if (inEll(x, y, ex * w, 0.355 * h, 0.045 * w, 0.006 * h) < 1) { r = 80; g = 60; b = 50; }
    }
    if (inEll(x, y, 0.5 * w, 0.5 * h, 0.05 * w, 0.01 * h) < 1) { r = 190; g = 100; b = 100; }
    for (const [sx, sy] of [[0.4, 0.45], [0.6, 0.47], [0.47, 0.32], [0.55, 0.53]]) {
      if (inEll(x, y, sx * w, sy * h, 3, 3) < 1) { r -= 25; g -= 45; b -= 40; }
    }
    const n = 6 * rnd();
    const i = 4 * (y * w + x);
    rgba[i] = r + n; rgba[i + 1] = g + n; rgba[i + 2] = b + n; rgba[i + 3] = 255;
  }
  return { rgba, w, h };
}

/** 预热：在合成人像上跑两档分析（结果丢掉）。返回耗时（毫秒）。 */
export async function warmup(cp: Checkpoint): Promise<number> {
  const t = performance.now();
  const { rgba, w, h } = warmupImage();
  const { core } = await analyzePreview(rgba.slice(), w, h, cp);
  await analyzeFull(core, rgba.slice(), w, h, cp);
  return performance.now() - t;
}
