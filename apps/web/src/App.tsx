// 页面骨架：顶栏（工作台切换、外观、设置）+ 当前工作台，外加几个浮层。
// 修图工作台：看片台 + 风格栏 + 胶片条 + 底栏。文生图工作台：txt2img/Workbench。
// 修图有两种方式（mretouch/）：本机修图用 Stage / LookRail / BottomBar；模型修图换成 ModelStage / 模型修图栏 / ReviewBar。
// 两种方式的状态各自保留，来回切看到的是各自的结果。
import { useEffect } from 'react';
import { addPhotoHook, backToEmpty, bootAdvisor, bootEngine, openPanel, runToastAction, store, teardown } from './state';
import { openSettings, setView, shell, THEME_NAMES, toggleTheme, type View } from './shell';
import { useShortcuts } from './hooks/useShortcuts';
import { BatchConfirm } from './mretouch/BatchConfirm';
import { capability, capStore, watchCapability } from './mretouch/capability';
import { localAvailable } from './mretouch/base';
import { forgetFace, ModelRailBox, ModelStage } from './mretouch/ModelStage';
import { ReviewBar } from './mretouch/ReviewBar';
import { cancelAll, cancelJob, hasActive, prioritize, runnerInfo, runnerTuning } from './mretouch/runner';
import { enterRefine, forgetPhoto, mr, resetAll as resetModel, storeEnv } from './mretouch/store';
import { VersionInfo } from './mretouch/VersionInfo';
import { dropImages, memoryInfo } from './mretouch/versions';

// 调试与端到端测试用的只读句柄（模型修图）：读状态、把核对间隔调小。不能借它绕过同意或改成片
(window as unknown as { __xhMr?: unknown }).__xhMr = { get state() { return mr.get(); }, capability, runnerInfo, runnerTuning, memoryInfo };
import { BottomBar } from './components/BottomBar';
import { Btn } from './components/controls';
import { Drawer } from './components/Drawer';
import { ExportSheet } from './components/ExportSheet';
import { Filmstrip } from './components/Filmstrip';
import { Intro } from './components/Intro';
import { Wordmark } from './components/Logo';
import { LookRail } from './components/LookRail';
import { Palette } from './components/Palette';
import { RetouchSheet } from './components/RetouchSheet';
import { Stage } from './components/Stage';
import { SettingsDialog } from './settings/SettingsDialog';
import { AccountLayer, TopAccount } from './account/AccountLayer';
import { AccountPage } from './account/AccountPage';
import { account, bootAccount } from './account/store';
import { AdminPage } from './admin/AdminPage';
import { Txt2imgWorkbench } from './txt2img/Workbench';

const VIEWS: readonly { id: View; label: string; hint: string }[] = [
  { id: 'retouch', label: '修图', hint: '本机修图或模型修图，把照片修好' },
  { id: 'create', label: '文生图', hint: '用提示词出商业配图' },
];

export function App() {
  useShortcuts();
  // 卸载时释放修图会话（WebGL 上下文和纹理），不留泄漏
  useEffect(() => teardown, []);
  // 空闲时准备引擎：图形上下文与设备分档、着色器预编译、分析 Worker 预热（第一张照片就不用等）
  useEffect(() => bootEngine(), []);
  // 问一次服务端在不在（AI 微调）；不在就整个功能静默关闭
  useEffect(() => bootAdvisor(), []);
  // 账号系统：服务端开了才有登录入口与积分；没开就当它不存在
  useEffect(() => { void bootAccount(); }, []);
  // 模型修图：本机引擎分档（用不了时自动切过去）、生图服务状态；store 需要的两样外部信息；照片离开这一批时释放成片
  useEffect(() => {
    storeEnv.localAvailable = localAvailable;
    storeEnv.photoOrder = () => store.get().photos.map((p) => p.id);
    const offRemoved = addPhotoHook('removed', (id: number) => {
      for (const j of mr.get().jobs) if (j.photoId === id) cancelJob(j.id);
      dropImages(forgetPhoto(id));
      forgetFace(id);
    });
    const offReset = addPhotoHook('reset', () => {
      cancelAll();
      dropImages(resetModel());
      forgetFace();
    });
    const stop = watchCapability();
    // 离开提醒：模型修图还有排队或进行中的任务（任务在浏览器里，关页面就中断）
    const warn = (e: BeforeUnloadEvent) => {
      if (!hasActive()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
      stop();
      offRemoved();
      offReset();
    };
  }, []);
  // 照片拖到看片台以外（面板遮罩、顶栏）时，别让浏览器把它当成网页打开
  useEffect(() => {
    const stop = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    };
    window.addEventListener('dragover', stop);
    window.addEventListener('drop', stop);
    return () => {
      window.removeEventListener('dragover', stop);
      window.removeEventListener('drop', stop);
    };
  }, []);
  const view = shell.use((s) => s.view);
  const theme = shell.use((s) => s.theme);
  const phase = store.use((s) => s.phase);
  const intro = store.use((s) => s.intro);
  const name = store.use((s) => s.photo?.name);
  const hasFile = store.use((s) => !!s.photo && s.currentId > 0);
  const engineReady = store.use((s) => s.engine === 'ready');
  const toast = store.use((s) => s.toast);
  const drawer = store.use((s) => s.panel === 'drawer');
  const count = store.use((s) => s.photos.length);
  const index = store.use((s) => s.photos.findIndex((p) => p.id === s.currentId));
  const mode = mr.use((s) => s.mode);
  const capFailed = capStore.use((s) => s.cap.local === 'failed');
  const currentId = store.use((s) => s.currentId);
  const ready = phase === 'ready';
  const retouch = view === 'retouch';
  const model = retouch && mode === 'model';
  // 模型修图模式下点开某张排队中的照片：那一张提到队首
  useEffect(() => {
    if (model && currentId > 0) prioritize(currentId);
  }, [model, currentId]);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const vi = VIEWS.findIndex((v) => v.id === view);
  // 账户中心与管理后台只在账号系统开着时存在；没开（或问清楚之前就落在这两页）时回修图台
  const accReady = account.use((s) => s.ready);
  const accOn = account.use((s) => s.enabled);
  const page = view === 'account' || view === 'admin';
  useEffect(() => {
    if (page && accReady && !accOn) setView('retouch');
  }, [page, accReady, accOn]);

  return (
    <div className={`app view-${view} is-${phase} mode-${model ? 'model' : 'local'} ${capFailed ? 'is-no-gpu' : ''} ${drawer ? 'has-drawer' : ''} ${intro ? 'has-intro' : ''} ${retouch && count > 1 && phase !== 'empty' ? 'has-strip' : ''}`}>
      <header className="top">
        <Wordmark size={30} />
        {/* 工作台切换：Motion Prompt #060 Segmented */}
        <nav className={`views ${vi < 0 ? 'is-off' : ''}`} aria-label="工作台" style={{ ['--i' as string]: Math.max(0, vi) }}>
          <span className="views-thumb" />
          {VIEWS.map((v) => (
            <button key={v.id} type="button" className={v.id === view ? 'is-on' : ''} aria-current={v.id === view ? 'page' : undefined} title={v.hint} onClick={() => setView(v.id)}>
              {v.label}
            </button>
          ))}
        </nav>
        <div className="top-file">
          {retouch && phase !== 'empty' && (
            <button type="button" className="file" onClick={backToEmpty} title={count > 1 ? '关掉这一批，重新开始' : '换一张照片'}>
              <span>{name ?? '示例人像'}</span>
              {count > 1 && index >= 0 && <em className="file-count num">· {index + 1} / {count}</em>}
              <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
            </button>
          )}
        </div>
        {retouch && (
          <button type="button" className="k" onClick={() => openPanel('palette')} aria-label="命令面板">
            <kbd>{mac ? '⌘' : 'Ctrl'}</kbd><kbd>K</kbd>
          </button>
        )}
        <TopAccount />
        <button type="button" className="top-icon" onClick={toggleTheme} title={`外观：${THEME_NAMES[theme]}（点一下换成${THEME_NAMES[theme === 'studio' ? 'darkroom' : 'studio']}）`} aria-label="切换外观">
          {theme === 'studio' ? (
            <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true"><circle cx="10" cy="10" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M10 2.2v2.2M10 15.6v2.2M2.2 10h2.2M15.6 10h2.2M4.5 4.5l1.6 1.6M13.9 13.9l1.6 1.6M4.5 15.5l1.6-1.6M13.9 6.1l1.6-1.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
          ) : (
            <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true"><path d="M15.8 12.3A6.6 6.6 0 0 1 7.7 4.2a6.6 6.6 0 1 0 8.1 8.1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /></svg>
          )}
        </button>
        <button type="button" className="top-icon" onClick={() => openSettings('models')} title="设置：模型与密钥、外观" aria-label="设置">
          <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true"><circle cx="10" cy="10" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M10 2.4l1.2 2 2.3-.5.6 2.3 2.2 1-1 2.1 1 2.1-2.2 1-.6 2.3-2.3-.5-1.2 2-1.2-2-2.3.5-.6-2.3-2.2-1 1-2.1-1-2.1 2.2-1 .6-2.3 2.3.5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /></svg>
        </button>
        {retouch && (
          <>
            <Btn className={`top-refine ${model ? 'is-on' : ''}`} disabled={!hasFile} onClick={enterRefine} aria-label="模型精修" title={engineReady ? '模型精修：以本机成片为底，交给生图模型再细修一步（档次精修）' : '模型精修：把这张照片交给生图模型修，成片比例与原片一致'}>
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M8 1.5l1.5 4 4 1.5-4 1.5-1.5 4-1.5-4-4-1.5 4-1.5z" fill="currentColor" /></svg>
              <span className="btn-text">模型精修</span>
            </Btn>
            <Btn variant="primary" className="top-export" disabled={!ready} onClick={() => openPanel('export')}>导出</Btn>
          </>
        )}
      </header>

      {retouch ? (
        <>
          {model && phase !== 'empty' ? <ModelStage /> : <Stage />}
          {model ? <ModelRailBox /> : <LookRail />}
          <Filmstrip />
          {model ? <ReviewBar /> : <BottomBar />}
          <Drawer />
          <RetouchSheet />
          <Palette />
          <ExportSheet />
          <BatchConfirm />
          <VersionInfo />
        </>
      ) : view === 'create' ? (
        <main className="create">
          <Txt2imgWorkbench />
        </main>
      ) : view === 'account' ? (
        <main className="create acc-main">{accOn && <AccountPage />}</main>
      ) : (
        <main className="create adm-main">{accReady && <AdminPage />}</main>
      )}
      <SettingsDialog />
      <AccountLayer />

      {/* 提示条：Motion Prompt #056 Toast，自下而上滑入 */}
      {toast && (
        <div key={toast.id} className={`toast ${toast.action ? 'has-action' : ''}`} role="status">
          {toast.text}
          {toast.action && <button type="button" className="toast-act" onClick={runToastAction}>{toast.action}</button>}
        </div>
      )}
      <Intro />
    </div>
  );
}
