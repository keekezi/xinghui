// 管理后台（整页，?view=admin）。只有管理员能进；其他人看到「需要管理员账号」和登录入口。
// 页签：概览、用户、订单、积分单价、站点设置、模型与密钥。页签记在 sessionStorage，刷新后还在原处。
import { useCallback, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { account, openAuth, refreshMe } from '../account/store';
import { Btn } from '../components/controls';
import { Spinner } from '../settings/fields';
import { ModelsTab } from '../settings/ModelsTab';
import { setView } from '../shell';
import { Orders } from './Orders';
import { Pricing } from './Pricing';
import { SiteSettings } from './SiteSettings';
import { Stats } from './Stats';
import { ToastHost } from './ui';
import { Users } from './Users';
import '../settings/settings.css';
import './admin.css';

export type AdminTab = 'stats' | 'users' | 'orders' | 'pricing' | 'site' | 'models';

const TABS: readonly { id: AdminTab; name: string; icon: ReactNode }[] = [
  { id: 'stats', name: '概览', icon: <><path d="M3 16.5h14" /><path d="M5 13l3.5-4 3 2.5L16 6" /></> },
  { id: 'users', name: '用户', icon: <><circle cx="10" cy="7" r="3" /><path d="M4 16.5c.8-3 3.2-4.6 6-4.6s5.2 1.6 6 4.6" /></> },
  { id: 'orders', name: '订单', icon: <><rect x="4" y="3" width="12" height="14" rx="2" /><path d="M7 7.5h6M7 10.5h6M7 13.5h3.5" /></> },
  { id: 'pricing', name: '积分单价', icon: <><path d="M10 2.8l1.9 4.4 4.6.4-3.5 3 1 4.6L10 12.8l-4 2.4 1-4.6-3.5-3 4.6-.4z" /></> },
  { id: 'site', name: '站点设置', icon: <><rect x="3" y="7.5" width="14" height="5" rx="2.5" /><circle cx="14.5" cy="10" r="1.6" fill="currentColor" stroke="none" /></> },
  { id: 'models', name: '模型与密钥', icon: <><circle cx="7" cy="10" r="3.2" /><path d="M10.2 10H17M14.5 10v2.6M17 10v2" /></> },
];
const TAB_KEY = 'xh.adminTab';
function readTab(): AdminTab {
  try {
    const q = new URLSearchParams(window.location.search).get('tab');
    const v = q || window.sessionStorage.getItem(TAB_KEY);
    if (TABS.some((t) => t.id === v)) return v as AdminTab;
  } catch { /* 读不到就从概览开始 */ }
  return 'stats';
}

export function AdminPage() {
  const ready = account.use((s) => s.ready);
  const enabled = account.use((s) => s.enabled);
  const me = account.use((s) => s.me);

  if (!ready) {
    return <div className="adm-root adm-gate"><div className="adm-gate-card"><Spinner size={18} /><p>正在确认你的账号</p></div></div>;
  }
  if (!enabled) {
    return (
      <Gate title="这台服务器没有开账号系统" text="管理后台管的是账号、积分和订单。服务端关闭了账号系统（XH_ACCOUNTS=0）时没有后台；模型与密钥仍可在「设置」里配置。">
        <Btn variant="primary" onClick={() => setView('retouch')}>回到修图</Btn>
      </Gate>
    );
  }
  if (!me || me.role !== 'admin') {
    return (
      <Gate title="需要管理员账号" text={me ? `你现在登录的是 ${me.nickname || me.username}，这个账号不是管理员。换管理员账号登录后再来。` : '管理后台只对管理员开放。用管理员账号登录后再来。'}>
        <Btn variant="primary" className="adm-gate-login" onClick={() => openAuth('login', () => { void refreshMe(); })}>{me ? '换个账号登录' : '登录'}</Btn>
        <Btn variant="quiet" onClick={() => setView('retouch')}>回到修图</Btn>
      </Gate>
    );
  }
  return <Console myId={me.id} myName={me.nickname || me.username} />;
}

function Gate({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <div className="adm-root adm-gate">
      <div className="adm-gate-card" role="region" aria-label={title}>
        <span className="adm-gate-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="10.5" width="14" height="10" rx="2.5" /><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" /><circle cx="12" cy="15.5" r="1.3" fill="currentColor" stroke="none" /></svg>
        </span>
        <h2>{title}</h2>
        <p>{text}</p>
        <div className="adm-gate-actions">{children}</div>
      </div>
    </div>
  );
}

function Console({ myId, myName }: { myId: number; myName: string }) {
  const [tab, setTabState] = useState<AdminTab>(readTab);
  /** 「模型与密钥」第一次打开后一直挂着（藏起来），切走再回来，没保存的改动还在 */
  const [modelsMounted, setModelsMounted] = useState(tab === 'models');
  const [modelsDirty, setModelsDirty] = useState(false);
  /** 概览里点「待处理订单」跳到订单页时，带上筛选 */
  const [orderFilter, setOrderFilter] = useState<string | null>(null);

  const setTab = useCallback((t: AdminTab) => {
    setTabState(t);
    if (t === 'models') setModelsMounted(true);
    try { window.sessionStorage.setItem(TAB_KEY, t); } catch { /* 存不了不要紧 */ }
  }, []);
  const index = Math.max(0, TABS.findIndex((t) => t.id === tab));
  const onTabKey = (e: React.KeyboardEvent) => {
    const d = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = TABS[(index + d + TABS.length) % TABS.length]!;
    setTab(next.id);
    requestAnimationFrame(() => document.getElementById(`adm-tab-${next.id}`)?.focus());
  };

  return (
    <div className="adm-root adm-console">
      <nav className="adm-nav">
        <div className="adm-nav-head">
          <h2>管理后台</h2>
          <p title={myName}>{myName}<span>管理员</span></p>
        </div>
        <div className="adm-tabs" role="tablist" aria-label="后台分类" aria-orientation="vertical" style={{ ['--i' as string]: index, ['--n' as string]: TABS.length } as CSSProperties} onKeyDown={onTabKey}>
          <span className="adm-tab-thumb" aria-hidden="true" />
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" id={`adm-tab-${t.id}`} aria-selected={t.id === tab} aria-controls={`adm-pane-${t.id}`} tabIndex={t.id === tab ? 0 : -1} className={t.id === tab ? 'is-on' : ''} onClick={() => setTab(t.id)}>
              <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{t.icon}</svg>
              <span>{t.name}</span>
              {t.id === 'models' && modelsDirty && <i className="adm-tab-dot" title="有未保存的改动" />}
            </button>
          ))}
        </div>
      </nav>

      <main className="adm-content">
        {tab === 'stats' && (
          <Pane id="stats" title="概览" desc="注册、出图、积分消耗和待办，一眼看清。">
            <Stats onOpenOrders={() => { setOrderFilter('pending'); setTab('orders'); }} onOpenUsers={() => setTab('users')} />
          </Pane>
        )}
        {tab === 'users' && (
          <Pane id="users" title="用户" desc="搜索用户，点开一行看详情：加减积分、开套餐、禁用、重置密码。">
            <Users myId={myId} />
          </Pane>
        )}
        {tab === 'orders' && (
          <Pane id="orders" title="订单" desc="在线支付还没开通：用户下单后线下付款，你在这里点「已收款」，积分或套餐立即到账。">
            <Orders initialStatus={orderFilter ?? 'pending'} />
          </Pane>
        )}
        {tab === 'pricing' && (
          <Pane id="pricing" title="积分单价" desc="每次生图扣多少积分。改完保存，只影响之后的请求。">
            <Pricing />
          </Pane>
        )}
        {tab === 'site' && (
          <Pane id="site" title="站点设置" desc="注册开关等全站设置。">
            <SiteSettings />
          </Pane>
        )}
        {modelsMounted && (
          <div className="adm-pane adm-pane-models" role="tabpanel" id="adm-pane-models" aria-labelledby="adm-tab-models" hidden={tab !== 'models'}>
            <header className="adm-pane-head"><h1>模型与密钥</h1><p>生图用哪个模型、密钥是什么，都在这里配。和「设置」窗口里的是同一份配置。</p></header>
            <div className="adm-models">
              <ModelsTab onDirty={setModelsDirty} />
            </div>
          </div>
        )}
      </main>
      <ToastHost />
    </div>
  );
}

function Pane({ id, title, desc, children }: { id: AdminTab; title: string; desc: string; children: ReactNode }) {
  return (
    <section className="adm-pane" role="tabpanel" id={`adm-pane-${id}`} aria-labelledby={`adm-tab-${id}`}>
      <header className="adm-pane-head"><h1>{title}</h1><p>{desc}</p></header>
      <div className="adm-pane-body">{children}</div>
    </section>
  );
}
