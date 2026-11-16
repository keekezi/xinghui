// 全局快捷键。表格见 docs/文件结构说明.md。
// 模型修图模式下让出本机修图的按键（1–4 换风格、[ ] 调强度、C 分屏、Z 放大、E 导出），换成审片用的一套（方案 5.5）：
//   Enter 通过、R 重做、E 改要求再做、X 不采用、[ ] 切换版本、F 脸部特写、+ − 0 1 缩放、按住空格看左侧、←/→ 切照片、Esc 关浮层。
import { useEffect } from 'react';
import { LOOKS } from '@xinghui/recipe';
import { shell } from '../shell';
import { closePanel, nudgeStrength, openPanel, removeCurrent, setComparing, setLook, stepPhoto, store, toggleSplit, toggleZoom, undo } from '../state';
import { hasOpenDialog } from '../txt2img/ui';
import { faceZoom, setPeek, view, zoomActual, zoomBy, zoomFit } from '../mretouch/ModelStage';
import { review } from '../mretouch/ReviewBar';
import { cancelRegion, mr, stepVersion } from '../mretouch/store';

/** 焦点在可输入的地方：按键留给输入框 */
function typingIn(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
  return t instanceof HTMLInputElement && !['checkbox', 'radio', 'range', 'button'].includes(t.type);
}

export function useShortcuts() {
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      // 文生图工作台、设置窗口、确认框各管各的按键，修图快捷键让开
      const sh = shell.get();
      if (sh.view !== 'retouch' || sh.settingsOpen || hasOpenDialog()) return;
      const s = store.get();
      const model = mr.get().mode === 'model';
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!s.intro) openPanel('palette');
        return;
      }
      if (e.key === 'Escape') {
        if (s.panel) closePanel();
        else if (model) {
          const v = view.get();
          if (mr.get().regionDraft) cancelRegion();
          else if (v.faceAsk) review.lookAgain();
          else if (v.railOpen) view.set({ railOpen: false });
          else if (v.moreOpen) view.set({ moreOpen: false });
          else if (v.guardOpen) view.set({ guardOpen: false });
          else if (v.zoom > 1.001) zoomFit();
        } else if (s.zoomed) toggleZoom();
        else if (s.split) toggleSplit();
        return;
      }
      // 命令面板和导出面板打开时，其余按键留给面板自己
      if (s.intro || s.panel === 'palette' || s.panel === 'export' || s.phase === 'empty') return;
      if (typingIn(e.target)) return;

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

      if (model) {
        if (mod || e.altKey) return;
        // 焦点在按钮上时 Enter 留给按钮自己
        if (e.key === 'Enter' && e.target instanceof HTMLButtonElement) return;
        if (mr.get().regionDraft) return;
        const k = e.key.toLowerCase();
        if (e.code === 'Space') {
          e.preventDefault();
          setPeek(true);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          review.approve();
        } else if (k === 'r') review.redo();
        else if (k === 'e') review.edit();
        else if (k === 'x') review.reject();
        else if (k === 'f') void faceZoom(!mr.get().compare.faceZoom);
        else if (e.key === '[' || e.key === ']') stepVersion(s.currentId, e.key === '[' ? -1 : 1);
        else if (e.key === '+' || e.key === '=') zoomBy(1.25);
        else if (e.key === '-' || e.key === '_') zoomBy(0.8);
        else if (e.key === '0') zoomFit();
        else if (e.key === '1') zoomActual();
        return;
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
      if (e.code === 'Space') {
        setComparing(false);
        setPeek(false);
      }
    };
    const blur = () => {
      setComparing(false);
      setPeek(false);
    };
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
