// 模型成片的导出（方案 5.7）：不经过引擎，纯画布缩放与编码，没有显卡也能导。
//   比例：版本的图已经居中裁到原片（摆正后）的宽高比；2K / 4K 按原片比例算目标尺寸（api.ts 的 targetSize），
//         再用 fitToTarget 的分步重采样放大（txt2img/imaging.ts 的 renderTo）。验收口径 |宽 − round(高 × 原宽 ÷ 原高)| ≤ 1。
//   格式：JPEG（质量由调用方给，面板用 0.92）/ PNG。
//   元数据：重新编码本身不带相机与 GPS 信息；另写 AI 生成标识（META_AIGC）和软件字段。
//   文件名：<原名>-模型修图-<1K|2K|4K>.<扩展名>；未审的单独下载：<原名>-模型修图-未审-v<序号>-<档位>.<扩展名>。
import { TIER_LABEL, targetSize, type Tier } from '../api';
import { download } from '../batchExport';
import { store, wait } from '../state';
import { embedText, META_AIGC, META_SOFTWARE, renderTo } from '../txt2img/imaging';
import { approvedVersion, versionById } from './store';
import { getImage } from './versions';
import type { ModelVersion } from './types';

export interface ModelExportRequest { versionId: string; tier: Tier; type: 'image/jpeg' | 'image/png'; quality: number; signal?: AbortSignal }
export interface ModelExportResult { blob: Blob; width: number; height: number; upscaled: boolean; native: { width: number; height: number } }

/** 两次下载之间的间隔（与本机批量导出一致，低于 300 ms 部分浏览器会拦） */
const GAP = 350;

function need(versionId: string): ModelVersion {
  const v = versionById(versionId);
  if (!v) throw new Error('这一版已经不在了');
  return v;
}

/** 这一版按档位导出的像素。1K 是模型原图裁到原片比例的尺寸，不放大 */
export function modelExportSize(versionId: string, tier: Tier): { width: number; height: number; upscaled: boolean; native: { width: number; height: number } } {
  const v = need(versionId);
  if (tier === '1k') return { width: v.width, height: v.height, upscaled: false, native: v.native };
  const t = targetSize(v.sourceRatio, tier);
  // 模型给的图已经比目标大（以后备用模型直接出大图）：用模型的像素，不放大
  if (v.width >= t.width && v.height >= t.height) return { width: t.width, height: t.height, upscaled: false, native: v.native };
  return { width: t.width, height: t.height, upscaled: t.width > v.width + 1, native: v.native };
}

/** 版本当前的展示图（保脸成片或模型原样）在仓库里的键 */
export function shownKey(v: ModelVersion): string {
  return v.show === 'kept' && v.keptKey ? v.keptKey : v.rawKey;
}

function aigcFields(v: ModelVersion): Record<string, string> {
  return {
    [META_AIGC]: JSON.stringify({
      Label: '1', ContentProducer: '星绘美学版', ProduceID: v.assetId ?? v.id, ReservedCode1: '',
      ContentPropagator: '', PropagateID: '', ReservedCode2: '',
    }),
    [META_SOFTWARE]: '星绘美学版（模型修图，AI 生成）',
  };
}

export async function exportModel(req: ModelExportRequest): Promise<ModelExportResult> {
  const v = need(req.versionId);
  const size = modelExportSize(v.id, req.tier);
  const src = await getImage(shownKey(v));
  if (!src) throw new Error('这一版的图片已经不在内存里，也没有存进「我的资产」，没法导出');
  if (req.signal?.aborted) throw new DOMException('已取消', 'AbortError');
  const fmt = req.type === 'image/png' ? 'png' : 'jpeg';
  const rendered = await renderTo(src, size.width, size.height, fmt, req.quality);
  if (req.signal?.aborted) throw new DOMException('已取消', 'AbortError');
  const blob = await embedText(rendered, fmt, aigcFields(v));
  return { blob, width: size.width, height: size.height, upscaled: size.upscaled, native: size.native };
}

export function modelOutName(photoName: string, tier: Tier, ext: 'jpg' | 'png', opts?: { unreviewedSeq?: number }, used?: Map<string, number>): string {
  const base = photoName.replace(/\.[^.]+$/, '') || '照片';
  const mid = opts?.unreviewedSeq ? `模型修图-未审-v${opts.unreviewedSeq}-${TIER_LABEL[tier]}` : `模型修图-${TIER_LABEL[tier]}`;
  let out = `${base}-${mid}.${ext}`;
  if (used) {
    const n = (used.get(out) ?? 0) + 1;
    used.set(out, n);
    if (n > 1) out = `${base}-${mid}-${n}.${ext}`;
  }
  return out;
}

/** 不经过审片，直接下载某一版（文件名带「未审」，已通过的版本按正式名） */
export async function downloadVersion(versionId: string, tier?: Tier): Promise<string> {
  const v = need(versionId);
  const t = tier ?? v.spec.out;
  const name = store.get().photos.find((p) => p.id === v.photoId)?.name ?? '照片';
  const r = await exportModel({ versionId, tier: t, type: 'image/png', quality: 0.92 });
  const file = modelOutName(name, t, 'png', v.review === 'approved' ? undefined : { unreviewedSeq: v.seq });
  download(r.blob, file);
  return file;
}

/** 整批导出模型成片。没有已通过版本的照片：skip 跳过；local 调 exportLocal（由 ExportSheet 传入现有的本机导出） */
export async function exportAllModel(
  opts: { tier: Tier; type: 'image/jpeg' | 'image/png'; ext: 'jpg' | 'png'; quality: number; missing: 'skip' | 'local'; exportLocal?: (photoId: number) => Promise<Blob | null>; localName?: (photoName: string, used: Map<string, number>) => string },
  onProgress: (index: number, total: number) => void,
  cancelled: () => boolean,
): Promise<{ ok: number; skipped: number; failed: number; cancelled: boolean; local: number }> {
  const list = store.get().photos.map((p) => ({ id: p.id, name: p.name }));
  const used = new Map<string, number>();
  let ok = 0, skipped = 0, failed = 0, local = 0;
  for (let i = 0; i < list.length; i++) {
    if (cancelled()) break;
    const p = list[i]!;
    onProgress(i + 1, list.length);
    const v = approvedVersion(p.id);
    try {
      if (v) {
        const r = await exportModel({ versionId: v.id, tier: opts.tier, type: opts.type, quality: opts.quality });
        if (cancelled()) break;
        download(r.blob, modelOutName(p.name, opts.tier, opts.ext, undefined, used));
        ok++;
      } else if (opts.missing === 'local' && opts.exportLocal) {
        const b = await opts.exportLocal(p.id);
        if (cancelled()) break;
        if (!b) { failed++; continue; }
        download(b, opts.localName ? opts.localName(p.name, used) : `${p.name.replace(/\.[^.]+$/, '')}_星绘.${opts.ext}`);
        local++;
      } else {
        skipped++;
        continue;
      }
    } catch (e) {
      console.warn(`[星绘] 导出模型成片：${p.name} 失败`, e);
      failed++;
      continue;
    }
    if (i < list.length - 1) await wait(GAP);
  }
  return { ok, skipped, failed, cancelled: cancelled(), local };
}
