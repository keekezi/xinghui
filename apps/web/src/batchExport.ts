// 批量导出：逐张「取精修档分析（缓存里有就直接用，没有就让 Worker 算）→ 建会话（定配方、拍缩略图）→
// 按选的尺寸导出（原尺寸时在导出分辨率上重新分析与合成，见 engine.ts 的 exportPhoto）→ 触发下载 → 释放会话」，
// 同一时间只有一个会话。
// 开始前释放当前张的会话，结束（或取消）后回到原来那张并重建它的会话。
// 配方：用户动过或打开过的照片用它当前的配方；从没打开过的按这次会话的实测算规则配方（state.ts 的 recipeForExport）。
// 浏览器对连续多次下载可能拦截：每张之间至少隔 350 ms。失败的张跳过，结束时如实报告。
import * as analyzer from './analyzer';
import { PRIO } from './analyzer';
import { device, deviceError, exportPhoto, openSession, releaseSession, renderThumb, toParams, untilCancelled } from './engine';
import { getFile, patchItem, recipeForExport, resumeAfterExport, store, suspendForExport, wait } from './state';

/** 每两次下载之间的间隔（毫秒）。低于 300 时部分浏览器会把后面的下载当成骚扰拦掉 */
const GAP = 350;

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** 导出的文件名：原名去扩展名 + 「_星绘」。同一批里重名的依次加 -2、-3 */
export function outName(name: string, ext: string, used?: Map<string, number>) {
  const base = name.replace(/\.[^.]+$/, '');
  let out = `${base}_星绘.${ext}`;
  if (used) {
    const n = (used.get(out) ?? 0) + 1;
    used.set(out, n);
    if (n > 1) out = `${base}_星绘-${n}.${ext}`;
  }
  return out;
}

class Cancelled extends Error {}

export interface BatchOptions {
  type: 'image/jpeg' | 'image/png';
  ext: string;
  quality: number;
  /** 长边上限；空为各张的原尺寸（受这台电脑的上限限制） */
  maxEdge?: number;
}
export interface BatchResult { ok: number; failed: number; cancelled: boolean }

/**
 * 导出这一批的全部照片。
 * @param onProgress 开始处理第 index 张（从 1 数）时回调
 * @param cancelled 返回 true 表示用户取消：在途的那张不再下载，后面的不再开始
 */
export async function exportAll(opts: BatchOptions, onProgress: (index: number, total: number) => void, cancelled: () => boolean, onFrac?: (f: number) => void): Promise<BatchResult> {
  suspendForExport();
  const list = store.get().photos.map((p) => ({ id: p.id, name: p.name, recipe: p.recipe }));
  const used = new Map<string, number>();
  let ok = 0;
  let failed = 0;
  try {
    for (let i = 0; i < list.length; i++) {
      if (cancelled()) break;
      const p = list[i]!;
      onProgress(i + 1, list.length);
      const file = getFile(p.id);
      if (!file) {
        failed++;
        continue;
      }
      const was = store.get().photos.find((x) => x.id === p.id)?.status ?? 'waiting';
      patchItem(p.id, { status: 'working' });
      let blob: Blob | null = null;
      let thumb: Promise<Blob | null> | null = null;
      try {
        const prof = device();
        if (!prof) throw deviceError();
        analyzer.configure(prof.previewEdge, prof.fullEdge);
        // 等 Worker 分析时每 100 ms 查一次取消（取消了就不等了，抛出后由下面按「已取消」处理）
        const a = await untilCancelled(analyzer.want(p.id, file, 'full', PRIO.export), cancelled);
        if (cancelled()) throw new Cancelled();
        const session = openSession(a, p.id);
        try {
          // 等 GPU 读回的每一轮都查取消；放在 try 里，出错或取消时会话也照常释放
          await session.measureAsync({ cancelled });
          // 从没打开过的照片也按它自己的规则配方导出（不是固定的默认值）
          const params = toParams(recipeForExport(p.id, session) ?? p.recipe);
          const r = await exportPhoto({ key: p.id, file, params, maxEdge: opts.maxEdge, type: opts.type, quality: opts.quality, session, onProgress: onFrac, cancelled });
          blob = r.blob;
          thumb = renderThumb(session, params);
          patchItem(p.id, { status: 'ready', report: session.report });
        } finally {
          releaseSession(session);
        }
      } catch (e) {
        if (e instanceof Cancelled || cancelled()) {
          patchItem(p.id, { status: was });
          break;
        }
        console.warn(`[星绘] 批量导出：${p.name} 失败`, e);
        patchItem(p.id, { status: 'failed' });
        failed++;
        continue;
      }
      // 顺手把成片缩略图换成这次导出的配方
      void thumb?.then((b) => {
        const item = store.get().photos.find((x) => x.id === p.id);
        if (!b || !item) return;
        if (item.done) URL.revokeObjectURL(item.done);
        patchItem(p.id, { done: URL.createObjectURL(b) });
      });
      if (cancelled() || !blob) break; // 在途的这张不再下载
      download(blob, outName(p.name, opts.ext, used));
      ok++;
      if (i < list.length - 1) await wait(GAP);
    }
  } finally {
    resumeAfterExport();
  }
  return { ok, failed, cancelled: cancelled() };
}
