import { useState } from 'react';
import { CalendarClock, CheckCheck, FolderOpen, Images, Plus, RefreshCw, RotateCcw } from 'lucide-react';
import { go } from '../api';
import { usePolling, useResource, useStudio } from '../store';
import { Button, Empty, Loading, Notice, PageHeading, Stat } from '../ui';
import { ProjectEditor, ProjectStatus } from './Projects';
import { CategoryCover } from '../CategoryCover';
import type { DashboardData, Project } from '../types';
import './operations.css';

const empty: DashboardData = {summary:{projects:0,active_projects:0,ready_projects:0,delivered_projects:0,assets:0,queued:0,processing:0,pending_review:0,approved:0,failed:0,storage_used_bytes:0,storage_limit_bytes:0},recent_projects:[],recent_jobs:[]};

export function Dashboard() {
  const { data, canEdit, canFinance, refresh } = useStudio();
  const resource = useResource<DashboardData>('/dashboard', empty);
  usePolling(resource.reload, true, 15000);
  const [create, setCreate] = useState(false);
  const [editing,setEditing]=useState<Project|null>(null);
  const canPhotos = data.active_tenant?.role !== 'billing';
  const { summary, daily = [], schedule = [], uploads = [] } = resource.data;
  const peak = Math.max(1, ...daily.map(d => d.count));
  const tasks = [
    { label:'待审片', count:summary.pending_review, route:'/app/jobs?review=pending' },
    { label:'待返工', count:summary.rework || 0, route:'/app/jobs?review=rework' },
    { label:'制作异常', count:summary.failed + (summary.unknown || 0), route:'/app/jobs?filter=attention' },
    { label:'逾期项目', count:summary.overdue_projects || 0, route:'/app/projects?filter=overdue' },
  ].filter(t => t.count > 0);
  return <main className="operations page-enter">
    <PageHeading eyebrow={data.active_tenant?.name || '星绘-image'} title="门店运营" actions={<>
      <Button variant="secondary" onClick={resource.reload}><RefreshCw size={16}/>刷新</Button>
      {canEdit && <Button onClick={() => setCreate(true)}><Plus size={16}/>新建项目</Button>}
    </>}/>
    {resource.error && <Notice kind="error">{resource.error}</Notice>}
    {resource.loading ? <Loading/> : <>
      <div className="stats-grid ops-stats">
        <Stat title="待审片" value={summary.pending_review} icon={<Images/>} note="张候选照片"/>
        <Stat title="待返工" value={summary.rework || 0} icon={<RotateCcw/>} note="张照片需要调整"/>
        <Stat title="今日已导出" value={summary.exported_today || 0} icon={<CheckCheck/>} note="按原片去重，同图多次导出计 1 件"/>
      </div>
      {canPhotos && <div className="ops-columns">
        <section className="surface-panel"><div className="panel-heading"><h2>交付排期</h2><button className="text-link" onClick={() => go('/app/projects')}>全部项目</button></div>
        {schedule.length ? <div className="ops-scroll"><table><thead><tr><th>项目</th><th>交付日期</th><th>负责人</th><th>进度</th></tr></thead>
          <tbody>{schedule.map(p => <tr key={p.id}><td><button className="ops-project" onClick={() => go('/app/workspace?project='+p.id)}>
            <span className="ops-thumb">{p.cover_url ? <img alt="" src={p.cover_url}/> : <CategoryCover category={p.category} compact/>}</span>
            <strong>{p.name}</strong></button></td><td>{p.delivery_date || '待安排'}</td><td>{canEdit ? <button className="text-link" onClick={()=>setEditing(p)} aria-label={'分派 '+p.name+' 的负责人'}>{p.assignee_name||'分派负责人'}</button> : p.assignee_name||'未分派'}</td><td><ProjectStatus status={p.status}/></td></tr>)}</tbody></table></div>
          : <Empty title="暂无待交付项目" text="创建客片项目并填写交付日期后，会出现在这里。" icon={<CalendarClock/>}/>}</section>
        <section className="surface-panel"><div className="panel-heading"><h2>需要处理</h2></div>
          {uploads.map((u,i) => <button key={i} className="ops-task" onClick={() => go('/app/workspace?project='+u.project_id)}><span>上传未完成 · {u.filename}</span><b>查看队列 ›</b></button>)}
          {tasks.length ? tasks.map(t => <button className="ops-task" key={t.label} onClick={() => go(t.route)}><span>{t.label}</span><b>{t.count} ›</b></button>)
          : !uploads.length && <p className="subtle">当前没有待办。</p>}
          <button className="text-link" onClick={() => go('/app/workspace')}><FolderOpen size={16}/>打开客片工作台</button>
        </section>
      </div>}
      {canFinance && !canPhotos && <section className="surface-panel"><div className="panel-heading"><h2>订单待办</h2></div><button className="ops-task" onClick={()=>go('/app/wallet?tab=pending-orders')}><span>待核验付款</span><b>{summary.pending_orders||0} ›</b></button></section>}
      <section className="surface-panel"><div className="panel-heading"><h2>近七日出片量</h2><span>生成成功的候选张数</span></div>
        <div className="ops-chart">{daily.map(d => <div key={d.date}><b>{d.count}</b><i style={{ height: (d.count / peak * 100)+'px' }}/><small>{d.date.slice(5)}</small></div>)}</div></section>
    </>}
    {editing && <ProjectEditor project={editing} onClose={()=>setEditing(null)} onSaved={async()=>{setEditing(null);await resource.reload();}}/>}
    {create && <ProjectEditor onClose={() => setCreate(false)} onSaved={async p => {setCreate(false);await refresh();go('/app/workspace?project='+p.id);}}/>}
  </main>;
}
