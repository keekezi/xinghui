import { uiText } from './i18n';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, errorText, setCsrf } from './api';
import type { Bootstrap, Recipe, Template } from './types';
import { categoryNames } from './ui';
import { BrandMark } from './brand';

type Draft = Pick<Recipe, 'template_id' | 'category' | 'tier' | 'style_key' | 'custom_prompt' | 'options'>;
type Toast = { id: number; text: string; kind: 'success' | 'error' | 'info' };
interface StudioContext { data: Bootstrap; refresh: () => Promise<void>; setBootstrap: (data: Bootstrap) => void; notify: (text: string, kind?: Toast['kind']) => void; draft: Draft | null; setDraft: (draft: Draft | null) => void; useTemplate: (template: Template) => void; canEdit: boolean; canReview: boolean; canFinance: boolean; canManage: boolean }
const Context = createContext<StudioContext | null>(null);
export const useStudio = () => { const value = useContext(Context); if (!value) throw new Error('工作台状态未就绪'); return value; };

export function StudioProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<Bootstrap | null>(null);
  const [error, setError] = useState('');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const timers = useRef<number[]>([]);
  const identityRef = useRef<string | null>(null);
  const setBootstrap = useCallback((next: Bootstrap) => { const identity = `${next.user?.id ?? 'guest'}:${next.active_tenant?.id ?? 'none'}`; if (identityRef.current !== null && identityRef.current !== identity) { const fromGuest = identityRef.current.startsWith('guest:'); setDraft(current => { if (!fromGuest || !next.user || !current?.template_id) return null; const selected = next.templates.find(t => t.id === current.template_id && t.status === 'published'); return selected ? { template_id: selected.id, category: selected.category, tier: selected.tier, style_key: selected.style_key, custom_prompt: '', options: {} } : null; }); } identityRef.current = identity; Object.assign(categoryNames, Object.fromEntries(next.catalog.categories.map(c => [c.key, c.name]))); setCsrf(next.csrf_token); setData(next); setError(''); }, []);
  const refresh = useCallback(async () => { setBootstrap(await api<Bootstrap>('/bootstrap')); }, [setBootstrap]);
  const notify = useCallback((text: string, kind: Toast['kind'] = 'success') => {
    const id = Date.now() + Math.random(); setToasts(value => [...value.slice(-3), { id, text, kind }]);
    timers.current.push(window.setTimeout(() => setToasts(value => value.filter(item => item.id !== id)), 6000));
  }, []);
  useEffect(() => {
    refresh().catch(error => setError(errorText(error)));
    const expired = () => { setDraft(null); refresh().catch(() => setData(null)); };
    window.addEventListener('studio:session-expired', expired);
    return () => { window.removeEventListener('studio:session-expired', expired); timers.current.forEach(clearTimeout); };
  }, [refresh]);
  if (!data) return <div className="app-loader"><div className="brand-symbol"><BrandMark /></div><h1>星绘-image</h1><p>{error || '正在准备工作台'}</p>{error ? <button className="btn btn-primary" onClick={() => { setError(''); refresh().catch(error => setError(errorText(error))); }}>重新连接</button> : <span className="loader-line" />}</div>;
  const role = data.active_tenant?.role || data.tenants.find(t => t.id === data.active_tenant?.id)?.role;
  const value: StudioContext = { data, refresh, setBootstrap, notify, draft, setDraft, useTemplate: template => setDraft({ template_id: template.id, category: template.category, tier: template.tier, style_key: template.style_key, custom_prompt: '', options: {} }), canEdit: ['owner', 'admin', 'operator'].includes(role || ''), canReview: ['owner', 'admin', 'operator', 'reviewer'].includes(role || ''), canFinance: ['owner', 'admin', 'billing'].includes(role || ''), canManage: ['owner', 'admin'].includes(role || '') };
  return <Context.Provider value={value}>{children}<div className="toast-stack" aria-live="polite">{toasts.map(toast => <div className={`toast toast-${toast.kind}`} key={toast.id}><span>{uiText(toast.text)}</span><button aria-label="关闭提示" onClick={() => setToasts(value => value.filter(item => item.id !== toast.id))}>×</button></div>)}</div></Context.Provider>;
}

export function useResource<T>(path: string | null, initial: T) {
  const [data, setData] = useState<T>(initial);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const loaded = useRef(false);
  const reload = useCallback(async () => {
    if (!path) { setLoading(false); return; }
    controller.current?.abort(); const current = new AbortController(); controller.current = current;
    if (!loaded.current) setLoading(true);
    try { const value = await api<T>(path, 'GET', undefined, current.signal); if (!current.signal.aborted) { setData(value); setError(''); loaded.current = true; } }
    catch (error) { if (!current.signal.aborted) setError(errorText(error)); }
    finally { if (!current.signal.aborted) setLoading(false); }
  }, [path]);
  useEffect(() => { loaded.current = false; reload(); return () => controller.current?.abort(); }, [reload]);
  return { data, setData, loading, error, reload };
}

export function usePolling(reload: () => Promise<void>, enabled = true, interval = 4000) {
  useEffect(() => {
    if (!enabled) return;
    const run = () => { if (!document.hidden) void reload(); };
    const timer = window.setInterval(run, interval);
    document.addEventListener('visibilitychange', run);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', run); };
  }, [reload, enabled, interval]);
}

