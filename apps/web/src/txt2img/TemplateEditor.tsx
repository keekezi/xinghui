// 我的模板：新建与编辑。字段同库模板（标题、用途、正文、反向词、画幅、标签、变量）。
// 变量不用单独添加：正文里写 {名字} 就会在下面多出一行，填中文名、默认值和快捷选项。
import { useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Btn } from '../components/controls';
import type { PromptTemplate, PromptVar, RatioId } from './library/types';
import { findTemplate } from './library/index';
import { PROMPT_MAX, varKeys } from './compose';
import { askConfirm, closeDialog, openDialog, saveUserTemplate, t2i, toast } from './state';
import { Chip, Dialog, Field } from './ui';
import { RatioThumb } from './TemplateCard';
import './library.css';

export const RATIO_IDS: readonly RatioId[] = ['1:1', '3:4', '4:3', '2:3', '3:2', '9:16', '16:9', '21:9'];
export const RATIO_NAMES: Record<RatioId, string> = {
  '1:1': '方图', '3:4': '竖图', '4:3': '横图', '2:3': '竖图', '3:2': '横图', '9:16': '竖屏', '16:9': '横屏', '21:9': '宽幅',
};
const TITLE_MAX = 20;
const TAGS_MAX = 5;

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
/** 把「a，b、c」这样的一串拆成去重的数组 */
const splitList = (text: string, seps: RegExp): string[] => {
  const out: string[] = [];
  for (const part of text.split(seps)) {
    const v = part.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
};

/**
 * 把来路不明的数据（导入的 JSON、别处传来的 seed）整理成一条合格的模板内容。
 * 标题或正文缺了返回 null；变量定义按正文对齐：正文里有的补上，正文里没有的去掉。
 */
export function cleanTemplate(raw: unknown): Omit<PromptTemplate, 'id'> | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const title = Array.from(str(r.title)).slice(0, TITLE_MAX).join('');
  const prompt = str(r.prompt);
  if (!title || !prompt || prompt.length > PROMPT_MAX) return null;
  const ratio = RATIO_IDS.includes(r.ratio as RatioId) ? (r.ratio as RatioId) : '1:1';
  const tags: string[] = [];
  for (const t of Array.isArray(r.tags) ? r.tags : []) {
    const v = str(t);
    if (v && !tags.includes(v) && tags.length < TAGS_MAX) tags.push(v);
  }
  const given = new Map<string, PromptVar>();
  for (const v of Array.isArray(r.vars) ? r.vars : []) {
    if (!v || typeof v !== 'object') continue;
    const o = v as Record<string, unknown>;
    const key = str(o.key);
    if (!key || given.has(key)) continue;
    const options = Array.isArray(o.options) ? o.options.map(str).filter(Boolean) : [];
    given.set(key, { key, label: str(o.label) || key, default: str(o.default), ...(options.length ? { options } : {}) });
  }
  const vars = varKeys(prompt).map((key) => given.get(key) ?? { key, label: key, default: '' });
  const negative = str(r.negative);
  return { title, use: str(r.use), prompt, ratio, tags, ...(negative ? { negative } : {}), ...(vars.length ? { vars } : {}) };
}

interface VarRow { label: string; default: string; options: string }

export function TemplateEditor({ templateId, seed }: { templateId: string | null; seed?: Partial<PromptTemplate> }): ReactNode {
  // 打开时取一次初值；之后只认自己的输入
  const initial = useRef<Partial<PromptTemplate> | null>(null);
  if (initial.current === null) {
    const editing = templateId ? findTemplate(templateId, t2i.get().userTemplates) : undefined;
    initial.current = editing ?? seed ?? {};
  }
  const init = initial.current;

  const [title, setTitle] = useState(init.title ?? '');
  const [use, setUse] = useState(init.use ?? '');
  const [prompt, setPrompt] = useState(init.prompt ?? '');
  const [negative, setNegative] = useState(init.negative ?? '');
  const [ratio, setRatio] = useState<RatioId>(init.ratio && RATIO_IDS.includes(init.ratio) ? init.ratio : '1:1');
  const [tags, setTags] = useState<string[]>(() => (init.tags ?? []).slice(0, TAGS_MAX));
  const [tagText, setTagText] = useState('');
  const [rows, setRows] = useState<Record<string, VarRow>>(() => {
    const out: Record<string, VarRow> = {};
    for (const v of init.vars ?? []) out[v.key] = { label: v.label, default: v.default, options: (v.options ?? []).join('，') };
    return out;
  });
  // 从别处带内容进来新建（另存、存为模板）时，一打开就算有未保存的内容
  const [dirty, setDirty] = useState(!templateId && !!seed?.prompt);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  const keys = useMemo(() => varKeys(prompt), [prompt]);
  const edit = <T,>(set: (v: T) => void, v: T) => { set(v); setDirty(true); };
  const setRow = (key: string, patch: Partial<VarRow>) => {
    setRows((all) => ({ ...all, [key]: { ...(all[key] ?? { label: '', default: '', options: '' }), ...patch } }));
    setDirty(true);
  };

  const mergeTags = (text: string): string[] => {
    const next = tags.slice();
    for (const t of splitList(text, /[,，、\s]+/)) if (!next.includes(t) && next.length < TAGS_MAX) next.push(t);
    return next;
  };
  const addTags = (text: string) => {
    setTags(mergeTags(text));
    setTagText('');
    setDirty(true);
  };

  const titleLen = Array.from(title.trim()).length;
  const problem = !title.trim() ? '还没有写标题'
    : titleLen > TITLE_MAX ? `标题最多 ${TITLE_MAX} 个字`
    : !prompt.trim() ? '还没有写提示词'
    : prompt.length > PROMPT_MAX ? `提示词超过 ${PROMPT_MAX} 字` : null;

  const close = async () => {
    if (dirty && !(await askConfirm({ title: '放弃这次修改？', body: '还没有保存，关掉后这次填的内容不会留下。', ok: '放弃', danger: true }))) return;
    closeDialog();
  };

  const save = async () => {
    setTried(true);
    if (problem || busy) return;
    const vars: PromptVar[] = keys.map((key) => {
      const row = rows[key];
      const options = splitList(row?.options ?? '', /[,，、\n]+/);
      return { key, label: row?.label.trim() || key, default: row?.default.trim() ?? '', ...(options.length ? { options } : {}) };
    });
    const data: Omit<PromptTemplate, 'id'> = {
      title: title.trim(), use: use.trim(), prompt: prompt.trim(), ratio, tags: tagText.trim() ? mergeTags(tagText) : tags,
      ...(negative.trim() ? { negative: negative.trim() } : {}),
      ...(vars.length ? { vars } : {}),
    };
    setBusy(true);
    try {
      const saved = await saveUserTemplate(templateId, data);
      toast(templateId ? `已保存「${saved.title}」` : `已存到我的模板：「${saved.title}」`);
      // 存完回到这条模板的详情，接着就能套用
      openDialog({ type: 'template', templateId: saved.id });
    } catch {
      toast('没存上，浏览器存储可能满了，请到「存储管理」清理后再试');
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={templateId ? '编辑我的模板' : '新建我的模板'} size="md" className="t2i-tpl-editor" onClose={() => { void close(); }}
      footer={
        <>
          {tried && problem && <span className="t2i-form-problem" role="alert">{problem}</span>}
          <Btn onClick={() => { void close(); }}>取消</Btn>
          <Btn variant="primary" disabled={busy} onClick={() => { void save(); }}>{busy ? '保存中…' : '保存'}</Btn>
        </>
      }
    >
      <div className="t2i-form">
        <Field label="标题" hint={<>列表里显示的名字，12 个字以内最好认。<span className="num">{titleLen} / {TITLE_MAX}</span></>}>
          <input className={`t2i-input ${tried && (!title.trim() || titleLen > TITLE_MAX) ? 'is-bad' : ''}`} data-autofocus value={title} maxLength={TITLE_MAX * 2} placeholder="如：新品白底主图" onChange={(e) => edit(setTitle, e.target.value)} />
        </Field>
        <Field label="用途">
          <input className="t2i-input" value={use} maxLength={80} placeholder="一句话：用在哪、出来是什么" onChange={(e) => edit(setUse, e.target.value)} />
        </Field>
        <Field label="提示词" hint={<>要让人替换的地方写成 <code>{'{产品}'}</code> 这样的花括号，下面会多出一行填默认值。<span className={`num ${prompt.length > PROMPT_MAX ? 't2i-over' : ''}`}>{prompt.length} / {PROMPT_MAX}</span></>}>
          <textarea className={`t2i-input ${tried && (!prompt.trim() || prompt.length > PROMPT_MAX) ? 'is-bad' : ''}`} rows={7} value={prompt} placeholder="主体、场景、光线、镜头、风格、质感，写得越具体越稳" onChange={(e) => edit(setPrompt, e.target.value)} />
        </Field>

        {keys.length > 0 && (
          <Field label={`变量（${keys.length} 个）`} hint="默认值建议填上：套用后不填变量也能直接出图。快捷选项用逗号分开。">
            <div className="t2i-var-rows">
              <div className="t2i-var-row is-head" aria-hidden="true"><span>花括号里的名字</span><span>输入框上的名字</span><span>默认值</span><span>快捷选项</span></div>
              {keys.map((key) => {
                const row = rows[key];
                return (
                  <div key={key} className="t2i-var-row">
                    <code className="t2i-var-key">{`{${key}}`}</code>
                    <input className="t2i-input" aria-label={`${key} 的输入框名字`} value={row?.label ?? ''} placeholder={key} onChange={(e) => setRow(key, { label: e.target.value })} />
                    <input className="t2i-input" aria-label={`${key} 的默认值`} value={row?.default ?? ''} placeholder="不填时用它" onChange={(e) => setRow(key, { default: e.target.value })} />
                    <input className="t2i-input" aria-label={`${key} 的快捷选项`} value={row?.options ?? ''} placeholder="选项一，选项二" onChange={(e) => setRow(key, { options: e.target.value })} />
                  </div>
                );
              })}
            </div>
          </Field>
        )}

        <Field label="反向词（可不填）">
          <input className="t2i-input" value={negative} maxLength={300} placeholder="不想出现的东西，逗号分开：文字, 水印, logo" onChange={(e) => edit(setNegative, e.target.value)} />
        </Field>

        <Field label="推荐画幅">
          <div className="t2i-ratio-pick" role="radiogroup" aria-label="推荐画幅">
            {RATIO_IDS.map((id) => (
              <button key={id} type="button" role="radio" aria-checked={ratio === id} className={ratio === id ? 'is-on' : ''} title={`${RATIO_NAMES[id]} ${id}`} onClick={() => edit(setRatio, id)}>
                <RatioThumb ratio={id} size={30} />
                <span className="num">{id}</span>
              </button>
            ))}
          </div>
        </Field>

        <Field label={`标签（${tags.length} / ${TAGS_MAX}）`} hint="搜索时用得上。打完按回车，或者用逗号分开一次打几个。">
          <div className="t2i-tag-edit">
            {tags.map((t) => <Chip key={t} onRemove={() => { setTags(tags.filter((x) => x !== t)); setDirty(true); }}>{t}</Chip>)}
            {tags.length < TAGS_MAX && (
              <input
                className="t2i-input" value={tagText} maxLength={40} placeholder="加标签" aria-label="加标签"
                onChange={(e) => { setTagText(e.target.value); setDirty(true); }}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && tagText.trim()) { e.preventDefault(); addTags(tagText); } }}
                onBlur={() => { if (tagText.trim()) addTags(tagText); }}
              />
            )}
          </div>
        </Field>
      </div>
    </Dialog>
  );
}
