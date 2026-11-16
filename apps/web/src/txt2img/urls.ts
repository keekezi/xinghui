// 图片地址缓存与钩子。所有 URL.createObjectURL 都从这里走，淘汰和删除时统一 revoke，不让地址越攒越多。
//   - 缩略图：最多留 400 个没人用的，按最近使用淘汰
//   - 底片与放大图：最多留 6 个没人用的（4K 的 PNG 一张十几兆，不能多留）
//   - 正在被组件显示的地址（钩子挂载期间）不会被淘汰
import { useEffect, useState } from 'react';
import type { Tier } from '../api';
import type { Id } from './types';
import { getImage, getThumb } from './db';
import { renderTo, sizeAtTier } from './imaging';
import { t2i } from './state';

interface Entry { url: string | null; slim: boolean }

class UrlCache {
  private map = new Map<string, Entry & { last: number }>();
  private loading = new Map<string, Promise<void>>();
  private pins = new Map<string, number>();
  private subs = new Map<string, Set<() => void>>();
  private tick = 0;

  constructor(private max: number, private loader: (key: string) => Promise<{ blob: Blob | null; slim: boolean }>) {}

  peek(key: string): Entry | undefined {
    const e = this.map.get(key);
    if (e) e.last = ++this.tick;
    return e;
  }

  /** 读进来并缓存。读失败时记成「没有图」，不反复重试 */
  load(key: string): Promise<void> {
    if (this.map.has(key)) return Promise.resolve();
    let p = this.loading.get(key);
    if (!p) {
      p = this.loader(key)
        .catch(() => ({ blob: null, slim: false }))
        .then((r) => {
          // 读的过程中被 drop 过（资产删了、瘦身了）：这份结果作废
          if (this.loading.get(key) !== p) return;
          this.loading.delete(key);
          this.map.set(key, { url: r.blob ? URL.createObjectURL(r.blob) : null, slim: r.slim, last: ++this.tick });
          this.evict();
        });
      this.loading.set(key, p);
    }
    return p;
  }

  pin(key: string) { this.pins.set(key, (this.pins.get(key) ?? 0) + 1); }
  unpin(key: string) {
    const n = (this.pins.get(key) ?? 0) - 1;
    if (n > 0) this.pins.set(key, n); else { this.pins.delete(key); this.evict(); }
  }

  /** 订阅某个键被作废（drop）的通知：正在显示它的组件据此重新读 */
  watch(key: string, cb: () => void): () => void {
    let set = this.subs.get(key);
    if (!set) this.subs.set(key, (set = new Set()));
    set.add(cb);
    return () => {
      set!.delete(cb);
      if (!set!.size) this.subs.delete(key);
    };
  }

  /** 作废符合条件的键：revoke 地址，并通知正在显示它的组件 */
  drop(match: (key: string) => boolean) {
    for (const key of [...this.map.keys()]) {
      if (!match(key)) continue;
      const e = this.map.get(key)!;
      if (e.url) URL.revokeObjectURL(e.url);
      this.map.delete(key);
    }
    for (const key of [...this.loading.keys()]) if (match(key)) this.loading.delete(key);
    for (const [key, set] of [...this.subs]) if (match(key)) for (const cb of [...set]) cb();
  }

  private evict() {
    let free = 0;
    for (const key of this.map.keys()) if (!this.pins.has(key)) free++;
    if (free <= this.max) return;
    const idle = [...this.map.entries()].filter(([key]) => !this.pins.has(key)).sort((a, b) => a[1].last - b[1].last);
    for (const [key, e] of idle) {
      if (free <= this.max) break;
      if (e.url) URL.revokeObjectURL(e.url);
      this.map.delete(key);
      free--;
    }
  }
}

const thumbs = new UrlCache(400, async (id) => ({ blob: await getThumb(id), slim: false }));

const SEP = '|';
const imageKey = (id: Id, tier: Tier | '') => `${id}${SEP}${tier}`;

const images = new UrlCache(6, async (key) => {
  const at = key.lastIndexOf(SEP);
  const id = key.slice(0, at);
  const tier = key.slice(at + 1) as Tier | '';
  const asset = t2i.get().assets.find((a) => a.id === id);
  const master = asset && !asset.hasImage ? null : await getImage(id);
  // 已瘦身（或底片读不到）：退回缩略图，并告诉界面这是「仅存参数」
  if (!master) return { blob: await getThumb(id), slim: true };
  if (!tier || !asset) return { blob: master, slim: false };
  const size = sizeAtTier(asset, tier);
  if (!size.upscaled) return { blob: master, slim: false };
  try {
    return { blob: await renderTo(master, size.width, size.height, 'png', 1), slim: false };
  } catch {
    // 放大失败（多半是画布尺寸超了这台电脑的上限）：先给底片看
    return { blob: master, slim: false };
  }
});

/** 让组件在缓存就绪或作废时重渲染：返回当前的缓存项 */
function useCached(cache: UrlCache, key: string | null): Entry | undefined {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const again = () => { if (alive) bump((n) => n + 1); };
    const ensure = () => { void cache.load(key).then(again); };
    cache.pin(key);
    const off = cache.watch(key, () => { again(); ensure(); });
    if (!cache.peek(key)) ensure();
    return () => {
      alive = false;
      off();
      cache.unpin(key);
    };
  }, [cache, key]);
  return key ? cache.peek(key) : undefined;
}

/** 缩略图地址。内部缓存 object URL，最多留 400 个，按最近使用淘汰并 revoke。没读到前返回 null */
export function useThumbUrl(id: Id | null): string | null {
  return useCached(thumbs, id)?.url ?? null;
}

/**
 * 底片或按档位放大后的图的地址。tier 不传是底片。内部最多留 6 个。
 * loading 为真时 url 可能是底片（先看着，放大好了再换）。已瘦身的资产返回缩略图并 slim 为真。
 */
export function useImageUrl(id: Id | null, tier?: Tier): { url: string | null; loading: boolean; slim: boolean } {
  // 这一档不用放大时直接用底片那一份，不重复占内存
  const asset = id ? t2i.get().assets.find((a) => a.id === id) : undefined;
  const needsRender = !!(id && tier && tier !== '1k' && asset && asset.hasImage && sizeAtTier(asset, tier).upscaled);
  const masterKey = id ? imageKey(id, '') : null;
  const master = useCached(images, masterKey);
  const scaled = useCached(images, needsRender && id && tier ? imageKey(id, tier) : null);
  if (!id) return { url: null, loading: false, slim: false };
  if (needsRender) {
    if (scaled) return { url: scaled.url, loading: false, slim: scaled.slim };
    return { url: master?.url ?? null, loading: true, slim: master?.slim ?? false };
  }
  if (master) return { url: master.url, loading: false, slim: master.slim };
  return { url: null, loading: true, slim: false };
}

// 没入库的成片（空间不足时留在任务上的那张）
const orphans = new Map<Id, string>();

/** 没入库成片的地址（按 jobId 缓存）。任务被清掉或重试时由队列调 releaseOrphanUrl 释放 */
export function useOrphanUrl(jobId: Id | null): string | null {
  if (!jobId) return null;
  const hit = orphans.get(jobId);
  if (hit) return hit;
  const job = t2i.get().jobs.find((j) => j.id === jobId);
  if (!job?.orphan) return null;
  const url = URL.createObjectURL(job.orphan.blob);
  orphans.set(jobId, url);
  return url;
}

/** 释放没入库成片的地址 */
export function releaseOrphanUrl(jobId: Id): void {
  const url = orphans.get(jobId);
  if (!url) return;
  URL.revokeObjectURL(url);
  orphans.delete(jobId);
}

/** 资产被彻底删除（或瘦身）时调，立刻释放它的地址；还在显示它的组件会重新读 */
export function releaseUrls(ids: Id[]): void {
  if (!ids.length) return;
  const set = new Set(ids);
  thumbs.drop((key) => set.has(key));
  images.drop((key) => set.has(key.slice(0, key.lastIndexOf(SEP))));
}
