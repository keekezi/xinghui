// 极小的状态容器：三十行，不引第三方库。用法和 zustand 的选择器写法一致。
// 选择器必须返回原始值或状态里已有的对象，不要在选择器里新建对象。
import { useSyncExternalStore } from 'react';

type Listener = () => void;

export function createStore<T extends object>(init: T) {
  let state = init;
  const listeners = new Set<Listener>();
  const get = () => state;
  const set = (patch: Partial<T> | ((s: T) => Partial<T>)) => {
    const next = typeof patch === 'function' ? patch(state) : patch;
    state = { ...state, ...next };
    listeners.forEach((l) => l());
  };
  const subscribe = (l: Listener) => {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  };
  function use<U>(selector: (s: T) => U): U {
    return useSyncExternalStore(subscribe, () => selector(state));
  }
  return { get, set, use };
}
