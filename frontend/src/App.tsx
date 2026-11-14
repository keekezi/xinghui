import { FinishedJobs } from './FinishedJobs';
import { uiText } from './i18n';
import { useEffect, useState } from 'react';
import { Aperture, ArrowUpRight, BadgeHelp, CircleUserRound, CreditCard, FolderOpen, Images, LayoutDashboard, LogOut, Menu, History, Settings2, ShieldCheck, SlidersHorizontal, Sparkles, Users, WalletCards, X } from 'lucide-react';
import { api, errorText, go, number } from './api';
import { useStudio } from './store';
import { Button, Modal, Notice, roleNames } from './ui';
import { AuthPage, Landing, PricingPage } from './pages/Auth';
import { LanguageTools } from './i18nTools';
import { SupportPage } from './pages/Support';
import { StudioStyles } from './pages/StudioStyles';
import { Dashboard } from './pages/Dashboard';
import { ProjectsPage } from './pages/Projects';
import { BrandMark } from './brand';
import { Workbench } from './pages/Workbench';
import { JobsPage } from './pages/Jobs';
import { ReleaseHistory } from './pages/ReleaseHistory';
import { useReleaseReadState } from './releaseHistory';
import { LibraryPage, RecipesPage } from './pages/Library';
import { WalletPage } from './pages/Wallet';
import { AccountPage, TeamPage } from './pages/Team';
import { AdminPage } from './pages/Admin';
import type { Bootstrap } from './types';

export default function App() {
  const { data, refresh, setBootstrap, notify, canFinance, canManage } = useStudio();
  const [location, setLocation] = useState(window.location.hash.slice(1) || '/');
  const { unreadCount: unreadReleases } = useReleaseReadState(data.user?.id ?? null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [inviteBusy, setInviteBusy] = useState(false);
  useEffect(() => {
    // #075 source opacity ramp 0→.16 over 24 scroll pixels.
    const scroll = () => document.documentElement.style.setProperty('--header-shadow', String(.16 * Math.min(1, Math.max(0, window.scrollY / 24))));
    const navigate = (event: MouseEvent) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; const a = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#/"]'); if (!a || a.target === '_blank') return; event.preventDefault(); go(a.hash.slice(1)); };
    window.addEventListener('scroll', scroll, { passive: true }); document.addEventListener('click', navigate); scroll();
    return () => { window.removeEventListener('scroll', scroll); document.removeEventListener('click', navigate); };
  }, []);
  useEffect(() => { const update = () => { setLocation(window.location.hash.slice(1) || '/'); setMobileOpen(false); window.scrollTo(0, 0); }; window.addEventListener('hashchange', update); return () => window.removeEventListener('hashchange', update); }, []);
  const [path, search = ''] = location.split('?');
  const params = new URLSearchParams(search);
  const inviteToken = params.get('token') || new URLSearchParams(window.location.search).get('token') || '';
  const appMode = path.startsWith('/app') && Boolean(data.user);
  const page = path.split('/')[2] || 'dashboard';
  const role = data.active_tenant?.role || data.tenants.find(t => t.id === data.active_tenant?.id)?.role;
  const canPhotos = role !== 'billing';
  async function switchTenant(id: string) { setSwitching(true); try { setBootstrap(await api<Bootstrap>('/tenant/switch', 'POST', { tenant_id: id })); notify('已切换影楼空间。'); } catch (e) { notify(errorText(e), 'error'); } finally { setSwitching(false); } }
  async function logout() { try { await api('/auth/logout', 'POST', {}); await refresh(); go('/'); } catch (e) { notify(errorText(e), 'error'); } }
  async function acceptInvite() { setInviteBusy(true); try { setBootstrap(await api<Bootstrap>('/team/accept', 'POST', { token: inviteToken })); window.history.replaceState(null, '', window.location.pathname); go('/app/dashboard'); notify('已加入影楼空间。'); } catch (e) { notify(errorText(e), 'error'); } finally { setInviteBusy(false); } }
  const nav = [
    { id: 'dashboard', name: '门店运营', icon: LayoutDashboard },
    ...(canPhotos ? [{ id: 'projects', name: '客片项目', icon: FolderOpen }, { id: 'workspace', name: '修图工作台', icon: Aperture }, { id: 'jobs', name: '审片与交付', icon: Images }] : []),
    { id: 'styles', name: '类型与风格', icon: Sparkles },
    ...(canPhotos ? [{ id: 'store-styles', name: '门店风格', icon: Sparkles }, { id: 'recipes', name: '我的配方', icon: SlidersHorizontal }] : []),
    ...(canFinance ? [{ id: 'wallet', name: '会员与账单', icon: WalletCards }] : []),
    { id: 'support', name: '帮助工单', icon: BadgeHelp },
    ...(canManage ? [{ id: 'team', name: '团队管理', icon: Users }] : []),
  ];
  let content;
  if (inviteToken && (path === '/join' || !appMode && data.user)) content = <div className="join-card"><div className="empty-icon"><Users /></div><h1>加入影楼协作空间</h1><p className="subtle">登录后确认邀请，即可按授予的角色访问该影楼。</p>{data.user ? <Button busy={inviteBusy} onClick={acceptInvite}>确认接受邀请</Button> : <Button onClick={() => go(`/auth?token=${encodeURIComponent(inviteToken)}`)}>登录后接受邀请</Button>}</div>;
  else if (path === '/auth' || (!data.user && path.startsWith('/app'))) content = <AuthPage key={params.get('mode')} register={params.get('mode') === 'register'} inviteToken={inviteToken} />;
  else if (path === '/pricing') content = <PricingPage />;
  else if (path === '/styles' || appMode && page === 'styles') content = <LibraryPage initialCategory={params.get('category') || ''} />;
  else if (appMode) {
    const pages: Record<string, React.ReactNode> = { dashboard: <Dashboard />, releases: <ReleaseHistory userId={data.user!.id} initialVersion={params.get('version') || ''} />, support:<SupportPage/>, 'store-styles': canPhotos ? <StudioStyles/> : <Notice>需要客片访问权限</Notice>, projects: canPhotos ? <ProjectsPage initialFilter={params.get('filter') || ''} /> : <Notice>财务角色可在会员与账单中管理空间权益。</Notice>, workspace: canPhotos ? <Workbench initialProjectId={params.get('project') || ''} /> : <Notice>财务角色没有修图访问权限。</Notice>, jobs: canPhotos ? <JobsPage initialProject={params.get('project') || ''} initialReview={params.get('review') || ''} initialFilter={params.get('filter') || ''} /> : <Notice>财务角色没有照片访问权限。</Notice>, recipes: canPhotos ? <RecipesPage /> : <Notice>财务角色没有配方访问权限。</Notice>, wallet: canFinance ? <WalletPage initialTab={params.get('tab') || 'plans'} /> : <Notice kind="error">你的角色没有财务访问权限。</Notice>, team: canManage ? <TeamPage /> : <Notice kind="error">你的角色没有团队管理权限。</Notice>, account: <AccountPage />, admin: data.user?.is_staff ? <AdminPage initialTab={params.get('tab') || 'overview'} /> : <Notice kind="error">仅平台管理员可以访问经营后台。</Notice> };
    content = pages[page] || <Notice>页面不存在。<button className="text-link" onClick={() => go('/app/dashboard')}>返回工作总览</button></Notice>;
  } else content = <Landing />;
  return <div className={appMode ? 'app-shell' : 'public-shell'}><header className="topbar"><div className="topbar-left">{appMode && <button className="icon-btn mobile-menu" aria-label="打开导航" onClick={() => setMobileOpen(true)}><Menu size={21} /></button>}<a className="brand" href={appMode ? '#/app/dashboard' : '#/'}><span className="brand-symbol"><BrandMark /></span><strong>星绘-image</strong><span className="brand-caption">影像制作与交付平台</span></a></div><div className="topbar-right"><LanguageTools/>{appMode && data.user && canPhotos && <FinishedJobs key={String(data.user.id)+'/'+data.active_tenant?.id}/>}{appMode ? <><span className="workspace-label"><span className="live-dot" /> 星际思维-星绘-flash</span><button className="balance-pill" onClick={() => canFinance ? go('/app/wallet') : setHelp(true)}><WalletCards size={15} /><b>{number(data.wallet?.available)}</b><span>可用积分</span></button><button className="avatar" aria-label="账号设置" onClick={() => go('/app/account')}>{data.user?.name?.slice(0, 1) || '影'}</button></> : <><a className={path === '/styles' ? 'public-link active' : 'public-link'} href="#/styles">类型与风格</a><a className={path === '/pricing' ? 'public-link active' : 'public-link'} href="#/pricing">会员方案</a><button className="public-link" onClick={() => setHelp(true)}>使用帮助</button>{data.user ? <Button onClick={() => go('/app/dashboard')}>进入工作台 <ArrowUpRight size={15} /></Button> : <Button onClick={() => go('/auth')}>登录 / 注册 <ArrowUpRight size={15} /></Button>}</>}</div></header>{appMode && <>{mobileOpen && <button className="nav-backdrop" aria-label="收起导航" onClick={() => setMobileOpen(false)} />}<aside className={`sidebar ${mobileOpen ? 'open' : ''}`}><div className="sidebar-top"><p className="eyebrow">我的影楼空间</p><select aria-label="切换当前影楼" value={data.active_tenant?.id || ''} disabled={switching} onChange={e => switchTenant(e.target.value)}>{data.tenants.map(tenant => <option key={tenant.id} value={tenant.id}>{tenant.name}</option>)}</select><span className="role-label">{roleNames[role || ''] || '成员'}{data.active_tenant?.plan_code ? ` · ${uiText(data.active_tenant.plan_code === 'trial' ? '试用空间' : data.active_tenant.plan_code === 'platform' ? '平台空间' : data.active_tenant.plan_code === 'pilot' ? '试点分店' : '会员空间')}` : ''}</span><button className="icon-btn mobile-close" aria-label="收起导航" onClick={() => setMobileOpen(false)}><X size={19} /></button></div><nav aria-label="工作台导航">{nav.map(({ id, name, icon: Icon }) => <a key={id} href={`#/app/${id}`} className={page === id ? 'nav-item active' : 'nav-item'}><Icon size={19} /><span>{name}</span>{page === id && <i />}</a>)}{data.user?.is_staff && <><p className="nav-caption">平台运营</p><a href="#/app/admin" className={`nav-item ${page === 'admin' ? 'active' : ''}`}><ShieldCheck size={19} /><span>平台管理后台</span></a></>}</nav><div className="sidebar-bottom"><div className="storage-note"><ShieldCheck size={18} /><div><strong>原片独立保存</strong><span>新上传保存 {data.active_tenant?.new_photo_days ?? 7} 天</span></div></div><button className="nav-item" onClick={() => setHelp(true)}><BadgeHelp size={18} />使用帮助</button><a className={`nav-item ${page === 'releases' ? 'active' : ''}`} href="#/app/releases" aria-label={uiText(unreadReleases ? '迭代记录，有未读更新' : '迭代记录')}><History size={18} /><span>迭代记录</span>{unreadReleases > 0 && <span className="xh-release-dot" aria-hidden />}</a><a className={`nav-item ${page === 'account' ? 'active' : ''}`} href="#/app/account"><Settings2 size={18} />账号设置</a><button className="nav-item" onClick={logout}><LogOut size={18} />退出登录</button></div></aside></>}<div className={appMode ? 'app-content' : ''} key={appMode ? `${data.active_tenant?.id}:${page}` : path}>{appMode && data.is_preview && <div className="preview-strip"><span>本机预览</span>照片与任务会保存到当前工作空间。</div>}{content}</div>{!appMode && <footer className="public-footer"><a className="brand" href="#/"><span className="brand-symbol"><BrandMark small /></span><strong>星绘-image</strong></a><span>星思人工智能科技（唐山）有限公司</span><button className="text-link" onClick={() => setHelp(true)}>使用与隐私说明</button></footer>}{help && <Modal title="从样片到交付" onClose={() => setHelp(false)}><div className="help-steps">{[['01', '创建项目，上传原片', '按拍摄组建立项目，只上传已获授权的照片。原片不会被结果覆盖。'], ['02', '选择配方，确认报价', '分类、档次、风格和自定义要求组成配方。样片同样按报价消耗积分。'], ['03', '提交整批或先试做样片', '勾选多张后可直接确认整批报价。需要先看效果时，选择试做一张样片。'], ['04', '逐张审片，下载交付', '候选完成不代表已通过审片。检查人物、细节和背景，批准后集中下载。']].map(([n, t, d]) => <div key={n}><b>{n}</b><section><h3>{t}</h3><p>{d}</p></section></div>)}</div><Notice>新上传照片保存 {data.active_tenant?.new_photo_days ?? 7} 天。账号恢复和质量申诉请联系平台运营人员。</Notice><p className="micro"><a className="text-link" href="/docs/xinghui-image-guide.pdf" target="_blank" rel="noopener noreferrer">查看基础操作手册（2026-11-09 版 PDF） <ArrowUpRight size={14} /></a></p></Modal>}</div>;
}

