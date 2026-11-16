// 批量变量：给一个变量粘贴多行，每行一个值，每行出一组图。总张数 = 行数 × 每组张数。
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Btn } from '../components/controls';
import { closeDialog, setBatch, t2i } from './state';
import { Dialog } from './ui';

const MAX_ROWS = 50;

export function BatchVarsDialog({ varKey }: { varKey: string }): ReactNode {
  const draft = t2i.use((s) => s.draft);
  const def = draft.varDefs.find((d) => d.key === varKey);
  const label = def?.label || varKey;
  const [text, setText] = useState(() => {
    if (draft.batch?.key === varKey) return draft.batch.values.join('\n');
    const one = draft.vars[varKey]?.trim();
    return one ? `${one}\n` : '';
  });
  const values = useMemo(() => text.split(/\r?\n/).map((v) => v.trim()).filter((v, i, all) => v && all.indexOf(v) === i), [text]);
  const total = values.length * draft.count;
  const tooMany = values.length > MAX_ROWS;

  const save = () => {
    setBatch(values.length ? { key: varKey, values: values.slice(0, MAX_ROWS) } : null);
    closeDialog();
  };

  return (
    <Dialog
      title={`批量填写「${label}」`} size="sm" onClose={closeDialog} className="t2i-batch"
      footer={
        <>
          {draft.batch?.key === varKey && <Btn className="t2i-batch-off" onClick={() => { setBatch(null); closeDialog(); }}>取消批量</Btn>}
          <Btn onClick={closeDialog}>关闭</Btn>
          <Btn variant="primary" className="t2i-batch-save" disabled={tooMany} onClick={save}>{values.length ? `用这 ${values.length} 行` : '清空并保存'}</Btn>
        </>
      }
    >
      <p className="t2i-batch-tip">每行写一个值，每行出一组图。比如一次给二十个产品出主图：把产品名一行一个贴进来。</p>
      <textarea
        className="t2i-input t2i-batch-text" rows={9} value={text} data-autofocus spellCheck={false}
        placeholder={'一只陶瓷马克杯\n一款蓝牙音箱\n一盒精装茶叶'} aria-label={`「${label}」的多个值，每行一个`}
        onChange={(e) => setText(e.target.value)}
      />
      <p className={`t2i-batch-sum ${tooMany || total > 8 ? 'is-warn' : ''}`} role="status">
        {values.length === 0 ? '还没有内容。空着保存等于取消批量。'
          : tooMany ? `最多 ${MAX_ROWS} 行，现在有 ${values.length} 行，请分几次做。`
          : <>共 <b className="num">{values.length}</b> 行 × 每行 <b className="num">{draft.count}</b> 张 = <b className="num">{total}</b> 张{total > 8 ? '。超过 8 张，点生成时会再确认一次。' : '。'}</>}
      </p>
      <p className="t2i-batch-note">重复的行只算一次。每行几张在「张数」里改。</p>
    </Dialog>
  );
}
