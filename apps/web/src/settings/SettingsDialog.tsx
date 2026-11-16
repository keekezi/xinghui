// 设置窗口：模型与密钥、外观、关于。入口在顶栏和命令面板（shell.ts 的 openSettings）。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { getHealth } from '../api';
import type { Health } from '../api';
import { Btn } from '../components/controls';
import { THEME_NAMES, closeSettings, openSettings, setSettingsTab, setTheme, shell } from '../shell';
import type { SettingsTab, Theme } from '../shell';
import { Spinner } from './fields';
import { ModelsTab } from './ModelsTab';
import { useModal } from './modal';
import { account } from '../account/store';
import './settings.css';

/** 管理后台（admin/AdminPage）复用同一个「模型与密钥」页 */
export { ModelsTab };

/**
 * 「模型与密钥」只有管理员能进（方案 0.1）。账号系统没开时（XH_ACCOUNTS=0、旧服务端）保持原样：
 * 谁能改由服务端的 X-Admin-Token / 本机直连规则决定，这里照常显示。
 */
function useCanEditModels(): boolean {
  const enabled = account.use((s) => s.enabled);
  const admin = account.use((s) => s.me?.role === 'admin');
  return !enabled || admin;
}

// 开发辅助：入口按钮还没接上时，测试脚本和控制台用 window.__xhShell.openSettings() 打开
{
  const w = window as unknown as { __xhShell?: Record<string, unknown> };
  w.__xhShell = Object.assign(w.__xhShell ?? {}, { openSettings, closeSettings });
}

const TABS: readonly { id: SettingsTab; name: string; icon: ReactNode }[] = [
  {
    id: 'models', name: '模型与密钥',
    icon: <><circle cx="7" cy="10" r="3.2" /><path d="M10.2 10H17M14.5 10v2.6M17 10v2" /></>,
  },
  {
    id: 'look', name: '外观',
    icon: <><circle cx="10" cy="10" r="6.5" /><path d="M10 3.5v13" /><path d="M10 6.2a3.8 3.8 0 0 1 0 7.6z" fill="currentColor" stroke="none" /></>,
  },
  {
    id: 'about', name: '关于',
    icon: <><circle cx="10" cy="10" r="6.5" /><path d="M10 9.2v4.2" /><circle cx="10" cy="6.6" r="0.6" fill="currentColor" /></>,
  },
];

export function SettingsDialog() {
  const open = shell.use((s) => s.settingsOpen);
  // 每次打开都是一个新的窗口实例：表单从服务器重新读，不留上一次没保存的内容
  return open ? <Dialog /> : null;
}

function Dialog() {
  const canModels = useCanEditModels();
  const rawTab = shell.use((s) => s.settingsTab);
  const tabs = canModels ? TABS : TABS.filter((t) => t.id !== 'models');
  const tab: SettingsTab = !canModels && rawTab === 'models' ? 'look' : rawTab;
  const [dirty, setDirty] = useState(false);
  const [askClose, setAskClose] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  const requestClose = useCallback(() => {
    if (dirty) setAskClose(true);
    else closeSettings();
  }, [dirty]);
  useModal(true, panel, () => (askClose ? setAskClose(false) : requestClose()));
  useEffect(() => { if (!dirty) setAskClose(false); }, [dirty]);
  useEffect(() => { if (askClose) panel.current?.querySelector<HTMLElement>('.set-ask-keep')?.focus(); }, [askClose]);

  const index = Math.max(0, tabs.findIndex((t) => t.id === tab));
  const onTabKey = (e: React.KeyboardEvent) => {
    const d = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = tabs[(index + d + tabs.length) % tabs.length]!;
    setSettingsTab(next.id);
    requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>(`#set-tab-${next.id}`)?.focus());
  };

  return (
    <div className="set-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) requestClose(); }}>
      <div className="set-dialog" role="dialog" aria-modal="true" aria-labelledby="set-title" tabIndex={-1} ref={panel}>
        <nav className="set-nav">
          <h2 id="set-title">设置</h2>
          <div className="set-tabs" role="tablist" aria-label="设置分类" aria-orientation="vertical" style={{ ['--i' as string]: index, ['--n' as string]: tabs.length } as CSSProperties} onKeyDown={onTabKey}>
            <span className="set-tab-thumb" aria-hidden="true" />
            {tabs.map((t) => (
              <button key={t.id} type="button" role="tab" id={`set-tab-${t.id}`} aria-selected={t.id === tab} aria-controls={`set-pane-${t.id}`} tabIndex={t.id === tab ? 0 : -1} className={t.id === tab ? 'is-on' : ''} onClick={() => setSettingsTab(t.id)}>
                <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">{t.icon}</svg>
                <span>{t.name}</span>
                {t.id === 'models' && dirty && <i className="set-tab-dot" title="有未保存的改动" />}
              </button>
            ))}
          </div>
          <p className="set-nav-note">按 Esc 关闭</p>
        </nav>

        <div className="set-main">
          <button type="button" className="x set-x" onClick={requestClose} aria-label="关闭设置">×</button>
          {/* 「模型与密钥」一直挂着（只是藏起来），切到别的页签再回来，没保存的改动还在。非管理员不挂 */}
          {canModels && (
            <div className="set-pane set-pane-models" role="tabpanel" id="set-pane-models" aria-labelledby="set-tab-models" hidden={tab !== 'models'}>
              <header className="set-pane-head"><h3>模型与密钥</h3><p>生图用哪个模型、密钥是什么，都在这里配。</p></header>
              <ModelsTab onDirty={setDirty} />
            </div>
          )}
          {tab === 'look' && (
            <div className="set-pane" role="tabpanel" id="set-pane-look" aria-labelledby="set-tab-look">
              <header className="set-pane-head"><h3>外观</h3><p>两套视觉功能完全相同，随时可换。</p></header>
              <LookTab />
            </div>
          )}
          {tab === 'about' && (
            <div className="set-pane" role="tabpanel" id="set-pane-about" aria-labelledby="set-tab-about">
              <header className="set-pane-head"><h3>关于</h3><p>版本、服务端状态和隐私说明。</p></header>
              <AboutTab canModels={canModels} />
            </div>
          )}

          {askClose && (
            <div className="set-ask" role="alertdialog" aria-label="有未保存的改动">
              <p><strong>有未保存的改动</strong>现在关闭，这些改动就丢了。</p>
              <Btn variant="quiet" className="set-ask-drop" onClick={closeSettings}>不保存，关闭</Btn>
              <Btn variant="primary" className="set-ask-keep" onClick={() => { setAskClose(false); setSettingsTab('models'); }}>继续编辑</Btn>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ———— 外观 ————

const THEMES: readonly { id: Theme; desc: string }[] = [
  { id: 'darkroom', desc: '深灰看片环境，钨丝灯暖色点缀。盯着照片看久了不累，颜色判断准。' },
  { id: 'studio', desc: '明亮的浅色界面，蓝色主色、橙色点缀，大圆角卡片。前台接待、白天用更顺手。' },
];

function LookTab() {
  const theme = shell.use((s) => s.theme);
  const onKey = (e: React.KeyboardEvent) => {
    if (!e.key.startsWith('Arrow')) return;
    e.preventDefault();
    const next: Theme = theme === 'studio' ? 'darkroom' : 'studio';
    setTheme(next);
    requestAnimationFrame(() => document.getElementById(`set-theme-${next}`)?.focus());
  };
  return (
    <div className="set-scroll">
      <div className="set-themes" role="radiogroup" aria-label="视觉" onKeyDown={onKey}>
        {THEMES.map((t, i) => (
          <button key={t.id} type="button" role="radio" id={`set-theme-${t.id}`} aria-checked={theme === t.id} tabIndex={theme === t.id ? 0 : -1} className={`set-theme ${theme === t.id ? 'is-on' : ''}`} data-theme-card={t.id} style={{ animationDelay: `${i * 70}ms` }} onClick={() => setTheme(t.id)}>
            <ThemeThumb id={t.id} />
            <span className="set-theme-text">
              <strong>{THEME_NAMES[t.id]}</strong>
              <span>{t.desc}</span>
            </span>
            <span className="set-theme-check" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="12" height="12"><path d="M3 8.5l3.2 3.2L13 5" pathLength={1} /></svg>
            </span>
          </button>
        ))}
      </div>
      <p className="set-plain">选择会记在这台电脑的浏览器里，下次打开还是这一套。</p>
    </div>
  );
}

/** 缩略示意：顶栏、看片台里的一张人像、右侧风格栏、底栏的强度条和主按钮。颜色由 settings.css 的 .set-thumb-<id> 给。 */
function ThemeThumb({ id }: { id: Theme }) {
  return (
    <span className={`set-thumb set-thumb-${id}`} aria-hidden="true">
      <span className="set-thumb-top"><i /><b /></span>
      <span className="set-thumb-stage">
        <span className="set-thumb-photo">
          <svg viewBox="0 0 30 40" preserveAspectRatio="xMidYMax meet"><circle cx="15" cy="15" r="6.2" /><path d="M2.5 40c0-9 5.6-14.5 12.5-14.5S27.500 31 27.500 40z" /></svg>
        </span>
      </span>
      <span className="set-thumb-rail"><i /><i /><i /><i /></span>
      <span className="set-thumb-bar"><i /><b /></span>
    </span>
  );
}

// ———— 关于 ————

function AboutTab({ canModels }: { canModels: boolean }) {
  const [state, setState] = useState<'loading' | 'done'>('loading');
  const [health, setHealth] = useState<Health | null>(null);
  const ask = useCallback(() => {
    let alive = true;
    setState('loading');
    void getHealth(true).then((h) => { if (alive) { setHealth(h); setState('done'); } });
    return () => { alive = false; };
  }, []);
  useEffect(() => ask(), [ask]);

  const image = health?.image;
  const providers = image?.providers ?? [];
  const active = providers.find((p) => p.id === image?.active);
  const backup = providers.find((p) => p.id !== image?.active);
  const row = (name: string, value: ReactNode, tone?: 'ok' | 'bad' | 'mute') => (
    <div className="set-row"><dt>{name}</dt><dd className={tone ? `is-${tone}` : ''}>{tone && <i aria-hidden="true" />}{value}</dd></div>
  );

  return (
    <div className="set-scroll">
      <section className="set-sec">
        <header className="set-sec-head set-sec-head-row">
          <h3>服务端</h3>
          <Btn variant="quiet" className="set-mini" disabled={state === 'loading'} onClick={() => ask()}>{state === 'loading' ? <><Spinner size={12} />正在检查</> : '重新检查'}</Btn>
        </header>
        <dl className={`set-rows ${state === 'loading' ? 'is-loading' : ''}`}>
          {row('版本', health?.version ? <span className="num">{health.version}</span> : state === 'loading' ? '…' : '未知（没有连上服务端）', health?.version ? undefined : 'mute')}
          {row('状态', state === 'loading' ? '正在检查' : health ? '在线' : '离线。本机修图照常能用，模型修图、文生图和 AI 微调用不了。', state === 'loading' ? 'mute' : health ? 'ok' : 'bad')}
          {health && row('生图', image ? (image.configured ? '已配置' : '还没有配置密钥') : '这个服务端版本还不支持生图', image?.configured ? 'ok' : 'bad')}
          {health && image && row('当前主用模型', active ? <>{active.label}<small className="num">{active.model}</small></> : '没有', active ? undefined : 'mute')}
          {health && image && row('备用模型', backup ? <>{backup.label}{backup.model && <small className="num">{backup.model}</small>}<small>{backup.enabled ? (image.fallback ? '已就绪，主用失败时自动顶上' : '已就绪，没有打开自动切换') : '没有启用'}</small></> : '没有配置', backup?.enabled ? 'ok' : 'mute')}
          {health && row('AI 微调', health.keyConfigured ? <>已配置{health.models?.vision && <small className="num">{health.models.vision}</small>}</> : '没有配置（不影响修图）', health.keyConfigured ? 'ok' : 'mute')}
        </dl>
        {state === 'done' && (!health || !image?.configured) && (
          <p className="set-plain">
            {health ? (canModels ? '生图还没配好。' : '生图还没配好，请联系管理员。') : '连不上星绘服务，请检查网络，或联系管理员确认服务已启动。'}
            {health && canModels && <button type="button" className="set-link" onClick={() => setSettingsTab('models')}>去「模型与密钥」配置</button>}
          </p>
        )}
      </section>

      <section className="set-sec">
        <header className="set-sec-head"><h3>隐私</h3></header>
        <ul className="set-privacy">
          <li><strong>修图在本机浏览器完成。</strong>打开、调整、导出照片，全程不上传。</li>
          <li><strong>只有你在修图台用「模型修图」，或在文生图工作台生成时，</strong>内容才会发给生图服务。发之前会再问你一次。</li>
          <li><strong>AI 微调</strong>开着时，会把一张缩小的预览图发给视觉模型判断怎么调；可以在命令面板里关掉。</li>
          <li><strong>密钥只保存在服务器上。</strong>浏览器拿不到完整密钥。</li>
        </ul>
      </section>
    </div>
  );
}
