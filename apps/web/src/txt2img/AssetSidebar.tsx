// 资产筛选侧栏：全部、收藏、未归档、各项目、标签、回收站，底部是容量。把选中的图拖到项目上就是移入。
import { useMemo, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import type { AssetFilter, Id } from './types';
import { askConfirm, openDialog, setPrefs, t2i, toast } from './state';
import { clearSelection, moveToProject, removeProject, setFilter, tagCounts } from './assets';
import { assetView } from './AssetCard';
import { Chip, Icon, Menu, bytesText } from './ui';
import type { IconName } from './ui';
import './assets.css';

const DRAG_TYPE = 'application/x-t2i-assets';
const TAGS_SHOWN = 24;

function readDrag(e: DragEvent): Id[] {
  try {
    const v: unknown = JSON.parse(e.dataTransfer.getData(DRAG_TYPE) || '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

function ScopeRow({ scope, icon, label, count, dropTo, mark, children }: {
  scope: AssetFilter['scope']; icon: IconName; label: string; count: number;
  /** 能接住拖来的图时：移到哪个项目（'' 是未归档） */
  dropTo?: Id | ''; mark?: string; children?: ReactNode;
}): ReactNode {
  const on = t2i.use((s) => s.filter.scope === scope);
  const [over, setOver] = useState(false);
  const pick = () => {
    setFilter({ scope });
    clearSelection();
    assetView.set({ drawer: false });
  };
  const drop = dropTo === undefined ? undefined : {
    onDragOver: (e: DragEvent) => { if (e.dataTransfer.types.includes(DRAG_TYPE)) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOver(true); } },
    onDragLeave: () => setOver(false),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      setOver(false);
      const ids = readDrag(e);
      if (!ids.length) return;
      moveToProject(ids, dropTo).then(() => toast(`已把 ${ids.length} 张移到「${label}」`)).catch(() => toast('没能移动'));
    },
  };
  return (
    <li className={`t2i-aside-row ${on ? 'is-on' : ''} ${over ? 'is-over' : ''}`} {...drop}>
      <button type="button" className="t2i-aside-btn" aria-current={on ? 'true' : undefined} onClick={pick}>
        <Icon name={icon} size={14} />
        <span className="t2i-aside-name" title={label}>{label}</span>
        {mark && <span className="t2i-badge">{mark}</span>}
        <span className="t2i-aside-count num">{count}</span>
      </button>
      {children}
    </li>
  );
}

export function AssetSidebar(): ReactNode {
  const assets = t2i.use((s) => s.assets);
  const projects = t2i.use((s) => s.projects);
  const tags = t2i.use((s) => s.filter.tags);
  const current = t2i.use((s) => s.prefs.currentProjectId);
  const storage = t2i.use((s) => s.storage);
  const persistence = t2i.use((s) => s.persistence);

  const counts = useMemo(() => {
    let all = 0, fav = 0, none = 0, trashed = 0;
    const by = new Map<Id, number>();
    for (const a of assets) {
      if (a.trashedAt) { trashed++; continue; }
      all++;
      if (a.favorite) fav++;
      if (a.projectId) by.set(a.projectId, (by.get(a.projectId) ?? 0) + 1); else none++;
    }
    return { all, fav, none, trashed, by };
  }, [assets]);
  const tagList = useMemo(() => tagCounts(assets.filter((a) => !a.trashedAt)).slice(0, TAGS_SHOWN), [assets]);

  const toggleTag = (tag: string) => setFilter({ tags: tags.includes(tag) ? tags.filter((t) => t !== tag) : [...tags, tag] });
  const projectMenu = (id: Id, name: string, n: number) => async (act: string) => {
    if (act === 'edit') openDialog({ type: 'project', projectId: id });
    else if (act === 'current') { setPrefs({ currentProjectId: current === id ? '' : id }); toast(current === id ? '已取消当前项目' : `新出的图会自动归到「${name}」`); }
    else if (act === 'delete') {
      const ok = await askConfirm({ title: `删除项目「${name}」？`, body: n ? `项目里的 ${n} 张图不会删，会回到「未归档」。` : '这个项目是空的。', ok: '删除项目', danger: true });
      if (!ok) return;
      try {
        await removeProject(id);
        if (t2i.get().filter.scope === id) setFilter({ scope: 'all' });
        if (t2i.get().prefs.currentProjectId === id) setPrefs({ currentProjectId: '' });
        toast('项目已删除，图在「未归档」里');
      } catch { toast('没能删除项目'); }
    }
  };

  const ratio = storage.quota > 0 ? storage.usage / storage.quota : 0;
  const warn = ratio > 0.8;

  return (
    <aside className="t2i-aside" aria-label="资产筛选">
      <ul className="t2i-aside-list">
        <ScopeRow scope="all" icon="assets" label="全部" count={counts.all} />
        <ScopeRow scope="fav" icon="star" label="收藏" count={counts.fav} />
        <ScopeRow scope="none" icon="image" label="未归档" count={counts.none} dropTo="" />
      </ul>

      <div className="t2i-aside-head">
        <span>项目</span>
        <button type="button" className="t2i-aside-add" title="新建项目" aria-label="新建项目" onClick={() => openDialog({ type: 'project', projectId: null })}><Icon name="plus" size={12} />新建</button>
      </div>
      <ul className="t2i-aside-list">
        {projects.length === 0 && <li className="t2i-aside-none">还没有项目。按客户或活动建一个，图就不会混在一起。</li>}
        {projects.map((p) => {
          const n = counts.by.get(p.id) ?? 0;
          return (
            <ScopeRow key={p.id} scope={p.id} icon="folder" label={p.name} count={n} dropTo={p.id} mark={current === p.id ? '当前' : undefined}>
              <Menu
                label={`项目「${p.name}」的操作`} trigger={<Icon name="more" size={14} />}
                items={[
                  { id: 'edit', label: '改名', icon: 'edit' },
                  { id: 'current', label: current === p.id ? '取消当前项目' : '设为当前项目', icon: 'check' },
                  { id: 'delete', label: '删除项目', icon: 'trash', danger: true },
                ]}
                onPick={(act) => void projectMenu(p.id, p.name, n)(act)}
              />
            </ScopeRow>
          );
        })}
      </ul>

      {tagList.length > 0 && (
        <>
          <div className="t2i-aside-head">
            <span>标签</span>
            {tags.length > 0 && <button type="button" className="t2i-aside-add" onClick={() => setFilter({ tags: [] })}>清除</button>}
          </div>
          <div className="t2i-aside-tags">
            {tagList.map((t) => <Chip key={t.tag} on={tags.includes(t.tag)} onClick={() => toggleTag(t.tag)} title={`${t.count} 张`}>{t.tag}<small className="num"> {t.count}</small></Chip>)}
          </div>
        </>
      )}

      <ul className="t2i-aside-list t2i-aside-trash">
        <ScopeRow scope="trash" icon="trash" label="回收站" count={counts.trashed} />
      </ul>

      <button type="button" className={`t2i-aside-store ${warn ? 'is-warn' : ''}`} title="容量、清理与备份" onClick={() => openDialog({ type: 'storage' })}>
        <span className="t2i-aside-store-top">
          <span>资产占用</span>
          <b className="num">{bytesText(storage.assetBytes)}</b>
        </span>
        <span className="t2i-aside-meter" aria-hidden="true"><i style={{ transform: `scaleX(${Math.min(1, Math.max(0.015, ratio))})` }} /></span>
        <span className="t2i-aside-store-sub num">
          {persistence === 'memory' ? '本次的图关页面后不保留' : storage.quota > 0 ? `浏览器已用 ${bytesText(storage.usage)} / ${bytesText(storage.quota)}` : `共 ${counts.all} 张`}
          {warn && ' · 快满了，点这里清理'}
        </span>
      </button>
    </aside>
  );
}
