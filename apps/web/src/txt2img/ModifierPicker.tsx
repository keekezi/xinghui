// 修饰词选择器：按组展示，点一下开、再点一下关。选中的由创作区显示成标签，生成时才接到提示词末尾。
// 「我的常用」是自己存的修饰词，可增删。groups 传入时只显示这些组（体检补全用），各组直接摊开。
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { ModifierGroup, ModifierItem } from './library/types';
import { MODIFIER_GROUPS } from './library/index';
import { addMyModifier, removeMyModifier, t2i, toast, toggleModifier } from './state';
import { Chip, Icon } from './ui';
import './library.css';

const MINE = 'mine';
const LABEL_MAX = 8;

function Items({ items, picked, onRemove }: { items: readonly ModifierItem[]; picked: readonly ModifierItem[]; onRemove?: (text: string) => void }): ReactNode {
  return (
    <div className="t2i-mod-items">
      {items.map((it) => (
        <Chip key={it.text} on={picked.some((m) => m.text === it.text)} title={it.text} onClick={() => toggleModifier(it)} onRemove={onRemove ? () => onRemove(it.text) : undefined}>
          {it.label}
        </Chip>
      ))}
    </div>
  );
}

function MyModifiers({ picked }: { picked: readonly ModifierItem[] }): ReactNode {
  const mine = t2i.use((s) => s.lib.myModifiers);
  const [text, setText] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = text.trim().replace(/[{}]/g, '');
    if (!v) return;
    if (mine.some((m) => m.text === v)) { toast('这一条已经在「我的常用」里了'); return; }
    const chars = Array.from(v);
    addMyModifier({ label: chars.length > LABEL_MAX ? `${chars.slice(0, LABEL_MAX).join('')}…` : v, text: v });
    setText('');
  };
  return (
    <div className="t2i-mod-mine">
      {mine.length > 0
        ? <Items items={mine} picked={picked} onRemove={removeMyModifier} />
        : <p className="t2i-mod-hint">把常用的一段描述存在这里，比如品牌固定的色调、惯用的拍法，以后点一下就加上。</p>}
      <form className="t2i-mod-add" onSubmit={submit}>
        <input className="t2i-input" value={text} maxLength={80} placeholder="写一段常用的描述，如：莫兰迪低饱和色调" aria-label="新的常用修饰词" onChange={(e) => setText(e.target.value)} />
        <button type="submit" className="t2i-mod-add-btn" disabled={!text.trim()}><Icon name="plus" size={12} />存下</button>
      </form>
    </div>
  );
}

export function ModifierPicker({ groups }: { groups?: string[] }): ReactNode {
  const picked = t2i.use((s) => s.draft.modifiers);
  const mineCount = t2i.use((s) => s.lib.myModifiers.length);
  const [active, setActive] = useState<string>(() => MODIFIER_GROUPS[0]?.id ?? MINE);

  // 体检补全：只给指定的几组，直接摊开
  if (groups) {
    const list = groups.map((id) => MODIFIER_GROUPS.find((g) => g.id === id)).filter((g): g is ModifierGroup => g !== undefined);
    if (list.length === 0) return <p className="t2i-mod-hint">这一项暂时没有现成的修饰词，直接在提示词里写就行。</p>;
    return (
      <div className="t2i-mod is-flat">
        {list.map((g) => (
          <section key={g.id} className="t2i-mod-sec">
            <h4>{g.name}</h4>
            <Items items={g.items} picked={picked} />
          </section>
        ))}
      </div>
    );
  }

  const countIn = (items: readonly ModifierItem[]) => items.reduce((n, it) => n + (picked.some((m) => m.text === it.text) ? 1 : 0), 0);
  const tabs: { id: string; name: string; on: number }[] = [
    ...MODIFIER_GROUPS.map((g) => ({ id: g.id, name: g.name, on: countIn(g.items) })),
    { id: MINE, name: mineCount ? `我的常用 ${mineCount}` : '我的常用', on: countIn(t2i.get().lib.myModifiers) },
  ];
  const group = MODIFIER_GROUPS.find((g) => g.id === active);

  return (
    <div className="t2i-mod">
      <div className="t2i-mod-tabs" role="tablist" aria-label="修饰词分组">
        {tabs.map((tab) => (
          <button key={tab.id} type="button" role="tab" aria-selected={active === tab.id} className={`${active === tab.id ? 'is-on' : ''} ${tab.id === MINE ? 'is-mine' : ''}`} onClick={() => setActive(tab.id)}>
            {tab.name}
            {tab.on > 0 && <i className="num" aria-label={`已选 ${tab.on} 个`}>{tab.on}</i>}
          </button>
        ))}
      </div>
      {/* key 换了重新入场，标签逐个弹出 */}
      <div key={active} className="t2i-mod-panel" role="tabpanel">
        {group ? <Items items={group.items} picked={picked} /> : <MyModifiers picked={picked} />}
      </div>
    </div>
  );
}
