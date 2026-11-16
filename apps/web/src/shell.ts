// 外壳状态：当前在哪个工作台、用哪套视觉、设置窗口开没开。
// 修图本身的状态在 state.ts；这里只管页面级的切换，两边互不依赖。
import { createStore } from './store';
import { enterRefine } from './mretouch/store';

/** retouch 修图工作台；create 文生图工作台；account 账户中心；admin 管理后台（后两个是整页，账号系统开着才有） */
export type View = 'retouch' | 'create' | 'account' | 'admin';
const VIEW_IDS: readonly View[] = ['retouch', 'create', 'account', 'admin'];
const isView = (v: string | null): v is View => !!v && (VIEW_IDS as readonly string[]).includes(v);
/** darkroom 暗房（原有的深灰看片环境）；studio 影楼（参考旧版星绘的明亮蓝橙风格） */
export type Theme = 'darkroom' | 'studio';
export type SettingsTab = 'models' | 'look' | 'about';

export interface ShellState {
  view: View;
  theme: Theme;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
}

const THEME_KEY = 'xh.theme';
const VIEW_KEY = 'xh.view';

function readTheme(): Theme {
  try {
    const q = new URLSearchParams(window.location.search).get('theme');
    if (q === 'studio' || q === 'darkroom') return q;
    const v = window.localStorage.getItem(THEME_KEY);
    if (v === 'studio' || v === 'darkroom') return v;
  } catch { /* 读不到就用默认 */ }
  return 'darkroom';
}

function readView(): View {
  try {
    const q = new URLSearchParams(window.location.search).get('view');
    if (isView(q)) return q;
    const v = window.sessionStorage.getItem(VIEW_KEY);
    if (isView(v)) return v;
  } catch { /* 同上 */ }
  return 'retouch';
}

function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme === 'studio' ? 'light' : 'dark';
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute('content', theme === 'studio' ? 'light' : 'dark');
}

const initialTheme = readTheme();
applyTheme(initialTheme);

export const shell = createStore<ShellState>({
  view: readView(),
  theme: initialTheme,
  settingsOpen: false,
  settingsTab: 'models',
});

export function setTheme(theme: Theme) {
  applyTheme(theme);
  try { window.localStorage.setItem(THEME_KEY, theme); } catch { /* 存不了也照常切换 */ }
  shell.set({ theme });
}
export const toggleTheme = () => setTheme(shell.get().theme === 'studio' ? 'darkroom' : 'studio');

export function setView(view: View) {
  try { window.sessionStorage.setItem(VIEW_KEY, view); } catch { /* 同上 */ }
  // 账户中心、管理后台写进地址栏（可收藏、刷新还在）；回到工作台时把 view 参数去掉
  try {
    const u = new URL(window.location.href);
    const had = u.searchParams.get('view');
    if (view === 'account' || view === 'admin') u.searchParams.set('view', view);
    else if (had === 'account' || had === 'admin') u.searchParams.delete('view');
    if (u.href !== window.location.href) window.history.replaceState(window.history.state, '', u.href);
  } catch { /* 地址栏改不了也照常切换 */ }
  shell.set({ view });
}

export const openSettings = (tab: SettingsTab = 'models') => shell.set({ settingsOpen: true, settingsTab: tab });
/** 设置窗口关上时要做的事（模型修图据此重新问一次生图服务的状态：用户可能刚配好） */
const settingsClosed = new Set<() => void>();
export function onSettingsClosed(fn: () => void): () => void {
  settingsClosed.add(fn);
  return () => {
    settingsClosed.delete(fn);
  };
}
export const closeSettings = () => {
  shell.set({ settingsOpen: false });
  settingsClosed.forEach((fn) => fn());
};
export const setSettingsTab = (settingsTab: SettingsTab) => shell.set({ settingsTab });
/**
 * 原「AI 生图」面板已并入模型修图（方案 7.4）。这个名字保留为「模型精修」的别名：
 * 切到修图工作台、切到模型修图、档次精修、底图本机成片（引擎可用时）。window.__xhShell 和测试脚本还在用它。
 */
export const openAiGen = () => {
  if (shell.get().view !== 'retouch') setView('retouch');
  enterRefine();
};

// 开发辅助：测试脚本和控制台用 window.__xhShell.openAiGen() / enterRefine() 打开模型精修
if (typeof window !== 'undefined') {
  const w = window as unknown as { __xhShell?: Record<string, unknown> };
  w.__xhShell = Object.assign(w.__xhShell ?? {}, { openAiGen, enterRefine: openAiGen });
}

export const THEME_NAMES: Record<Theme, string> = { darkroom: '暗房', studio: '影楼' };
