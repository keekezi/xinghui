import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDownLeft, ArrowUpRight, BadgeCheck, Building2, CircleDollarSign, Coins, Download, FileCheck2, Gift, History, LayoutGrid, Layers3, Plus, RefreshCw, Save, Search, Settings2, ShieldCheck, WalletCards } from 'lucide-react';
import '../admin-commercial.css';
import { api, date, errorText, fileSize, go, money, number, uid } from '../api';
import { useResource, useStudio } from '../store';
import { Button, Empty, JobBadge, Loading, Modal, Notice, PageHeading, Stat, categoryNames } from '../ui';
import { MotionTabs, Pagination } from '../motion';
import type { AdminOverview, AdminSettings, Attempt, CategoryKey, Finance, Job, Order, Plan, Refund, Template, Tenant } from '../types';

type TenantRow = Tenant & { storage_used_bytes?: number };
type FinanceRow = Finance & { api_call_count?: number; unconfirmed_call_count?: number; confirmed_cost_cents?: string | number };
type AuditRow = AdminOverview['recent_audit'][number] & { tenant_name?: string; metadata?: Record<string, unknown> };
type Overview = Omit<AdminOverview, 'summary' | 'tenants' | 'recent_audit'> & { summary: FinanceRow; tenants: TenantRow[]; recent_audit: AuditRow[]; operations?: Record<string, number> };
type PlanRow = Plan & { is_active: boolean; duration_days: number };
type CategoryRow = { key: string; name: string; description: string; group: string; group_name: string; icon: string; portrait_controls: boolean; gentle_only?: boolean; rule: string; sort_order: number; is_active: boolean; template_count: number; published_template_count: number };
type SettingRow = AdminSettings & { public_model?: string; model_statement?: string; brand_name?: string };
type Revision = { version: number; created_at: string; snapshot?: { name: string; prompt: string; status: Template['status']; credits_override: number | null } };
type TemplateRow = Template & { revisions: Revision[] };
type RefundRow = Refund & { payment_reference?: string | null; confirmed_at?: string | null; cancelled_at?: string | null; created_at?: string };
type AttemptRow = Attempt & { dispatched_at?: string | null; provider_request_id?: string; usage?: Record<string, unknown>; error_code?: string; elapsed_ms?: number };
type JobRow = Omit<Job, 'attempts'> & { tenant_id?: string; recognized_revenue_cents?: number; attempts?: AttemptRow[] };
const tabs = [{ value: 'overview', label: '运营总览' }, { value: 'tenants', label: '合作影楼' }, { value: 'plans', label: '会员产品' }, { value: 'orders', label: '收款与退款' }, { value: 'categories', label: '照片品类' }, { value: 'templates', label: '风格配方' }, { value: 'jobs', label: '调用与成本' }, { value: 'finance', label: '账务导出' }, { value: 'settings', label: '平台设置' }];
const orderLabels: Record<string, string> = { pending: '待核验收款', paid: '已收款', cancelled: '已取消', refunded: '已退款' };
const refundLabels: Record<string, string> = { pending: '待核验退款', confirmed: '已退款', cancelled: '申请已撤销' };
const templateLabels: Record<string, string> = { draft: '草稿', published: '已发布', paused: '已暂停' };
const costLabels: Record<string, string> = { estimated: '估算', manual: '人工核实', provider: '服务商实测', unknown: '待核实' };
const actionLabels: Record<string, string> = {
  'auth.login': '登录账号', 'auth.logout': '退出登录', 'auth.password_changed': '修改密码',
  'tenant.register': '注册影楼', 'project.create': '创建客片项目', 'project.update': '更新客片项目', 'project.archive': '归档客片项目',
  'asset.upload': '上传照片', 'asset.delete': '删除照片', 'job.export': '导出交付照片',
  'team.invite': '邀请团队成员', 'team.accept': '加入影楼团队', 'team.remove': '移除团队成员', 'team.role': '调整成员角色',
  'order.created': '创建订单', 'order.payment_confirmed': '核验实际收款', 'order.cancelled': '取消订单',
  'refund.requested': '申请退款', 'refund.confirmed': '核验实际退款', 'refund.cancelled': '撤销退款申请',
  'platform.settings': '修改平台设置', 'tenant.settings': '修改影楼配置', 'attempt.cost_verified': '核实调用成本',
  'template.create': '新增配方', 'template.publish': '更新配方版本', 'template.rollback': '回滚配方',
  'job.submit': '提交修图', 'job.review': '保存审片意见', 'job.cancel': '请求取消任务',
  'asset.retention_delete': '清理过期照片', 'plan.create': '新增会员产品', 'plan.update': '更新会员产品',
  'category.create': '新增照片品类', 'category.update': '更新照片品类', 'finance.export': '导出经营账务',
};
function labelStatus(value: string, labels: Record<string, string>) { return <span className={'badge badge-' + value}>{labels[value] || value}</span>; }
function integerInput(value: string, label: string, min: number, max: number) {
  if (!/^\d+$/.test(value.trim())) throw new Error(label + '须为整数。');
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) throw new Error(label + '须在 ' + min + '—' + max + ' 之间。');
  return result;
}
function decimalInput(value: string, label: string, minimum = 0, maximum = 10000) {
  const clean = value.trim();
  if (!/^\d+(?:\.\d{1,4})?$/.test(clean) || !Number.isFinite(Number(clean)) || Number(clean) < minimum || Number(clean) > maximum)
    throw new Error(label + '须在 ' + minimum + '—' + maximum + ' 之间，最多四位小数。');
  return clean;
}
// Convert currency using decimal digits and BigInt; never send a binary float as a fee.
function yuanUnits(value: string, places: number, label: string) {
  const clean = value.trim();
  if (!(new RegExp('^\\d+(?:\\.\\d{1,' + places + '})?$')).test(clean)) throw new Error(label + '格式无效，最多 ' + places + ' 位小数。');
  const [whole, fraction = ''] = clean.split('.');
  return BigInt(whole) * (10n ** BigInt(places)) + BigInt(fraction.padEnd(places, '0'));
}
function paymentCents(value: string, label = '实收金额') {
  const cents = yuanUnits(value, 2, label);
  if (cents < 1n || cents > 10000000n) throw new Error(label + '须在 0.01—100000 元之间。');
  return Number(cents);
}
function costCents(value: string) {
  const microYuan = yuanUnits(value, 6, 'API 成本');
  if (microYuan > 100000000000n) throw new Error('单次 API 成本不能超过 100000 元。');
  return String(microYuan / 10000n) + '.' + String(microYuan % 10000n).padStart(4, '0');
}
function yuanValue(cents: string | number | null | undefined) {
  const text = String(cents ?? '0');
  if (!/^\d+(?:\.\d+)?$/.test(text)) return '0.00';
  const [whole, fraction = ''] = text.split('.');
  const units = BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, '0').slice(0, 4));
  const tail = String(units % 1000000n).padStart(6, '0').replace(/0+$/, '').padEnd(2, '0');
  return String(units / 1000000n) + '.' + tail;
}
function preciseMoney(cents: string | number | null | undefined) { return '¥' + yuanValue(cents); }
function useAction() {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function run(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try { await action(); } catch (e) { setError(errorText(e)); } finally { lock.current = false; setBusy(false); }
  }
  return { busy, error, run };
}
function usePages<T>(items: T[], size = 10) {
  const [page, setPage] = useState(1);
  const total = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(page, total);
  useEffect(() => { setPage(p => Math.min(p, total)); }, [total]);
  return { page: current, total, setPage, rows: items.slice((current - 1) * size, current * size) };
}
function SectionHeading({ title, description, refresh, children }: { title: string; description?: string; refresh?: () => Promise<void>; children?: ReactNode }) {
  return <div className="section-heading"><div><h2>{title}</h2>{description && <p className="subtle">{description}</p>}</div><div className="row-actions">{children}{refresh && <Button variant="secondary" onClick={refresh}><RefreshCw size={16} />刷新</Button>}</div></div>;
}
function ResourceError({ error, retry }: { error: string; retry: () => Promise<void> }) {
  return <Notice kind="error">{error}<div><button className="text-link" onClick={retry}>重新读取最新记录</button></div></Notice>;
}

export function AdminPage({ initialTab = 'overview' }: { initialTab?: string }) {
  const { data } = useStudio();
  const normalized = tabs.some(t => t.value === initialTab) ? initialTab : 'overview';
  const tab = normalized;
  if (!data.user?.is_staff) return <main className="page"><Notice kind="error">只有平台管理员可以访问经营与配置。</Notice></main>;
  function choose(value: string) { go('/app/admin?tab=' + value); }
  return <main className="page page-enter admin-page"><PageHeading eyebrow="星绘-image · 平台运营" title="运营管理中心" description="管理合作影楼、会员产品和服务成本，让运营决策有据可查。" actions={<Button variant="secondary" onClick={() => go('/app/dashboard')}><LayoutGrid size={16} />返回客户工作台</Button>} /><div className="admin-nav"><MotionTabs options={tabs} value={tab} onChange={choose} label="后台管理栏目" /></div><div className="admin-section" role="tabpanel" key={window.location.hash}>{tab === 'overview' && <OverviewPanel onChoose={choose} />}{tab === 'tenants' && <TenantsPanel />}{tab === 'plans' && <PlansPanel />}{tab === 'orders' && <OrdersPanel />}{tab === 'categories' && <CategoriesPanel />}{tab === 'templates' && <TemplatesPanel />}{tab === 'jobs' && <JobsPanel />}{tab === 'finance' && <FinanceExportPanel />}{tab === 'settings' && <SettingsPanel />}</div></main>;
}

function OverviewPanel({ onChoose }: { onChoose: (tab: string) => void }) {
  const resource = useResource<Overview | null>('/admin/overview', null);
  const [audit, setAudit] = useState<AuditRow | null>(null);
  if (resource.loading) return <Loading rows={5} />;
  if (resource.error) return <ResourceError error={resource.error} retry={resource.reload} />;
  const data = resource.data;
  if (!data) return <Empty title="经营记录尚未载入" />;
  const s = data.summary;
  return <><SectionHeading title="经营概览" description="金额来自已确认的收款、积分来源批次与模型调用记录。" refresh={resource.reload} />
    <div className="admin-operation-grid">
      {[{ key: 'pending_orders', label: '待核验收款', tab: 'orders', note: '到账核对后发放权益' }, { key: 'pending_refunds', label: '待处理退款', tab: 'orders&section=refunds', note: '按实际退款凭证登记' }, { key: 'unknown_jobs', label: '结果待核实', tab: 'jobs&status=unknown', note: '查看调用记录与费用' }, { key: 'unconfirmed_calls', label: '费用待核实', tab: 'jobs&cost=unconfirmed', note: '按服务商账单核对' }].map(item => <button key={item.key} className="panel admin-operation hover-card" data-motion-source="081" onClick={() => onChoose(item.tab)}><span>{item.label}</span><strong>{number(data.operations?.[item.key] || 0)}</strong><small>{item.note}<ArrowUpRight size={15} /></small></button>)}
    </div>
    <div className="admin-business-strip"><span>合作影楼 <strong>{number(data.operations?.tenant_count ?? data.tenants.length)}</strong></span><span>付费影楼 <strong>{number(data.operations?.paying_tenant_count)}</strong></span><span>生效会员 <strong>{number(data.operations?.active_memberships)}</strong></span><span>在售会员产品 <strong>{number(data.operations?.active_plans)}</strong></span><span>已发布配方 <strong>{number(data.operations?.published_templates)}</strong></span></div>
    <div className="stats-grid four">
      <Stat title="消费分摊收入" value={money(s.recognized_revenue_cents)} note="按历史购分实付金额分摊" icon={<Coins size={18} />} />
      <Stat title="模型调用成本" value={money(s.api_cost_cents)} note={Number(s.unconfirmed_cost_cents) || (s.unconfirmed_call_count || 0) > 0 ? '含 ' + money(s.unconfirmed_cost_cents) + ' 待核实成本' : '当前成本均已核实，或尚无调用'} icon={<CircleDollarSign size={18} />} />
      <Stat title="估算毛利" value={money(s.estimated_profit_cents)} note="消费分摊收入 − API 成本" icon={<ArrowUpRight size={18} />} />
      <Stat title="充值现金净额" value={money(s.cash_net_cents)} note="实收金额 − 已核验退款" icon={<WalletCards size={18} />} />
    </div>
    <div className="stats-grid three"><Stat title="累计实际收款" value={money(s.cash_received_cents)} /><Stat title="累计实际退款" value={money(s.cash_refunded_cents)} /><Stat title="待核实模型费用" value={money(s.unconfirmed_cost_cents)} note="失败和结果待核实的调用也可能产生成本" /></div>
    <Notice>消费收入按积分来源批次的历史实付金额分摊；试用和补偿积分收入为零。估算毛利尚未扣除服务器、存储、人工、手续费及税费，不能直接作为净利润。</Notice>
    <section className="panel admin-panel hover-card" data-motion-source="081"><SectionHeading title="最近 14 天收入与模型费用" description="悬停查看金额；下方明细保留每天的毛利。" /><FinanceChart series={data.cost_series} /><details><summary className="text-link">展开每日账务明细</summary><div className="table-wrap"><table className="data-table"><thead><tr><th>日期</th><th>消费收入</th><th>API 成本</th><th>估算毛利</th></tr></thead><tbody>{data.cost_series.map(row => <tr key={row.date}><td>{row.date}</td><td>{money(row.revenue_cents)}</td><td>{money(row.cost_cents)}</td><td>{money(row.profit_cents)}</td></tr>)}</tbody></table></div></details></section>
    <div className="two-columns admin-grid">
      <section className="panel admin-panel hover-card" data-motion-source="081"><SectionHeading title="待核验收款" description={'当前待办 ' + (data.operations?.pending_orders ?? data.pending_orders.length) + ' 笔，展示最近待办'}><Button variant="ghost" onClick={() => onChoose('orders')}>前往收款</Button></SectionHeading>{data.pending_orders.length ? <div className="audit-list">{data.pending_orders.slice(0, 6).map(order => <div className="audit-row" key={order.id}><div><strong>{order.tenant_name || order.number}</strong><p className="micro subtle">{order.number} · {order.kind === 'membership' ? '会员周期' : '积分充值'}</p></div><strong>{money(order.amount_cents)}</strong></div>)}</div> : <Empty title="当前没有待核验订单" text="用户提交转账说明后，仍需管理员核对实际收款。" />}</section>
      <section className="panel admin-panel hover-card" data-motion-source="081"><SectionHeading title="最近操作" description="配置、收款、退款与成本核验均保留记录。" />{data.recent_audit.length ? <div className="audit-list">{data.recent_audit.slice(0, 8).map((row, index) => <button className="audit-row" key={row.id || index} onClick={() => setAudit(row)}><span><strong>{actionLabels[row.action] || row.action}</strong><small>{row.tenant_name || '平台'} · {row.actor || '系统'}</small></span><time>{date(row.created_at)}</time></button>)}</div> : <Empty title="尚无操作记录" />}</section>
    </div>
    {audit && <Modal title="操作记录" onClose={() => setAudit(null)}><dl className="detail-list"><div><dt>操作</dt><dd>{actionLabels[audit.action] || audit.action}</dd></div><div><dt>操作人</dt><dd>{audit.actor || '系统'}</dd></div><div><dt>时间</dt><dd>{date(audit.created_at)}</dd></div></dl><pre className="prompt-box">{JSON.stringify(audit.metadata || {}, null, 2)}</pre></Modal>}
  </>;
}
function FinanceChart({ series }: { series: Overview['cost_series'] }) {
  if (!series.length) return <Empty title="尚无每日经营记录" />;
  const max = Math.max(1, ...series.flatMap(row => [Number(row.revenue_cents), Number(row.cost_cents)]));
  const step = 700 / series.length;
  return <div className="finance-chart"><div className="row-actions"><span><i style={{ color: '#3b64e8' }}>●</i> 消费分摊收入</span><span><i style={{ color: '#e69070' }}>●</i> API 成本（含估算）</span></div><svg viewBox="0 0 760 205" role="img" aria-label="最近十四天真实消费分摊收入与API成本"><line x1="35" y1="170" x2="735" y2="170" stroke="currentColor" opacity=".15" />{series.map((row, index) => {
    const x = 35 + index * step, revenue = Math.max(0, Number(row.revenue_cents)) / max * 140, cost = Math.max(0, Number(row.cost_cents)) / max * 140;
    return <g key={row.date}><title>{row.date + '：消费收入 ' + money(row.revenue_cents) + '，模型费用 ' + money(row.cost_cents) + '，估算毛利 ' + money(row.profit_cents)}</title><rect x={x + step * .16} y={170 - revenue} width={step * .28} height={revenue} rx="3" fill="#3b64e8" /><rect x={x + step * .5} y={170 - cost} width={step * .28} height={cost} rx="3" fill="#e69070" /><text x={x + step / 2} y="191" textAnchor="middle" fontSize="10" fill="currentColor">{row.date.slice(5)}</text></g>;
  })}</svg></div>;
}

function TenantsPanel() {
  const { refresh, notify } = useStudio();
  const resource = useResource<Overview | null>('/admin/overview', null);
  const [search, setSearch] = useState(''), [status, setStatus] = useState('');
  const [editing, setEditing] = useState<TenantRow | null>(null), [compensating, setCompensating] = useState<TenantRow | null>(null);
  const filtered = (resource.data?.tenants || []).filter(t => t.name.toLowerCase().includes(search.toLowerCase()) && (!status || (status === 'active') === Boolean(t.is_active)));
  const pages = usePages(filtered);
  async function saved() { await resource.reload(); await refresh().catch(() => notify('设置已保存，请刷新当前账号信息。', 'info')); }
  return <><SectionHeading title="影楼管理" description="为每家影楼设置充值比例、调用成本和服务额度；普通影楼成员只读这些配置。" refresh={resource.reload} /><div className="list-toolbar"><label className="search-field"><Search size={16} /><input placeholder="搜索影楼名称" aria-label="搜索影楼" value={search} onChange={e => { setSearch(e.target.value); pages.setPage(1); }} /></label><select aria-label="影楼启用状态" value={status} onChange={e => { setStatus(e.target.value); pages.setPage(1); }}><option value="">全部状态</option><option value="active">服务中</option><option value="disabled">已停用</option></select><span className="micro subtle">当前载入最近 200 家以内的影楼</span></div>
    {resource.error ? <ResourceError error={resource.error} retry={resource.reload} /> : resource.loading ? <Loading rows={4} /> : !filtered.length ? <Empty title="没有匹配的影楼" text="新影楼注册后，会在这里出现。" /> : <><div className="table-wrap panel"><table className="data-table"><thead><tr><th>影楼 / 状态</th><th>充值比例</th><th>API 单次成本</th><th>积分</th><th>额度</th><th>消费收入 / 毛利</th><th>操作</th></tr></thead><tbody>{pages.rows.map(t => <tr key={t.id}><td><strong>{t.name}</strong><div>{labelStatus(t.is_active ? 'active' : 'paused', { active: '服务中', paused: '已停用' })}</div><small className="subtle">{t.plan_code === 'trial' ? '基础空间' : t.plan_code} {t.plan_expires_at && '至 ' + date(t.plan_expires_at)}</small></td><td>¥1 = {t.recharge_rate} 积分</td><td>{t.api_cost_override_cents == null ? <span className="subtle">沿用平台默认</span> : preciseMoney(t.api_cost_override_cents)}</td><td><strong>{number(t.wallet?.available)}</strong> 可用<br /><small className="subtle">{number(t.wallet?.reserved)} 预占 · {number(t.wallet?.consumed)} 已消费</small></td><td>{t.seat_limit} 席位 · {t.concurrency_limit} 并发<br /><small className="subtle">{fileSize(t.storage_used_bytes || 0)} / {number(t.storage_limit_mb)} MB</small></td><td>{money(t.summary?.recognized_revenue_cents)}<br /><small className="subtle">毛利 {money(t.summary?.estimated_profit_cents)}</small></td><td><div className="row-actions"><Button variant="secondary" onClick={() => setEditing(t)}>设置</Button><Button variant="ghost" onClick={() => setCompensating(t)}><Gift size={15} />补偿积分</Button></div></td></tr>)}</tbody></table></div><Pagination page={pages.page} total={pages.total} onChange={pages.setPage} /></>}
    {editing && <TenantDialog tenant={editing} onClose={() => setEditing(null)} onSaved={saved} />}
    {compensating && <CompensationDialog tenant={compensating} onClose={() => setCompensating(null)} onSaved={saved} />}
  </>;
}
function TenantDialog({ tenant, onClose, onSaved }: { tenant: TenantRow; onClose: () => void; onSaved: () => Promise<void> }) {
  const { notify } = useStudio(); const action = useAction();
  const [name, setName] = useState(tenant.name), [rate, setRate] = useState(String(tenant.recharge_rate ?? '4'));
  const [cost, setCost] = useState(tenant.api_cost_override_cents == null ? '' : yuanValue(tenant.api_cost_override_cents));
  const [seats, setSeats] = useState(String(tenant.seat_limit || 1)), [concurrency, setConcurrency] = useState(String(tenant.concurrency_limit || 1)), [storage, setStorage] = useState(String(tenant.storage_limit_mb || 1024));
  const [active, setActive] = useState(tenant.is_active !== false);
  function submit() { void action.run(async () => {
    if (!name.trim()) throw new Error('请填写影楼名称。');
    await api('/admin/tenants/' + tenant.id, 'PATCH', { name: name.trim(), recharge_rate: decimalInput(rate, '充值比例', .0001), api_cost_override_cents: cost.trim() ? costCents(cost) : null, seat_limit: integerInput(seats, '席位数', 1, 100), concurrency_limit: integerInput(concurrency, '并发上限', 1, 16), storage_limit_mb: integerInput(storage, '存储容量', 1, 10000000), is_active: active });
    notify('影楼设置已保存，历史订单和调用记录保持原快照。'); await onSaved(); onClose();
  }); }
  return <Modal title={'影楼设置 · ' + tenant.name} onClose={() => !action.busy && onClose()} wide footer={<><Button variant="secondary" disabled={action.busy} onClick={onClose}>返回</Button><Button busy={action.busy} onClick={submit}><Save size={16} />保存设置</Button></>}><div className="form-stack"><Notice>充值比例只影响之后创建的充值订单；API 成本只影响之后派发的调用。会员进入下一周期时，席位、并发和存储额度会按该周期已冻结的套餐权益更新。</Notice><div className="form-grid"><label>影楼名称<input maxLength={100} value={name} onChange={e => setName(e.target.value)} /></label><label>每 1 元兑换积分<input inputMode="decimal" value={rate} onChange={e => setRate(e.target.value)} /><small>支持 4 位小数，仅平台管理员可修改。</small></label><label>单次 API 成本（元）<input inputMode="decimal" placeholder="留空沿用平台默认" value={cost} onChange={e => setCost(e.target.value)} /><small>最多 6 位小数；留空取消该影楼的专属成本。</small></label><label>成员席位<input inputMode="numeric" value={seats} onChange={e => setSeats(e.target.value)} /></label><label>并发任务上限<input inputMode="numeric" value={concurrency} onChange={e => setConcurrency(e.target.value)} /></label><label>存储额度（MB）<input inputMode="numeric" value={storage} onChange={e => setStorage(e.target.value)} /></label></div><label className="checkbox-label"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} />启用影楼服务</label>{!active && <Notice>保存后成员将无法继续使用该影楼空间。已有账务记录保留；已发出的模型请求仍可能产生费用。</Notice>}{action.error && <Notice kind="error">{action.error}</Notice>}</div></Modal>;
}
type CompensationDraft = { key: string; credits: string; note: string; submitted: boolean };
function CompensationDialog({ tenant, onClose, onSaved }: { tenant: TenantRow; onClose: () => void; onSaved: () => Promise<void> }) {
  const { data, notify } = useStudio(); const action = useAction();
  const storageKey = 'studio:compensation:' + data.user?.id + ':' + tenant.id;
  const [draft, setDraft] = useState<CompensationDraft>(() => {
    try { const value = JSON.parse(sessionStorage.getItem(storageKey) || 'null') as CompensationDraft | null; if (value && typeof value.key === 'string' && value.key.length >= 8 && typeof value.credits === 'string' && typeof value.note === 'string') return value; } catch { /* Start a new unsent draft. */ }
    return { key: uid(), credits: '', note: '', submitted: false };
  });
  async function submit() { await action.run(async () => {
    const credits = integerInput(draft.credits, '补偿积分', 1, 1000000);
    const note = draft.note.trim(); if (!note) throw new Error('请填写补偿原因。');
    if (draft.key.length < 8) throw new Error('补偿业务编号无效，请重新打开此窗口。');
    const frozen = { ...draft, credits: String(credits), note, submitted: true };
    sessionStorage.setItem(storageKey, JSON.stringify(frozen)); setDraft(frozen);
    await api('/admin/tenants/' + tenant.id + '/credits', 'POST', { credits, note, idempotency_key: draft.key });
    sessionStorage.removeItem(storageKey); notify('补偿积分已入账，此批积分不计充值收入。'); await onSaved(); onClose();
  }); }
  return <Modal title={'补偿积分 · ' + tenant.name} onClose={() => !action.busy && onClose()} footer={<><Button variant="secondary" disabled={action.busy} onClick={onClose}>返回</Button><Button busy={action.busy} onClick={submit}><Gift size={16} />{draft.submitted ? '按原记录核对并重试' : '确认发放补偿'}</Button></>}><div className="form-stack"><Notice>补偿会新增独立积分批次和流水，实付金额为零。请在原因中写明相关任务或客诉编号。</Notice><label>补偿积分<input inputMode="numeric" value={draft.credits} disabled={draft.submitted} onChange={e => setDraft({ ...draft, credits: e.target.value })} /></label><label>补偿原因<textarea rows={4} maxLength={300} value={draft.note} disabled={draft.submitted} onChange={e => setDraft({ ...draft, note: e.target.value })} /></label><label>补偿业务编号<input value={draft.key} readOnly /><small>本次操作及重试沿用同一编号，刷新页面后仍可恢复。</small></label>{draft.submitted && <Notice>已保存本次提交内容。若连接中断，请先查看影楼积分记录，再按原记录重试；同一编号不会重复发放。</Notice>}{action.error && <Notice kind="error">{action.error}</Notice>}</div></Modal>;
}

function OrdersPanel() {
  const { refresh, notify } = useStudio();
  const resource = useResource<{ orders: Order[]; refunds: RefundRow[] }>('/admin/orders', { orders: [], refunds: [] });
  const [section, setSection] = useState(new URLSearchParams(window.location.hash.split('?')[1] || '').get('section') === 'refunds' ? 'refunds' : 'orders'), [search, setSearch] = useState(''), [status, setStatus] = useState('');
  const [order, setOrder] = useState<Order | null>(null), [refund, setRefund] = useState<{ row: RefundRow; cancel: boolean } | null>(null);
  const filteredOrders = resource.data.orders.filter(o => (!status || o.status === status) && (o.number + ' ' + (o.tenant_name || '') + ' ' + (o.payment_reference || '')).toLowerCase().includes(search.toLowerCase()));
  const filteredRefunds = resource.data.refunds.filter(r => (!status || r.status === status) && ((r.order_number || '') + ' ' + (r.tenant_name || '') + ' ' + (r.payment_reference || '')).toLowerCase().includes(search.toLowerCase()));
  const orderPages = usePages(filteredOrders), refundPages = usePages(filteredRefunds);
  async function saved() { await resource.reload(); await refresh().catch(() => notify('账务已确认，请刷新当前钱包。', 'info')); }
  return <><SectionHeading title="收款与退款" description="当前采用线下实际收款核验。微信、支付宝商户自动支付尚未接入。" refresh={resource.reload} /><MotionTabs options={[{ value: 'orders', label: '收款订单', count: resource.data.orders.filter(o => o.status === 'pending').length }, { value: 'refunds', label: '退款申请', count: resource.data.refunds.filter(r => r.status === 'pending').length }]} value={section} onChange={value => { setSection(value); setStatus(''); }} label="收退款分类" segmented /><div className="list-toolbar"><label className="search-field"><Search size={16} /><input placeholder="搜索影楼、订单号或凭证" aria-label="搜索收退款记录" value={search} onChange={e => { setSearch(e.target.value); orderPages.setPage(1); refundPages.setPage(1); }} /></label><select aria-label="筛选账务状态" value={status} onChange={e => setStatus(e.target.value)}><option value="">全部状态</option>{Object.entries(section === 'orders' ? orderLabels : refundLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
    {resource.error ? <ResourceError error={resource.error} retry={resource.reload} /> : resource.loading ? <Loading rows={5} /> : section === 'orders' ? filteredOrders.length ? <><div className="table-wrap panel"><table className="data-table"><thead><tr><th>订单 / 影楼</th><th>商品与冻结积分</th><th>订单金额</th><th>状态 / 凭证</th><th>时间</th><th>操作</th></tr></thead><tbody>{orderPages.rows.map(o => <tr key={o.id}><td><strong>{o.tenant_name}</strong><div className="micro">{o.number}</div>{o.customer_note && <small className="subtle">{o.customer_note}</small>}</td><td>{o.kind === 'membership' ? '会员 · ' + o.plan_code : '积分充值'}<br /><small>{number(o.credits)} 积分{o.kind === 'topup' && ' · ¥1 = ' + o.recharge_rate + ' 积分'}</small></td><td><strong>{money(o.amount_cents)}</strong></td><td>{labelStatus(o.status, orderLabels)}<div className="micro subtle">{o.payment_reference || '尚无核验凭证'}</div></td><td>{date(o.created_at)}<div className="micro subtle">{o.paid_at && '实收 ' + date(o.paid_at)}</div></td><td>{o.status === 'pending' ? <Button variant="secondary" onClick={() => setOrder(o)}><FileCheck2 size={15} />核验收款</Button> : <span className="subtle">已留存记录</span>}</td></tr>)}</tbody></table></div><Pagination page={orderPages.page} total={orderPages.total} onChange={orderPages.setPage} /></> : <Empty title="没有匹配的收款订单" text="创建订单或提交说明不会自动增加积分。" /> : filteredRefunds.length ? <><div className="table-wrap panel"><table className="data-table"><thead><tr><th>影楼 / 原订单</th><th>退款金额 / 积分</th><th>申请原因</th><th>状态 / 实际退款凭证</th><th>操作</th></tr></thead><tbody>{refundPages.rows.map(r => <tr key={r.id}><td><strong>{r.tenant_name}</strong><div className="micro">{r.order_number}</div><small className="subtle">{date(r.created_at)}</small></td><td><strong>{money(r.amount_cents)}</strong><br />{number(r.credits)} 积分</td><td>{r.reason || '—'}</td><td>{labelStatus(r.status, refundLabels)}<div className="micro subtle">{r.payment_reference || '尚无实际退款凭证'}</div><small className="subtle">{date(r.confirmed_at || r.cancelled_at)}</small></td><td>{r.status === 'pending' && <div className="row-actions"><Button variant="secondary" onClick={() => setRefund({ row: r, cancel: false })}>核验实际退款</Button><Button variant="ghost" onClick={() => setRefund({ row: r, cancel: true })}>撤销申请</Button></div>}</td></tr>)}</tbody></table></div><Pagination page={refundPages.page} total={refundPages.total} onChange={refundPages.setPage} /></> : <Empty title="没有匹配的退款申请" text="支持未消费、无任务预占的整单充值退款，以及未开始的末尾会员续费周期。" />}
    <p className="micro subtle">列表载入最近 500 笔订单与 200 笔退款；经营汇总按完整账务记录计算。</p>
    {order && <OrderReceiptDialog order={order} onClose={() => setOrder(null)} onSaved={saved} />}
    {refund && <RefundDialog refund={refund.row} cancel={refund.cancel} onClose={() => setRefund(null)} onSaved={saved} />}
  </>;
}
function OrderReceiptDialog({ order, onClose, onSaved }: { order: Order; onClose: () => void; onSaved: () => Promise<void> }) {
  const { notify } = useStudio(); const action = useAction();
  const [amount, setAmount] = useState(yuanValue(order.amount_cents)), [reference, setReference] = useState(''), [checked, setChecked] = useState(false);
  function submit() { void action.run(async () => {
    const paid = paymentCents(amount); if (paid !== order.amount_cents) throw new Error('实际到账金额必须与冻结订单金额一致，请先核对款项。');
    if (!reference.trim() || !checked) throw new Error('请填写真实收款凭证并确认已核对到账。');
    await api('/admin/orders/' + order.id + '/confirm', 'POST', { payment_reference: reference.trim(), paid_amount_cents: paid });
    notify('实际收款已核验，积分或会员周期已按订单记录处理。'); await onSaved(); onClose();
  }); }
  return <Modal title="核验实际收款" onClose={() => !action.busy && onClose()} footer={<><Button variant="secondary" disabled={action.busy} onClick={onClose}>返回核对</Button><Button busy={action.busy} disabled={!checked} onClick={submit}>确认实收并入账</Button></>}><div className="form-stack"><dl className="detail-list"><div><dt>影楼</dt><dd>{order.tenant_name}</dd></div><div><dt>订单</dt><dd>{order.number}</dd></div><div><dt>冻结金额</dt><dd>{money(order.amount_cents)}</dd></div><div><dt>冻结积分</dt><dd>{number(order.credits)}</dd></div></dl>{order.customer_note && <Notice>用户转账说明：{order.customer_note}</Notice>}<label>实际到账金额（元）<input inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></label><label>真实收款凭证编号<input maxLength={150} value={reference} onChange={e => setReference(e.target.value)} placeholder="银行流水号或已核实的支付交易号" /></label><label className="checkbox-label"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />我已在实际收款渠道核对到账金额和付款记录。</label><p className="micro subtle">此操作只记录已发生的收款。相同订单和凭证重试不会重复发放积分。</p>{action.error && <Notice kind="error">{action.error}</Notice>}</div></Modal>;
}
function RefundDialog({ refund, cancel, onClose, onSaved }: { refund: RefundRow; cancel: boolean; onClose: () => void; onSaved: () => Promise<void> }) {
  const { notify } = useStudio(); const action = useAction();
  const [reference, setReference] = useState(''), [checked, setChecked] = useState(false);
  function submit() { void action.run(async () => {
    if (!checked || (!cancel && !reference.trim())) throw new Error(cancel ? '请确认尚未实际退款。' : '请先完成实际退款并填写真实凭证。');
    await api('/admin/refunds/' + refund.id + (cancel ? '/cancel' : '/confirm'), 'POST', cancel ? {} : { reference: reference.trim() });
    notify(cancel ? '退款申请已撤销，积分按原批次或会员排期恢复。' : '实际退款已核验，对应积分或未开始周期已撤销。');
    await onSaved(); onClose();
  }); }
  return <Modal title={cancel ? '撤销退款申请' : '核验实际退款'} onClose={() => !action.busy && onClose()} footer={<><Button variant="secondary" disabled={action.busy} onClick={onClose}>返回</Button><Button variant={cancel ? 'secondary' : 'danger'} busy={action.busy} disabled={!checked} onClick={submit}>{cancel ? '确认撤销申请' : '确认实际退款'}</Button></>}><div className="form-stack"><dl className="detail-list"><div><dt>影楼 / 订单</dt><dd>{refund.tenant_name}<br />{refund.order_number}</dd></div><div><dt>整单退款金额</dt><dd>{money(refund.amount_cents)}</dd></div><div><dt>对应积分</dt><dd>{number(refund.credits)}</dd></div><div><dt>申请原因</dt><dd>{refund.reason}</dd></div></dl><Notice>{cancel ? '只有尚未实际退款时才撤销申请。退款款项已发出或状态不明时，请先完成渠道核对。' : '先通过原收款渠道实际退还以上金额，再在此登记。当前网站不会自动执行银行、微信或支付宝退款。'}</Notice>{!cancel && <label>实际退款凭证<input maxLength={150} value={reference} onChange={e => setReference(e.target.value)} /></label>}<label className="checkbox-label"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />{cancel ? '已确认尚未实际退款，可以恢复原权益。' : '已确认实际退还 ' + money(refund.amount_cents) + '，凭证可核查。'}</label>{action.error && <Notice kind="error">{action.error}</Notice>}</div></Modal>;
}


function PlansPanel() {
  const { refresh, notify } = useStudio();
  const resource = useResource<{ plans: PlanRow[] }>('/admin/plans', { plans: [] });
  const [editing, setEditing] = useState<PlanRow | 'new' | null>(null);
  const [filter, setFilter] = useState('all');
  const visible = resource.data.plans.filter(p => filter === 'all' || p.is_active === (filter === 'active'));
  async function saved() { await resource.reload(); await refresh(); notify('会员产品已保存，客户价格页会使用最新上架配置。'); }
  return <>
    <SectionHeading title="会员产品" description="定价、积分和团队额度统一维护，每个会员周期固定为 30 天。" refresh={resource.reload}>
      <Button onClick={() => setEditing('new')}><Plus size={16} />创建会员产品</Button>
    </SectionHeading>
    <div className="admin-business-strip"><span>全部产品 <strong>{resource.data.plans.length}</strong></span><span>在售 <strong>{resource.data.plans.filter(p => p.is_active).length}</strong></span><span>周期 <strong>30 天</strong></span><span>订单创建时冻结价格与权益</span></div>
    <MotionTabs options={[{ value: 'all', label: '全部产品' }, { value: 'active', label: '在售' }, { value: 'inactive', label: '未上架' }]} value={filter} onChange={setFilter} label="会员产品状态" segmented />
    {resource.error ? <ResourceError error={resource.error} retry={resource.reload} /> : resource.loading ? <Loading rows={3} /> : !visible.length ? <Empty title="此状态下暂无会员产品" text="创建产品后核对价格与权益，再上架供影楼购买。" action={<Button onClick={() => setEditing('new')}>创建产品</Button>} /> :
      <div className="admin-product-grid">{visible.map(plan => <article className="panel admin-product-card hover-card" data-motion-source="081" key={plan.code}>
        <div className="row-actions">{labelStatus(plan.is_active ? 'active' : 'paused', { active: '在售', paused: '未上架' })}<span className="micro subtle">{plan.code}</span></div>
        <h3>{plan.name}</h3><p className="admin-product-price">{money(plan.price_cents)}<small> / 30 天</small></p>
        <p className="subtle">每周期 {number(plan.credits)} 积分</p>
        <dl className="admin-product-entitlements"><div><dt>团队席位</dt><dd>{plan.seats} 人</dd></div><div><dt>同时处理</dt><dd>{plan.concurrency} 张</dd></div><div><dt>存储空间</dt><dd>{number(plan.storage_mb)} MB</dd></div></dl>
        <ul className="admin-feature-list">{(Array.isArray(plan.features) ? plan.features : []).map((feature, index) => <li key={index}><BadgeCheck size={15} />{String(feature)}</li>)}</ul>
        <div className="admin-card-footer"><span className="micro subtle">约 ¥{(plan.price_cents / 100 / plan.credits).toFixed(4)} / 积分</span><Button variant="secondary" onClick={() => setEditing(plan)}><Settings2 size={15} />编辑产品</Button></div>
      </article>)}</div>}
    <Notice>变更售价、积分或上下架状态只影响新订单。已经创建的订单和续费周期继续兑现冻结的金额与权益；产品保留历史记录。</Notice>
    {editing && <PlanDialog plan={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={saved} />}
  </>;
}
function PlanDialog({ plan, onClose, onSaved }: { plan: PlanRow | null; onClose: () => void; onSaved: () => Promise<void> }) {
  const action = useAction();
  const [code, setCode] = useState(plan?.code || ''), [name, setName] = useState(plan?.name || '');
  const [price, setPrice] = useState(plan ? yuanValue(plan.price_cents) : ''), [credits, setCredits] = useState(plan ? String(plan.credits) : '');
  const [seats, setSeats] = useState(String(plan?.seats || 1)), [concurrency, setConcurrency] = useState(String(plan?.concurrency || 1));
  const [storage, setStorage] = useState(String(plan?.storage_mb || 20480));
  const [features, setFeatures] = useState(Array.isArray(plan?.features) ? plan.features.join('\n') : '');
  const [active, setActive] = useState(plan?.is_active || false);
  function submit() { void action.run(async () => {
    if (!name.trim()) throw new Error('请填写会员名称。');
    if (!plan && !/^[a-z][a-z0-9_-]{1,63}$/.test(code.trim())) throw new Error('会员标识须以小写字母开头，使用 2—64 位小写字母、数字、下划线或连字符。');
    const featureRows = features.split('\n').map(value => value.trim()).filter(Boolean);
    if (featureRows.length > 12 || featureRows.some(value => value.length > 120)) throw new Error('权益说明最多 12 条，每条不超过 120 字。');
    const payload = { name: name.trim(), price_cents: paymentCents(price, '会员售价'), credits: integerInput(credits, '周期积分', 1, 100000000),
      seats: integerInput(seats, '成员席位', 1, 100), concurrency: integerInput(concurrency, '同时处理数', 1, 16),
      storage_mb: integerInput(storage, '存储额度', 1, 10000000), features: featureRows, is_active: active };
    await api(plan ? '/admin/plans/' + encodeURIComponent(plan.code) : '/admin/plans', plan ? 'PATCH' : 'POST', plan ? payload : { ...payload, code: code.trim() });
    await onSaved(); onClose();
  }); }
  return <Modal title={plan ? '编辑会员产品 · ' + plan.name : '创建会员产品'} wide onClose={() => !action.busy && onClose()} footer={<><Button variant="secondary" disabled={action.busy} onClick={onClose}>返回</Button><Button busy={action.busy} onClick={submit}><Save size={16} />保存产品</Button></>}>
    <div className="form-stack"><div className="form-grid">
      <label>产品名称<input maxLength={120} value={name} onChange={e => setName(e.target.value)} placeholder="例如精品影楼会员" /></label>
      <label>产品标识<input maxLength={64} value={code} disabled={Boolean(plan)} onChange={e => setCode(e.target.value)} placeholder="例如 studio_plus" /><small>用于历史订单识别，创建后保持固定。</small></label>
      <label>30 天售价（人民币元）<input inputMode="decimal" value={price} onChange={e => setPrice(e.target.value)} /></label>
      <label>每周期积分<input inputMode="numeric" value={credits} onChange={e => setCredits(e.target.value)} /></label>
      <label>成员席位<input inputMode="numeric" value={seats} onChange={e => setSeats(e.target.value)} /></label>
      <label>同时处理任务数<input inputMode="numeric" value={concurrency} onChange={e => setConcurrency(e.target.value)} /></label>
      <label>存储额度（MB）<input inputMode="numeric" value={storage} onChange={e => setStorage(e.target.value)} /><small>1 GB = 1024 MB。</small></label>
    </div><label>客户可见的权益说明<textarea rows={5} maxLength={1500} value={features} onChange={e => setFeatures(e.target.value)} placeholder="每行一条，最多 12 条。写明本产品实际提供的权益。" /></label>
    <label className="checkbox-label"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} />上架并允许新客户购买</label>
    <Notice>{plan ? '已售订单与会员排期会保留购买时的价格、积分及额度。下架后既有会员权益仍按原订单执行。' : '新产品可先保存为未上架状态，核对售价、积分及团队额度后再开放购买。'}</Notice>
    {action.error && <Notice kind="error">{action.error}</Notice>}</div>
  </Modal>;
}

function CategoriesPanel() {
  const { refresh, notify } = useStudio();
  const resource = useResource<{ categories: CategoryRow[] }>('/admin/categories', { categories: [] });
  const [search, setSearch] = useState(''), [group, setGroup] = useState(''), [status, setStatus] = useState('');
  const [editing, setEditing] = useState<CategoryRow | 'new' | null>(null);
  const groups = [...new Map(resource.data.categories.map(c => [c.group, c.group_name] as const))];
  const visible = resource.data.categories.filter(c => (!group || c.group === group) && (!status || c.is_active === (status === 'active')) && (c.name + ' ' + c.key + ' ' + c.description).toLowerCase().includes(search.toLowerCase()));
  const pages = usePages(visible, 12);
  async function saved() { await resource.reload(); await refresh(); notify('照片品类已保存。已有任务继续使用提交时的配方快照。'); }
  return <>
    <SectionHeading title="照片品类" description="维护场景、风格分组和处理边界，为不同类型照片配置合适的修图规则。" refresh={resource.reload}><Button onClick={() => setEditing('new')}><Plus size={16} />新增品类</Button></SectionHeading>
    <div className="admin-business-strip"><span>照片品类 <strong>{resource.data.categories.length}</strong></span><span>场景分组 <strong>{groups.length}</strong></span><span>已发布配方 <strong>{number(resource.data.categories.filter(c => c.is_active).reduce((sum, c) => sum + c.published_template_count, 0))}</strong></span></div>
    <div className="list-toolbar"><label className="search-field"><Search size={16} /><input aria-label="搜索照片品类" placeholder="搜索品类名称、标识或描述" value={search} onChange={e => { setSearch(e.target.value); pages.setPage(1); }} /></label>
      <select aria-label="筛选品类分组" value={group} onChange={e => { setGroup(e.target.value); pages.setPage(1); }}><option value="">全部分组</option>{groups.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>
      <select aria-label="筛选品类状态" value={status} onChange={e => { setStatus(e.target.value); pages.setPage(1); }}><option value="">全部状态</option><option value="active">已启用</option><option value="inactive">已停用</option></select>
    </div>
    {resource.error ? <ResourceError error={resource.error} retry={resource.reload} /> : resource.loading ? <Loading rows={4} /> : !visible.length ? <Empty title="没有匹配的照片品类" /> :
      <><div className="admin-category-grid">{pages.rows.map(category => <article className="panel admin-category-card hover-card" data-motion-source="081" key={category.key}>
        <div className="admin-category-top"><span className="admin-category-icon"><Layers3 size={22} /></span><div>{labelStatus(category.is_active ? 'active' : 'paused', { active: '已启用', paused: '已停用' })}<small>{category.group_name}</small></div></div>
        <h3>{category.name}</h3><p className="subtle">{category.description}</p>
        <div className="row-actions"><span className="badge">{category.portrait_controls ? '人像修饰选项' : '场景与主体修复'}</span>{category.gentle_only && <span className="badge">轻度修饰</span>}</div>
        <div className="admin-card-footer"><span className="micro subtle">{category.published_template_count} / {category.template_count} 配方已发布</span><Button variant="secondary" onClick={() => setEditing(category)}>编辑品类</Button></div>
      </article>)}</div><Pagination page={pages.page} total={pages.total} onChange={pages.setPage} /></>}
    <Notice>启用的品类至少有一套已发布风格配方后，才会显示在客户样式库中。新增品类后，可前往“风格配方”创建普修与精修模板。</Notice>
    {editing && <CategoryDialog category={editing === 'new' ? null : editing} groups={groups} onClose={() => setEditing(null)} onSaved={saved} />}
  </>;
}
function CategoryDialog({ category, groups, onClose, onSaved }: { category: CategoryRow | null; groups: [string, string][]; onClose: () => void; onSaved: () => Promise<void> }) {
  const action = useAction();
  const [name, setName] = useState(category?.name || ''), [key, setKey] = useState(category?.key || '');
  const [group, setGroup] = useState(category?.group || groups[0]?.[0] || 'portrait'), [groupName, setGroupName] = useState(category?.group_name || groups[0]?.[1] || '人像摄影');
  const [description, setDescription] = useState(category?.description || ''), [rule, setRule] = useState(category?.rule || '');
  const [icon, setIcon] = useState(category?.icon || 'camera'), [order, setOrder] = useState(String(category?.sort_order || 0));
  const [portrait, setPortrait] = useState(category?.portrait_controls ?? true), [active, setActive] = useState(category?.is_active ?? true);
  function submit() { void action.run(async () => {
    if (!name.trim() || !group.trim() || !groupName.trim() || !description.trim() || !rule.trim()) throw new Error('请填写品类名称、分组、介绍和基础修图规则。');
    if (!category && !/^[a-z][a-z0-9_]{1,39}$/.test(key.trim())) throw new Error('品类标识须以小写字母开头，使用 2—40 位小写字母、数字或下划线。');
    const payload = { name: name.trim(), description: description.trim(), group: group.trim(), group_name: groupName.trim(), icon: icon.trim(),
      portrait_controls: portrait, rule: rule.trim(), sort_order: integerInput(order, '排序值', 0, 100000), is_active: active };
    await api(category ? '/admin/categories/' + category.key : '/admin/categories', category ? 'PATCH' : 'POST', category ? payload : { ...payload, key: key.trim() });
    await onSaved(); onClose();
  }); }
  return <Modal title={category ? '编辑品类 · ' + category.name : '新增照片品类'} wide onClose={() => !action.busy && onClose()} footer={<><Button variant="secondary" disabled={action.busy} onClick={onClose}>返回</Button><Button busy={action.busy} onClick={submit}><Save size={16} />保存品类</Button></>}>
    <div className="form-stack"><div className="form-grid">
      <label>品类名称<input maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>
      <label>品类标识<input maxLength={40} value={key} disabled={Boolean(category)} onChange={e => setKey(e.target.value)} placeholder="例如 jewelry" /></label>
      <label>分组标识<input maxLength={40} list="admin-category-groups" value={group} onChange={e => { setGroup(e.target.value); const found = groups.find(g => g[0] === e.target.value); if (found) setGroupName(found[1]); }} /><datalist id="admin-category-groups">{groups.map(([code, title]) => <option key={code} value={code}>{title}</option>)}</datalist></label>
      <label>分组显示名称<input maxLength={80} value={groupName} onChange={e => setGroupName(e.target.value)} /></label>
      <label>图标标识<input maxLength={40} value={icon} onChange={e => setIcon(e.target.value)} placeholder="camera" /></label>
      <label>排序值<input inputMode="numeric" value={order} onChange={e => setOrder(e.target.value)} /><small>数值越小越靠前。</small></label>
    </div><label>客户可见的品类介绍<textarea rows={2} maxLength={300} value={description} onChange={e => setDescription(e.target.value)} /></label>
    <label>基础修图规则<textarea rows={7} maxLength={6000} value={rule} onChange={e => setRule(e.target.value)} placeholder="写明主体特征、允许修饰的范围、必须保留的几何结构与真实信息。" /><small>提交新任务时与风格配方合并。对商品、建筑等照片写明材质、文字、比例和结构的保护规则。</small></label>
    <label className="checkbox-label"><input type="checkbox" checked={portrait} disabled={Boolean(category?.gentle_only)} onChange={e => setPortrait(e.target.checked)} />显示人像修饰选项（皮肤、痣、黑眼圈、碎发）</label>
    {category?.gentle_only && <p className="micro subtle">儿童与新生儿保留人像保护规则，仅允许轻度修饰。</p>}
    <label className="checkbox-label"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} />启用品类</label>
    {!active && <Notice>停用后关闭此品类的新生成入口，历史项目、任务和图片记录保留。</Notice>}
    {action.error && <Notice kind="error">{action.error}</Notice>}</div>
  </Modal>;
}

function FinanceExportPanel() {
  const { notify } = useStudio(); const action = useAction();
  const resource = useResource<Overview | null>('/admin/overview', null);
  const [kind, setKind] = useState('summary'), [tenant, setTenant] = useState(''), [status, setStatus] = useState('');
  const [start, setStart] = useState(''), [end, setEnd] = useState('');
  const reports: Record<string, { label: string; description: string; dateRule: string }> = {
    summary: { label: '影楼经营汇总', description: '逐家影楼汇总实收、实退、消费分摊收入、已核实与估算成本，以及模型毛利。', dateRule: '收款按实收时间、退款按实退时间、消费按结算时间、调用按发送时间计入。' },
    orders: { label: '收款订单明细', description: '导出订单冻结金额、积分、充值比例、状态和真实收款凭证。', dateRule: '筛选订单创建日期。待核验订单金额仅代表订单金额，未视为实际收款。' },
    refunds: { label: '退款申请明细', description: '导出退款金额、冻结积分、处理状态与实际退款凭证。', dateRule: '筛选退款申请日期。待核验退款金额未视为已退现金。' },
    calls: { label: '模型调用成本', description: '逐次导出已发送调用的估算金额、实际核实金额和费用依据。', dateRule: '筛选调用发送日期。包含失败及结果待核实的已发送调用，未发送记录不计模型费用。' },
  };
  const statuses = kind === 'orders' ? orderLabels : kind === 'refunds' ? refundLabels : kind === 'calls' ? { dispatched: '已发送', succeeded: '成功', failed: '失败', unknown: '结果待核实' } : {};
  function submit() { void action.run(async () => {
    if (start && end && start > end) throw new Error('开始日期不能晚于结束日期。');
    const query = new URLSearchParams({ kind }); if (tenant) query.set('tenant_id', tenant); if (start) query.set('start', start); if (end) query.set('end', end); if (status) query.set('status', status);
    const response = await fetch('/api/admin/finance/export?' + query, { credentials: 'same-origin', headers: { Accept: 'text/csv' } });
    if (!response.ok) { const detail = await response.json().catch(() => null); if (response.status === 401) window.dispatchEvent(new Event('studio:session-expired')); throw new Error(detail?.error?.message || '导出未完成，请稍后重试。'); }
    const blob = await response.blob(); const url = URL.createObjectURL(blob); const anchor = document.createElement('a');
    anchor.href = url; anchor.download = '星绘-image_' + reports[kind].label + '_' + new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) + '.csv'; document.body.appendChild(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify('账务 CSV 已导出，导出条件已写入操作记录。');
  }); }
  return <><SectionHeading title="账务导出" description="将真实经营记录交给财务复核，支持人民币金额与影楼维度筛选。" />
    <div className="admin-report-grid">{Object.entries(reports).map(([key, report]) => <button key={key} className={'panel admin-report-card hover-card ' + (kind === key ? 'is-selected' : '')} data-motion-source="081" onClick={() => { setKind(key); setStatus(''); }} aria-pressed={kind === key}><Download size={20} /><strong>{report.label}</strong><span>{report.description}</span></button>)}</div>
    <section className="panel admin-panel form-stack"><SectionHeading title={reports[kind].label} description={reports[kind].dateRule} />
      {resource.error && <ResourceError error={resource.error} retry={resource.reload} />}
      <div className="form-grid"><label>影楼范围<select value={tenant} onChange={e => setTenant(e.target.value)}><option value="">全部合作影楼</option>{resource.data?.tenants.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select><small>全部影楼导出使用完整记录；选择列表展示最近 200 家。</small></label>
        {kind !== 'summary' && <label>记录状态<select value={status} onChange={e => setStatus(e.target.value)}><option value="">全部状态</option>{Object.entries(statuses).map(([key, title]) => <option key={key} value={key}>{title}</option>)}</select></label>}
        <label>开始日期<input type="date" min="2000-01-01" max="2100-12-31" value={start} onChange={e => setStart(e.target.value)} /></label>
        <label>结束日期（包含当天）<input type="date" min="2000-01-01" max="2100-12-31" value={end} onChange={e => setEnd(e.target.value)} /></label>
      </div><p className="micro subtle">日期按北京时间计算。留空日期导出全部历史；单次明细最多 50000 条，超出时会提示缩小范围。</p>
      <Notice>模型毛利 = 消费分摊收入 − 模型费用；未消费的充值保留为现金记录。已核实与待核实成本分列，服务器、人工、手续费及税费需由财务另行计入。</Notice>
      {action.error && <Notice kind="error">{action.error}</Notice>}
      <div className="row-actions"><Button busy={action.busy} onClick={submit}><Download size={16} />导出 CSV</Button><span className="micro subtle">支持 Excel / WPS · 保留金额小数精度</span></div>
    </section>
  </>;
}

function TemplatesPanel() {
  const { data, refresh, notify } = useStudio();
  const [search, setSearch] = useState(''), [query, setQuery] = useState(''), [category, setCategory] = useState(''), [status, setStatus] = useState(''), [tier, setTier] = useState('');
  const [page, setPage] = useState(1);
  useEffect(() => { const timer = window.setTimeout(() => { setQuery(search); setPage(1); }, 250); return () => window.clearTimeout(timer); }, [search]);
  const params = new URLSearchParams({ page: String(page), page_size: '12', q: query, category, status, tier });
  const resource = useResource<{ templates: TemplateRow[]; total: number; page: number; pages: number }>('/admin/templates?' + params, { templates: [], total: 0, page: 1, pages: 1 });
  const categories = useResource<{ categories: CategoryRow[] }>('/admin/categories', { categories: [] });
  const options = categories.data.categories.length ? categories.data.categories : data.catalog.categories.map(c => ({ key: c.key, name: c.name, is_active: true }));
  const names = Object.fromEntries(options.map(c => [c.key, c.name]));
  const [editing, setEditing] = useState<TemplateRow | 'new' | null>(null), [rollback, setRollback] = useState<TemplateRow | null>(null);
  async function saved() { await resource.reload(); await refresh().catch(() => notify('配方已保存，请刷新工作台配方列表。', 'info')); }
  return <><SectionHeading title="风格配方与版本" description="管理每个品类、风格和修图档次的提示词。历史任务保留提交时的完整版本。" refresh={resource.reload}><Button onClick={() => setEditing('new')} disabled={!options.some(c => c.is_active)}><Plus size={16} />新增配方</Button></SectionHeading>
    <div className="list-toolbar"><label className="search-field"><Search size={16} /><input value={search} aria-label="搜索配方" placeholder="搜索配方、风格名称或标识" onChange={e => setSearch(e.target.value)} /></label>
      <select aria-label="配方分类" value={category} onChange={e => { setCategory(e.target.value); setPage(1); }}><option value="">全部品类</option>{options.map(c => <option key={c.key} value={c.key}>{c.name}{!c.is_active ? ' · 已停用' : ''}</option>)}</select>
      <select aria-label="配方修图档次" value={tier} onChange={e => { setTier(e.target.value); setPage(1); }}><option value="">全部档次</option><option value="standard">普修</option><option value="refined">精修</option></select>
      <select aria-label="配方发布状态" value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}><option value="">全部状态</option>{Object.entries(templateLabels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select>
      <span className="micro subtle">{resource.loading ? '正在读取…' : '共 ' + number(resource.data.total) + ' 套配方'}</span>
    </div>
    {resource.error ? <ResourceError error={resource.error} retry={resource.reload} /> : resource.loading ? <Loading rows={4} /> : !resource.data.templates.length ? <Empty title="没有匹配的配方" text="新增配方先保存为草稿，核对提示词和报价后再发布。" /> :
      <><div className="admin-template-grid">{resource.data.templates.map(t => <article className="panel admin-panel admin-template-card hover-card" key={t.id} data-motion-source="081">
        <div className="row-actions">{labelStatus(t.status, templateLabels)}<span className="micro subtle">v{t.version}</span><span className="badge">{t.tier === 'standard' ? '普修' : '精修'}</span></div>
        <h3>{t.name}</h3><p className="subtle">{names[t.category] || categoryNames[t.category] || t.category} · {t.style_name}</p>
        <p className="admin-prompt-excerpt">{t.prompt.slice(0, 150)}{t.prompt.length > 150 && '…'}</p>
        <div className="row-actions"><strong>{number(t.credits)} 积分 / 张</strong><span className="micro subtle">{t.credits_override == null ? '沿用档次默认' : '配方专属价格'}</span></div>
        <div className="admin-card-footer"><Button variant="secondary" onClick={() => setEditing(t)}>编辑与发布</Button><Button variant="ghost" disabled={!t.revisions?.some(r => r.version !== t.version)} onClick={() => setRollback(t)}><History size={15} />历史版本</Button></div>
      </article>)}</div><Pagination page={resource.data.page} total={resource.data.pages} onChange={setPage} /></>}
    {editing && <TemplateDialog template={editing === 'new' ? null : editing} categories={options} onClose={() => setEditing(null)} onSaved={saved} />}
    {rollback && <RollbackDialog template={rollback} onClose={() => setRollback(null)} onSaved={saved} />}
  </>;
}
function TemplateDialog({ template, categories, onClose, onSaved }: { template: TemplateRow | null; categories: { key: string; name: string; is_active: boolean }[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const { data, notify } = useStudio(); const action = useAction();
  const [name, setName] = useState(template?.name || ''), [category, setCategory] = useState<CategoryKey>(template?.category || categories.find(c => c.is_active)?.key || '');
  const [tier, setTier] = useState<'standard' | 'refined'>(template?.tier || 'standard');
  const [styleName, setStyleName] = useState(template?.style_name || ''), [styleKey, setStyleKey] = useState(template?.style_key || '');
  const [prompt, setPrompt] = useState(template?.prompt || ''), [status, setStatus] = useState<Template['status']>(template?.status || 'draft');
  const [credits, setCredits] = useState(template?.credits_override == null ? '' : String(template.credits_override));
  function submit() { void action.run(async () => {
    if (!name.trim() || !prompt.trim()) throw new Error('请填写配方名称和完整提示词。');
    if (template) {
      await api('/admin/templates/' + template.id, 'PATCH', { name: name.trim(), prompt: prompt.trim(), status, credits_override: credits.trim() ? integerInput(credits, '配方积分', 1, 100000) : null });
      notify('配方新版本已保存，状态为“' + templateLabels[status] + '”。');
    } else {
      if (!styleName.trim() || !/^[a-z0-9_]+$/.test(styleKey.trim())) throw new Error('请填写风格名称；风格标识使用小写英文、数字和下划线。');
      await api('/admin/templates', 'POST', { name: name.trim(), prompt: prompt.trim(), category, tier, style_name: styleName.trim(), style_key: styleKey.trim() });
      notify('新配方已保存为草稿，可以继续编辑报价并发布。');
    }
    await onSaved(); onClose();
  }); }
  return <Modal title={template ? '编辑配方 · v' + template.version : '新增配方草稿'} onClose={() => !action.busy && onClose()} wide footer={<><Button variant="secondary" disabled={action.busy} onClick={onClose}>返回</Button><Button busy={action.busy} onClick={submit}><Save size={16} />{template ? '保存新版本' : '保存为草稿'}</Button></>}><div className="form-stack"><div className="form-grid"><label>配方名称<input value={name} maxLength={120} onChange={e => setName(e.target.value)} /></label><label>分类<select value={category} disabled={Boolean(template)} onChange={e => setCategory(e.target.value as CategoryKey)}>{categories.filter(c => c.is_active || c.key === template?.category).map(c => <option key={c.key} value={c.key}>{c.name}{!c.is_active ? ' · 已停用' : ''}</option>)}</select></label><label>档次<select value={tier} disabled={Boolean(template)} onChange={e => setTier(e.target.value as 'standard' | 'refined')}><option value="standard">普修</option><option value="refined">精修</option></select></label><label>风格名称<input maxLength={80} value={styleName} disabled={Boolean(template)} onChange={e => setStyleName(e.target.value)} /></label><label>风格标识<input maxLength={50} value={styleKey} disabled={Boolean(template)} onChange={e => setStyleKey(e.target.value)} placeholder="例如 natural_soft" /><small>分类、档次和风格标识组成唯一配方。</small></label>{template && <><label>发布状态<select value={status} onChange={e => setStatus(e.target.value as Template['status'])}>{Object.entries(templateLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><label>配方积分覆盖<input inputMode="numeric" value={credits} onChange={e => setCredits(e.target.value)} placeholder="留空沿用档次默认" /><small>当前档次默认 {tier === 'standard' ? data.settings.standard_credits : data.settings.refined_credits} 积分。</small></label></>}</div><label>完整修图提示词<textarea rows={13} maxLength={12000} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="写清此品类的修饰目标、风格程度、必须保留的真实细节与背景边界。" /><small>{prompt.length} / 12000 字符</small></label><Notice>{template ? '发布后可用于新任务；暂停会停止新的选择。修改提示词或版本后，原样片可能需要重新确认。已有任务快照保持原内容。' : '新配方先以草稿保存。保存后可设置积分覆盖，核对并发布。'}</Notice>{action.error && <Notice kind="error">{action.error}</Notice>}</div></Modal>;
}
function RollbackDialog({ template, onClose, onSaved }: { template: TemplateRow; onClose: () => void; onSaved: () => Promise<void> }) {
  const { notify } = useStudio(); const action = useAction();
  const revisions = template.revisions.filter(r => r.version !== template.version);
  const [version, setVersion] = useState(String(revisions[0]?.version || ''));
  const selected = revisions.find(r => String(r.version) === version);
  function submit() { void action.run(async () => {
    if (!selected?.snapshot) throw new Error('请先取得此历史版本的完整快照，刷新列表后重试。');
    await api('/admin/templates/' + template.id + '/rollback', 'POST', { version: integerInput(version, '历史版本', 1, 1000000) });
    notify('历史配方已恢复为新的版本，旧任务快照未改变。'); await onSaved(); onClose();
  }); }
  return <Modal title={'历史版本 · ' + template.name} onClose={() => !action.busy && onClose()} wide footer={<><Button variant="secondary" disabled={action.busy} onClick={onClose}>返回</Button><Button busy={action.busy} disabled={!selected?.snapshot} onClick={submit}><History size={16} />恢复所选内容并生成新版本</Button></>}><div className="form-stack"><label>选择历史版本<select value={version} onChange={e => setVersion(e.target.value)}>{revisions.map(r => <option key={r.version} value={r.version}>v{r.version} · {date(r.created_at)}</option>)}</select></label><Notice>回滚会同时恢复该版本的名称、提示词、发布状态及积分覆盖；当前已提交的任务继续使用原快照。</Notice>{selected?.snapshot ? <><dl className="detail-list"><div><dt>配方名称</dt><dd>{selected.snapshot.name}</dd></div><div><dt>恢复后的状态</dt><dd>{templateLabels[selected.snapshot.status]}</dd></div><div><dt>积分覆盖</dt><dd>{selected.snapshot.credits_override == null ? '沿用平台档次默认' : selected.snapshot.credits_override + ' 积分'}</dd></div></dl><pre className="prompt-box" style={{ maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{selected.snapshot.prompt}</pre></> : <Notice kind="error">此版本完整快照尚未载入，请返回并刷新配方列表。</Notice>}{action.error && <Notice kind="error">{action.error}</Notice>}</div></Modal>;
}

function attemptSum(attempts: AttemptRow[]) {
  let units = 0n;
  for (const attempt of attempts) {
    if (!attempt.dispatched_at && attempt.actual_cost_cents == null) continue;
    const raw = String(attempt.actual_cost_cents ?? attempt.estimated_cost_cents ?? '0');
    if (!/^\d+(?:\.\d+)?$/.test(raw)) continue;
    const [whole, fraction = ''] = raw.split('.');
    units += BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, '0').slice(0, 4));
  }
  return String(units / 10000n) + '.' + String(units % 10000n).padStart(4, '0');
}
function JobsPanel() {
  const resource = useResource<{ jobs: JobRow[] }>('/admin/jobs', { jobs: [] });
  const filters = new URLSearchParams(window.location.hash.split('?')[1] || '');
  const [search, setSearch] = useState(''), [status, setStatus] = useState(filters.get('status') || '');
  const [costFilter, setCostFilter] = useState(filters.get('cost') || '');
  const [selectedId, setSelectedId] = useState<string | null>(null), [cost, setCost] = useState<AttemptRow | null>(null);
  const visible = resource.data.jobs.filter(j => (!status || j.status === status) && (!costFilter || (j.attempts || []).some(a => Boolean(a.dispatched_at) && (a.actual_cost_cents == null || ['estimated', 'unknown'].includes(a.cost_source)))) && (j.filename + ' ' + (j.tenant_name || '') + ' ' + j.id).toLowerCase().includes(search.toLowerCase()));
  const pages = usePages(visible);
  const selected = resource.data.jobs.find(j => j.id === selectedId);
  return <><SectionHeading title="调用与成本" description="查看最近 500 项任务及各次调用。已发送但失败或结果待核实的调用，也计入费用。" refresh={resource.reload} /><div className="list-toolbar"><label className="search-field"><Search size={16} /><input aria-label="搜索任务" placeholder="搜索影楼、照片或任务编号" value={search} onChange={e => { setSearch(e.target.value); pages.setPage(1); }} /></label><select aria-label="筛选任务状态" value={status} onChange={e => { setStatus(e.target.value); pages.setPage(1); }}><option value="">全部状态</option><option value="queued">排队中</option><option value="processing">处理中</option><option value="succeeded">生成完成</option><option value="failed">失败</option><option value="unknown">结果待核实</option><option value="cancelled">已取消</option></select><select aria-label="筛选成本核验状态" value={costFilter} onChange={e => { setCostFilter(e.target.value); pages.setPage(1); }}><option value="">全部费用状态</option><option value="unconfirmed">含待核实费用</option></select></div>
    {resource.error ? <ResourceError error={resource.error} retry={resource.reload} /> : resource.loading ? <Loading rows={5} /> : !visible.length ? <Empty title="没有匹配的模型任务" /> : <><div className="table-wrap panel"><table className="data-table"><thead><tr><th>照片 / 影楼</th><th>状态</th><th>服务积分 / 分摊收入</th><th>累计 API 成本</th><th>创建时间</th><th>操作</th></tr></thead><tbody>{pages.rows.map(job => {
      const attempts = job.attempts || [];
      const pending = attempts.some(a => Boolean(a.dispatched_at) && (a.actual_cost_cents == null || ['estimated', 'unknown'].includes(a.cost_source)));
      return <tr key={job.id}><td><strong>{job.filename}</strong><div className="micro subtle">{job.tenant_name} · {categoryNames[job.category]}</div></td><td><JobBadge status={job.status} fallback={job.cloud_quality?.fallback} /></td><td>{number(job.credits)} 积分<br /><small className="subtle">分摊收入 {money(job.recognized_revenue_cents)}</small></td><td>{preciseMoney(attemptSum(attempts))}<div className="micro subtle">{pending ? '含估算 / 待核实金额' : attempts.length ? '按已核实及未派发记录' : '尚无调用记录'}</div></td><td>{date(job.created_at)}</td><td><Button variant="secondary" onClick={() => setSelectedId(job.id)}>查看调用</Button></td></tr>;
    })}</tbody></table></div><Pagination page={pages.page} total={pages.total} onChange={pages.setPage} /></>}
    {selected && <Modal title={'任务调用 · ' + selected.filename} onClose={() => setSelectedId(null)} wide><div className="form-stack"><dl className="detail-list"><div><dt>影楼 / 任务编号</dt><dd>{selected.tenant_name}<br /><small>{selected.id}</small></dd></div><div><dt>任务状态</dt><dd><JobBadge status={selected.status} fallback={selected.cloud_quality?.fallback} /></dd></div><div><dt>服务积分 / 消费分摊收入</dt><dd>{number(selected.credits)} 积分 / {money(selected.recognized_revenue_cents)}</dd></div><div><dt>累计模型费用</dt><dd>{preciseMoney(attemptSum(selected.attempts || []))}</dd></div></dl>{selected.error_message && <Notice kind="error">{selected.error_message}</Notice>}<Notice>核验成本不会修改用户积分或订单金额。实际费用应来自服务商账单或已确认的记录；没有账单依据时保留估算标记。</Notice><div className="attempt-list">{selected.attempts?.length ? selected.attempts.map(attempt => <article className="attempt-card panel" key={attempt.id}><div className="row-actions"><strong>调用 #{attempt.sequence}</strong><span className="badge">{costLabels[attempt.cost_source] || attempt.cost_source}</span><span className="micro subtle">{attempt.status}</span></div><dl className="detail-list"><div><dt>冻结估算成本</dt><dd>{preciseMoney(attempt.estimated_cost_cents)}</dd></div><div><dt>已核实实际成本</dt><dd>{attempt.actual_cost_cents == null ? '尚未核实' : preciseMoney(attempt.actual_cost_cents)}</dd></div><div><dt>发送时间</dt><dd>{date(attempt.dispatched_at)}</dd></div><div><dt>服务商请求编号</dt><dd>{attempt.provider_request_id || '尚未取得'}</dd></div></dl>{attempt.error_code && <p className="micro subtle">错误标识：{attempt.error_code}</p>}<div className="row-actions"><Button variant="secondary" disabled={!attempt.dispatched_at} onClick={() => setCost(attempt)}><BadgeCheck size={15} />核验实际成本</Button>{!attempt.dispatched_at && <small className="subtle">未发送的调用不计供应商费用</small>}</div>{attempt.usage && Object.keys(attempt.usage).length > 0 && <details><summary className="text-link">用量记录</summary><pre className="prompt-box">{JSON.stringify(attempt.usage, null, 2)}</pre></details>}</article>) : <Empty title="任务尚未派发" text="派发后会保存独立调用记录和成本快照。" />}</div></div></Modal>}
    {cost && <CostDialog attempt={cost} onClose={() => setCost(null)} onSaved={resource.reload} />}
  </>;
}
function CostDialog({ attempt, onClose, onSaved }: { attempt: AttemptRow; onClose: () => void; onSaved: () => Promise<void> }) {
  const { notify } = useStudio(); const action = useAction();
  const [amount, setAmount] = useState(yuanValue(attempt.actual_cost_cents ?? attempt.estimated_cost_cents));
  const [note, setNote] = useState(''), [checked, setChecked] = useState(false);
  function submit() { void action.run(async () => {
    if (!checked || !note.trim()) throw new Error('请填写核验依据，并确认金额已由账单或服务商记录核实。');
    await api('/admin/attempts/' + attempt.id + '/cost', 'PATCH', { actual_cost_cents: costCents(amount), note: note.trim() });
    notify('实际成本已保存，经营毛利将按核实金额更新。'); await onSaved(); onClose();
  }); }
  return <Modal title="核验实际模型费用" onClose={() => !action.busy && onClose()} footer={<><Button variant="secondary" disabled={action.busy} onClick={onClose}>返回</Button><Button busy={action.busy} disabled={!checked} onClick={submit}>保存已核实成本</Button></>}><div className="form-stack"><Notice>当前预填 {attempt.actual_cost_cents == null ? '估算金额' : '已有实际金额'}。请按服务商实际收费记录核对后保存。</Notice><label>实际费用（人民币元）<input inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /><small>最多 6 位小数，保存到服务端时转换为精确的小数分。</small></label><label>核验依据<textarea rows={4} maxLength={500} value={note} onChange={e => setNote(e.target.value)} placeholder="账单日期、交易号、退款或减免依据等" /></label><label className="checkbox-label"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />已按账单或确认记录核实，当前金额可作为实际成本。</label>{action.error && <Notice kind="error">{action.error}</Notice>}</div></Modal>;
}

function SettingsPanel() {
  const { refresh, notify } = useStudio();
  const resource = useResource<{ settings: SettingRow } | null>('/admin/settings', null);
  async function saved() { await resource.reload(); await refresh().catch(() => notify('平台设置已保存，请刷新当前工作台。', 'info')); }
  return <><SectionHeading title="平台设置" description="新订单、新调用与新任务使用更新后的配置；历史快照保留。" refresh={resource.reload} />{resource.error ? <ResourceError error={resource.error} retry={resource.reload} /> : resource.loading ? <Loading rows={4} /> : resource.data ? <SettingsForm key={resource.data.settings.cost_version} setting={resource.data.settings} onSaved={saved} /> : <Empty title="平台设置尚未载入" />}</>;
}
function SettingsForm({ setting, onSaved }: { setting: SettingRow; onSaved: () => Promise<void> }) {
  const { notify } = useStudio(); const action = useAction();
  const [rate, setRate] = useState(String(setting.default_recharge_rate)), [cost, setCost] = useState(yuanValue(setting.default_api_cost_cents));
  const [standard, setStandard] = useState(String(setting.standard_credits)), [refined, setRefined] = useState(String(setting.refined_credits));
  const [retention, setRetention] = useState(String(setting.retention_days)), [payment, setPayment] = useState(setting.manual_payment_instructions || '');
  const [size, setSize] = useState(setting.image_size), [quality, setQuality] = useState(setting.image_quality);
  let providerHost = '已配置服务端地址';
  try { providerHost = new URL(setting.api_base_url).hostname; } catch { /* Do not expose an invalid URL containing credentials. */ }
  function submit() { void action.run(async () => {
    await api('/admin/settings', 'PATCH', {
      default_recharge_rate: decimalInput(rate, '默认充值比例', .0001),
      default_api_cost_cents: costCents(cost),
      standard_credits: integerInput(standard, '普修积分', 1, 100000),
      refined_credits: integerInput(refined, '精修积分', 1, 100000),
      retention_days: integerInput(retention, '照片保存期限', 1, 365),
      manual_payment_instructions: payment.trim(), image_size: size, image_quality: quality,
    });
    notify('平台设置已保存，历史订单和已发送调用保留原价格与成本。'); await onSaved();
  }); }
  return <div className="form-stack"><div className="panel admin-panel hover-card" data-motion-source="081"><div className="row-actions"><ShieldCheck size={21} /><h3>服务端模型连接</h3><span className={'badge badge-' + (setting.key_configured ? 'approved' : 'paused')}>{setting.key_configured ? '密钥已配置' : '密钥未配置'}</span></div><dl className="detail-list"><div><dt>客户显示模型</dt><dd>{setting.public_model || '星际思维-星绘-flash'}</dd></div><div><dt>内部服务路由</dt><dd>{setting.model}</dd></div><div><dt>服务商</dt><dd>{providerHost}</dd></div><div><dt>配置版本</dt><dd>v{setting.cost_version}</dd></div></dl><p className="micro subtle">客户统一显示“使用星际思维-星绘-flash模型生成”。内部服务路由用于技术运维与账单核对，由服务器配置控制；API 密钥仅保存在服务器。</p></div>
    <section className="panel admin-panel"><SectionHeading title="价格与成本" description="充值现金与消费分摊收入独立统计；改变默认成本不会重新计算旧调用。" /><div className="form-grid"><label>新影楼默认充值比例<input inputMode="decimal" value={rate} onChange={e => setRate(e.target.value)} /><small>每 1 元兑换多少积分；已存在影楼在“影楼管理”中单独设置。</small></label><label>默认单次 API 成本（元）<input inputMode="decimal" value={cost} onChange={e => setCost(e.target.value)} /><small>供新调用冻结估算使用，支持 6 位小数。影楼专属成本优先。</small></label><label>普修积分 / 张<input inputMode="numeric" value={standard} onChange={e => setStandard(e.target.value)} /></label><label>精修积分 / 张<input inputMode="numeric" value={refined} onChange={e => setRefined(e.target.value)} /></label></div></section>
    <section className="panel admin-panel"><SectionHeading title="图像与照片保留" /><div className="form-grid"><label>模型输出规格<select value={size} onChange={e => setSize(e.target.value)}><option value="1024x1024">1024 × 1024 · 方形</option><option value="1024x1536">1024 × 1536 · 竖幅</option><option value="1536x1024">1536 × 1024 · 横幅</option></select></label><label>模型质量档位<select value={quality} onChange={e => setQuality(e.target.value)}><option value="low">低</option><option value="medium">中</option><option value="high">高</option></select></label><label>照片默认保存天数<input inputMode="numeric" value={retention} onChange={e => setRetention(e.target.value)} /><small>按上传或最近一次提交修图计算，下载和审片不延长保留期。</small></label></div>{Number(retention) < setting.retention_days && <Notice>保存期限缩短后，后续自动清理可能删除较早的照片。保存前请完成必要交付与备份。</Notice>}</section>
    <section className="panel admin-panel"><SectionHeading title="线下收款说明" description="这段说明会显示给影楼客户。创建订单和提交说明不会自动入账。" /><label>收款主体、渠道与核验说明<textarea rows={7} maxLength={2000} value={payment} onChange={e => setPayment(e.target.value)} placeholder="填写真实收款主体、付款渠道、备注要求及核验时间；留空时用户仅能创建待核验订单。" /></label><Notice>微信、支付宝商户自动支付尚未接入。平台管理员需核对真实收款金额及凭证后，才能确认入账或实际退款。</Notice></section>
    {action.error && <Notice kind="error">{action.error}</Notice>}<div className="row-actions"><Button busy={action.busy} onClick={submit}><Save size={16} />保存平台设置</Button></div>
  </div>;
}


