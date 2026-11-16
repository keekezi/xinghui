// 图片处理：缩略图、按档位放大、格式转换、往文件里写元数据（PNG 的 iTXt 块、JPEG 的 COM 段）、「AI 生成」角标。
// 资产库只存底片（裁到画幅、未放大），2K / 4K 与平台像素都在查看和导出时现场做。
import type { Tier } from '../api';
import { TIER_LABEL, fitToTarget, shrinkToJpeg, targetSize } from '../api';
import type { AssetMeta, ExportOptions } from './types';
import { crc32 } from './zip';

/** 缩略图长边与质量 */
export const THUMB_EDGE = 384;
const THUMB_QUALITY = 0.82;

/** 缩略图：长边 384 的 JPEG，质量 0.82 */
export async function makeThumb(src: Blob): Promise<Blob> {
  return (await shrinkToJpeg(src, THUMB_EDGE, THUMB_QUALITY)).blob;
}

/** 读图片的像素尺寸。不是图片或解不开时抛「读不出这张图片」 */
export async function imageSize(blob: Blob): Promise<{ width: number; height: number }> {
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(blob); } catch { throw new Error('读不出这张图片，可能不是图片文件或已损坏。'); }
  try { return { width: bmp.width, height: bmp.height }; } finally { bmp.close(); }
}

/** 这张资产按某档位查看或导出时的像素，以及是不是放大出来的 */
export function sizeAtTier(asset: AssetMeta, tier: Tier): { width: number; height: number; upscaled: boolean } {
  if (tier === '1k') return { width: asset.width, height: asset.height, upscaled: false };
  const r = asset.params?.ratio;
  const ratio = r && r.w > 0 && r.h > 0 ? r : { w: asset.width, h: asset.height };
  const t = targetSize(ratio, tier);
  // 模型给的已经不小于这一档：用底片本身，不缩小
  if (t.width <= asset.width && t.height <= asset.height) return { width: asset.width, height: asset.height, upscaled: false };
  return { width: t.width, height: t.height, upscaled: true };
}

/** 导出选项落到这张资产上的像素与是否放大 */
export function sizeForExport(asset: AssetMeta, size: ExportOptions['size']): { width: number; height: number; upscaled: boolean } {
  if (size.kind === 'tier') return sizeAtTier(asset, size.tier);
  if (size.kind === 'px') {
    const width = Math.max(1, Math.round(size.width)), height = Math.max(1, Math.round(size.height));
    return { width, height, upscaled: width > asset.width + 1 || height > asset.height + 1 };
  }
  return sizeAtTier(asset, asset.params?.tier ?? '1k');
}

/** 像素对应哪一档的叫法（文件名里的 {档位}）：长边到 3840 算 4K，到 2048 算 2K，其余 1K */
export function tierLabelOf(width: number, height: number): string {
  const long = Math.max(width, height);
  return TIER_LABEL[long >= 3840 ? '4k' : long >= 2048 ? '2k' : '1k'];
}

function canvasOf(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}
function canvasBlob(c: HTMLCanvasElement, format: 'png' | 'jpeg', quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    c.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('图片编码失败：尺寸可能超过了这台电脑的画布上限，换小一档再试。'))),
      format === 'jpeg' ? 'image/jpeg' : 'image/png',
      format === 'jpeg' ? Math.min(1, Math.max(0.6, quality)) : undefined,
    );
  });
}
/** 用完把画布缩成 0×0，尽快把显存还回去（批量导出时不堆积） */
function freeCanvas(c: HTMLCanvasElement) { c.width = 0; c.height = 0; }

async function drawToCanvas(src: Blob, flatten: boolean): Promise<HTMLCanvasElement> {
  const bmp = await createImageBitmap(src);
  try {
    const c = canvasOf(bmp.width, bmp.height);
    const g = c.getContext('2d');
    if (!g) throw new Error('浏览器不给画布，图片处理不了。');
    if (flatten) { g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, c.height); }   // JPEG 没有透明，垫白底
    g.drawImage(bmp, 0, 0);
    return c;
  } finally { bmp.close(); }
}

/** 把底片整理成指定像素与格式（内部用 api.ts 的 fitToTarget：居中裁到目标比例再缩放；JPEG 再按质量重编码） */
export async function renderTo(master: Blob, width: number, height: number, format: 'png' | 'jpeg', quality: number): Promise<Blob> {
  const fit = await fitToTarget(master, width, height, 'image/png');
  if (format === 'png' && fit.blob.type === 'image/png') return fit.blob;
  const c = await drawToCanvas(fit.blob, format === 'jpeg');
  try { return await canvasBlob(c, format, quality); } finally { freeCanvas(c); }
}

/** 角标文字 */
export const AI_BADGE_TEXT = 'AI 生成';

/** 在右下角画「AI 生成」角标：文字高度为最短边的 5%，带半透明底 */
export async function stampAiBadge(src: Blob, format: 'png' | 'jpeg', quality: number): Promise<Blob> {
  const c = await drawToCanvas(src, format === 'jpeg');
  try {
    const g = c.getContext('2d')!;
    const short = Math.min(c.width, c.height);
    // 汉字的实际笔画高度约为字号的 0.88，字号放大一点，保证量出来的文字高度不低于最短边的 5%
    const font = Math.max(10, Math.ceil((short * 0.05) / 0.88));
    g.font = `600 ${font}px "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif`;
    g.textBaseline = 'middle';
    const textW = g.measureText(AI_BADGE_TEXT).width;
    const padX = font * 0.5, padY = font * 0.28, margin = Math.max(4, Math.round(short * 0.02));
    const w = textW + padX * 2, h = font + padY * 2;
    const x = c.width - margin - w, y = c.height - margin - h;
    const r = h * 0.22;
    g.fillStyle = 'rgba(0, 0, 0, 0.55)';
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
    g.fill();
    g.fillStyle = '#ffffff';
    g.fillText(AI_BADGE_TEXT, x + padX, y + h / 2 + font * 0.04);
    return await canvasBlob(c, format, quality);
  } finally { freeCanvas(c); }
}

// ---------------------------------------------------------------------------
// 元数据：只动字节，不重新编码，画质不变
// ---------------------------------------------------------------------------
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder('utf-8');
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPng(b: Uint8Array) { return b.length >= 33 && PNG_SIG.every((v, i) => b[i] === v); }
function isJpeg(b: Uint8Array) { return b.length >= 4 && b[0] === 0xff && b[1] === 0xd8; }

/** PNG 关键字只能是 1–79 个 Latin-1 可见字符；这里只收 ASCII */
function checkKey(key: string) {
  if (!/^[\x20-\x7e]{1,79}$/.test(key) || key.includes('=') || key !== key.trim()) throw new Error(`元数据字段名「${key}」不合法：只能用 1–79 个英文字符，且不含等号。`);
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function itxt(key: string, text: string): Uint8Array {
  const k = utf8.encode(key), t = utf8.encode(text);
  // 关键字 \0 压缩标志(0) 压缩方式(0) 语言标签(空) \0 译名(空) \0 正文(UTF-8)
  const data = new Uint8Array(k.length + 5 + t.length);
  data.set(k, 0);
  data.set(t, k.length + 5);
  return pngChunk('iTXt', data);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** 一个 COM 段最多装多少正文字节（段长字段两字节，留出字段名的余量） */
const COM_MAX = 60000;

function comSegments(key: string, text: string): Uint8Array[] {
  const bytes = utf8.encode(text);
  const out: Uint8Array[] = [];
  for (let at = 0, first = true; first || at < bytes.length; at += COM_MAX, first = false) {
    // 第一段「字段名=正文」，接下来的段「字段名+=正文」，读的时候把字节接起来再解码
    const head = utf8.encode(first ? `${key}=` : `${key}+=`);
    const body = bytes.subarray(at, at + COM_MAX);
    const seg = new Uint8Array(4 + head.length + body.length);
    seg[0] = 0xff; seg[1] = 0xfe;
    new DataView(seg.buffer).setUint16(2, 2 + head.length + body.length);
    seg.set(head, 4);
    seg.set(body, 4 + head.length);
    out.push(seg);
  }
  return out;
}

/** JPEG 里开头那串 APPn 段之后的位置：COM 段插在这里，不打乱 JFIF / EXIF 的顺序 */
function jpegInsertAt(b: Uint8Array): number {
  let at = 2;
  while (at + 4 <= b.length && b[at] === 0xff && b[at + 1]! >= 0xe0 && b[at + 1]! <= 0xef) {
    at += 2 + ((b[at + 2]! << 8) | b[at + 3]!);
  }
  return Math.min(at, b.length);
}

/** 写元数据：PNG 插 iTXt 块，JPEG 插 COM 段。fields 的值是 UTF-8 文字，字段名用英文 */
export async function embedText(src: Blob, format: 'png' | 'jpeg', fields: Record<string, string>): Promise<Blob> {
  const entries = Object.entries(fields).filter(([, v]) => typeof v === 'string' && v !== '');
  if (!entries.length) return src;
  for (const [k] of entries) checkKey(k);
  const b = new Uint8Array(await src.arrayBuffer());
  if (format === 'png') {
    if (!isPng(b)) throw new Error('写元数据失败：这不是 PNG 文件。');
    // 文件头 8 字节 + IHDR 块 25 字节，文本块紧跟其后
    const cut = 33;
    return new Blob([concat([b.subarray(0, cut), ...entries.map(([k, v]) => itxt(k, v)), b.subarray(cut)]) as BlobPart], { type: 'image/png' });
  }
  if (!isJpeg(b)) throw new Error('写元数据失败：这不是 JPEG 文件。');
  const cut = jpegInsertAt(b);
  return new Blob([concat([b.subarray(0, cut), ...entries.flatMap(([k, v]) => comSegments(k, v)), b.subarray(cut)]) as BlobPart], { type: 'image/jpeg' });
}

/** 读回 embedText 写进去的字段（自检与测试用；也能用来从下载的图里找回提示词） */
export async function readEmbeddedText(src: Blob): Promise<Record<string, string>> {
  const b = new Uint8Array(await src.arrayBuffer());
  const out: Record<string, string> = {};
  if (isPng(b)) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let at = 8;
    while (at + 12 <= b.length) {
      const len = v.getUint32(at);
      const type = String.fromCharCode(b[at + 4]!, b[at + 5]!, b[at + 6]!, b[at + 7]!);
      if (type === 'iTXt') {
        const data = b.subarray(at + 8, at + 8 + len);
        const k = data.indexOf(0);
        // 只读没压缩的（本文件写出的都没压缩）
        if (k > 0 && data[k + 1] === 0) {
          const lang = data.indexOf(0, k + 3);
          const trans = lang < 0 ? -1 : data.indexOf(0, lang + 1);
          if (trans >= 0) out[fromUtf8.decode(data.subarray(0, k))] = fromUtf8.decode(data.subarray(trans + 1));
        }
      }
      if (type === 'IEND') break;
      at += 12 + len;
    }
    return out;
  }
  if (isJpeg(b)) {
    const parts = new Map<string, Uint8Array[]>();
    let at = 2;
    while (at + 4 <= b.length && b[at] === 0xff) {
      const marker = b[at + 1]!;
      if (marker === 0xda || marker === 0xd9) break;          // 图像数据开始，后面不会再有注释段
      const len = (b[at + 2]! << 8) | b[at + 3]!;
      if (marker === 0xfe) {
        const data = b.subarray(at + 4, at + 2 + len);
        const eq = data.indexOf(0x3d);
        if (eq > 0) {
          const more = data[eq - 1] === 0x2b;
          const key = fromUtf8.decode(data.subarray(0, more ? eq - 1 : eq));
          const list = more ? parts.get(key) ?? [] : [];
          list.push(data.subarray(eq + 1));
          parts.set(key, list);
        }
      }
      at += 2 + len;
    }
    for (const [k, list] of parts) out[k] = fromUtf8.decode(concat(list));
    return out;
  }
  return out;
}

/** 元数据里的字段名 */
export const META_AIGC = 'AIGC';
export const META_PARAMS = 'xinghui:params';
export const META_SOFTWARE = 'Software';

/**
 * 这张资产要写进文件的字段：AI 生成标识始终写；withPrompt 为真时再写参数 JSON（提示词、反向词、画幅、模型、时间）。
 * AIGC 字段的键名按《人工智能生成合成内容标识办法》配套标准 GB 45438—2025 的隐式标识写法起草，上线前对一遍标准原文。
 */
export function metaFields(asset: AssetMeta, withPrompt: boolean): Record<string, string> {
  const out: Record<string, string> = {
    [META_AIGC]: JSON.stringify({
      Label: '1',                                  // 1：属于人工智能生成合成内容
      ContentProducer: '星绘美学版',
      ProduceID: asset.id,
      ReservedCode1: '',
      ContentPropagator: '',
      PropagateID: '',
      ReservedCode2: '',
    }),
    [META_SOFTWARE]: '星绘美学版（AI 生成）',
  };
  if (withPrompt) {
    const p = asset.params;
    out[META_PARAMS] = JSON.stringify({
      prompt: p.prompt,
      negative: p.negative,
      ratio: `${p.ratio.w}:${p.ratio.h}`,
      preset: p.presetId,
      tier: p.tier,
      model: asset.model,
      provider: asset.provider,
      fallback: asset.fallback,
      template: p.source?.templateTitle ?? null,
      native: `${asset.native.width}x${asset.native.height}`,
      createdAt: new Date(asset.createdAt).toISOString(),
    });
  }
  return out;
}
