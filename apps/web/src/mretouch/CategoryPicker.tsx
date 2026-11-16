// 品类选择弹层（方案 3.3 末尾）：按组列出，默认展开「人像影楼」「成长与纪念」，其余三组折叠在「更多品类」下；
// 有搜索框（按名称）。只被 ModelRail 用。
import { useMemo, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Dialog, Icon, SearchBox } from '../txt2img/ui';
import { CATEGORIES, GROUPS, categoriesIn, categoryKind, searchCategories } from './catalog/index';
import type { CategoryDef, CategoryGroup } from './types';
import './rail.css';

/** 品类标记里的一个字：默认取名称首字，首字认不出意思的换一个 */
export function markOf(cat: CategoryDef): string {
  return cat.key === 'portrait' ? '写' : cat.name.slice(0, 1);
}

export const KIND_LABEL = { portrait: '人像', gentle: '轻修', object: '非人像' } as const;

function Item({ cat, on, onPick, n }: { cat: CategoryDef; on: boolean; onPick: (key: string) => void; n: number }): ReactNode {
  const kind = categoryKind(cat);
  return (
    <button
      type="button"
      role="option"
      aria-selected={on}
      className={`mr-cat ${on ? 'is-on' : ''}`}
      data-group={cat.group}
      style={{ ['--d' as string]: `${Math.min(n, 12) * 22}ms` } as CSSProperties}
      onClick={() => onPick(cat.key)}
    >
      <span className="mr-cat-mark" aria-hidden="true">{markOf(cat)}</span>
      <span className="mr-cat-text">
        <b>{cat.name}</b>
        <span>{cat.hint}</span>
      </span>
      <span className={`mr-cat-kind is-${kind}`}>{KIND_LABEL[kind]}</span>
      {on && <span className="mr-cat-check"><Icon name="check" size={14} /></span>}
    </button>
  );
}

export function CategoryPicker({ value, onPick, onClose }: { value: string; onPick: (key: string) => void; onClose: () => void }): ReactNode {
  const [q, setQ] = useState('');
  // 当前品类在折叠的组里时，打开就展开「更多品类」
  const current = CATEGORIES.find((c) => c.key === value);
  const [more, setMore] = useState(() => !!current && !GROUPS.find((g) => g.id === current.group)?.defaultOpen);
  const hits = useMemo(() => (q.trim() ? searchCategories(q) : null), [q]);
  const pick = (key: string) => { onPick(key); onClose(); };

  const group = (id: CategoryGroup, name: string, start: number) => (
    <section key={id} className="mr-cat-group" aria-label={name}>
      <h3>{name}<span className="num">{categoriesIn(id).length}</span></h3>
      <div className="mr-cat-grid" role="listbox" aria-label={name}>
        {categoriesIn(id).map((c, i) => <Item key={c.key} cat={c} on={c.key === value} onPick={pick} n={start + i} />)}
      </div>
    </section>
  );

  let n = 0;
  return (
    <Dialog title="选择摄影品类" onClose={onClose} size="md" className="mr-picker">
      <div className="mr-picker-search">
        <SearchBox value={q} onChange={setQ} placeholder="搜索品类，如「婚」「产品」" inputId="mr-cat-search" />
      </div>
      {hits ? (
        hits.length ? (
          <div className="mr-cat-grid is-flat" role="listbox" aria-label="搜索结果">
            {hits.map((c, i) => <Item key={c.key} cat={c} on={c.key === value} onPick={pick} n={i} />)}
          </div>
        ) : (
          <p className="mr-picker-none">没有找到「{q.trim()}」。换个说法试试，比如「写真」「风光」「老照片」。</p>
        )
      ) : (
        <>
          {GROUPS.filter((g) => g.defaultOpen).map((g) => { const el = group(g.id, g.name, n); n += categoriesIn(g.id).length; return el; })}
          <button type="button" className={`mr-more ${more ? 'is-open' : ''}`} aria-expanded={more} onClick={() => setMore(!more)}>
            <span>更多品类</span>
            <span className="mr-more-sub">{GROUPS.filter((g) => !g.defaultOpen).map((g) => g.name).join(' · ')}</span>
            <Icon name="down" size={14} />
          </button>
          <div className={`mr-more-body ${more ? 'is-open' : ''}`}>
            <div className="mr-more-inner">
              {more && GROUPS.filter((g) => !g.defaultOpen).map((g) => { const el = group(g.id, g.name, n); n += categoriesIn(g.id).length; return el; })}
            </div>
          </div>
        </>
      )}
    </Dialog>
  );
}
