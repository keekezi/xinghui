// 大图查看：适应窗口 / 100% 两档、拖动平移、上一张下一张、按档位预览放大效果、信息栏与全部操作。
// 尺寸如实标注：模型原生多大、底片多大、选了 2K / 4K 时写明是在本机放大到多大。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { Tier } from '../api';
import { TIER_LABEL, TIERS } from '../api';
import { Btn, Segmented } from '../components/controls';
import type { AssetMeta, Id } from './types';
import { closeDialog, openDialog, t2i, toast } from './state';
import { moveToProject, renameAsset, setNote } from './assets';
import { getImage } from './db';
import { sizeAtTier } from './imaging';
import { presetOf, ratioText } from './presets';
import { useImageUrl } from './urls';
import {
  assetView, copyText, favWithCatch, oneMore, purgeAsk, quickDownload, regenFromImage, restoreWithCatch, reuseParams,
  saveAsTemplate, secsText, sendToRetouch, sizeFacts, trashWithCatch, visibleAssets,
} from './AssetCard';
import { Compare } from './Compare';
import { ExportDialog } from './ExportDialog';
import { TagEditor } from './TagEditor';
import { Dialog, Icon, IconBtn, Menu, Select, bytesText } from './ui';
import './canvas.css';

const TIER_OPTIONS = TIERS.map((t) => ({ id: t, label: TIER_LABEL[t] }));
const canCopyImage = typeof navigator !== 'undefined' && !!navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem !== 'undefined';

function fullTime(ts: number): string {
  const d = new Date(ts);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function Fact({ k, children }: { k: string; children: ReactNode }): ReactNode {
  return <div className="t2i-fact"><dt>{k}</dt><dd>{children}</dd></div>;
}

/** 看片台：图片、缩放、平移 */
function Stage({ asset, tier }: { asset: AssetMeta; tier: Tier }): ReactNode {
  const { url, loading, slim } = useImageUrl(asset.id, tier === '1k' ? undefined : tier);
  const el = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [full, setFull] = useState(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const drag = useRef<{ id: number; x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);

  const dim = sizeAtTier(asset, tier);
  const fitScale = box.w && box.h ? Math.min(box.w / dim.width, box.h / dim.height, 1) : 0;
  const scale = full ? 1 : fitScale;
  const maxX = Math.max(0, (dim.width * scale - box.w) / 2), maxY = Math.max(0, (dim.height * scale - box.h) / 2);
  const clamp = (p: { x: number; y: number }, mx = maxX, my = maxY) => ({ x: Math.max(-mx, Math.min(mx, p.x)), y: Math.max(-my, Math.min(my, p.y)) });
  const canZoom = fitScale > 0 && fitScale < 0.999;

  useEffect(() => {
    const node = el.current;
    if (!node) return;
    const ro = new ResizeObserver(() => setBox({ w: node.clientWidth, h: node.clientHeight }));
    ro.observe(node);
    setBox({ w: node.clientWidth, h: node.clientHeight });
    return () => ro.disconnect();
  }, []);
  // 换图、换档位：回到适应窗口
  useEffect(() => { setFull(false); setPos({ x: 0, y: 0 }); }, [asset.id, tier]);

  /** 切换两档。at 是鼠标相对看片台中心的位置：放大后那一点仍在鼠标下 */
  const toggle = (at?: { x: number; y: number }) => {
    if (!canZoom) return;
    if (full) { setFull(false); setPos({ x: 0, y: 0 }); return; }
    const mx = Math.max(0, (dim.width - box.w) / 2), my = Math.max(0, (dim.height - box.h) / 2);
    setFull(true);
    setPos(at ? clamp({ x: at.x - at.x / fitScale, y: at.y - at.y / fitScale }, mx, my) : { x: 0, y: 0 });
  };
  // 空格由 Viewer 的快捷键转过来
  useEffect(() => {
    const onToggle = () => toggle();
    window.addEventListener('t2i-viewer-zoom', onToggle);
    return () => window.removeEventListener('t2i-viewer-zoom', onToggle);
  });

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: pos.x, oy: pos.y, moved: false };
    if (full) { e.currentTarget.setPointerCapture(e.pointerId); setDragging(true); }
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true;
    if (full) setPos(clamp({ x: d.ox + dx, y: d.oy + dy }));
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    setDragging(false);
    void d; void e;
  };
  const dbl = (e: React.MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    toggle({ x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 });
  };
  const wheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (full) setPos((p) => clamp({ x: p.x - e.deltaX, y: p.y - e.deltaY }));
  };

  const style: CSSProperties = {
    width: Math.round(dim.width * scale), height: Math.round(dim.height * scale),
    transform: `translate(calc(-50% + ${pos.x}px), calc(-50% + ${pos.y}px))`,
  };

  return (
    <div
      ref={el} className={`t2i-view-stage ${full ? 'is-full' : ''} ${dragging ? 'is-dragging' : ''} ${canZoom ? 'can-zoom' : ''}`}
      tabIndex={0} data-autofocus="" aria-label="看片台：双击或按空格切换缩放，放大后拖动平移"
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onDoubleClick={dbl} onWheel={wheel}
    >
      {url && scale > 0 ? <img key={asset.id} className="t2i-view-img" src={url} alt={asset.title} style={style} draggable={false} /> : <span className="t2i-view-wait"><i /><i /><i /></span>}
      {loading && url && <span className="t2i-view-note is-busy">正在本机放大到 {TIER_LABEL[tier]}（{dim.width}×{dim.height}）…</span>}
      {slim && <span className="t2i-view-note">仅存参数：底片已清理，这是缩略图。可以按原参数重新生成。</span>}
      <div className="t2i-view-zoom" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <button type="button" className={!full ? 'is-on' : ''} onClick={() => { if (full) toggle(); }}>适应窗口</button>
        <button type="button" className={full ? 'is-on' : ''} disabled={!canZoom} onClick={() => { if (!full) toggle(); }}>100%</button>
        {canZoom && <span className="num">{Math.round(scale * 100)}%</span>}
      </div>
    </div>
  );
}

const MORE_ITEMS = [
  { id: 'export', label: '导出设置…', icon: 'download' },
  { id: 'copyimg', label: '复制图片', icon: 'copy' },
  { id: 'cmp-prev', label: '与上一张对比', icon: 'compare' },
  { id: 'cmp-ref', label: '与参考图对比', icon: 'compare' },
  { id: 'retouch', label: '送去修图', icon: 'send' },
  { id: 'template', label: '存为我的模板', icon: 'library' },
] as const;

export function Viewer({ assetId, scope }: { assetId: Id; scope: 'batch' | 'assets' }): ReactNode {
  const assets = t2i.use((s) => s.assets);
  const filter = t2i.use((s) => s.filter);
  const projects = t2i.use((s) => s.projects);
  const fTier = assetView.use((s) => s.tier);
  const fCat = assetView.use((s) => s.category);
  const [tier, setTier] = useState<Tier>('1k');
  const [infoOpen, setInfoOpen] = useState(true);
  const [sub, setSub] = useState<null | { type: 'export' } | { type: 'compare'; b: Id }>(null);

  const asset = useMemo(() => assets.find((a) => a.id === assetId), [assets, assetId]);
  const list = useMemo(() => {
    if (!asset) return [];
    if (scope === 'batch') {
      const batch = assets.filter((a) => a.batchId === asset.batchId && !a.trashedAt).reverse();
      return batch.some((a) => a.id === assetId) ? batch : [asset];
    }
    const vis = visibleAssets(assets, filter, fTier, fCat);
    if (vis.some((a) => a.id === assetId)) return vis;
    const live = assets.filter((a) => !a.trashedAt);
    return live.some((a) => a.id === assetId) ? live : [asset];
  }, [assets, asset, assetId, scope, filter, fTier, fCat]);
  const idx = list.findIndex((a) => a.id === assetId);

  // 这张被彻底删掉了：关掉
  useEffect(() => { if (!asset) closeDialog(); }, [asset]);

  const go = (d: number) => {
    const next = list[idx + d];
    if (next) openDialog({ type: 'viewer', assetId: next.id, scope });
  };
  /** 扔进回收站并跳到下一张（没有下一张就上一张，都没有就关掉） */
  const toss = () => {
    if (!asset) return;
    const next = list[idx + 1] ?? list[idx - 1];
    if (next) openDialog({ type: 'viewer', assetId: next.id, scope }); else closeDialog();
    void trashWithCatch([asset.id]);
  };
  const copyImage = async () => {
    if (!asset) return;
    try {
      const blob = asset.hasImage ? await getImage(asset.id) : null;
      if (!blob) { toast('这张只剩参数，没有底片可复制'); return; }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      toast('图片已复制');
    } catch { toast('浏览器不让复制图片，请用下载'); }
  };

  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (!asset || sub || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (t?.closest('.t2i-menu-list')) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const trashed = asset.trashedAt > 0;
    if (k === 'ArrowLeft') go(-1);
    else if (k === 'ArrowRight') go(1);
    else if (k === ' ') { if (t?.tagName === 'BUTTON') return; window.dispatchEvent(new Event('t2i-viewer-zoom')); }
    else if (k === 'f' && !trashed) void favWithCatch([asset.id]);
    else if (k === 'x' && !trashed) toss();
    else if (k === 'd' && !trashed) void quickDownload([asset.id]);
    else if (k === 'r') void oneMore(asset);
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  if (!asset) return null;

  const p = asset.params;
  const trashed = asset.trashedAt > 0;
  const facts = sizeFacts(asset);
  const preview = sizeAtTier(asset, tier);
  const preset = presetOf(p.presetId);
  const prev = list[idx - 1] ?? list[idx + 1];
  const moreItems = MORE_ITEMS.filter((it) => {
    if (it.id === 'copyimg') return canCopyImage && asset.hasImage;
    if (it.id === 'cmp-prev') return !!prev;
    if (it.id === 'cmp-ref') return !!p.refId;
    if (it.id === 'retouch') return asset.hasImage;
    return true;
  });
  const more = (id: string) => {
    if (id === 'export') setSub({ type: 'export' });
    else if (id === 'copyimg') void copyImage();
    else if (id === 'cmp-prev' && prev) setSub({ type: 'compare', b: prev.id });
    else if (id === 'cmp-ref' && p.refId) setSub({ type: 'compare', b: `ref:${p.refId}` });
    else if (id === 'retouch') void sendToRetouch(asset);
    else if (id === 'template') saveAsTemplate(asset);
  };
  const projectOptions = [{ id: '', label: '未归档' }, ...projects.map((x) => ({ id: x.id, label: x.name }))];

  return (
    <Dialog title={asset.title || '大图'} size="full" className={`t2i-viewer ${infoOpen ? 'has-info' : ''}`} onClose={closeDialog}>
      <div className="t2i-view">
        <div className="t2i-view-main">
          <Stage asset={asset} tier={asset.hasImage ? tier : '1k'} />
          <button type="button" className="t2i-view-nav is-prev" aria-label="上一张（←）" title="上一张（←）" disabled={idx <= 0} onClick={() => go(-1)}><Icon name="left" size={20} /></button>
          <button type="button" className="t2i-view-nav is-next" aria-label="下一张（→）" title="下一张（→）" disabled={idx < 0 || idx >= list.length - 1} onClick={() => go(1)}><Icon name="right" size={20} /></button>
          <div className="t2i-view-bar">
            <span className="t2i-view-count num">{idx + 1} / {list.length}</span>
            {asset.hasImage && (
              <label className="t2i-view-tier" title="预览各档位的放大效果。2K、4K 是在本机放大，不含新的细节">
                <span>预览</span>
                <Segmented label="预览档位" value={tier} options={TIER_OPTIONS} onChange={setTier} />
                <span className="num">{preview.width}×{preview.height}{preview.upscaled ? ' · 本机放大' : ' · 未放大'}</span>
              </label>
            )}
            <IconBtn icon="info" label={infoOpen ? '收起信息栏' : '展开信息栏'} active={infoOpen} onClick={() => setInfoOpen((v) => !v)} />
          </div>
        </div>

        {infoOpen && (
          <aside className="t2i-view-info" key={asset.id}>
            {trashed ? (
              <div className="t2i-view-acts">
                <p className="t2i-view-warn"><Icon name="trash" size={14} />这张在回收站里，7 天后自动清除。</p>
                <Btn variant="primary" onClick={() => void restoreWithCatch([asset.id])}><Icon name="restore" size={14} />恢复</Btn>
                <Btn onClick={() => { void purgeAsk([asset.id]); }}><Icon name="trash" size={14} />彻底删除</Btn>
              </div>
            ) : (
              <div className="t2i-view-acts">
                <Btn variant="primary" title="同参数再排一张（R）" onClick={() => void oneMore(asset)}><Icon name="retry" size={14} />再来一张</Btn>
                <Btn title="把这张的全部参数回填编辑器，改完再生成" onClick={() => void reuseParams(asset)}><Icon name="edit" size={14} />微调重生成</Btn>
                <Btn title="把这张图设为参考图，提示词沿用" disabled={!asset.hasImage} onClick={() => void regenFromImage(asset)}><Icon name="image" size={14} />以图再生</Btn>
                <div className="t2i-view-icons">
                  <IconBtn icon={asset.favorite ? 'star-fill' : 'star'} label={asset.favorite ? '取消收藏（F）' : '收藏（F）'} active={!!asset.favorite} onClick={() => void favWithCatch([asset.id])} />
                  <IconBtn icon="download" label="下载：按上次的导出设置（D）" disabled={!asset.hasImage} onClick={() => void quickDownload([asset.id])} />
                  <IconBtn icon="copy" label="复制提示词" onClick={() => void copyText(p.prompt, '提示词已复制')} />
                  <IconBtn icon="trash" label="移到回收站并看下一张（X）" onClick={toss} />
                  <Menu label="更多操作" trigger={<Icon name="more" />} items={moreItems} onPick={more} />
                </div>
              </div>
            )}

            <section className="t2i-view-sec">
              <h4>尺寸</h4>
              <dl className="t2i-facts">
                <Fact k="模型原生"><b className="num">{facts.native}</b></Fact>
                {facts.master && <Fact k="底片"><span className="num">{facts.master}</span><small>裁到 {ratioText(p.ratio)} 画幅，未放大</small></Fact>}
                <Fact k={`导出（${TIER_LABEL[p.tier]}）`}>
                  <span className="num">{facts.out}</span>
                  {facts.upscaled ? <span className="t2i-badge is-warn">已在本机放大到 {facts.out}</span> : <small>与底片一致，未放大</small>}
                </Fact>
                {!asset.hasImage && <Fact k="状态"><span className="t2i-badge is-warn">仅存参数</span><small>底片已清理</small></Fact>}
              </dl>
            </section>

            <section className="t2i-view-sec">
              <h4>提示词<button type="button" className="t2i-view-copy" onClick={() => void copyText(p.prompt, '提示词已复制')}><Icon name="copy" size={12} />复制</button></h4>
              <p className="t2i-view-prompt">{p.prompt}</p>
              {p.negative && (
                <>
                  <h4>反向词</h4>
                  <p className="t2i-view-prompt is-neg">{p.negative}</p>
                </>
              )}
            </section>

            <section className="t2i-view-sec">
              <h4>生成信息</h4>
              <dl className="t2i-facts">
                <Fact k="画幅">{preset.name.includes(ratioText(p.ratio)) ? preset.name : `${preset.name} · ${ratioText(p.ratio)}`}</Fact>
                <Fact k="档位">{TIER_LABEL[p.tier]}</Fact>
                <Fact k="模型">
                  {asset.model || '未知'}
                  {asset.fallback ? <span className="t2i-badge is-warn" title="主模型失败后换的备用模型">由备用模型生成</span> : <small>主用模型</small>}
                </Fact>
                <Fact k="耗时"><span className="num">{secsText(asset.ms)}</span></Fact>
                <Fact k="时间"><span className="num">{fullTime(asset.createdAt)}</span></Fact>
                <Fact k="模板">{p.source.templateTitle || '手写'}</Fact>
                <Fact k="参考图">{p.refId ? <button type="button" className="t2i-view-link" onClick={() => setSub({ type: 'compare', b: `ref:${p.refId}` })}>用了参考图，点开对比</button> : '没用'}</Fact>
                <Fact k="占用"><span className="num">{bytesText(asset.bytes)}</span></Fact>
                <Fact k="下载">{asset.downloadedAt ? `已下载（${fullTime(asset.downloadedAt)}）` : '还没下载'}</Fact>
              </dl>
            </section>

            {!trashed && (
              <section className="t2i-view-sec">
                <h4>整理</h4>
                <label className="t2i-view-field">
                  <span>标题</span>
                  <input
                    className="t2i-input" defaultValue={asset.title} maxLength={60} placeholder="给这张图起个名字"
                    onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== asset.title) renameAsset(asset.id, v).catch(() => toast('没能改名')); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                  />
                </label>
                <label className="t2i-view-field">
                  <span>项目</span>
                  <Select label="所在项目" value={asset.projectId} options={projectOptions} onChange={(v) => { moveToProject([asset.id], v).catch(() => toast('没能移动')); }} />
                </label>
                <div className="t2i-view-field">
                  <span>标签</span>
                  <TagEditor ids={[asset.id]} />
                </div>
                <label className="t2i-view-field">
                  <span>备注</span>
                  <textarea
                    className="t2i-input" rows={2} defaultValue={asset.note} maxLength={300} placeholder="客户名、用途"
                    onBlur={(e) => { const v = e.target.value.trim(); if (v !== asset.note) setNote(asset.id, v).catch(() => toast('没能保存备注')); }}
                  />
                </label>
              </section>
            )}

            <p className="t2i-view-keys">← → 翻页 · 空格 缩放 · F 收藏 · X 回收站 · D 下载 · R 再来一张</p>
          </aside>
        )}
      </div>
      {sub?.type === 'export' && <ExportDialog ids={[asset.id]} onClose={() => setSub(null)} />}
      {sub?.type === 'compare' && <Compare a={asset.id} b={sub.b} onClose={() => setSub(null)} />}
    </Dialog>
  );
}
