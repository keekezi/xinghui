// 提示词编辑区：正文（{变量} 高亮、自动增高、字数计数）、变量、已选修饰词、反向词、体检、最终提示词预览、生成。
// 暗房版它是画布下沿的输入坞（可压成一行），影楼版是中栏顶部的卡片；两版同一份 DOM，摆位在 workbench.css。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { TIER_LABEL } from '../api';
import { Btn } from '../components/controls';
import { finalPrompt, PROMPT_MAX, tokenize } from './compose';
import { EnhanceBar } from './EnhanceBar';
import { GenerateButton, totalCount } from './GenerateButton';
import type { RatioId } from './library/index';
import { ModifierPicker } from './ModifierPicker';
import { presetOf, ratioText } from './presets';
import { clearDraft, exportRecipe, importRecipe, openDialog, removeModifier, setBody, setNegative, setUi, t2i, toast } from './state';
import { Chip, Dialog, Icon, IconBtn, Menu } from './ui';
import { VarFields } from './VarFields';
import './composer.css';

const COMMON_NEGATIVE = ['文字', '水印', 'logo', '畸变', '多余手指', '模糊', '低清晰度'];
const BASIC_RATIOS: readonly string[] = ['1:1', '3:4', '4:3', '2:3', '3:2', '9:16', '16:9', '21:9'];

/** 复制文字。局域网 http 下 navigator.clipboard 不可用，退回老办法 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* 走下面的老办法 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

/** 粘贴配方：能读剪贴板就先填上，读不了就让人手动粘 */
function RecipeDialog({ onClose }: { onClose: () => void }): ReactNode {
  const [text, setText] = useState('');
  const [bad, setBad] = useState(false);
  useEffect(() => {
    let live = true;
    navigator.clipboard?.readText?.().then((t) => { if (live && t.trim().startsWith('{')) setText(t); }).catch(() => { /* 没权限就手动粘 */ });
    return () => { live = false; };
  }, []);
  const apply = () => {
    if (importRecipe(text.trim())) { onClose(); toast('配方已还原'); } else setBad(true);
  };
  return (
    <Dialog
      title="粘贴配方" size="sm" onClose={onClose}
      footer={<><Btn onClick={onClose}>取消</Btn><Btn variant="primary" className="t2i-recipe-apply" disabled={!text.trim()} onClick={apply}>还原到编辑器</Btn></>}
    >
      <p className="t2i-batch-tip">把同事发来的配方文字粘到下面。还原后会覆盖现在编辑器里的全部参数，参考图不含在配方里。</p>
      <textarea
        className={`t2i-input t2i-recipe-text ${bad ? 'is-bad' : ''}`} rows={8} value={text} data-autofocus spellCheck={false} placeholder="{ … }" aria-label="配方文字"
        onChange={(e) => { setText(e.target.value); setBad(false); }}
      />
      {bad && <p className="t2i-warn" role="alert"><Icon name="warn" size={13} />这段文字不是配方。请粘贴用「复制配方」得到的完整内容。</p>}
    </Dialog>
  );
}

/** 浮层挂在哪：工作台根元素（颜色变量定义在它上面），找不到就挂 body */
const portalHost = (): Element => document.querySelector('.t2i') ?? document.body;

export function Composer(): ReactNode {
  const draft = t2i.use((s) => s.draft);
  const negOpen = t2i.use((s) => s.ui.negativeOpen);
  const [picker, setPicker] = useState(false);
  const [recipe, setRecipe] = useState(false);
  const [preview, setPreview] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const back = useRef<HTMLDivElement>(null);

  const tokens = useMemo(() => tokenize(draft.body), [draft.body]);
  const final = useMemo(
    () => (draft.batch && draft.batch.values[0] !== undefined ? finalPrompt(draft, { ...draft.vars, [draft.batch.key]: draft.batch.values[0] }) : finalPrompt(draft)),
    [draft],
  );
  const over = final.length > PROMPT_MAX;
  const preset = presetOf(draft.presetId);
  const total = totalCount(draft);

  // 自动增高：高度跟着内容走，上下限（4–12 行，暗房的输入坞略矮）由样式里的 min-height / max-height 管
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + (el.offsetHeight - el.clientHeight)}px`;
  }, [draft.body]);

  // 展开反向词、最终提示词时，把展开的那块滚进视野（输入区有高度上限，展开的内容可能落在滚动区下面）
  const negBox = useRef<HTMLDivElement>(null);
  const previewBox = useRef<HTMLDivElement>(null);
  const reveal = (el: HTMLElement | null) => window.setTimeout(() => el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 340);
  useEffect(() => { if (negOpen) { const t = reveal(negBox.current); return () => window.clearTimeout(t); } return undefined; }, [negOpen]);
  useEffect(() => { if (preview) { const t = reveal(previewBox.current); return () => window.clearTimeout(t); } return undefined; }, [preview]);

  const syncScroll = () => { if (back.current && ta.current) back.current.scrollTop = ta.current.scrollTop; };

  const addCommonNegative = () => {
    const have = draft.negative.split(/[,，、\s]+/).filter(Boolean);
    const add = COMMON_NEGATIVE.filter((w) => !have.includes(w));
    if (!add.length) { toast('常用反向词已经都在了'); return; }
    setNegative([...have, ...add].join(', '));
  };

  const pick = async (id: string) => {
    if (id === 'copy') toast((await copyText(exportRecipe())) ? '配方已复制，发给同事粘贴就能还原' : '复制失败，浏览器不允许访问剪贴板');
    else if (id === 'paste') setRecipe(true);
    else if (id === 'save') {
      openDialog({
        type: 'templateEditor', templateId: null,
        seed: {
          title: draft.templateTitle ?? '', prompt: draft.body, negative: draft.negative || undefined, vars: draft.varDefs, tags: [],
          ratio: (BASIC_RATIOS.includes(ratioText(preset.ratio)) ? ratioText(preset.ratio) : '1:1') as RatioId,
        },
      });
    } else if (id === 'clear') clearDraft();
  };

  const isEmpty = !draft.body && !draft.negative && !draft.modifiers.length;

  return (
    <section className={`t2i-composer ${over ? 'is-over' : ''}`} data-tour="composer" aria-label="提示词">
      <div className="t2i-fold t2i-fold-head">
        <div className="t2i-fold-in">
          <header className="t2i-composer-head">
            <h3>提示词</h3>
            {draft.templateTitle ? (
              <span className="t2i-tplchip" key={draft.templateId ?? 't'} title={`来自模板：${draft.templateTitle}`}>
                <Icon name="library" size={12} />
                <span className="t2i-tplchip-name">模板：{draft.templateTitle}</span>
                <button type="button" onClick={() => setUi({ libraryOpen: true })}>换</button>
              </span>
            ) : (
              <button type="button" className="t2i-tplchip is-empty" onClick={() => setUi({ libraryOpen: true })}>
                <Icon name="library" size={12} />
                <span>从模板库选一条</span>
              </button>
            )}
          </header>
        </div>
      </div>

      {/* 中段：正文与各行设置。暗房版输入坞展开时它是坞里唯一的滚动区，其余布局下不占盒子（display: contents） */}
      <div className="t2i-composer-mid">
      <div className="t2i-editor">
        <div ref={back} className="t2i-editor-back" aria-hidden="true">
          {tokens.map((t, i) => (t.key ? <mark key={i}>{t.text}</mark> : <span key={i}>{t.text}</span>))}
          {'​'}
        </div>
        <textarea
          ref={ta} id="t2i-prompt" className="t2i-editor-input" value={draft.body} rows={1} spellCheck={false}
          placeholder="写下想要的画面：主体、场景、光线、镜头、风格。要替换的词用 {花括号} 留出来，下面会多出对应的输入框。"
          aria-label="提示词正文" aria-invalid={over} onChange={(e) => setBody(e.target.value)} onScroll={syncScroll}
        />
        <span className={`t2i-counter num ${over ? 'is-over' : ''}`} title="发给模型的全文字数：正文填好变量，再接上修饰词">
          {final.length} / {PROMPT_MAX}
        </span>
      </div>

      <div className="t2i-fold t2i-fold-body">
        <div className="t2i-fold-in">
          <VarFields />

          <div className="t2i-mods" role="group" aria-label="修饰词">
            <span className="t2i-row-label">修饰词</span>
            <div className="t2i-mods-list">
              {draft.modifiers.map((m) => (
                <Chip key={m.text} on title={m.text} onRemove={() => removeModifier(m.text)}>{m.label}</Chip>
              ))}
              <button type="button" className="t2i-add" onClick={() => setPicker(true)}>
                <Icon name="plus" size={12} />{draft.modifiers.length ? '添加' : '添加光线、镜头、风格等修饰词'}
              </button>
            </div>
          </div>

          <div ref={negBox} className={`t2i-neg ${negOpen ? 'is-open' : ''}`}>
            <button type="button" className="t2i-toggle" aria-expanded={negOpen} onClick={() => setUi({ negativeOpen: !negOpen })}>
              <Icon name="right" size={12} />
              <span>反向词</span>
              {!negOpen && draft.negative && <em className="t2i-toggle-peek">{draft.negative}</em>}
            </button>
            <div className="t2i-collapse">
              <div className="t2i-collapse-in">
                <textarea
                  className="t2i-input t2i-neg-input" rows={2} value={draft.negative} spellCheck={false} tabIndex={negOpen ? 0 : -1}
                  placeholder="不想出现的东西，用逗号分开。比如：文字, 水印, logo" aria-label="反向词" onChange={(e) => setNegative(e.target.value)}
                />
                <div className="t2i-neg-acts">
                  <button type="button" className="t2i-add" tabIndex={negOpen ? 0 : -1} onClick={addCommonNegative}><Icon name="plus" size={12} />常用反向词</button>
                  {draft.negative && <button type="button" className="t2i-add" tabIndex={negOpen ? 0 : -1} onClick={() => setNegative('')}>清掉</button>}
                </div>
              </div>
            </div>
          </div>

          <EnhanceBar />

          <div ref={previewBox} className={`t2i-preview ${preview ? 'is-open' : ''}`}>
            <button type="button" className="t2i-toggle" aria-expanded={preview} onClick={() => setPreview((v) => !v)}>
              <Icon name="right" size={12} />
              <span>最终提示词</span>
              <em className="t2i-toggle-peek">真正发给模型的全文</em>
            </button>
            <div className="t2i-collapse">
              <div className="t2i-collapse-in">
                <div className="t2i-preview-box">
                  <p className="t2i-preview-text">{final || '还没有内容。'}</p>
                  {draft.negative.trim() && <p className="t2i-preview-neg"><b>反向词</b>{draft.negative.trim()}</p>}
                  {draft.batch && <p className="t2i-preview-note">批量变量：这里显示第 1 行的结果，其余 {Math.max(0, draft.batch.values.length - 1)} 行各自替换后发出。</p>}
                  <IconBtn icon="copy" label="复制最终提示词" tabIndex={preview ? 0 : -1} disabled={!final} onClick={async () => toast((await copyText(final)) ? '已复制最终提示词' : '复制失败，浏览器不允许访问剪贴板')} />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      </div>

      <footer className="t2i-composer-foot">
        <button type="button" className="t2i-summary num" onClick={() => setUi({ paramsOpen: true })} title="点开改画幅、清晰度、张数、参考图">
          <span key={preset.id}>{preset.group === 'basic' ? ratioText(preset.ratio) : preset.name}</span>
          <i />
          <span key={draft.tier}>{TIER_LABEL[draft.tier]}</span>
          <i />
          <span key={total}>{total} 张</span>
        </button>
        <span className="t2i-composer-gap" />
        <Menu
          label="配方、存为模板、清空" trigger={<><Icon name="more" /><span className="t2i-menu-text">更多</span></>} onPick={(id) => void pick(id)}
          items={[
            { id: 'copy', label: '复制配方', icon: 'copy', disabled: isEmpty },
            { id: 'paste', label: '粘贴配方', icon: 'download' },
            { id: 'save', label: '存为我的模板', icon: 'star', disabled: !draft.body.trim() },
            { id: 'clear', label: '清空编辑器', icon: 'trash', danger: true, disabled: isEmpty },
          ]}
        />
        <Btn variant="quiet" className="t2i-clear" disabled={isEmpty} onClick={clearDraft} title="清空编辑器（可撤销）">清空</Btn>
        <GenerateButton />
      </footer>

      {/* 两个浮层挂到工作台根上：暗房版的输入坞有毛玻璃和滚动区，浮层留在坞里会被它框住 */}
      {picker && createPortal(
        <Dialog title="修饰词" size="md" className="t2i-picker" onClose={() => setPicker(false)} footer={<><span className="t2i-picker-sum">已选 {draft.modifiers.length} 个，生成时接在提示词末尾</span><Btn variant="primary" onClick={() => setPicker(false)}>完成</Btn></>}>
          {draft.modifiers.length > 0 && (
            <div className="t2i-mods-list t2i-picker-on" style={{ ['--n' as string]: draft.modifiers.length } as CSSProperties}>
              {draft.modifiers.map((m) => <Chip key={m.text} on title={m.text} onRemove={() => removeModifier(m.text)}>{m.label}</Chip>)}
            </div>
          )}
          <ModifierPicker />
        </Dialog>,
        portalHost(),
      )}
      {recipe && createPortal(<RecipeDialog onClose={() => setRecipe(false)} />, portalHost())}
    </section>
  );
}
