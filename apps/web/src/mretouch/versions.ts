// 版本图片仓库（方案 5.8、10.2 第 9 条）：内存里的 Blob + 对象 URL，写进「我的资产」，内存上限。
// 每一版有四个键：模型原图（裁到原片比例）、保脸成片、底图、缩略图。存进资产库的图在内存紧张时可以先放掉，要用时再读回。
import { createStore } from '../store';
import { toast, store as studio } from '../state';
import { dbErrorText, getImage as dbImage, isQuotaError, newId, patchAssets, putAsset, getAssetMetas } from '../txt2img/db';
import { makeThumb } from '../txt2img/imaging';
import { nextSeq } from '../txt2img/prefs';
import { t2i } from '../txt2img/state';
import type { AssetMeta, GenParams } from '../txt2img/types';
import { mr, patchVersion, versionById } from './store';
import type { ModelVersion } from './types';

const blobs = new Map<string, Blob>();
const urls = new Map<string, string>();
/** 图片键 → 资产 id（存进「我的资产」以后才有） */
const assetOf = new Map<string, string>();
/** 版本 → 批次号（资产的 batchId 用），runner 出版本时记下 */
const batchOf = new Map<string, string>();
const loading = new Map<string, Promise<Blob | null>>();

/** 图片有增减时加一（界面按它重新取 urlOf）：imageStore.use((s) => s.rev) */
export const imageStore = createStore({ rev: 0 });
const bump = () => imageStore.set((s) => ({ rev: s.rev + 1 }));

/** 一版的四个键（runner 出版本时用） */
export function keysFor(versionId: string): { raw: string; kept: string; base: string; thumb: string } {
  return { raw: `${versionId}:raw`, kept: `${versionId}:kept`, base: `${versionId}:base`, thumb: `${versionId}:thumb` };
}

export function putImage(key: string, blob: Blob): void {
  blobs.set(key, blob);
  const u = urls.get(key);
  if (u) { URL.revokeObjectURL(u); urls.delete(key); }
  bump();
}

/** 内存里没有时从「我的资产」读回 */
export async function getImage(key: string): Promise<Blob | null> {
  const b = blobs.get(key);
  if (b) return b;
  const id = assetOf.get(key);
  if (!id) return null;
  let p = loading.get(key);
  if (!p) {
    p = dbImage(id).then((blob) => {
      loading.delete(key);
      if (blob && assetOf.get(key) === id) { blobs.set(key, blob); bump(); }
      return blob;
    }, () => { loading.delete(key); return null; });
    loading.set(key, p);
  }
  return p;
}

/** 对象 URL：同一个键复用同一个，dropImages 时一并回收。内存里没有、但存过资产库的，先返回 null 并在后台读回（读回后 imageStore.rev 加一） */
export function urlOf(key: string): string | null {
  const u = urls.get(key);
  if (u) return u;
  const b = blobs.get(key);
  if (b) {
    const url = URL.createObjectURL(b);
    urls.set(key, url);
    return url;
  }
  if (assetOf.has(key)) void getImage(key);
  return null;
}

export function dropImages(keys: readonly string[]): void {
  let changed = false;
  for (const k of keys) {
    const u = urls.get(k);
    if (u) { URL.revokeObjectURL(u); urls.delete(k); }
    if (blobs.delete(k)) changed = true;
    assetOf.delete(k);
    loading.delete(k);
    const vid = k.slice(0, k.lastIndexOf(':'));
    if (vid) batchOf.delete(vid);
  }
  if (changed) bump();
}

/** runner 出版本时记下批次号 */
export function noteBatch(versionId: string, batchId: string): void {
  batchOf.set(versionId, batchId);
}

/**
 * 内存上限：非当前张只留已通过版本和最新一版的大图；其余的大图（模型原图、保脸成片）只要存过资产库就先放掉，要用时再读回。
 * 资产库关着时不放（放了就找不回来），由 store 的 6 版上限兜底。底图与缩略图很小，一直留着。
 */
export function trimMemory(currentPhotoId: number): void {
  let changed = false;
  for (const [id, p] of Object.entries(mr.get().photos)) {
    if (Number(id) === currentPhotoId) continue;
    const latest = p.versions[p.versions.length - 1]?.id;
    for (const v of p.versions) {
      if (v.id === latest || v.id === p.approvedVersionId) continue;
      for (const k of [v.rawKey, v.keptKey]) {
        if (!k || !assetOf.has(k) || !blobs.has(k)) continue;
        const u = urls.get(k);
        if (u) { URL.revokeObjectURL(u); urls.delete(k); }
        blobs.delete(k);
        changed = true;
      }
    }
  }
  if (changed) bump();
}

/** 内存里现在有几张图、多少字节（调试与测试读） */
export function memoryInfo(): { images: number; bytes: number; urls: number; saved: number } {
  let bytes = 0;
  for (const b of blobs.values()) bytes += b.size;
  return { images: blobs.size, bytes, urls: urls.size, saved: assetOf.size };
}

function photoName(v: ModelVersion): string {
  return studio.get().photos.find((p) => p.id === v.photoId)?.name ?? v.title;
}

function paramsOf(v: ModelVersion): GenParams {
  const s = v.spec;
  return {
    prompt: v.prompt, negative: '', presetId: 'mretouch', ratio: { w: v.sourceRatio.w, h: v.sourceRatio.h }, tier: s.out, provider: s.provider, refId: null,
    source: {
      templateId: s.kind === 'recipe' ? `mretouch:${s.category}/${s.tier}/${s.style}` : `mretouch:transform/${s.transform}`,
      templateTitle: v.title, body: v.prompt, varDefs: [], vars: {}, modifiers: [],
    },
  };
}

/**
 * 把一版写进「我的资产」，返回资产 id（模型原图那一条；有保脸成片时另存一条，标签多一个「保脸」）。
 * 已经存过的图不重复存。失败返回 null 并弹提示，版本照常可以审片和导出。
 */
export async function saveToAssets(versionId: string): Promise<string | null> {
  const v = versionById(versionId);
  if (!v) return null;
  const batchId = `mretouch-${batchOf.get(versionId) ?? 'single'}`;
  const params = paramsOf(v);
  const title = photoName(v);
  const approved = v.review === 'approved';
  const added: AssetMeta[] = [];
  try {
    for (const [key, tags] of [[v.rawKey, ['模型修图']], [v.keptKey, ['模型修图', '保脸']]] as const) {
      if (!key || assetOf.has(key)) continue;
      const blob = blobs.get(key);
      if (!blob) continue;
      const thumb = await makeThumb(blob);
      const meta: AssetMeta = {
        id: newId(), seq: nextSeq(), createdAt: Date.now(), batchId, params, title, note: '',
        width: v.width, height: v.height, native: { width: v.native.width, height: v.native.height },
        model: v.model, provider: v.provider, fallback: v.fallback, ms: v.ms,
        bytes: blob.size + thumb.size, hasImage: true, favorite: 0, projectId: '',
        tags: approved ? [...tags, '已通过'] : [...tags], trashedAt: 0, downloadedAt: 0,
      };
      await putAsset(meta, blob, thumb);
      assetOf.set(key, meta.id);
      added.push(meta);
    }
  } catch (e) {
    if (added.length) t2i.set((s) => ({ assets: [...added.reverse(), ...s.assets] }));
    const why = isQuotaError(e) ? '空间不足' : dbErrorText(e);
    toast(`这一版没能存进我的资产（${why}），请尽快导出。`);
    return assetOf.get(v.rawKey) ?? null;
  }
  if (added.length) t2i.set((s) => ({ assets: [...added.reverse(), ...s.assets] }));
  const id = assetOf.get(v.rawKey) ?? null;
  if (id && versionById(versionId)?.assetId !== id) patchVersion(versionId, { assetId: id });
  return id;
}

/** 通过 / 撤销通过：给这一版存过的资产补上或去掉「已通过」标签 */
export async function tagApproved(versionId: string, approved: boolean): Promise<void> {
  const v = versionById(versionId);
  if (!v) return;
  const ids = [v.rawKey, v.keptKey].map((k) => (k ? assetOf.get(k) : undefined)).filter((x): x is string => !!x);
  if (!ids.length) return;
  try {
    const metas = await getAssetMetas(ids);
    for (const m of metas) {
      const has = m.tags.includes('已通过');
      if (has === approved) continue;
      const tags = approved ? [...m.tags, '已通过'] : m.tags.filter((t) => t !== '已通过');
      await patchAssets([m.id], { tags });
      t2i.set((s) => ({ assets: s.assets.map((a) => (a.id === m.id ? { ...a, tags } : a)) }));
    }
  } catch (e) {
    console.warn('[星绘] 模型修图：资产标签没改成', e);
  }
}
