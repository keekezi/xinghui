// 提示词库面板：全部（分类 → 模板）、收藏、最近、我的；搜索、按画幅筛选；我的模板的新建、导入、导出。
// 列表一次只渲染 60 条，滚到底再加 60 条；搜索框自带 150ms 防抖。
// 暗房版和影楼中等宽度下它在抽屉里，影楼宽屏常驻左栏：抽屉的开合与遮罩由 Workbench 管（外层是 .t2i-lib），
// 这里只管内容，根元素是 .t2i-libpanel，撑满外层。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import type { PromptCategory, PromptTemplate, RatioId } from './library/types';
import { ALL_TEMPLATES, CATEGORIES, TEMPLATE_COUNT, findTemplate } from './library/index';
import { searchTemplates } from './library/search';
import { presetOf } from './presets';
import { openDialog, saveUserTemplate, t2i, toast } from './state';
import type { Draft } from './types';
import { Empty, Icon, Menu, SearchBox } from './ui';
import { TemplateCard } from './TemplateCard';
import { RATIO_IDS, cleanTemplate } from './TemplateEditor';
import './library.css';

/** 搜索框的 id：快捷键 `/` 聚焦它 */
export const LIBRARY_SEARCH_ID = 't2i-library-search';
const PAGE = 60;

type Tab = 'all' | 'fav' | 'recent' | 'mine';
type Shape = '' | 'square' | 'portrait' | 'landscape';
const SHAPES: readonly { id: Shape; name: string; hint: string }[] = [
  { id: '', name: '全部画幅', hint: '不按画幅筛选' },
  { id: 'square', name: '方图', hint: '1:1' },
  { id: 'portrait', name: '竖版', hint: '3:4、2:3、9:16' },
  { id: 'landscape', name: '横版', hint: '4:3、3:2、16:9、21:9' },
];
const shapeOf = (ratio: RatioId): Shape => {
  const [w, h] = ratio.split(':').map(Number) as [number, number];
  return w === h ? 'square' : w < h ? 'portrait' : 'landscape';
};

/** 画幅预设对应到库的八种比例里最接近的一种 */
function nearestRatioId(presetId: string): RatioId {
  if (RATIO_IDS.includes(presetId as RatioId)) return presetId as RatioId;
  const r = presetOf(presetId).ratio;
  const want = Math.log(r.w / r.h);
  let best: RatioId = '1:1';
  let gap = Infinity;
  for (const id of RATIO_IDS) {
    const [w, h] = id.split(':').map(Number) as [number, number];
    const d = Math.abs(Math.log(w / h) - want);
    if (d < gap) { gap = d; best = id; }
  }
  return best;
}

/** 把当前编辑器的内容整理成新建模板的初值（创作区的「存为模板」也用它）。编辑器是空的返回 null */
export function seedFromDraft(draft: Draft): Partial<PromptTemplate> | null {
  const prompt = draft.body.trim();
  if (!prompt) return null;
  return {
    title: draft.templateTitle ? `${draft.templateTitle} 改` : '',
    prompt,
    negative: draft.negative.trim() || undefined,
    ratio: nearestRatioId(draft.presetId),
    tags: [],
    // 已经填过的值顺手当默认值，下次套用不用再打
    vars: draft.varDefs.map((v) => ({ ...v, default: draft.vars[v.key]?.trim() || v.default })),
  };
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const two = (n: number) => String(n).padStart(2, '0');

function exportMine() {
  const list = t2i.get().userTemplates;
  if (list.length === 0) { toast('还没有我的模板可以导出'); return; }
  const d = new Date();
  const templates = list.map(({ id: _id, custom: _c, createdAt: _a, updatedAt: _u, ...rest }) => rest);
  download(`星绘我的模板-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}.json`, JSON.stringify({ app: 'xinghui-txt2img', kind: 'templates', version: 1, exportedAt: d.toISOString(), templates }, null, 2));
  toast(`已导出 ${list.length} 条我的模板`);
}

async function importMine(file: File) {
  let raw: unknown;
  try { raw = JSON.parse(await file.text()); } catch { toast('这个文件读不出来，请选从这里导出的 JSON 文件'); return; }
  const rows: unknown[] = Array.isArray(raw) ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { templates?: unknown }).templates) ? (raw as { templates: unknown[] }).templates
    : [raw];
  const have = new Set(t2i.get().userTemplates.map((t) => `${t.title}\n${t.prompt}`));
  let added = 0, same = 0, bad = 0;
  for (const row of rows) {
    const data = cleanTemplate(row);
    if (!data) { bad++; continue; }
    const sig = `${data.title}\n${data.prompt}`;
    if (have.has(sig)) { same++; continue; }
    try { await saveUserTemplate(null, data); have.add(sig); added++; } catch { bad++; }
  }
  if (added === 0 && same === 0) { toast('文件里没有能用的模板'); return; }
  const notes = [same ? `${same} 条已经有了` : '', bad ? `${bad} 条内容不完整` : ''].filter(Boolean).join('，');
  toast(`导入 ${added} 条${notes ? `，跳过 ${rows.length - added} 条（${notes}）` : ''}`);
}

export function LibraryPanel(): ReactNode {
  const mine = t2i.use((s) => s.userTemplates);
  const favIds = t2i.use((s) => s.lib.fav);
  const recentIds = t2i.use((s) => s.lib.recent);

  const [tab, setTab] = useState<Tab>('all');
  const [catId, setCatId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [shape, setShape] = useState<Shape>('');
  const [limit, setLimit] = useState(PAGE);
  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const q = query.trim();
  const cat: PromptCategory | undefined = catId ? CATEGORIES.find((c) => c.id === catId) : undefined;
  const mineSorted = useMemo(() => mine.slice().sort((a, b) => b.updatedAt - a.updatedAt), [mine]);

  /** 当前页签下要搜、要列的那一批；null 表示该显示分类列表 */
  const pool = useMemo<readonly PromptTemplate[] | null>(() => {
    if (tab === 'fav') return favIds.map((id) => findTemplate(id, mine)).filter((t): t is PromptTemplate => !!t);
    if (tab === 'recent') return recentIds.map((id) => findTemplate(id, mine)).filter((t): t is PromptTemplate => !!t);
    if (tab === 'mine') return mineSorted;
    if (q) return [...mineSorted, ...ALL_TEMPLATES];
    return cat ? cat.templates : null;
  }, [tab, favIds, recentIds, mine, mineSorted, q, cat]);

  const list = useMemo(() => {
    if (!pool) return [];
    const shaped = shape ? pool.filter((t) => shapeOf(t.ratio) === shape) : pool;
    return searchTemplates(shaped, q);
  }, [pool, shape, q]);

  /** 分类列表上的数量：按画幅筛过之后的 */
  const catCounts = useMemo(() => new Map(CATEGORIES.map((c) => [c.id, shape ? c.templates.filter((t) => shapeOf(t.ratio) === shape).length : c.templates.length])), [shape]);

  // 换了范围：回到顶部，从第一页开始
  const scope = `${tab}|${catId ?? ''}|${q}|${shape}`;
  useEffect(() => {
    setLimit(PAGE);
    scroller.current?.scrollTo({ top: 0 });
  }, [scope]);

  // 滚到底再加一页
  const more = list.length > limit;
  useEffect(() => {
    const el = sentinel.current;
    if (!more || !el) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setLimit((n) => n + PAGE);
    }, { root: scroller.current, rootMargin: '400px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [more, limit]);

  const pickTab = (next: Tab) => {
    setTab(next);
    if (next === 'all' && tab === 'all') setCatId(null);
  };
  const newFromDraft = () => {
    const seed = seedFromDraft(t2i.get().draft);
    if (!seed) { toast('编辑器里还没有提示词，先写一段再存'); return; }
    openDialog({ type: 'templateEditor', templateId: null, seed });
  };
  const onMineMenu = (id: string) => {
    if (id === 'draft') newFromDraft();
    else if (id === 'import') fileInput.current?.click();
    else if (id === 'export') exportMine();
  };
  const onFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) void importMine(file);
  };

  const tabs: { id: Tab; name: string; count?: number }[] = [
    { id: 'all', name: '全部' },
    { id: 'fav', name: '收藏', count: favIds.length },
    { id: 'recent', name: '最近' },
    { id: 'mine', name: '我的', count: mine.length },
  ];
  const where = tab === 'fav' ? '收藏里' : tab === 'recent' ? '最近用过的里面' : tab === 'mine' ? '我的模板里' : '全库';
  const clearFilters = () => { setQuery(''); setShape(''); };

  let body: ReactNode;
  if (tab === 'all' && !pool) {
    // 分类列表
    body = (
      <ul className="t2i-cats">
        {CATEGORIES.map((c, i) => {
          const n = catCounts.get(c.id) ?? 0;
          return (
            <li key={c.id} style={{ ['--i' as string]: Math.min(i, 14) }}>
              <button type="button" className="t2i-cat" disabled={n === 0} onClick={() => setCatId(c.id)}>
                <span className="t2i-cat-name">{c.name}</span>
                <span className="t2i-cat-count num">{n}</span>
                <span className="t2i-cat-desc">{c.desc}</span>
                <Icon name="right" size={12} />
              </button>
            </li>
          );
        })}
      </ul>
    );
  } else if (list.length === 0) {
    body = q || shape ? (
      <Empty icon="search" title={q ? `${where}没有找到「${q}」` : `${where}没有这种画幅的模板`} desc={q ? '换个说法试试，比如搜产品、场景或平台的名字；多个词用空格分开。' : undefined} action={{ label: q ? '清除搜索' : '清除筛选', onClick: clearFilters }} />
    ) : tab === 'fav' ? (
      <Empty icon="star" title="还没有收藏" desc="在模板卡片上点星标，常用的就会排在这里。" action={{ label: '去看全部模板', onClick: () => setTab('all') }} />
    ) : tab === 'recent' ? (
      <Empty icon="restore" title="还没有用过模板" desc="套用过的模板会按时间排在这里，最多留 20 个。" action={{ label: '去看全部模板', onClick: () => setTab('all') }} />
    ) : tab === 'mine' ? (
      <Empty icon="edit" title="还没有我的模板" desc="把调顺的提示词存成模板，下次换个产品名就能再用。" action={{ label: '新建模板', onClick: () => openDialog({ type: 'templateEditor', templateId: null }) }} />
    ) : (
      <Empty icon="library" title="这个分类还没有模板" action={{ label: '回到全部分类', onClick: () => setCatId(null) }} />
    );
  } else {
    body = (
      <>
        <div className="t2i-tpl-list">
          {list.slice(0, limit).map((tpl) => <TemplateCard key={tpl.id} tpl={tpl} query={q} />)}
        </div>
        {more
          ? <div ref={sentinel} className="t2i-lib-more">还有 {list.length - limit} 条，往下滚继续看</div>
          : list.length > 12 && <div className="t2i-lib-more">到底了，共 {list.length} 条</div>}
      </>
    );
  }

  return (
    <div className="t2i-libpanel">
      <header className="t2i-lib-head">
        <div className="t2i-lib-title">
          <h2>提示词库</h2>
          <span className="num">{TEMPLATE_COUNT} 条模板 · {CATEGORIES.length} 个分类</span>
        </div>
        <SearchBox value={query} onChange={setQuery} placeholder="搜模板：白底、火锅、小红书…" inputId={LIBRARY_SEARCH_ID} />
        <div className="t2i-lib-tabs" role="tablist" aria-label="模板范围">
          {tabs.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'is-on' : ''} onClick={() => pickTab(t.id)}>
              {t.name}{t.count ? <i className="num">{t.count}</i> : null}
            </button>
          ))}
        </div>
        <div className="t2i-lib-shapes" role="radiogroup" aria-label="按画幅筛选">
          {SHAPES.map((s) => (
            <button key={s.id} type="button" role="radio" aria-checked={shape === s.id} className={shape === s.id ? 'is-on' : ''} title={s.hint} onClick={() => setShape(s.id)}>{s.name}</button>
          ))}
        </div>
      </header>

      {tab === 'all' && cat && !q && (
        <div className="t2i-lib-crumb">
          <button type="button" className="t2i-lib-back" onClick={() => setCatId(null)}><Icon name="left" size={12} />全部分类</button>
          <div className="t2i-lib-crumb-text">
            <strong>{cat.name}</strong><span className="num">{list.length} 条</span>
            <p>{cat.desc}</p>
          </div>
        </div>
      )}
      {tab === 'mine' && (
        <div className="t2i-lib-bar">
          <button type="button" className="t2i-lib-new" onClick={() => openDialog({ type: 'templateEditor', templateId: null })}><Icon name="plus" size={12} />新建模板</button>
          <Menu
            label="存为模板、导入、导出" trigger={<span className="t2i-lib-menu"><Icon name="more" size={14} />更多</span>}
            items={[
              { id: 'draft', label: '把当前提示词存为模板', icon: 'edit' },
              { id: 'import', label: '从文件导入', icon: 'upload' },
              { id: 'export', label: '导出成文件', icon: 'download', disabled: mine.length === 0 },
            ]}
            onPick={onMineMenu}
          />
          <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={onFile} />
        </div>
      )}
      {(q || (shape && pool)) && list.length > 0 && (
        <p className="t2i-lib-found" role="status">
          <span>{q ? <>{where}找到 <b className="num">{list.length}</b> 条</> : <>这种画幅的有 <b className="num">{list.length}</b> 条</>}</span>
          <button type="button" className="t2i-link" onClick={clearFilters}>{q ? '清除搜索' : '清除筛选'}</button>
        </p>
      )}

      <div ref={scroller} className="t2i-lib-scroll" key={tab === 'all' && !pool ? 'cats' : 'list'}>
        {body}
      </div>
    </div>
  );
}
