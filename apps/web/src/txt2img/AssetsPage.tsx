// 「我的资产」页：侧栏（范围、项目、标签、回收站、容量）+ 工具条（搜索、筛选、批量操作）+ 按天分组的网格。
import { useEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { setFilter, EMPTY_FILTER, clearSelection, refreshStorage, selectAll } from './assets';
import { shell } from '../shell';
import { openDialog, setTab, t2i } from './state';
import type { AssetMeta } from './types';
import { activeFilterCount, assetView, trashWithCatch, visibleAssets } from './AssetCard';
import { AssetGrid } from './AssetGrid';
import { AssetSidebar } from './AssetSidebar';
import { AssetToolbar } from './AssetToolbar';
import { Empty, hasOpenDialog } from './ui';
import './assets.css';

function EmptyState({ total }: { total: number }): ReactNode {
  const filter = t2i.use((s) => s.filter);
  const tier = assetView.use((s) => s.tier);
  const category = assetView.use((s) => s.category);
  const projects = t2i.use((s) => s.projects);
  const narrowed = !!filter.query.trim() || activeFilterCount(filter, { tier, category }) > 0;
  const clear = () => { setFilter({ ...EMPTY_FILTER, scope: filter.scope }); assetView.set({ tier: '', category: '' }); };

  if (narrowed) return <Empty icon="search" title="没有符合条件的图" desc="换个词，或者把筛选条件放宽一点。" action={{ label: '清除搜索和筛选', onClick: clear }} />;
  if (filter.scope === 'trash') return <Empty icon="trash" title="回收站是空的" desc="删掉的图会在这里留 7 天，期间可以恢复。" action={{ label: '回到全部', onClick: () => setFilter({ scope: 'all' }) }} />;
  if (total === 0) return <Empty icon="image" title="还没有图" desc="出的每一张图都会自动存到这里，刷新、关掉浏览器都还在。" action={{ label: '去创作', onClick: () => setTab('create') }} />;
  if (filter.scope === 'fav') return <Empty icon="star" title="还没有收藏" desc="在图上点星标，或者看大图时按 F，挑中的图会集中在这里。" action={{ label: '看全部', onClick: () => setFilter({ scope: 'all' }) }} />;
  if (filter.scope === 'none') return <Empty icon="folder" title="没有未归档的图" desc="所有图都已经放进项目了。" action={{ label: '看全部', onClick: () => setFilter({ scope: 'all' }) }} />;
  if (filter.scope !== 'all') {
    const p = projects.find((x) => x.id === filter.scope);
    return <Empty icon="folder" title={`「${p?.name ?? '这个项目'}」里还没有图`} desc="在「全部」里选中图片，点「移动到」，或者直接拖到左边的项目名上。" action={{ label: '看全部', onClick: () => setFilter({ scope: 'all' }) }} />;
  }
  return <Empty icon="image" title="还没有图" action={{ label: '去创作', onClick: () => setTab('create') }} />;
}

export function AssetsPage(): ReactNode {
  const assets = t2i.use((s) => s.assets);
  const filter = t2i.use((s) => s.filter);
  const sideOpen = t2i.use((s) => s.ui.assetSideOpen);
  const ready = t2i.use((s) => s.ready);
  const tier = assetView.use((s) => s.tier);
  const category = assetView.use((s) => s.category);
  const drawer = assetView.use((s) => s.drawer);

  const visible = useMemo(() => visibleAssets(assets, filter, tier, category), [assets, filter, tier, category]);
  const total = useMemo(() => assets.reduce((n, a) => n + (a.trashedAt ? 0 : 1), 0), [assets]);

  // 进页面时重新统计一次容量；离开时放掉多选
  useEffect(() => {
    refreshStorage().catch(() => { /* 统计不了不影响使用 */ });
    return () => { try { clearSelection(); } catch { /* 底座还没就绪 */ } };
  }, []);

  // 项目被删掉后，范围退回「全部」
  useEffect(() => {
    const sc = filter.scope;
    if (sc === 'all' || sc === 'fav' || sc === 'none' || sc === 'trash') return;
    if (ready && !t2i.get().projects.some((p) => p.id === sc)) setFilter({ scope: 'all' });
  }, [filter.scope, ready]);

  // 资产页的快捷键：Ctrl/⌘ + A 全选当前筛选结果，Delete 把选中的移到回收站，Esc 取消多选
  const visRef = useRef<AssetMeta[]>(visible);
  visRef.current = visible;
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || hasOpenDialog() || t2i.get().tab !== 'assets' || t2i.get().dialog || shell.get().view !== 'create' || shell.get().settingsOpen) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      const sel = t2i.get().selection;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        selectAll(visRef.current);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && sel.length && t2i.get().filter.scope !== 'trash') {
        e.preventDefault();
        void trashWithCatch(sel).then(() => clearSelection());
      } else if (e.key === 'Escape' && sel.length) {
        e.preventDefault();
        clearSelection();
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  return (
    <div className={`t2i-assets ${sideOpen ? 'has-side' : ''} ${drawer ? 'has-drawer' : ''}`}>
      <AssetSidebar />
      <button type="button" className="t2i-assets-scrim" aria-label="收起侧栏" tabIndex={drawer ? 0 : -1} onClick={() => assetView.set({ drawer: false })} />
      <div className="t2i-assets-main">
        <AssetToolbar visible={visible} />
        {!ready ? (
          <div className="t2i-assets-loading" aria-label="正在读取资产"><i /><i /><i /><i /><i /><i /><i /><i /></div>
        ) : visible.length ? (
          <AssetGrid key={`${filter.scope}|${filter.query}|${filter.tags.join(',')}|${filter.presetId}|${filter.templateId}|${filter.from}|${filter.to}|${filter.downloaded}|${tier}|${category}`} items={visible} />
        ) : (
          <div className="t2i-assets-empty"><EmptyState total={total} /></div>
        )}
        {total >= 200 && filter.scope === 'all' && (
          <button type="button" className="t2i-assets-backup" onClick={() => openDialog({ type: 'storage' })}>图都存在这台电脑的浏览器里，清浏览数据会一起清掉。点这里导出一份备份。</button>
        )}
      </div>
    </div>
  );
}
