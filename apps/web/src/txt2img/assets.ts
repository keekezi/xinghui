// 资产动作与过滤。元数据全量在内存（t2i.assets），筛选、搜索、分组都是纯函数；
// 改动先写库、写成功再改内存，库写不进去时抛带中文说明的错误，内存不动。
import type { AssetFilter, AssetMeta, Id, Project, StorageInfo } from './types';
import { setPrefs, t2i, toast } from './state';
import {
  dbErrorText, deleteAssets, deleteProject as dbDeleteProject, dropImages, getAssetMetas, newId, patchAssets, putAssetMetas, putProject,
} from './db';
import { releaseUrls } from './urls';

export const EMPTY_FILTER: AssetFilter = { scope: 'all', query: '', tags: [], presetId: '', templateId: '', from: 0, to: 0, downloaded: 'any' };

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------
const lower = (s: string) => s.toLowerCase();

/** 纯函数：按筛选条件过滤（输入已按时间倒序，输出保持顺序）。scope 不是 'trash' 时自动排除回收站 */
export function filterAssets(all: AssetMeta[], f: AssetFilter): AssetMeta[] {
  const terms = lower(f.query).split(/\s+/).filter(Boolean);
  const tags = f.tags.filter(Boolean);
  return all.filter((a) => {
    const trashed = a.trashedAt > 0;
    if (f.scope === 'trash') { if (!trashed) return false; }
    else {
      if (trashed) return false;
      if (f.scope === 'fav') { if (!a.favorite) return false; }
      else if (f.scope === 'none') { if (a.projectId) return false; }
      else if (f.scope !== 'all' && a.projectId !== f.scope) return false;
    }
    if (tags.length && !tags.every((t) => a.tags.includes(t))) return false;
    if (f.presetId && a.params.presetId !== f.presetId) return false;
    if (f.templateId && a.params.source?.templateId !== f.templateId) return false;
    if (f.from && a.createdAt < f.from) return false;
    if (f.to && a.createdAt > f.to) return false;
    if (f.downloaded === 'yes' && !a.downloadedAt) return false;
    if (f.downloaded === 'no' && a.downloadedAt) return false;
    if (terms.length) {
      // 搜提示词、标题、标签、备注；多个词全部命中才算
      const hay = lower(`${a.params.prompt}\n${a.title}\n${a.tags.join('\n')}\n${a.note}`);
      if (!terms.every((t) => hay.includes(t))) return false;
    }
    return true;
  });
}

const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** 纯函数：按本地日期分组，给网格用。label 是「今天」「昨天」「11月15日」，跨年的带年份 */
export function groupByDay(list: AssetMeta[]): { day: string; label: string; items: AssetMeta[] }[] {
  const now = new Date();
  const today = dayOf(now.getTime());
  const yesterday = dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12).getTime());
  const out: { day: string; label: string; items: AssetMeta[] }[] = [];
  const index = new Map<string, number>();
  for (const a of list) {
    const day = dayOf(a.createdAt);
    let i = index.get(day);
    if (i === undefined) {
      const d = new Date(a.createdAt);
      const label = day === today ? '今天' : day === yesterday ? '昨天'
        : d.getFullYear() === now.getFullYear() ? `${d.getMonth() + 1}月${d.getDate()}日` : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
      i = out.push({ day, label, items: [] }) - 1;
      index.set(day, i);
    }
    out[i]!.items.push(a);
  }
  return out;
}

/** 纯函数：所有用过的标签及数量，按数量倒序（回收站里的不算） */
export function tagCounts(all: AssetMeta[]): { tag: string; count: number }[] {
  const m = new Map<string, number>();
  for (const a of all) {
    if (a.trashedAt > 0) continue;
    for (const t of a.tags) m.set(t, (m.get(t) ?? 0) + 1);
  }
  return [...m.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh'));
}

/** 纯函数：「N 天前且未收藏、未进回收站、还有底片」的资产 id */
export function slimCandidatesOf(all: AssetMeta[], days: number, now = Date.now()): Id[] {
  const limit = now - Math.max(0, days) * 86400000;
  return all.filter((a) => a.hasImage && !a.favorite && a.trashedAt === 0 && a.createdAt < limit).map((a) => a.id);
}

export function assetById(id: Id): AssetMeta | undefined {
  return t2i.get().assets.find((a) => a.id === id);
}

// ---------------------------------------------------------------------------
// 筛选与多选
// ---------------------------------------------------------------------------
/** 上一次点的那张：Shift 连选从它算起 */
let anchor: Id | null = null;

export function setFilter(patch: Partial<AssetFilter>): void {
  t2i.set((s) => ({ filter: { ...s.filter, ...patch } }));
}

/** 点选。additive 为真（Ctrl/⌘ 点或勾选框）时在已选里加减这一张；否则只选这一张 */
export function select(id: Id, additive: boolean): void {
  const cur = t2i.get().selection;
  anchor = id;
  if (additive) t2i.set({ selection: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id] });
  else t2i.set({ selection: [id] });
}

/** Shift 连选：从上一次点的那张到这张，范围按 visible 的顺序。已选的保留 */
export function selectRange(id: Id, visible: AssetMeta[]): void {
  const to = visible.findIndex((a) => a.id === id);
  const from = anchor ? visible.findIndex((a) => a.id === anchor) : -1;
  if (to < 0) return;
  if (from < 0) { select(id, true); return; }
  const [lo, hi] = from < to ? [from, to] : [to, from];
  const cur = t2i.get().selection;
  const have = new Set(cur);
  const add = visible.slice(lo, hi + 1).map((a) => a.id).filter((x) => !have.has(x));
  if (add.length) t2i.set({ selection: [...cur, ...add] });
}

export function selectAll(visible: AssetMeta[]): void {
  t2i.set({ selection: visible.map((a) => a.id) });
}
export function clearSelection(): void {
  anchor = null;
  if (t2i.get().selection.length) t2i.set({ selection: [] });
}

// ---------------------------------------------------------------------------
// 改资产
// ---------------------------------------------------------------------------
function fail(doing: string, e: unknown): never {
  throw new Error(`${doing}没成功：${dbErrorText(e)}`);
}

/** 给一批资产打同一个补丁：先写库，再改内存 */
async function patchMany(ids: Id[], patch: Partial<AssetMeta>, doing: string): Promise<void> {
  if (!ids.length) return;
  try { await patchAssets(ids, patch); } catch (e) { fail(doing, e); }
  const set = new Set(ids);
  t2i.set((s) => ({ assets: s.assets.map((a) => (set.has(a.id) ? { ...a, ...patch } : a)) }));
}

/** 各张改得不一样时用：change 返回新的元数据，没变就返回原对象 */
async function mapMany(ids: Id[], change: (a: AssetMeta) => AssetMeta, doing: string): Promise<void> {
  const set = new Set(ids);
  const changed = new Map<Id, AssetMeta>();
  for (const a of t2i.get().assets) {
    if (!set.has(a.id)) continue;
    const next = change(a);
    if (next !== a) changed.set(a.id, next);
  }
  if (!changed.size) return;
  try { await putAssetMetas([...changed.values()]); } catch (e) { fail(doing, e); }
  t2i.set((s) => ({ assets: s.assets.map((a) => changed.get(a.id) ?? a) }));
}

/** 收藏开关：选中的全是收藏就全部取消，否则全部收藏 */
export async function toggleFavorite(ids: Id[]): Promise<void> {
  const set = new Set(ids);
  const picked = t2i.get().assets.filter((a) => set.has(a.id));
  if (!picked.length) return;
  const allFav = picked.every((a) => a.favorite === 1);
  await patchMany(picked.map((a) => a.id), { favorite: allFav ? 0 : 1 }, '收藏');
}

export async function moveToProject(ids: Id[], projectId: Id | ''): Promise<void> {
  if (projectId && !t2i.get().projects.some((p) => p.id === projectId)) throw new Error('这个项目已经不存在了。');
  await patchMany(ids, { projectId }, '移动');
}

const cleanTag = (t: string) => t.trim().replace(/\s+/g, ' ').slice(0, 24);

export async function addTags(ids: Id[], tags: string[]): Promise<void> {
  const add = [...new Set(tags.map(cleanTag).filter(Boolean))];
  if (!add.length) return;
  await mapMany(ids, (a) => {
    const extra = add.filter((t) => !a.tags.includes(t));
    return extra.length ? { ...a, tags: [...a.tags, ...extra] } : a;
  }, '加标签');
}

export async function removeTag(ids: Id[], tag: string): Promise<void> {
  await mapMany(ids, (a) => (a.tags.includes(tag) ? { ...a, tags: a.tags.filter((t) => t !== tag) } : a), '去标签');
}

export async function renameAsset(id: Id, title: string): Promise<void> {
  const t = title.trim().slice(0, 80);
  if (!t) throw new Error('标题不能为空。');
  await patchMany([id], { title: t }, '改标题');
}

export async function setNote(id: Id, note: string): Promise<void> {
  await patchMany([id], { note: note.slice(0, 2000) }, '写备注');
}

/** 进回收站，提示条带「撤销」。7 天后启动时自动清掉 */
export async function trash(ids: Id[]): Promise<void> {
  const set = new Set(ids);
  const live = t2i.get().assets.filter((a) => set.has(a.id) && a.trashedAt === 0).map((a) => a.id);
  if (!live.length) return;
  await patchMany(live, { trashedAt: Date.now() }, '删除');
  t2i.set((s) => ({ selection: s.selection.filter((x) => !set.has(x)) }));
  toast(`已把 ${live.length} 张移进回收站，7 天内可以恢复`, '撤销', () => { void restore(live).catch((e) => toast(e instanceof Error ? e.message : '撤销没成功')); });
}

export async function restore(ids: Id[]): Promise<void> {
  await patchMany(ids, { trashedAt: 0 }, '恢复');
}

/** 彻底删除（调用方先 askConfirm）。同时释放图片地址、清掉没人引用的参考图 */
export async function purge(ids: Id[]): Promise<void> {
  if (!ids.length) return;
  try { await deleteAssets(ids); } catch (e) { fail('彻底删除', e); }
  const set = new Set(ids);
  releaseUrls(ids);
  t2i.set((s) => ({
    assets: s.assets.filter((a) => !set.has(a.id)),
    selection: s.selection.filter((x) => !set.has(x)),
    dialog: s.dialog && s.dialog.type === 'viewer' && set.has(s.dialog.assetId) ? null : s.dialog,
  }));
  void refreshStorage();
}

export async function emptyTrash(): Promise<void> {
  await purge(t2i.get().assets.filter((a) => a.trashedAt > 0).map((a) => a.id));
}

/** 瘦身：删底片留缩略图和参数。返回释放的字节数 */
export async function slim(ids: Id[]): Promise<number> {
  const set = new Set(ids);
  const targets = t2i.get().assets.filter((a) => set.has(a.id) && a.hasImage);
  if (!targets.length) return 0;
  const tids = targets.map((a) => a.id);
  try { await dropImages(tids); } catch (e) { fail('瘦身', e); }
  // 库里已经把 hasImage 和 bytes 改好了，读回来对齐内存
  let fresh: AssetMeta[];
  try { fresh = await getAssetMetas(tids); } catch { fresh = targets.map((a) => ({ ...a, hasImage: false })); }
  const map = new Map(fresh.map((a) => [a.id, a]));
  const before = targets.reduce((n, a) => n + a.bytes, 0);
  const after = fresh.reduce((n, a) => n + a.bytes, 0);
  releaseUrls(tids);
  t2i.set((s) => ({ assets: s.assets.map((a) => map.get(a.id) ?? a) }));
  void refreshStorage();
  return Math.max(0, before - after);
}

/** 「N 天前且未收藏、未进回收站、还有底片」的资产 id：清理面板用 */
export function slimCandidates(days: number): Id[] {
  return slimCandidatesOf(t2i.get().assets, days);
}

// ---------------------------------------------------------------------------
// 项目
// ---------------------------------------------------------------------------
const cleanName = (name: string) => name.trim().replace(/\s+/g, ' ').slice(0, 40);

export async function createProject(name: string): Promise<Project> {
  const n = cleanName(name);
  if (!n) throw new Error('项目要有一个名字。');
  if (t2i.get().projects.some((p) => p.name === n)) throw new Error(`已经有一个叫「${n}」的项目了。`);
  const p: Project = { id: newId(), name: n, note: '', createdAt: Date.now() };
  try { await putProject(p); } catch (e) { fail('新建项目', e); }
  t2i.set((s) => ({ projects: [...s.projects, p] }));
  return p;
}

export async function renameProject(id: Id, name: string): Promise<void> {
  const n = cleanName(name);
  if (!n) throw new Error('项目要有一个名字。');
  const s = t2i.get();
  const old = s.projects.find((p) => p.id === id);
  if (!old) throw new Error('这个项目已经不存在了。');
  if (s.projects.some((p) => p.id !== id && p.name === n)) throw new Error(`已经有一个叫「${n}」的项目了。`);
  const next = { ...old, name: n };
  try { await putProject(next); } catch (e) { fail('改名', e); }
  t2i.set((st) => ({ projects: st.projects.map((p) => (p.id === id ? next : p)) }));
}

/** 删项目不删图：图回到未归档 */
export async function removeProject(id: Id): Promise<void> {
  const inside = t2i.get().assets.filter((a) => a.projectId === id).map((a) => a.id);
  // 先把图挪出来再删项目：中途失败时最坏是项目还在、图已回到未归档，不会有图指着一个不存在的项目
  await patchMany(inside, { projectId: '' }, '删除项目');
  try { await dbDeleteProject(id); } catch (e) { fail('删除项目', e); }
  t2i.set((s) => ({
    projects: s.projects.filter((p) => p.id !== id),
    filter: s.filter.scope === id ? { ...s.filter, scope: 'all' } : s.filter,
  }));
  if (t2i.get().prefs.currentProjectId === id) setPrefs({ currentProjectId: '' });
}

// ---------------------------------------------------------------------------
// 容量
// ---------------------------------------------------------------------------
/** 重新统计容量（入库、删除、瘦身后内部会调；面板打开时也调一次） */
export async function refreshStorage(): Promise<void> {
  const assetBytes = t2i.get().assets.reduce((n, a) => n + (a.bytes || 0), 0);
  const info: StorageInfo = { assetBytes, usage: 0, quota: 0, persisted: t2i.get().storage.persisted };
  const sm = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  // navigator.storage 只在安全上下文（https 或 localhost）里有；局域网 http 下拿不到，容量条只显示资产占用
  if (sm) {
    try {
      const est = await sm.estimate?.();
      info.usage = est?.usage ?? 0;
      info.quota = est?.quota ?? 0;
    } catch { /* 拿不到就是 0 */ }
    try { info.persisted = (await sm.persisted?.()) ?? false; } catch { /* 同上 */ }
  }
  t2i.set({ storage: info });
}

/** 申请持久存储（第一张图入库后内部调一次；面板里也可手动点）。浏览器不给或不支持返回 false */
export async function requestPersist(): Promise<boolean> {
  const sm = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  if (!sm?.persist) return false;
  let ok = false;
  try { ok = (await sm.persisted?.()) || (await sm.persist()); } catch { ok = false; }
  t2i.set((s) => ({ storage: { ...s.storage, persisted: ok } }));
  return ok;
}
