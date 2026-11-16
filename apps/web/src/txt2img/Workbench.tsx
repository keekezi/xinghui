// 文生图工作台入口与两版骨架。
// 两套视觉用同一套组件、同一份状态：根元素按主题写 data-layout（darkroom 沉浸式看片台 / studio 卡片式三栏），
// 各区域渲染同一份 DOM，摆位全在 workbench.css。按主题条件渲染的只有：导轨与二级页签（Nav 内部）、参数贴边条、底片条、队列卡片。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent, FocusEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { Btn } from '../components/controls';
import { openSettings, shell } from '../shell';
import { AssetsPage } from './AssetsPage';
import { BatchVarsDialog } from './BatchVarsDialog';
import { Canvas } from './Canvas';
import { Compare } from './Compare';
import { ComplianceDialog } from './ComplianceDialog';
import { Composer } from './Composer';
import { ExportDialog } from './ExportDialog';
import { Filmstrip } from './Filmstrip';
import { GenerateButton } from './GenerateButton';
import { LibraryPanel } from './LibraryPanel';
import { Nav, NarrowTabs } from './Nav';
import { OnboardingTour } from './Onboarding';
import { ParamsPanel, ParamsStrip } from './ParamsPanel';
import { presetOf, ratioText } from './presets';
import { ProjectDialog } from './ProjectDialog';
import { QueueBadge, QueueDialog, QueuePanel } from './QueuePanel';
import { firstImage, putReference } from './ReferenceSlot';
import { ShortcutsDialog } from './ShortcutsDialog';
import { APPLIED_EVENT, boot, refreshHealth, setUi, t2i, toast } from './state';
import { StorageDialog } from './StorageDialog';
import { TemplateDialog } from './TemplateDialog';
import { TemplateEditor } from './TemplateEditor';
import { ConfirmHost, Icon, IconBtn, ToastHost } from './ui';
import { UsagePage } from './UsagePage';
import { useT2iShortcuts } from './useT2iShortcuts';
import { Viewer } from './Viewer';
import { TIER_LABEL } from '../api';
import './workbench.css';

/** 浮层：同时只开一个，按 dialog.type 渲染 */
function Dialogs(): ReactNode {
  const d = t2i.use((s) => s.dialog);
  if (!d) return null;
  switch (d.type) {
    case 'viewer': return <Viewer assetId={d.assetId} scope={d.scope} />;
    case 'compare': return <Compare a={d.a} b={d.b} />;
    case 'export': return <ExportDialog ids={d.ids} />;
    case 'template': return <TemplateDialog templateId={d.templateId} />;
    case 'templateEditor': return <TemplateEditor templateId={d.templateId} seed={d.seed} />;
    case 'project': return <ProjectDialog projectId={d.projectId} />;
    case 'storage': return <StorageDialog />;
    case 'batchVars': return <BatchVarsDialog varKey={d.key} />;
    case 'compliance': return <ComplianceDialog />;
    case 'shortcuts': return <ShortcutsDialog />;
    case 'queue': return <QueueDialog />;
    default: return null;
  }
}

/** 顶部提示条：没连上服务端、没配密钥、图存不下来 */
function Banners(): ReactNode {
  const health = t2i.use((s) => s.health);
  const ready = t2i.use((s) => s.ready);
  const persistence = t2i.use((s) => s.persistence);
  const [asking, setAsking] = useState(false);
  const recheck = async () => {
    setAsking(true);
    try { await refreshHealth(); } catch { /* 状态里会是 null */ } finally { setAsking(false); }
    if (t2i.get().health) toast('已连上星绘服务');
  };
  const offline = health === null;
  const noKey = !!health && !health.image.configured;
  const memory = ready && persistence === 'memory';
  if (!offline && !noKey && !memory) return null;
  return (
    <div className="t2i-banners">
      {offline && (
        <div className="t2i-banner is-warn" role="alert">
          <Icon name="warn" size={15} />
          <p><b>连不上星绘服务，现在不能出图。</b>请检查网络，或联系管理员确认服务已启动。</p>
          <Btn disabled={asking} onClick={recheck}>{asking ? '检查中…' : '重新检查'}</Btn>
          <Btn onClick={() => openSettings('models')}>打开设置</Btn>
        </div>
      )}
      {noKey && (
        <div className="t2i-banner is-warn" role="alert">
          <Icon name="warn" size={15} />
          <p><b>还没有配置生图密钥，现在不能出图。</b>到「设置 → 模型与密钥」里填上就能用。</p>
          <Btn variant="primary" className="t2i-banner-go" onClick={() => openSettings('models')}>去设置</Btn>
        </div>
      )}
      {memory && (
        <div className="t2i-banner" role="status">
          <Icon name="info" size={15} />
          <p><b>浏览器现在不让保存数据。</b>本次的图关页面后不保留，请及时下载。</p>
        </div>
      )}
    </div>
  );
}

/** 窄屏吸底的操作条：参数摘要、队列读数、生成 */
function ActionBar(): ReactNode {
  const draft = t2i.use((s) => s.draft);
  const preset = presetOf(draft.presetId);
  return (
    <div className="t2i-act">
      <button type="button" className="t2i-act-params" onClick={() => setUi({ paramsOpen: true, libraryOpen: false })} aria-label="出图参数">
        <Icon name="settings" size={15} />
        <span className="num">{ratioText(preset.ratio)} · {TIER_LABEL[draft.tier]} · ×{draft.count}</span>
        {draft.reference && <i className="t2i-act-ref" title="参考图模式" />}
      </button>
      <QueueBadge />
      <GenerateButton compact />
    </div>
  );
}

export function Txt2imgWorkbench(): ReactNode {
  const theme = shell.use((s) => s.theme);
  const settingsOpen = shell.use((s) => s.settingsOpen);
  const tab = t2i.use((s) => s.tab);
  const libOpen = t2i.use((s) => s.ui.libraryOpen);
  const paramsOpen = t2i.use((s) => s.ui.paramsOpen);
  const jobs = t2i.use((s) => s.jobs);
  const recent = t2i.use((s) => s.lib.recent);
  const [dragging, setDragging] = useState(false);
  // 暗房版的输入坞：平时收成一行（提示词摘要、关键参数、生成按钮），点进去或聚焦才展开。别的布局不看这个状态
  const [dockOpen, setDockOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const dragDepth = useRef(0);
  const layout = theme === 'studio' ? 'studio' : 'darkroom';

  useT2iShortcuts();

  // 开库、读资产、问服务端。重复调用无害
  useEffect(() => { boot().catch(() => toast('工作台启动时出了点问题，刷新页面再试')); }, []);

  // 设置窗口关掉后重新问一次服务端（刚填的密钥马上生效）
  const wasOpen = useRef(settingsOpen);
  useEffect(() => {
    if (wasOpen.current && !settingsOpen) refreshHealth().catch(() => { /* 提示条会显示没连上 */ });
    wasOpen.current = settingsOpen;
  }, [settingsOpen]);

  // 套用了模板（最近使用变了）就把库抽屉收起来
  const lastRecent = useRef(recent);
  useEffect(() => {
    if (lastRecent.current !== recent && recent[0] !== undefined && recent[0] !== lastRecent.current[0] && t2i.get().ui.libraryOpen) setUi({ libraryOpen: false });
    lastRecent.current = recent;
  }, [recent]);

  // 套用了模板：暗房版把输入坞展开（要填变量）；窄屏和影楼版把创作区滚回顶部，让编辑器回到视野里
  useEffect(() => {
    const onApplied = () => {
      setDockOpen(true);
      window.requestAnimationFrame(() => {
        const el = main.current;
        if (el && el.scrollTop > 0) el.scrollTo({ top: 0, behavior: 'smooth' });
      });
    };
    window.addEventListener(APPLIED_EVENT, onApplied);
    return () => window.removeEventListener(APPLIED_EVENT, onApplied);
  }, []);

  /** 收起输入坞；焦点还在坞里就拿走，免得键盘输入落到看不见的控件上 */
  const foldDock = useCallback(() => {
    setDockOpen(false);
    const at = document.activeElement;
    if (at instanceof HTMLElement && dock.current?.contains(at)) at.blur();
  }, []);

  // 新任务入队：收起输入坞，把画布让给任务卡片。有图出完：也收起；这时人正在坞里打字（准备下一张）就不打断
  const seen = useRef({ total: jobs.length, done: jobs.filter((j) => j.status === 'done').length });
  useEffect(() => {
    const now = { total: jobs.length, done: jobs.filter((j) => j.status === 'done').length };
    const before = seen.current;
    seen.current = now;
    if (now.total > before.total) { foldDock(); return; }
    if (now.done > before.done) {
      const at = document.activeElement;
      const typing = at instanceof HTMLElement && !!dock.current?.contains(at) && (at instanceof HTMLTextAreaElement || at instanceof HTMLInputElement);
      if (!typing) foldDock();
    }
  }, [jobs, foldDock]);

  // 点画布或底片条：收起输入坞
  useEffect(() => {
    if (!dockOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target;
      if (!(t instanceof Element) || dock.current?.contains(t)) return;
      if (t.closest('.t2i-results, .t2i-foot')) foldDock();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [dockOpen, foldDock]);

  // 焦点进了输入坞就展开。底行的参数摘要和生成按钮除外：收起时它们照常可用，不该因为点了一下就把图挡住
  const onDockFocus = (e: FocusEvent<HTMLDivElement>) => {
    const t = e.target as Element;
    if (!e.currentTarget.contains(t)) return;
    if (!t.closest('.t2i-composer-foot, .t2i-dock-fold')) setDockOpen(true);
  };
  const onDockKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && !e.defaultPrevented && e.currentTarget.contains(e.target as Element)) foldDock();
  };

  // 粘贴图片当参考图
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const s = t2i.get();
      if (shell.get().view !== 'create' || shell.get().settingsOpen || s.tab !== 'create' || s.dialog) return;
      const file = firstImage(e.clipboardData?.items);
      if (!file) return;
      e.preventDefault();
      void putReference(file, file.name && file.name !== 'image.png' ? file.name : '粘贴的图片').then(() => { if (t2i.get().draft.reference) toast('已设为参考图'); });
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  // 暗房版：画布要给悬浮的输入坞让出高度
  useEffect(() => {
    const el = dock.current, host = root.current;
    if (!el || !host || typeof ResizeObserver === 'undefined') return;
    const sync = () => host.style.setProperty('--t2i-dock-h', `${Math.round(el.offsetHeight)}px`);
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    sync();
    return () => ro.disconnect();
  }, [tab]);

  // 拖入的虚化层一定要能收掉：参考图框接住拖放时会 stopPropagation，外层的 onDrop 收不到；
  // 拖出浏览器窗口、按 Esc 取消拖动时也没有 drop。所以在 window 上用捕获阶段兜底复位。
  useEffect(() => {
    const reset = () => { dragDepth.current = 0; setDragging(false); };
    const onLeaveWindow = (e: globalThis.DragEvent) => { if (!e.relatedTarget) reset(); };
    window.addEventListener('drop', reset, true);
    window.addEventListener('dragend', reset, true);
    window.addEventListener('dragleave', onLeaveWindow, true);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('drop', reset, true);
      window.removeEventListener('dragend', reset, true);
      window.removeEventListener('dragleave', onLeaveWindow, true);
      window.removeEventListener('blur', reset);
    };
  }, []);

  // 整页拖入图片当参考图
  const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files');
  const onDragEnter = (e: DragEvent) => { if (tab === 'create' && hasFiles(e)) { dragDepth.current++; setDragging(true); } };
  const onDragLeave = (e: DragEvent) => { if (hasFiles(e)) { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); } };
  const onDrop = (e: DragEvent) => {
    dragDepth.current = 0;
    setDragging(false);
    if (tab !== 'create' || !hasFiles(e)) return;
    e.preventDefault();
    const file = firstImage(e.dataTransfer.files);
    if (!file) { toast('只能放图片'); return; }
    void putReference(file).then(() => { if (t2i.get().draft.reference) toast('已设为参考图'); });
  };

  return (
    <div
      ref={root} className={`t2i ${dragging ? 'is-dragging' : ''}`} data-layout={layout} data-tab={tab}
      data-lib={libOpen ? 'open' : 'closed'} data-params={paramsOpen ? 'open' : 'closed'}
      onDragEnter={onDragEnter} onDragLeave={onDragLeave} onDragOver={(e) => { if (hasFiles(e)) e.preventDefault(); }} onDrop={onDrop}
    >
      <Banners />
      <Nav layout={layout} />

      {tab === 'create' && (
        <>
          <aside className="t2i-lib" aria-label="提示词库" data-tour="library">
            <LibraryPanel />
          </aside>
          <button type="button" className="t2i-scrim t2i-scrim-lib" aria-label="收起模板库" tabIndex={-1} onClick={() => setUi({ libraryOpen: false })} />

          <section className="t2i-main" ref={main}>
            <div ref={dock} className={`t2i-dock ${dockOpen ? 'is-open' : 'is-folded'}`} onFocus={onDockFocus} onKeyDown={onDockKey}>
              <button type="button" className="t2i-dock-fold" onClick={foldDock} aria-label="收起输入区" title="收起输入区（Esc）"><Icon name="down" size={14} /></button>
              <Composer />
            </div>
            <div className="t2i-results">
              <Canvas />
            </div>
          </section>

          <button type="button" className="t2i-scrim t2i-scrim-side" aria-label="收起参数" tabIndex={-1} onClick={() => setUi({ paramsOpen: false })} />
          <aside className="t2i-side" aria-label="出图参数">
            <div className="t2i-side-card t2i-side-params">
              <header className="t2i-side-head">
                <h3>出图参数</h3>
                <IconBtn className="t2i-side-close" icon="close" label="收起参数（Esc）" onClick={() => setUi({ paramsOpen: false })} />
              </header>
              <ParamsPanel />
            </div>
            {layout === 'studio' && <QueuePanel />}
          </aside>

          {layout === 'darkroom' && <ParamsStrip />}
          {layout === 'darkroom' && <footer className="t2i-foot"><Filmstrip /></footer>}
          <ActionBar />
        </>
      )}
      {tab === 'assets' && <div className="t2i-page" key="assets"><AssetsPage /></div>}
      {tab === 'usage' && <div className="t2i-page" key="usage"><UsagePage /></div>}

      <NarrowTabs />

      <div className="t2i-drop" aria-hidden="true">
        <div><Icon name="image" size={26} /><strong>松手，把这张图当参考图</strong><span>模型会参照它的构图和内容来画</span></div>
      </div>

      <Dialogs />
      <ConfirmHost />
      <ToastHost />
      <OnboardingTour />
    </div>
  );
}
