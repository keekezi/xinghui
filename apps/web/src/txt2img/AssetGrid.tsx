// 资产网格：按天分组。分页加载（每次 60 张，滚到底自动加下一批），卡片出了视口浏览器跳过绘制（content-visibility），
// 缩略图进视口才读。几百上千张时滚动不卡。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { AssetMeta, Id } from './types';
import { t2i } from './state';
import { groupByDay, select, selectRange } from './assets';
import { AssetCard } from './AssetCard';
import './assets.css';

const PAGE = 60;

export function AssetGrid({ items }: { items: AssetMeta[] }): ReactNode {
  const selection = t2i.use((s) => s.selection);
  const density = t2i.use((s) => s.prefs.grid);
  const [shown, setShown] = useState(PAGE);
  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);

  const picked = useMemo(() => new Set(selection), [selection]);
  const groups = useMemo(() => groupByDay(items.slice(0, shown)), [items, shown]);
  const more = items.length > shown;

  // 滚到底自动加载下一批
  useEffect(() => {
    const root = scroller.current, target = sentinel.current;
    if (!root || !target || !more) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setShown((n) => n + PAGE);
    }, { root, rootMargin: '900px 0px' });
    io.observe(target);
    return () => io.disconnect();
  }, [more, shown]);

  // 每张卡片一个稳定的点选函数，卡片才能靠 memo 跳过重画
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const pickers = useRef(new Map<Id, (e: MouseEvent) => void>());
  const pickerOf = useCallback((id: Id) => {
    let fn = pickers.current.get(id);
    if (!fn) {
      fn = (e: MouseEvent) => {
        e.stopPropagation();
        if (e.shiftKey) selectRange(id, itemsRef.current);
        else select(id, true);
      };
      pickers.current.set(id, fn);
    }
    return fn;
  }, []);

  return (
    <div ref={scroller} className={`t2i-grid-scroll ${picked.size ? 'is-picking' : ''}`} data-grid={density}>
      {groups.map((g) => (
        <section key={g.day} className="t2i-grid-day">
          <h4 className="t2i-grid-date"><span>{g.label}</span><small className="num">{g.items.length} 张</small></h4>
          <div className="t2i-grid">
            {g.items.map((a) => <AssetCard key={a.id} asset={a} selected={picked.has(a.id)} onPick={pickerOf(a.id)} />)}
          </div>
        </section>
      ))}
      {more ? (
        <div ref={sentinel} className="t2i-grid-more">
          <span className="t2i-grid-spin" aria-hidden="true" />
          <button type="button" onClick={() => setShown((n) => n + PAGE)}>已显示 {Math.min(shown, items.length)} / {items.length} 张，继续加载</button>
        </div>
      ) : (
        items.length > PAGE && <p className="t2i-grid-end num">共 {items.length} 张，到底了</p>
      )}
    </div>
  );
}
