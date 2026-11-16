// 模态窗口的键盘与焦点：打开时焦点进窗口、Tab 不跑出窗口、Esc 交给窗口自己、关闭后焦点回到触发处。
// 窗口打开期间键盘事件不再传到全局快捷键（hooks/useShortcuts.ts 挂在 window 上），
// 否则在密钥框、提示词框里打字会触发「E 导出」「1–4 换风格」。设置窗口用（模型修图的弹层用 txt2img/ui 的 Dialog）。
import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
}

interface ModalOptions {
  /** 返回真时这个窗口暂时不管键盘（上面还盖着另一个窗口） */
  covered?: () => boolean;
}

export function useModal(open: boolean, ref: RefObject<HTMLElement | null>, onEscape: () => void, opts: ModalOptions = {}) {
  const esc = useRef(onEscape);
  esc.current = onEscape;
  const covered = useRef(opts.covered);
  covered.current = opts.covered;

  useEffect(() => {
    if (!open) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => {
      const root = ref.current;
      if (!root || root.contains(document.activeElement)) return;
      (root.querySelector<HTMLElement>('[data-autofocus]') ?? root).focus({ preventScroll: true });
    });

    // 捕获阶段：Esc、Tab 回环，以及焦点在窗口外时的按键（不让全局快捷键收到）
    const capture = (e: KeyboardEvent) => {
      const root = ref.current;
      if (!root || covered.current?.()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        esc.current();
        return;
      }
      const inside = e.target instanceof Node && root.contains(e.target);
      if (e.key === 'Tab') {
        const list = focusables(root);
        if (!list.length) { e.preventDefault(); root.focus(); return; }
        const first = list[0]!, last = list[list.length - 1]!;
        const at = document.activeElement;
        if (!inside || at === root) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
        else if (e.shiftKey && at === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
        return;
      }
      if (!inside) e.stopPropagation();
    };
    // 冒泡阶段：窗口里的按键先让 React 处理（React 挂在 #root 上），到 document 这里截住，不再传给 window
    const bubble = (e: KeyboardEvent) => {
      const root = ref.current;
      if (root && e.target instanceof Node && root.contains(e.target)) e.stopPropagation();
    };
    window.addEventListener('keydown', capture, true);
    document.addEventListener('keydown', bubble);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', capture, true);
      document.removeEventListener('keydown', bubble);
      if (before && before.isConnected) before.focus({ preventScroll: true });
    };
  }, [open, ref]);
}
