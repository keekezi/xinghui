// 六要素体检条与提醒：主体、场景、光线、镜头、风格、质感缺哪项，点开从修饰词库里补。
// 下面跟着两类提醒：画中文字不稳、提到了品牌或名人。只提醒，不拦截。
import { useMemo, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { finalPrompt } from './compose';
import { checkElements, ELEMENTS, groupsFor, warnings } from './enhance';
import type { ElementId } from './enhance';
import { ModifierPicker } from './ModifierPicker';
import { t2i } from './state';
import { Icon, IconBtn } from './ui';

export function EnhanceBar(): ReactNode {
  const draft = t2i.use((s) => s.draft);
  const [open, setOpen] = useState<ElementId | null>(null);
  const text = useMemo(() => finalPrompt(draft), [draft]);
  const has = useMemo(() => checkElements(text), [text]);
  const warns = useMemo(() => warnings(text), [text]);
  const empty = !text.trim();
  const got = ELEMENTS.filter((e) => has[e.id]).length;
  const el = ELEMENTS.find((e) => e.id === open);
  const groups = useMemo(() => (open ? groupsFor(open) : []), [open]);

  if (empty && !warns.length) return null;

  return (
    <div className="t2i-enhance">
      <div className="t2i-enhance-row" role="group" aria-label={`提示词体检：六项里有 ${got} 项`}>
        <span className="t2i-enhance-title" title="一条好用的提示词通常写了这六项。空心的是还没写的，点一下从修饰词里补">体检</span>
        {ELEMENTS.map((e, i) => (
          <button
            key={e.id} type="button" className={`t2i-el ${has[e.id] ? 'is-on' : ''} ${open === e.id ? 'is-open' : ''}`} style={{ ['--i' as string]: i } as CSSProperties}
            data-el={e.id} aria-pressed={open === e.id} aria-label={`${e.name}：${has[e.id] ? '有了' : '还没写'}`} title={`${e.name}：${e.hint}`}
            onClick={() => setOpen(open === e.id ? null : e.id)}
          >
            <i />
            <span>{e.name}</span>
          </button>
        ))}
        <span className="t2i-enhance-score num" key={got}>{got}/6</span>
      </div>

      {el && (
        <div className="t2i-enhance-panel" key={el.id}>
          <div className="t2i-enhance-panel-head">
            <span><b>{el.name}</b>{has[el.id] ? ' 已经写了，还可以再加。' : ' 还没写。'}{el.hint}</span>
            <IconBtn icon="close" label="收起" onClick={() => setOpen(null)} />
          </div>
          {groups.length > 0
            ? <ModifierPicker groups={groups} />
            : <p className="t2i-enhance-none">修饰词库里没有专门补这一项的词，直接在正文里写：{el.hint}。</p>}
        </div>
      )}

      {warns.map((w) => (
        <p key={w.kind} className={`t2i-warn is-${w.kind}`} role="status"><Icon name="warn" size={13} />{w.message}</p>
      ))}
    </div>
  );
}
