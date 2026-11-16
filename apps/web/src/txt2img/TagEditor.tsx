// 标签编辑：输入后回车添加（逗号、空格可一次加多个），已有标签点 × 去掉，下面是用过的标签可点选。单张和批量共用。
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { Id } from './types';
import { t2i, toast } from './state';
import { addTags, removeTag, tagCounts } from './assets';
import { Chip } from './ui';
import './assets.css';

const TAG_MAX = 16;
const SUGGEST = 12;

export function TagEditor({ ids, autoFocus }: { ids: Id[]; autoFocus?: boolean }): ReactNode {
  const assets = t2i.use((s) => s.assets);
  const [text, setText] = useState('');

  const { have, total } = useMemo(() => {
    const set = new Set(ids);
    const counts = new Map<string, number>();
    let total = 0;
    for (const a of assets) {
      if (!set.has(a.id)) continue;
      total++;
      for (const t of a.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return { have: [...counts.entries()], total };
  }, [assets, ids]);
  const suggestions = useMemo(() => {
    const full = new Set(have.filter(([, n]) => n >= total).map(([t]) => t));
    return tagCounts(assets.filter((a) => !a.trashedAt)).filter((x) => !full.has(x.tag)).slice(0, SUGGEST);
  }, [assets, have, total]);

  const add = (raw: string) => {
    const tags = [...new Set(raw.split(/[,，、;；\s]+/).map((t) => t.trim().slice(0, TAG_MAX)).filter(Boolean))];
    if (!tags.length || !ids.length) return;
    addTags(ids, tags).catch(() => toast('没能加标签'));
    setText('');
  };
  const drop = (tag: string) => { removeTag(ids, tag).catch(() => toast('没能去掉标签')); };

  return (
    <div className="t2i-tags">
      <div className="t2i-tags-have">
        {have.length === 0 && <span className="t2i-tags-none">还没有标签</span>}
        {have.map(([tag, n]) => (
          <Chip key={tag} on onRemove={() => drop(tag)} title={n < total ? `${total} 张里有 ${n} 张带这个标签` : undefined}>
            {tag}{n < total && <small className="num"> {n}/{total}</small>}
          </Chip>
        ))}
      </div>
      <input
        className="t2i-input t2i-tags-input" value={text} maxLength={60} placeholder="输入标签，回车添加" aria-label="添加标签" data-autofocus={autoFocus ? "" : undefined}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); add(text); }
        }}
        onBlur={() => { if (text.trim()) add(text); }}
      />
      {suggestions.length > 0 && (
        <div className="t2i-tags-suggest">
          <span>用过的</span>
          {suggestions.map((s) => <Chip key={s.tag} onClick={() => add(s.tag)} title={`${s.count} 张`}>{s.tag}</Chip>)}
        </div>
      )}
    </div>
  );
}
