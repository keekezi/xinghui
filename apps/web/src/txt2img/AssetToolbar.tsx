// 资产页工具条：搜索、筛选（分类、画幅、档位、日期、模板、是否下载）、网格密度；选中后变成批量操作条。
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { Tier } from '../api';
import { TIER_LABEL, TIERS } from '../api';
import { Btn, Segmented } from '../components/controls';
import type { AssetFilter, AssetMeta, Prefs } from './types';
import { askConfirm, openDialog, setPrefs, setUi, t2i, toast } from './state';
import { EMPTY_FILTER, clearSelection, emptyTrash, moveToProject, selectAll, setFilter } from './assets';
import { presetOf } from './presets';
import { CATEGORIES, categoryOf } from './library/index';
import { activeFilterCount, assetView, favWithCatch, purgeAsk, restoreWithCatch, trashWithCatch } from './AssetCard';
import { TagEditor } from './TagEditor';
import { Dialog, Icon, IconBtn, Menu, SearchBox, Select } from './ui';
import './assets.css';

const DAY = 86400000;
const GRID = [{ id: 's', label: '小' }, { id: 'm', label: '中' }, { id: 'l', label: '大' }] as const;
type DateMode = 'any' | 'today' | '7' | '30' | 'custom';
const DATE_OPTIONS: readonly { id: DateMode; label: string }[] = [
  { id: 'any', label: '全部时间' }, { id: 'today', label: '今天' }, { id: '7', label: '近 7 天' }, { id: '30', label: '近 30 天' }, { id: 'custom', label: '自定范围' },
];
const DL_OPTIONS: readonly { id: AssetFilter['downloaded']; label: string }[] = [
  { id: 'any', label: '下载不限' }, { id: 'no', label: '还没下载' }, { id: 'yes', label: '已下载' },
];

const dayStart = (ts = Date.now()) => { const d = new Date(ts); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const toInput = (ts: number) => { if (!ts) return ''; const d = new Date(ts); const two = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
const fromInput = (v: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v); return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : 0; };

const isNarrow = () => window.matchMedia('(max-width: 760px)').matches;

/** 筛选条件那一行 */
function Filters(): ReactNode {
  const assets = t2i.use((s) => s.assets);
  const filter = t2i.use((s) => s.filter);
  const tier = assetView.use((s) => s.tier);
  const category = assetView.use((s) => s.category);
  const [dateMode, setDateMode] = useState<DateMode>(() => (!filter.from && !filter.to ? 'any' : 'custom'));

  // 下拉里只列资产里真出现过的分类、画幅、模板
  const { cats, presets, templates } = useMemo(() => {
    const c = new Set<string>(), p = new Set<string>(), t = new Map<string, string>();
    for (const a of assets) {
      if (a.trashedAt) continue;
      p.add(a.params.presetId);
      const s = a.params.source;
      if (s.templateId) {
        t.set(s.templateId, s.templateTitle || s.templateId);
        const cat = categoryOf(s.templateId);
        if (cat) c.add(cat.id);
      }
    }
    return {
      cats: [{ id: '', label: '全部分类' }, ...CATEGORIES.filter((x) => c.has(x.id)).map((x) => ({ id: x.id, label: x.name }))],
      presets: [{ id: '', label: '全部画幅' }, ...[...p].map((id) => ({ id, label: presetOf(id).name }))],
      templates: [{ id: '', label: '全部模板' }, ...[...t.entries()].map(([id, label]) => ({ id, label }))],
    };
  }, [assets]);
  const tiers: { id: Tier | ''; label: string }[] = [{ id: '', label: '全部档位' }, ...TIERS.map((t) => ({ id: t, label: TIER_LABEL[t] }))];

  const pickDate = (m: DateMode) => {
    setDateMode(m);
    if (m === 'any') setFilter({ from: 0, to: 0 });
    else if (m === 'today') setFilter({ from: dayStart(), to: 0 });
    else if (m === '7') setFilter({ from: dayStart() - 6 * DAY, to: 0 });
    else if (m === '30') setFilter({ from: dayStart() - 29 * DAY, to: 0 });
  };
  const n = activeFilterCount(filter, { tier, category });
  const clear = () => {
    setFilter({ ...EMPTY_FILTER, scope: filter.scope, query: filter.query });
    assetView.set({ tier: '', category: '' });
    setDateMode('any');
  };

  return (
    <div className="t2i-atb-filters">
      <Select label="模板分类" value={category} options={cats} onChange={(v) => assetView.set({ category: v })} />
      <Select label="画幅" value={filter.presetId} options={presets} onChange={(v) => setFilter({ presetId: v })} />
      <Select label="档位" value={tier} options={tiers} onChange={(v) => assetView.set({ tier: v })} />
      <Select label="日期" value={!filter.from && !filter.to ? 'any' : dateMode} options={DATE_OPTIONS} onChange={pickDate} />
      {dateMode === 'custom' && (
        <span className="t2i-atb-dates">
          <input type="date" className="t2i-input" aria-label="开始日期" value={toInput(filter.from)} max={toInput(filter.to) || undefined} onChange={(e) => setFilter({ from: fromInput(e.target.value) })} />
          <span>到</span>
          <input type="date" className="t2i-input" aria-label="结束日期" value={toInput(filter.to ? filter.to - 1 : 0)} min={toInput(filter.from) || undefined} onChange={(e) => { const v = fromInput(e.target.value); setFilter({ to: v ? v + DAY : 0 }); }} />
        </span>
      )}
      {templates.length > 1 && <Select label="模板" value={filter.templateId} options={templates} onChange={(v) => setFilter({ templateId: v })} />}
      <Select label="是否下载" value={filter.downloaded} options={DL_OPTIONS} onChange={(v) => setFilter({ downloaded: v })} />
      {n > 0 && <Btn variant="quiet" className="t2i-atb-clear" onClick={clear}><Icon name="close" size={12} />清除筛选</Btn>}
    </div>
  );
}

export function AssetToolbar({ visible }: { visible: AssetMeta[] }): ReactNode {
  const filter = t2i.use((s) => s.filter);
  const selection = t2i.use((s) => s.selection);
  const projects = t2i.use((s) => s.projects);
  const grid = t2i.use((s) => s.prefs.grid);
  const sideOpen = t2i.use((s) => s.ui.assetSideOpen);
  const tier = assetView.use((s) => s.tier);
  const category = assetView.use((s) => s.category);
  const filtersOpen = assetView.use((s) => s.filtersOpen);
  const drawer = assetView.use((s) => s.drawer);
  const [tagging, setTagging] = useState(false);

  const inTrash = filter.scope === 'trash';
  const n = selection.length;
  const active = activeFilterCount(filter, { tier, category });
  const allPicked = visible.length > 0 && n >= visible.length;

  const toggleSide = () => { if (isNarrow()) assetView.set({ drawer: !drawer }); else setUi({ assetSideOpen: !sideOpen }); };
  const moveItems = useMemo(() => [
    { id: '', label: '未归档', icon: 'image' as const },
    ...projects.map((p) => ({ id: p.id, label: p.name, icon: 'folder' as const })),
    { id: '+new', label: '新建项目…', icon: 'plus' as const },
  ], [projects]);
  const move = (id: string) => {
    if (id === '+new') { openDialog({ type: 'project', projectId: null }); return; }
    const name = id ? projects.find((p) => p.id === id)?.name ?? '项目' : '未归档';
    moveToProject(selection, id).then(() => { toast(`已把 ${n} 张移到「${name}」`); clearSelection(); }).catch(() => toast('没能移动'));
  };
  const clearTrash = async () => {
    const ok = await askConfirm({ title: '清空回收站？', body: `回收站里的 ${visible.length} 张会被彻底删除，找不回来。`, ok: '清空', danger: true });
    if (!ok) return;
    try { await emptyTrash(); toast('回收站已清空'); } catch { toast('没能清空回收站'); }
  };

  return (
    <div className="t2i-atb">
      {n > 0 ? (
        <div className="t2i-atb-row t2i-atb-sel" role="toolbar" aria-label="批量操作">
          <IconBtn icon="close" label="取消选择（Esc）" onClick={() => clearSelection()} />
          <strong className="t2i-atb-n num">已选 {n} 张</strong>
          <Btn variant="quiet" onClick={() => (allPicked ? clearSelection() : selectAll(visible))}>{allPicked ? '全不选' : `全选 ${visible.length} 张`}</Btn>
          <span className="t2i-atb-gap" />
          {inTrash ? (
            <>
              <Btn onClick={() => { void restoreWithCatch(selection).then(() => clearSelection()); }}><Icon name="restore" size={14} />恢复</Btn>
              <Btn className="t2i-btn-danger" onClick={() => { void purgeAsk(selection).then((ok) => { if (ok) clearSelection(); }); }}><Icon name="trash" size={14} />彻底删除</Btn>
            </>
          ) : (
            <>
              <Btn variant="primary" className="t2i-atb-dl" onClick={() => openDialog({ type: 'export', ids: selection })}><Icon name="download" size={14} />{n > 1 ? '批量下载' : '下载'}</Btn>
              <Menu label="移动到项目" trigger={<span className="t2i-atb-menu"><Icon name="folder" size={14} />移动到</span>} items={moveItems} onPick={move} />
              <Btn onClick={() => setTagging(true)}><Icon name="tag" size={14} />标签</Btn>
              <Btn onClick={() => void favWithCatch(selection)}><Icon name="star" size={14} />收藏</Btn>
              {n === 2 && <Btn onClick={() => openDialog({ type: 'compare', a: selection[0]!, b: selection[1]! })}><Icon name="compare" size={14} />对比</Btn>}
              <Btn className="t2i-btn-danger t2i-atb-del" title="移到回收站，7 天内可恢复（Delete）" onClick={() => { void trashWithCatch(selection).then(() => clearSelection()); }}><Icon name="trash" size={14} />删除</Btn>
            </>
          )}
        </div>
      ) : (
        <div className="t2i-atb-row">
          <IconBtn icon="folder" label={sideOpen ? '收起侧栏' : '展开侧栏'} active={sideOpen} className="t2i-atb-side" onClick={toggleSide} />
          <SearchBox value={filter.query} onChange={(v) => setFilter({ query: v })} placeholder="搜提示词、标题、标签、备注" inputId="t2i-asset-search" />
          <button type="button" className={`t2i-atb-filter ${filtersOpen ? 'is-open' : ''} ${active ? 'has-active' : ''}`} aria-expanded={filtersOpen} onClick={() => assetView.set({ filtersOpen: !filtersOpen })}>
            <Icon name="filter" size={14} />筛选{active > 0 && <span className="t2i-badge num">{active}</span>}
          </button>
          <span className="t2i-atb-gap" />
          <span className="t2i-atb-total num">{visible.length} 张</span>
          {inTrash ? (
            <Btn className="t2i-btn-danger" disabled={!visible.length} onClick={() => void clearTrash()}><Icon name="trash" size={14} />清空回收站</Btn>
          ) : (
            <Btn variant="quiet" disabled={!visible.length} title="全选当前筛选结果（Ctrl/⌘ + A）" onClick={() => selectAll(visible)}><Icon name="check" size={14} />全选</Btn>
          )}
          <span className="t2i-atb-grid" title="缩略图大小">
            <Segmented label="缩略图大小" value={grid} options={GRID} onChange={(v: Prefs['grid']) => setPrefs({ grid: v })} />
          </span>
        </div>
      )}
      {(filtersOpen || active > 0) && n === 0 && <Filters />}
      {inTrash && <p className="t2i-atb-note"><Icon name="info" size={12} />回收站里的图保留 7 天，到期自动清掉。</p>}
      {tagging && (
        <Dialog title={`给 ${n} 张图加标签`} size="sm" onClose={() => setTagging(false)} footer={<Btn variant="primary" onClick={() => setTagging(false)}>好了</Btn>}>
          <TagEditor ids={selection} autoFocus />
        </Dialog>
      )}
    </div>
  );
}
