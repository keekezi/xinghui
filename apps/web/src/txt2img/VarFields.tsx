// 变量输入：正文里每个 {key} 一个输入框，下面是快捷项（最近填过的在前）。不填就用默认值。
// 一个变量可以切到「批量」：逐行取值，每行出一组图。
import type { CSSProperties, ReactNode } from 'react';
import { openDialog, setBatch, setVar, t2i } from './state';
import { Chip, Icon } from './ui';

const MAX_QUICK = 8;

export function VarFields(): ReactNode {
  const defs = t2i.use((s) => s.draft.varDefs);
  const vars = t2i.use((s) => s.draft.vars);
  const batch = t2i.use((s) => s.draft.batch);
  const history = t2i.use((s) => s.lib.varHistory);
  if (!defs.length) return null;

  return (
    <div className="t2i-vars" role="group" aria-label="变量">
      {defs.map((d, i) => {
        const value = vars[d.key] ?? '';
        const isBatch = batch?.key === d.key;
        const recent = history[d.key] ?? [];
        const quick = [...recent, ...(d.options ?? [])].filter((v, n, all) => v && all.indexOf(v) === n).slice(0, MAX_QUICK);
        const id = `t2i-vf-${d.key}`;
        return (
          <div key={d.key} className={`t2i-vf-row ${isBatch ? 'is-batch' : ''}`} style={{ ['--i' as string]: i } as CSSProperties}>
            <label className="t2i-vf-label" htmlFor={id} title={`正文里的 {${d.key}}`}>{d.label || d.key}</label>
            <div className="t2i-vf-main">
              {isBatch && batch ? (
                <button type="button" id={id} className="t2i-vf-batch" onClick={() => openDialog({ type: 'batchVars', key: d.key })} title="点开修改这些值">
                  <span className="t2i-badge is-hot num">批量 {batch.values.length} 行</span>
                  <span className="t2i-vf-batch-text">{batch.values.slice(0, 3).join('、')}{batch.values.length > 3 ? ' …' : ''}</span>
                  <Icon name="edit" size={12} />
                </button>
              ) : (
                <input
                  id={id} className="t2i-input" type="text" value={value} placeholder={d.default ? `不填就用：${d.default}` : '填一个值'}
                  autoComplete="off" spellCheck={false} onChange={(e) => setVar(d.key, e.target.value)}
                />
              )}
              {isBatch ? (
                <button type="button" className="t2i-vf-toggle is-on" onClick={() => setBatch(null)} title="取消批量，改回填一个值">取消批量</button>
              ) : (
                <button
                  type="button" className="t2i-vf-toggle" disabled={!!batch} onClick={() => openDialog({ type: 'batchVars', key: d.key })}
                  title={batch ? '一次只能有一个变量做批量' : '粘贴多行，每行出一组图'}
                >批量</button>
              )}
            </div>
            {!isBatch && quick.length > 0 && (
              <div className="t2i-vf-quick">
                {quick.map((q) => (
                  <Chip key={q} on={value === q} onClick={() => setVar(d.key, value === q ? '' : q)} title={recent.includes(q) ? '最近填过' : undefined}>{q}</Chip>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
