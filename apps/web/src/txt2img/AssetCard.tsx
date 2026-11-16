// 资产卡片，以及包 C 各组件共用的几样东西：资产页的附加筛选（档位、分类）、对一张资产的常用动作、懒加载钩子。
// 共用部分放在这里是因为本文件只依赖底座和 ui.tsx，别的组件引它不会绕圈。
import { memo, useEffect, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, MouseEvent, ReactNode } from 'react';
import type { Tier } from '../api';
import { TIER_LABEL } from '../api';
import { createStore } from '../store';
import { loadFile } from '../state';
import { setView } from '../shell';
import type { AssetFilter, AssetMeta, Id } from './types';
import { closeDialog, loadParams, openDialog, setReference, setTab, t2i, toast } from './state';
import { filterAssets, purge, restore, toggleFavorite, trash } from './assets';
import { again } from './queue';
import { getImage } from './db';
import { downloadAssets } from './exporter';
import { sizeAtTier } from './imaging';
import { useThumbUrl } from './urls';
import { categoryOf } from './library/index';
import { askConfirm } from './state';
import { Icon, IconBtn, Menu, timeText } from './ui';
import './assets.css';

// ---------------------------------------------------------------------------
// 资产页的附加筛选与界面状态（AssetFilter 里没有的两项：档位、模板分类）
// ---------------------------------------------------------------------------
export interface AssetViewState {
  /** 按生成时选的档位筛；'' 不限 */
  tier: Tier | '';
  /** 按模板所属分类筛（PromptCategory.id）；'' 不限 */
  category: string;
  /** 筛选条件那一行开没开 */
  filtersOpen: boolean;
  /** 窄屏下侧栏抽屉开没开 */
  drawer: boolean;
}
export const assetView = createStore<AssetViewState>({ tier: '', category: '', filtersOpen: false, drawer: false });

/** 当前筛选结果：底座的 filterAssets 再叠上档位与分类 */
export function visibleAssets(all: AssetMeta[], filter: AssetFilter, tier: Tier | '', category: string): AssetMeta[] {
  let list = filterAssets(all, filter);
  if (tier) list = list.filter((a) => a.params.tier === tier);
  if (category) list = list.filter((a) => categoryOf(a.params.source.templateId ?? '')?.id === category);
  return list;
}

/** 有几项筛选条件在生效（范围和搜索词不算） */
export function activeFilterCount(f: AssetFilter, v: Pick<AssetViewState, 'tier' | 'category'>): number {
  return (f.tags.length ? 1 : 0) + (f.presetId ? 1 : 0) + (f.templateId ? 1 : 0) + (f.from || f.to ? 1 : 0) + (f.downloaded !== 'any' ? 1 : 0) + (v.tier ? 1 : 0) + (v.category ? 1 : 0);
}

// ---------------------------------------------------------------------------
// 对一张资产的常用动作（卡片、大图、任务卡片都用）
// ---------------------------------------------------------------------------
const say = (e: unknown, fallback: string) => toast(e instanceof Error && e.message ? e.message : fallback);

/** 再来一张：同参数再排 n 张 */
export async function oneMore(asset: AssetMeta, n = 1): Promise<void> {
  try {
    const k = await again(asset.params, n);
    if (k > 0) toast(`已加入队列：${k} 张`);
  } catch (e) { say(e, '没能加入队列'); }
}

/** 微调重生成 / 复用提示词：全部参数回填编辑器并回到创作页 */
export async function reuseParams(asset: AssetMeta): Promise<void> {
  try {
    await loadParams(asset.params, true);
    closeDialog();
    setTab('create');
    toast('参数已回填，改完再点生成');
  } catch (e) { say(e, '没能回填参数'); }
}

/** 以图再生：这张图当参考图，提示词沿用 */
export async function regenFromImage(asset: AssetMeta): Promise<void> {
  try {
    const blob = asset.hasImage ? await getImage(asset.id) : null;
    if (!blob) { toast('这张只剩参数，没有底片可当参考图'); return; }
    await loadParams(asset.params, false);
    await setReference(blob, `${asset.title || '参考图'}.png`);
    closeDialog();
    setTab('create');
    toast('已设为参考图，提示词沿用');
  } catch (e) { say(e, '没能设为参考图'); }
}

/** 送去修图工作台 */
export async function sendToRetouch(asset: AssetMeta): Promise<void> {
  try {
    const blob = asset.hasImage ? await getImage(asset.id) : null;
    if (!blob) { toast('这张只剩参数，没有底片可修'); return; }
    loadFile(new File([blob], `${asset.title || '文生图'}.png`, { type: blob.type || 'image/png' }));
    closeDialog();
    setView('retouch');
  } catch (e) { say(e, '没能送去修图'); }
}

/** 按上次的导出设置直接下载（不开面板） */
export async function quickDownload(ids: Id[]): Promise<void> {
  if (!ids.length) return;
  try {
    const r = await downloadAssets(ids, t2i.get().prefs.exportOptions);
    const parts = [`已下载 ${r.ok} 张`];
    if (r.skipped) parts.push(`${r.skipped} 张只剩参数已跳过`);
    if (r.failed) parts.push(`${r.failed} 张失败`);
    toast(parts.join('，'));
  } catch (e) { say(e, '下载失败'); }
}

/** 从这张资产存一个「我的模板」（打开包 B 的模板编辑器） */
export function saveAsTemplate(asset: AssetMeta): void {
  const s = asset.params.source;
  openDialog({
    type: 'templateEditor', templateId: null,
    seed: { title: asset.title, prompt: s.body || asset.params.prompt, negative: asset.params.negative, vars: s.varDefs, tags: asset.tags.slice(0, 5) },
  });
}

export async function copyText(text: string, done = '已复制'): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    // 局域网 http 下没有 clipboard：退回老办法
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* 复制不了 */ }
    ta.remove();
    toast(ok ? done : '浏览器不让复制，请手动选中文字');
  }
}

export async function trashWithCatch(ids: Id[]): Promise<void> {
  try { await trash(ids); } catch (e) { say(e, '没能移到回收站'); }
}
export async function favWithCatch(ids: Id[]): Promise<void> {
  try { await toggleFavorite(ids); } catch (e) { say(e, '没能改收藏'); }
}
export async function restoreWithCatch(ids: Id[]): Promise<void> {
  try { await restore(ids); toast(`已恢复 ${ids.length} 张`); } catch (e) { say(e, '没能恢复'); }
}
/** 彻底删除：先确认 */
export async function purgeAsk(ids: Id[]): Promise<boolean> {
  if (!ids.length) return false;
  const ok = await askConfirm({ title: `彻底删除 ${ids.length} 张？`, body: '图片和参数都会从本机删掉，删了找不回来。', ok: '彻底删除', danger: true });
  if (!ok) return false;
  try { await purge(ids); toast(`已彻底删除 ${ids.length} 张`); return true; } catch (e) { say(e, '没能删除'); return false; }
}

/** 尺寸的如实标注：模型原生、底片、按档位查看或导出时的像素 */
export function sizeFacts(asset: AssetMeta, tier: Tier = asset.params.tier): { native: string; master: string | null; out: string; upscaled: boolean } {
  const at = sizeAtTier(asset, tier);
  const cropped = asset.width !== asset.native.width || asset.height !== asset.native.height;
  return {
    native: `${asset.native.width}×${asset.native.height}`,
    master: cropped ? `${asset.width}×${asset.height}` : null,
    out: `${at.width}×${at.height}`,
    upscaled: at.upscaled,
  };
}

export const secsText = (ms: number): string => (ms < 10000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.round(ms / 1000)} 秒`);

// ---------------------------------------------------------------------------
// 懒加载：一个共用的 IntersectionObserver，卡片进视口才去读缩略图，出视口就把地址还给缓存
// ---------------------------------------------------------------------------
const watchers = new Map<Element, (near: boolean) => void>();
let observer: IntersectionObserver | null = null;
function watch(el: Element, cb: (near: boolean) => void): () => void {
  observer ??= new IntersectionObserver((entries) => {
    for (const e of entries) watchers.get(e.target)?.(e.isIntersecting);
  }, { rootMargin: '400px 0px' });
  watchers.set(el, cb);
  observer.observe(el);
  return () => { watchers.delete(el); observer?.unobserve(el); };
}
/** 元素是否在视口附近 */
export function useNear<T extends Element>(): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(false);
  useEffect(() => (ref.current ? watch(ref.current, setNear) : undefined), []);
  return [ref, near];
}

/** 每隔 step 毫秒重渲染一次（任务卡片的秒数）。active 为假时不走表 */
export function useNow(active: boolean, step = 500): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), step);
    return () => window.clearInterval(t);
  }, [active, step]);
  return now;
}

// ---------------------------------------------------------------------------
// 资产卡片
// ---------------------------------------------------------------------------
const TRASH_KEEP_MS = 7 * 86400000;

const MENU_LIVE = [
  { id: 'again', label: '再来一张', icon: 'retry' },
  { id: 'reuse', label: '复用提示词', icon: 'edit' },
  { id: 'ref', label: '以图再生', icon: 'image' },
  { id: 'copy', label: '复制提示词', icon: 'copy' },
  { id: 'export', label: '导出设置…', icon: 'download' },
  { id: 'trash', label: '移到回收站', icon: 'trash', danger: true },
] as const;
const MENU_TRASH = [
  { id: 'restore', label: '恢复', icon: 'restore' },
  { id: 'purge', label: '彻底删除', icon: 'trash', danger: true },
] as const;

function AssetCardImpl({ asset, selected, onPick }: { asset: AssetMeta; selected: boolean; onPick: (e: MouseEvent) => void }): ReactNode {
  const [ref, near] = useNear<HTMLElement>();
  const url = useThumbUrl(near ? asset.id : null);
  // 地址换成 null 之后先留着上一张，免得滚回来时闪一下
  const last = useRef<string | null>(null);
  if (url) last.current = url;
  const picking = t2i.use((s) => s.selection.length > 0);
  // 操作按钮和菜单等鼠标或焦点到了这张再挂：一页 60 张一起出现时省掉大半的挂载开销
  const [hot, setHot] = useState(false);
  const trashed = asset.trashedAt > 0;
  const ids = [asset.id];

  const open = () => openDialog({ type: 'viewer', assetId: asset.id, scope: 'assets' });
  const click = (e: MouseEvent) => {
    if (picking || e.shiftKey || e.ctrlKey || e.metaKey) onPick(e);
    else open();
  };
  const drag = (e: DragEvent) => {
    if (trashed) { e.preventDefault(); return; }
    const sel = t2i.get().selection;
    const moving = sel.includes(asset.id) ? sel : ids;
    e.dataTransfer.setData('application/x-t2i-assets', JSON.stringify(moving));
    e.dataTransfer.effectAllowed = 'move';
  };
  const pick = (id: string) => {
    if (id === 'again') void oneMore(asset);
    else if (id === 'reuse') void reuseParams(asset);
    else if (id === 'ref') void regenFromImage(asset);
    else if (id === 'copy') void copyText(asset.params.prompt, '提示词已复制');
    else if (id === 'export') openDialog({ type: 'export', ids });
    else if (id === 'trash') void trashWithCatch(ids);
    else if (id === 'restore') void restoreWithCatch(ids);
    else if (id === 'purge') void purgeAsk(ids);
  };
  const daysLeft = trashed ? Math.max(0, Math.ceil((asset.trashedAt + TRASH_KEEP_MS - Date.now()) / 86400000)) : 0;
  const tier = asset.params.tier;

  return (
    <article
      ref={ref} className={`t2i-asset ${selected ? 'is-selected' : ''} ${asset.favorite ? 'is-fav' : ''} ${trashed ? 'is-trashed' : ''}`}
      style={{ ['--ar' as string]: asset.width / asset.height } as CSSProperties}
      draggable={!trashed} onDragStart={drag} onPointerEnter={hot ? undefined : () => setHot(true)} onFocus={hot ? undefined : () => setHot(true)}
    >
      <button type="button" className="t2i-asset-shot" onClick={click} aria-label={`${asset.title}，${timeText(asset.createdAt)}，点开看大图`}>
        {last.current ? <img src={url ?? last.current} alt="" decoding="async" draggable={false} /> : <span className="t2i-asset-ph" />}
      </button>
      <button type="button" className="t2i-asset-check" role="checkbox" aria-checked={selected} aria-label={selected ? '取消选中' : '选中'} title="选中（按住 Shift 连选）" onClick={onPick}>
        <Icon name="check" size={12} />
      </button>
      <div className="t2i-asset-marks">
        {tier !== '1k' && <span className="t2i-badge">{TIER_LABEL[tier]}</span>}
        {asset.fallback && <span className="t2i-badge is-warn" title="主模型失败后由备用模型生成">备用模型</span>}
        {!asset.hasImage && <span className="t2i-badge is-warn" title="已瘦身：只留了缩略图和参数，可按原参数重新生成">仅存参数</span>}
        {asset.downloadedAt > 0 && <span className="t2i-asset-dl" title={`已下载（${timeText(asset.downloadedAt)}）`}><Icon name="download" size={10} /></span>}
        {trashed && <span className="t2i-badge is-warn">{daysLeft} 天后清除</span>}
      </div>
      {hot && <div className="t2i-asset-acts">
        {!trashed && <IconBtn icon={asset.favorite ? 'star-fill' : 'star'} label={asset.favorite ? '取消收藏' : '收藏'} active={!!asset.favorite} className="t2i-asset-fav" onClick={() => void favWithCatch(ids)} />}
        {!trashed && <IconBtn icon="download" label="下载（按上次的导出设置）" onClick={() => void quickDownload(ids)} />}
        <Menu label="更多操作" trigger={<Icon name="more" />} items={trashed ? MENU_TRASH : MENU_LIVE} onPick={pick} />
      </div>}
      <footer className="t2i-asset-meta">
        <span className="t2i-asset-title" title={asset.title}>{asset.title || '未命名'}</span>
        <span className="t2i-asset-sub num">{timeText(asset.createdAt)} · {asset.width}×{asset.height}</span>
      </footer>
    </article>
  );
}

/** 资产卡片。onPick 由网格给稳定的函数，这里按 asset 与 selected 判断要不要重画 */
export const AssetCard = memo(AssetCardImpl, (a, b) => a.asset === b.asset && a.selected === b.selected && a.onPick === b.onPick) as (p: { asset: AssetMeta; selected: boolean; onPick: (e: MouseEvent) => void }) => ReactNode;
