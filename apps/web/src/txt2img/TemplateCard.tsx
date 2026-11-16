// 模板卡片：画幅小样、标题、用途、标签；点卡片看详情，点「套用」直接进编辑器。
// 这里还放着库面板、详情共用的两个小东西：套用动作 applyAndGo 和画幅小样 RatioThumb。
import { memo } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { PromptTemplate, RatioId } from './library/types';
import { highlight, splitQuery, synonymsOf } from './library/search';
import { applyTemplate, closeDialog, openDialog, setUi, t2i, toast, toggleFavTemplate } from './state';
import { generate } from './queue';
import { Icon, IconBtn } from './ui';
import './library.css';

/** 我的模板带 custom 标记 */
export const isCustom = (tpl: PromptTemplate): boolean => (tpl as { custom?: unknown }).custom === true;

/**
 * 套用模板。成功后收起库抽屉、关掉模板详情；run 为真时接着生成。
 * 用户在「覆盖手写内容」的确认里点了取消，返回 false，什么都不动。
 */
export async function applyAndGo(tpl: PromptTemplate, run = false): Promise<boolean> {
  const ok = await applyTemplate(tpl);
  if (!ok) return false;
  if (t2i.get().dialog?.type === 'template') closeDialog();
  if (t2i.get().ui.libraryOpen) setUi({ libraryOpen: false });
  if (run) await generate();
  else toast(`已套用「${tpl.title}」，变量不填就用默认值`);
  return true;
}

/** 画幅小样：按比例画一个小框，里面写比例 */
export function RatioThumb({ ratio, size = 44 }: { ratio: RatioId; size?: number }): ReactNode {
  const [w, h] = ratio.split(':').map(Number) as [number, number];
  const k = size / Math.max(w, h);
  return (
    <span className="t2i-ratio-thumb" style={{ ['--s' as string]: `${size}px` } as CSSProperties} aria-hidden="true">
      <i style={{ width: Math.max(14, Math.round(w * k)), height: Math.max(14, Math.round(h * k)) }}>{ratio}</i>
    </span>
  );
}

/** 带命中高亮的文字 */
export function Marked({ text, query }: { text: string; query: string }): ReactNode {
  if (!query) return text;
  return highlight(text, query).map((seg, i) => (seg.hit ? <mark key={i} className="t2i-hit">{seg.text}</mark> : seg.text));
}

/** 只在正文里命中时，截一小段正文给人看命中在哪 */
function bodySnippet(tpl: PromptTemplate, query: string): string | null {
  const terms = splitQuery(query);
  if (!terms.length) return null;
  const front = `${tpl.title}\n${tpl.tags.join('\n')}\n${tpl.use}`.toLowerCase();
  const body = tpl.prompt.toLowerCase();
  for (const term of terms) {
    // 原词优先，原词哪儿都没有再看同义词（搜「白色背景」时命中的是正文里的「纯白」）
    for (const word of [term, ...synonymsOf(term)]) {
      if (front.includes(word)) break;
      const at = body.indexOf(word);
      if (at < 0) continue;
      const from = Math.max(0, at - 12);
      const to = Math.min(tpl.prompt.length, at + word.length + 28);
      return `${from > 0 ? '…' : ''}${tpl.prompt.slice(from, to)}${to < tpl.prompt.length ? '…' : ''}`;
    }
  }
  return null;
}

function TemplateCardImpl({ tpl, query = '' }: { tpl: PromptTemplate; query?: string }): ReactNode {
  const fav = t2i.use((s) => s.lib.fav.includes(tpl.id));
  const snippet = query ? bodySnippet(tpl, query) : null;
  return (
    <article className={`t2i-tpl ${fav ? 'is-fav' : ''}`}>
      <button type="button" className="t2i-tpl-main" title="看详情" onClick={() => openDialog({ type: 'template', templateId: tpl.id })}>
        <RatioThumb ratio={tpl.ratio} />
        <span className="t2i-tpl-text">
          <span className="t2i-tpl-title">
            <span><Marked text={tpl.title} query={query} /></span>
            {isCustom(tpl) && <span className="t2i-badge is-accent">我的</span>}
          </span>
          <span className="t2i-tpl-use"><Marked text={tpl.use || '没有写用途'} query={query} /></span>
          {snippet && <span className="t2i-tpl-snippet"><Marked text={snippet} query={query} /></span>}
          {tpl.tags.length > 0 && (
            <span className="t2i-tpl-tags">
              {tpl.tags.map((tag) => <span key={tag}><Marked text={tag} query={query} /></span>)}
            </span>
          )}
        </span>
      </button>
      <div className="t2i-tpl-acts">
        <IconBtn icon={fav ? 'star-fill' : 'star'} label={fav ? '取消收藏' : '收藏'} active={fav} className="t2i-tpl-star" onClick={() => toggleFavTemplate(tpl.id)} />
        <button type="button" className="t2i-tpl-apply" onClick={() => { void applyAndGo(tpl); }}>
          <Icon name="send" size={12} />套用
        </button>
      </div>
    </article>
  );
}

export const TemplateCard = memo(TemplateCardImpl);
