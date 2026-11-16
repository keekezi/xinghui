// 文生图工作台的通用快捷键。只在工作台挂着时生效（view === 'create'）。
// 焦点在输入框里时只响应带修饰键的组合和 Esc；开着浮层时除了 Esc 都让给浮层自己处理（大图的 ← → F X D 等在 Viewer 里）。
import { useEffect } from 'react';
import { shell } from '../shell';
import { clearSelection } from './assets';
import { tryGenerate } from './GenerateButton';
import { LIBRARY_SEARCH_ID } from './LibraryPanel';
import { closeDialog, openDialog, setTab, setUi, t2i } from './state';
import { hasOpenDialog } from './ui';

function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) return !['checkbox', 'radio', 'button', 'range', 'file'].includes(target.type);
  return false;
}

/** 等抽屉滑出来再聚焦 */
function focusSoon(find: () => HTMLElement | null | undefined) {
  let tries = 0;
  const go = () => {
    const el = find();
    if (el && el.offsetParent !== null) { el.focus({ preventScroll: true }); if (el instanceof HTMLInputElement) el.select(); return; }
    if (++tries < 12) window.setTimeout(go, 40);
  };
  window.requestAnimationFrame(go);
}

export function focusLibrarySearch() {
  if (t2i.get().tab !== 'create') setTab('create');
  setUi({ libraryOpen: true });
  focusSoon(() => document.getElementById(LIBRARY_SEARCH_ID) ?? document.querySelector<HTMLElement>('.t2i-lib input[type="search"]'));
}

export function focusPrompt() {
  if (t2i.get().tab !== 'create') setTab('create');
  focusSoon(() => document.getElementById('t2i-prompt'));
}

export function useT2iShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const sh = shell.get();
      if (sh.view !== 'create' || sh.settingsOpen || e.defaultPrevented || e.isComposing) return;
      const s = t2i.get();
      const mod = e.ctrlKey || e.metaKey;
      const inField = typing(e.target);

      if (e.key === 'Escape') {
        // 用 ui.tsx 的 Dialog 开的浮层自己会收；这里管没走它的浮层、抽屉和多选
        if (hasOpenDialog()) return;
        if (s.dialog) { closeDialog(); return; }
        if (s.ui.libraryOpen || s.ui.paramsOpen) { setUi({ libraryOpen: false, paramsOpen: false }); return; }
        if (s.selection.length) { clearSelection(); return; }
        if (inField) (e.target as HTMLElement).blur();
        return;
      }

      if (mod && e.key === 'Enter') {
        if (s.dialog || hasOpenDialog()) return;
        e.preventDefault();
        if (s.tab !== 'create') setTab('create');
        void tryGenerate();
        return;
      }

      // 以下都是单键：打字时、开着浮层时、按着修饰键时不响应
      if (inField || mod || e.altKey || s.dialog || s.confirm || hasOpenDialog()) return;
      switch (e.key) {
        case '/': e.preventDefault(); focusLibrarySearch(); break;
        case 'p': case 'P': e.preventDefault(); focusPrompt(); break;
        case '1': setTab('create'); break;
        case '2': setTab('assets'); break;
        case '3': setTab('usage'); break;
        case '?': case '？': e.preventDefault(); openDialog({ type: 'shortcuts' }); break;
        default: break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
