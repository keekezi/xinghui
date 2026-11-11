import { useSyncExternalStore } from 'react';
import { japanese } from './i18nDictionary';

export type Language = 'zh-CN' | 'ja';
const preference = 'xinghui-ui-language';
const listeners = new Set<() => void>();
function readLanguage(): Language {
  try { const saved = localStorage.getItem(preference); if (saved === 'ja' || saved === 'zh-CN') return saved; }
  catch { /* Use the browser language if storage is unavailable. */ }
  return navigator.language.toLowerCase().startsWith('ja') ? 'ja' : 'zh-CN';
}
let language = readLanguage();
function apply(next: Language) {
  language = next;
  document.documentElement.lang = language;
  listeners.forEach(listener => listener());
}
export function initializeLanguage() {
  apply(language);
  window.addEventListener('storage', event => { if (event.key === preference) apply(readLanguage()); });
}
export function setLanguage(next: Language) {
  try { localStorage.setItem(preference, next); } catch { /* Applies in this tab. */ }
  apply(next);
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function useLanguage() { return useSyncExternalStore(subscribe, () => language, () => language); }
export function uiText(value: string): string {
  if (language !== 'ja' || !value) return value;
  return value.replace(/^(\s*)(.*?)(\s*)$/s, (_, lead, key, tail) => lead + (Object.hasOwn(japanese, key) ? japanese[key] : key) + tail);
}
