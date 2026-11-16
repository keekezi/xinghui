// 准备底图（方案 1.5、5.2）：发给模型的那张图。
//   原片：原照片按 EXIF 摆正后缩到长边 2048 的 JPEG。
//   本机成片：当前张用当前会话渲染（与 AI 生图原来的做法相同）；批量时先 prepareLocalBases 统一预渲染
//     （仿照批量导出：暂时释放当前会话，逐张渲染，全部完成后恢复当前张），显卡同一时间只有一个会话。
//   本机成片渲染失败、或非当前张没有预渲染：改发原片，并在版本上标「这次发的是原片」（fellBack）。
// 另外在这里把比对素材的来源（guard.ts 的 guardEnv）接到修图台的照片与分析器上：guard.ts 自己保持纯净，Node 里也能测。
import { PREVIEW_LONG_EDGE } from '@xinghui/engine';
import { shrinkToJpeg } from '../api';
import * as analyzer from '../analyzer';
import { PRIO } from '../analyzer';
import { device, deviceError, exportPhoto, ExportCancelled, getSession, openSession, releaseSession, toParams, untilCancelled } from '../engine';
import { getFile, recipeForExport, resumeAfterExport, store, suspendForExport } from '../state';
import type { BaseKind } from './types';
import { versionById } from './store';
import { getImage } from './versions';
import { guardEnv } from './guard';

export const SEND_EDGE = 2048;
export interface BaseImage {
  blob: Blob; width: number; height: number; kind: BaseKind; fellBack: boolean;
  /** 原片摆正后的像素宽高 */
  source: { width: number; height: number };
  /**
   * 以某一版为底时，那一版的原图（无损，没有缩小、没有再压 JPEG），尺寸与 width × height 相同时才有。
   * 局部重做从它裁块、往它上面贴回，框外才能和底版本逐像素一致
   */
  exact?: Blob;
}

/** 预渲染好的本机成片（prepareBase 取用后释放） */
const prepared = new Map<number, { blob: Blob; width: number; height: number }>();
/** 原片摆正后的尺寸（解码过就记住） */
const sizes = new Map<number, { width: number; height: number }>();

/** 本机成片现在能不能用（引擎就绪、有真实照片、不在批量导出中） */
export function localAvailable(): boolean {
  const s = store.get();
  return s.engine === 'ready' && s.photos.length > 0 && !s.exporting;
}

/** 原片摆正后的像素宽高：分析器记的最准；没有就自己解码一次 */
export async function sourceSizeOf(photoId: number, file?: Blob): Promise<{ width: number; height: number }> {
  const known = analyzer.sourceSize(photoId) ?? sizes.get(photoId);
  if (known) return known;
  const f = file ?? getFile(photoId);
  if (!f) throw new Error('找不到这张照片');
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(f, { imageOrientation: 'from-image' });
  } catch {
    bmp = await createImageBitmap(f);
  }
  const s = { width: bmp.width, height: bmp.height };
  bmp.close();
  sizes.set(photoId, s);
  return s;
}

async function originalBase(photoId: number, file: Blob, fellBack: boolean): Promise<BaseImage> {
  const source = await sourceSizeOf(photoId, file);
  const small = await shrinkToJpeg(file, SEND_EDGE);
  return { blob: small.blob, width: small.width, height: small.height, kind: 'original', fellBack, source };
}

const abortErr = () => new DOMException('已取消', 'AbortError');

/** 取一张照片的底图。local：当前张用当前会话渲染；非当前张必须先经 prepareLocalBases 预渲染 */
export async function prepareBase(photoId: number, kind: BaseKind, signal?: AbortSignal): Promise<BaseImage> {
  const file = getFile(photoId);
  if (!file) throw new Error('找不到这张照片的原片');
  if (signal?.aborted) throw abortErr();
  if (kind === 'original') return originalBase(photoId, file, false);
  const pre = prepared.get(photoId);
  if (pre) {
    prepared.delete(photoId);
    return { ...pre, kind: 'local', fellBack: false, source: await sourceSizeOf(photoId, file) };
  }
  const s = store.get();
  if (s.currentId === photoId && localAvailable()) {
    try {
      const r = await exportPhoto({
        key: photoId, file, params: toParams(s), maxEdge: SEND_EDGE, type: 'image/jpeg', quality: 0.92,
        session: getSession(s.engineId), cancelled: () => !!signal?.aborted || store.get().currentId !== photoId,
      });
      sizes.set(photoId, { width: r.srcWidth, height: r.srcHeight });
      return { blob: r.blob, width: r.width, height: r.height, kind: 'local', fellBack: false, source: { width: r.srcWidth, height: r.srcHeight } };
    } catch (e) {
      if (signal?.aborted) throw abortErr();
      if (!(e instanceof ExportCancelled)) console.warn('[星绘] 模型修图：本机成片渲染失败，改发原片', e);
    }
  }
  return originalBase(photoId, file, true);
}

/** 批量预渲染本机成片（暂时释放当前会话，逐张渲染后恢复）。结果放在内存，prepareBase 取用后释放 */
export async function prepareLocalBases(photoIds: readonly number[], onProgress: (done: number, total: number) => void, cancelled: () => boolean): Promise<void> {
  if (!photoIds.length) return;
  suspendForExport();
  let done = 0;
  try {
    for (const id of photoIds) {
      if (cancelled()) break;
      const file = getFile(id);
      if (file) {
        try {
          const prof = device();
          if (!prof) throw deviceError();
          analyzer.configure(prof.previewEdge, prof.fullEdge);
          const a = await untilCancelled(analyzer.want(id, file, 'full', PRIO.export), cancelled);
          const session = openSession(a, id);
          try {
            await session.measureAsync({ cancelled });
            const item = store.get().photos.find((p) => p.id === id);
            const recipe = recipeForExport(id, session) ?? item?.recipe;
            if (!recipe) throw new Error('这张照片没有本机配方');
            const r = await exportPhoto({ key: id, file, params: toParams(recipe), maxEdge: SEND_EDGE, type: 'image/jpeg', quality: 0.92, session, cancelled });
            prepared.set(id, { blob: r.blob, width: r.width, height: r.height });
            sizes.set(id, { width: r.srcWidth, height: r.srcHeight });
          } finally {
            releaseSession(session);
          }
        } catch (e) {
          if (cancelled()) break;
          // 这一张渲染不了：prepareBase 会改发原片并标明
          console.warn(`[星绘] 模型修图：第 ${id} 张的本机成片预渲染失败，改发原片`, e);
        }
      }
      done++;
      onProgress(done, photoIds.length);
    }
  } finally {
    resumeAfterExport();
  }
}

/** 预渲染了却没用上（任务取消、照片移除）：释放 */
export function dropPrepared(photoId?: number): void {
  if (photoId === undefined) prepared.clear();
  else prepared.delete(photoId);
}

/** 以某一版的展示图为底（在这一版上继续、局部重做） */
export async function baseFromVersion(versionId: string): Promise<BaseImage> {
  const v = versionById(versionId);
  if (!v) throw new Error('底版本已经不在了');
  const key = v.show === 'kept' && v.keptKey ? v.keptKey : v.rawKey;
  const blob = await getImage(key);
  if (!blob) throw new Error('底版本的图片已经释放，也没能从「我的资产」读回');
  const small = await shrinkToJpeg(blob, SEND_EDGE);
  const exact = small.width === v.width && small.height === v.height ? blob : undefined;
  return { blob: small.blob, width: small.width, height: small.height, kind: v.base, fellBack: false, source: { width: v.sourceRatio.w, height: v.sourceRatio.h }, exact };
}

// ———— 比对素材的来源：修图台的照片 + 分析器（Worker 里用 CPU 算，没有显卡也能跑） ————
guardEnv.file = (photoId) => getFile(photoId);
guardEnv.analysis = async (photoId, file) => {
  // 没有显卡时修图台从来没给分析器定过长边：按方案 4.2 用预览档 1024、精修档 1536
  if (!device()) analyzer.configure(PREVIEW_LONG_EDGE, 1536);
  const a = analyzer.cached(photoId, 'full') ?? analyzer.cached(photoId, 'preview') ?? (await analyzer.want(photoId, file, 'preview', PRIO.export));
  return { width: a.width, height: a.height, heal: a.heal, faceBox: a.faceBox ?? null };
};
