// 全局快捷键。表格见 docs/文件结构说明.md。
import { useEffect } from 'react';
import { LOOKS } from '@xinghui/recipe';
import { closePanel, nudgeStrength, openPanel, removeCurrent, setComparing, setLook, stepPhoto, store, toggleSplit, toggleZoom, undo } from '../state';

export function useShortcuts() {
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const s = store.get();
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!s.intro) openPanel('palette');
        return;
      }
      if (e.key === 'Escape') {
        if (s.panel) closePanel();
        else if (s.zoomed) toggleZoom();
        else if (s.split) toggleSplit();
        return;
      }
      // 命令面板和导出面板打开时，其余按键留给面板自己
      if (s.intro || s.panel === 'palette' || s.panel === 'export' || s.phase === 'empty') return;
      const typing = e.target instanceof HTMLInputElement && e.target.type === 'text';
      if (typing) return;

      // 这一批（两张及以上）：←/→ 切换、Delete/Backspace 移除当前张。显影中也能用，翻片不用等。
      // 焦点在滑杆上时方向键留给滑杆。
      if (s.photos.length > 1 && !mod && !e.altKey && !(e.target instanceof HTMLInputElement)) {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          stepPhoto(e.key === 'ArrowLeft' ? -1 : 1);
          return;
        }
        if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault();
          removeCurrent();
          return;
        }
      }
      if (s.phase !== 'ready') return;

      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        undo();
      } else if (mod || e.altKey) {
        return;
      } else if (e.code === 'Space') {
        e.preventDefault();
        setComparing(true);
      } else if (e.key >= '1' && e.key <= String(LOOKS.length)) {
        setLook(LOOKS[Number(e.key) - 1]!.id);
      } else if (e.key === '[') nudgeStrength(-5);
      else if (e.key === ']') nudgeStrength(5);
      else if (e.key.toLowerCase() === 'z') toggleZoom();
      else if (e.key.toLowerCase() === 'c') toggleSplit();
      else if (e.key.toLowerCase() === 'e') openPanel('export');
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') setComparing(false);
    };
    const blur = () => setComparing(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, []);
}
