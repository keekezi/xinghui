// 页面骨架：顶栏 + 看片台 + 风格栏 + 底栏，外加几个浮层。
import { useEffect } from 'react';
import { backToEmpty, bootAdvisor, bootEngine, openPanel, runToastAction, store, teardown } from './state';
import { useShortcuts } from './hooks/useShortcuts';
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

export function App() {
  useShortcuts();
  // 卸载时释放修图会话（WebGL 上下文和纹理），不留泄漏
  useEffect(() => teardown, []);
  // 空闲时准备引擎：图形上下文与设备分档、着色器预编译、分析 Worker 预热（第一张照片就不用等）
  useEffect(() => bootEngine(), []);
  // 问一次服务端在不在（AI 微调）；不在就整个功能静默关闭
  useEffect(() => bootAdvisor(), []);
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
  const phase = store.use((s) => s.phase);
  const intro = store.use((s) => s.intro);
  const name = store.use((s) => s.photo?.name);
  const toast = store.use((s) => s.toast);
  const drawer = store.use((s) => s.panel === 'drawer');
  const count = store.use((s) => s.photos.length);
  const index = store.use((s) => s.photos.findIndex((p) => p.id === s.currentId));
  const ready = phase === 'ready';
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);

  return (
    <div className={`app is-${phase} ${drawer ? 'has-drawer' : ''} ${intro ? 'has-intro' : ''} ${count > 1 && phase !== 'empty' ? 'has-strip' : ''}`}>
      <header className="top">
        <Wordmark size={30} />
        <div className="top-file">
          {phase !== 'empty' && (
            <button type="button" className="file" onClick={backToEmpty} title={count > 1 ? '关掉这一批，重新开始' : '换一张照片'}>
              <span>{name ?? '示例人像'}</span>
              {count > 1 && index >= 0 && <em className="file-count num">· {index + 1} / {count}</em>}
              <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
            </button>
          )}
        </div>
        <button type="button" className="k" onClick={() => openPanel('palette')} aria-label="命令面板">
          <kbd>{mac ? '⌘' : 'Ctrl'}</kbd><kbd>K</kbd>
        </button>
        <Btn variant="primary" className="top-export" disabled={!ready} onClick={() => openPanel('export')}>导出</Btn>
      </header>

      <Stage />
      <LookRail />
      <Filmstrip />
      <BottomBar />
      <Drawer />
      <RetouchSheet />
      <Palette />
      <ExportSheet />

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
