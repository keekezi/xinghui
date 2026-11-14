import { useEffect, useRef, useState } from 'react';
import { Check, CheckCheck, Clock3, Download, Images, RefreshCw, RotateCcw, Search, X } from 'lucide-react';
import { api, date, errorText, go, number, uid } from '../api';
import { usePolling, useResource, useStudio } from '../store';
import { Button, Empty, JobBadge, Loading, Modal, Notice, PageHeading, ReviewBadge, Stat, categoryNames } from '../ui';
import { JobLoading } from '../JobLoading';
import { ReviewPhotoTransition } from '../ReviewPhotoTransition';
import { Pagination } from '../motion';
import { DeliveryExport } from '../DeliveryExport';
import { LocalRetouch } from '../LocalRetouch';
import { MODEL_STATEMENT } from '../brand';
import { RegionSelector, type Region } from '../RegionSelector';
import type { Asset, Job, JobStatus, Project, Quote, ReviewStatus } from '../types';

export function JobsPage({ initialProject = '', initialReview = '', initialFilter = '' }: { initialProject?: string; initialReview?: string; initialFilter?: string }) {
  const { notify, refresh, canEdit, canReview } = useStudio();
  const [project, setProject] = useState(initialProject);
  const [reviewFilter, setReviewFilter] = useState(initialReview);
  const [attention, setAttention] = useState(initialFilter === 'attention');
  useEffect(() => { setProject(initialProject); setReviewFilter(initialReview); setAttention(initialFilter === 'attention'); }, [initialProject, initialReview, initialFilter]);
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [project, status, reviewFilter, attention]);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [active, setActive] = useState<Job | null>(null);
  const [cancel, setCancel] = useState<Job | null>(null);
  const [busy, setBusy] = useState(false);
  const projects = useResource<{ projects: Project[] }>('/projects?archived=all', { projects: [] });
  const jobs = useResource<{ jobs: Job[] }>(`/jobs?project_id=${project}&status=${status}&review=${reviewFilter}&attention=${attention?1:0}&operational=${!project && (initialFilter || initialReview)?1:0}`, { jobs: [] });
  usePolling(jobs.reload, true, 4500);
  const visible = jobs.data.jobs.filter(job => job.filename.toLowerCase().includes(search.toLowerCase()) && (!reviewFilter || job.status === 'succeeded' && job.review_status === reviewFilter) && (!attention || ['failed','unknown'].includes(job.status)));
  const approved = visible.filter(job => job.status === 'succeeded' && job.review_status === 'approved');
  const selectedApproved = approved.filter(job => selected.includes(job.id)).slice(0, 100);
  const [exportIds, setExportIds] = useState<string[] | null>(null);
  async function cancelJob() { if (!cancel) return; setBusy(true); try { await api(`/jobs/${cancel.id}/cancel`, 'POST', {}); setCancel(null); await jobs.reload(); await refresh(); notify('取消请求已记录，请查看任务最终状态。'); } catch (e) { notify(errorText(e), 'error'); } finally { setBusy(false); } }
  return <main className="page page-enter"><PageHeading eyebrow="星绘-image · 审片中心" title="审片与交付" description="查看制作进度，逐张对照确认，已通过的结果集中交付。" actions={<><Button variant="secondary" onClick={jobs.reload}><RefreshCw size={16} />刷新</Button><Button disabled={!selectedApproved.length} busy={busy} onClick={() => setExportIds(selectedApproved.map(job => job.id))}><Download size={16} />下载已选 {selectedApproved.length || ''}</Button></>} /><div className="stats-grid four"><Stat title="当前列表任务" value={number(jobs.data.jobs.length)} icon={<Images size={18} />} /><Stat title="排队 / 处理中" value={number(jobs.data.jobs.filter(j => ['queued', 'processing'].includes(j.status)).length)} icon={<Clock3 size={18} />} /><Stat title="等待审片" value={number(jobs.data.jobs.filter(j => j.status === 'succeeded' && j.review_status === 'pending').length)} /><Stat title="已审片通过" value={number(jobs.data.jobs.filter(j => j.review_status === 'approved').length)} icon={<CheckCheck size={18} />} /></div><div className="list-toolbar"><label className="search-field"><Search size={16} /><input aria-label="搜索任务照片" placeholder="搜索照片文件名" value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} /></label><select aria-label="筛选项目" value={project} onChange={e => { setProject(e.target.value); setSelected([]); }}><option value="">所有项目</option>{projects.data.projects.map(project => <option key={project.id} value={project.id}>{project.name}{project.archived ? ' · 已归档' : ''}</option>)}</select><select aria-label="筛选任务状态" value={status} onChange={e => { setStatus(e.target.value); setSelected([]); }}><option value="">全部任务状态</option>{[['queued', '排队中'], ['processing', '处理中'], ['succeeded', '生成完成'], ['unknown', '结果待核实'], ['failed', '生成失败'], ['cancelled', '已取消']].map(([v, label]) => <option value={v} key={v}>{label}</option>)}</select><select aria-label="筛选审片状态" value={reviewFilter} onChange={e => { setReviewFilter(e.target.value); setSelected([]); }}><option value="">全部审片状态</option><option value="pending">等待审片</option><option value="approved">审片通过</option><option value="rework">需要返工</option><option value="rejected">不采用</option></select>{attention && <button className="text-link" onClick={() => setAttention(false)}>清除异常任务筛选</button>}<button className="text-link" disabled={!approved.length} onClick={() => setSelected(selectedApproved.length === Math.min(100, approved.length) ? [] : approved.slice(0, 100).map(j => j.id))}>选择已通过（最多 100 张）</button><span className="micro subtle">单次交付最多 100 张，可分批下载</span></div>{jobs.error && <Notice kind="error">{jobs.error}</Notice>}{jobs.loading ? <Loading rows={5} /> : !visible.length ? <Empty title="这里会记录每一次修图" text={search || status ? '当前筛选没有匹配的任务。' : '在工作台上传照片并确认报价，任务会在这里持续更新。'} /> : <div className="job-list">{visible.slice((page - 1) * 12, page * 12).map(job => <article className="job-row" key={job.id}><input type="checkbox" aria-label={`选择交付 ${job.filename}`} disabled={job.status !== 'succeeded' || job.review_status !== 'approved' || (!selected.includes(job.id) && selected.length >= 100)} checked={selected.includes(job.id)} onChange={() => setSelected(value => value.includes(job.id) ? value.filter(id => id !== job.id) : [...value, job.id].slice(0, 100))} /><button className="job-thumb" aria-label={`查看 ${job.filename}`} onClick={() => setActive(job)}>{job.thumbnail_url ? <img src={job.thumbnail_url} alt={job.filename} loading="lazy" /> : <Images size={25} />}</button><button className="job-main" onClick={() => setActive(job)}><h3>{job.filename}</h3><p>{categoryNames[job.category]} · {job.tier === 'standard' ? '普修' : '精修'} · {job.style_name}</p><small>{date(job.created_at)}{job.error_message && <span className="error-inline"> · {job.error_message}</span>}</small></button><div className="job-state"><JobBadge status={job.status} fallback={job.cloud_quality?.fallback} />{job.status === 'succeeded' && <ReviewBadge status={job.review_status} />}{['queued','processing'].includes(job.status) && <JobLoading jobId={job.id} status={job.status} progress={job.progress} createdAt={job.created_at} compact />}</div><div className="job-price"><strong>{job.credits}</strong><span>积分</span></div><div className="row-actions"><Button variant="secondary" onClick={() => setActive(job)}>{job.status === 'succeeded' && canReview ? '查看并审片' : '查看详情'}</Button>{canEdit && ['queued', 'processing'].includes(job.status) && <button className="icon-btn" aria-label={`取消 ${job.filename}`} onClick={() => setCancel(job)}><X size={17} /></button>}</div></article>)}</div>}<Pagination page={page} total={Math.ceil(visible.length / 12)} onChange={setPage} />{active && <JobReviewDialog job={active} onClose={() => setActive(null)} onSaved={async () => { await jobs.reload(); await refresh(); }} />}{cancel && <Modal title="取消这项修图任务？" onClose={() => !busy && setCancel(null)} footer={<><Button variant="secondary" onClick={() => setCancel(null)}>继续等待</Button><Button variant="danger" busy={busy} onClick={cancelJob}>确认请求取消</Button></>}><p>{cancel.status === 'queued' ? '尚未派发的任务取消后会释放预占积分。' : '模型已经开始处理时，可能无法撤回。若仍生成有效候选，将按已确认报价结算；系统会停止后续可取消操作。'}</p></Modal>}{exportIds && <DeliveryExport ids={exportIds} onClose={() => setExportIds(null)} />}</main>;
}

type Version = { id: string; parent_job_id: string | null; created_at: string; status: JobStatus; review_status: ReviewStatus; name: string };
type Detail = { job: Job; asset?: Asset; versions?: Version[]; reviews?: {created_at: string; status: ReviewStatus; note: string}[] };
const reviewNames: Record<ReviewStatus, string> = { pending: '待审片', approved: '已通过', rework: '需返工', rejected: '不采用' };

export function JobReviewDialog({ job: initialJob, onClose, onSaved }: { job: Job; onClose: () => void; onSaved: () => Promise<void> }) {
  const { data, notify, canReview, canEdit } = useStudio();
  const [viewId, setViewId] = useState(initialJob.id);
  const resource = useResource<Detail>(`/jobs/${viewId}?history=1`, { job: initialJob });
  const job = resource.data.job;
  const portraitControls = data.catalog.categories.find(c => c.key === job.category)?.portrait_controls !== false;
  const handledAssets = useRef(new Set<string>());
  const [transitionTo, setTransitionTo] = useState<string | null>(null);
  usePolling(resource.reload, ['queued', 'processing', 'unknown'].includes(job.status), 3500);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(initialJob.review_note || '');
  const [local, setLocal] = useState(false);
  const [retry, setRetry] = useState(false);
  useEffect(() => { setNote(job.review_note || ''); setShowPrompt(false); }, [job.id]);
  const [rework, setRework] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const [reviewError, setReviewError] = useState('');
  async function review(status: ReviewStatus) {
    if (busy || transitionTo) return;
    setBusy(true);
    setReviewError('');
    const advance = status === 'approved' || status === 'rework';
    try {
      const result = await api<{ next_review_id?: string | null }>(`/jobs/${job.id}/review`, 'POST', {
        status, note, continue_review: advance, reviewed_asset_ids: [...handledAssets.current],
      });
      if (advance) {
        handledAssets.current.add(job.asset_id);
        if (result.next_review_id) {
          notify(status === 'approved' ? '已通过，正在打开下一张照片。' : '已标记需返工，正在打开下一张照片。');
          try {
            const next = await api<Detail>(`/jobs/${result.next_review_id}?history=1`, 'GET', undefined, AbortSignal.timeout(12000));
            if (next.job.asset_id === job.asset_id) throw new Error('duplicate');
            setTransitionTo(next.job.status === 'succeeded' && next.job.output_url ? next.job.id : null);
            resource.setData(next);
            setViewId(next.job.id);
          } catch {
            notify('审片意见已保存，下一张未能载入，已返回项目工作台。', 'error');
            onClose();
            go('/app/workspace?project=' + encodeURIComponent(job.project_id));
          }
        } else {
          notify(status === 'approved' ? '已通过，已返回项目工作台。' : '已标记需返工，已返回项目工作台。');
          onClose();
          go('/app/workspace?project=' + encodeURIComponent(job.project_id));
        }
      } else {
        await resource.reload();
        notify('审片意见已保存。');
      }
      void onSaved().catch(e => notify(errorText(e), 'error'));
    } catch (e) {
      setReviewError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  if (job.id !== viewId) return <Modal title="载入所选版本" onClose={onClose}>{resource.error ? <Notice kind="error">{resource.error}</Notice> : <Loading />}</Modal>;
  return <><Modal title={job.filename} onClose={() => !busy && onClose()} wide footer={<><div className="review-footer-meta"><JobBadge status={job.status} fallback={job.cloud_quality?.fallback} />{job.status === 'succeeded' && <ReviewBadge status={job.review_status} />}</div><div className="row-actions">{canEdit && ['failed', 'cancelled'].includes(job.status) && <><Button variant="secondary" onClick={() => { onClose(); go('/app/workspace?project=' + encodeURIComponent(job.project_id)); }}>返回项目工作台</Button>{job.recipe_snapshot.engine !== 'local_skin_v1' && <Button onClick={() => setRetry(true)}><RotateCcw size={15} />重新修图</Button>}</>}{canEdit && job.status === 'succeeded' && resource.data.asset && <Button variant="secondary" disabled={busy || !!transitionTo} onClick={() => setLocal(true)}>{job.review_status === 'approved' ? '基于此版本局部精修' : '从原片局部精修'}</Button>}{canEdit && job.status === 'succeeded' && <Button variant="secondary" disabled={busy || !!transitionTo} onClick={() => setRework(true)}><RotateCcw size={15} />生成返工版本</Button>}{job.status === 'succeeded' && job.output_url && <a className="btn btn-secondary" href={`/api/jobs/${job.id}/download`} download><Download size={15} />{job.cloud_quality?.fallback ? '下载回退底图' : '下载候选'}</a>}</div></>}><div className="review-layout"><section>{job.status === 'succeeded' && job.output_url ? <ReviewPhotoTransition photoId={job.id} transitionTo={transitionTo} onSettled={(id, ready) => { if (ready) setTransitionTo(current => current === id ? null : current); }} original={job.original_url} output={job.output_url} name={job.filename} originalLabel={job.asset_original_url && job.original_url !== job.asset_original_url ? '处理基底' : '原片'} /> : <div className="pending-preview">{job.original_url && <img src={job.original_url} alt={`${job.filename} 处理基底`} />}{['queued','processing'].includes(job.status) ? <JobLoading jobId={job.id} status={job.status} progress={job.progress} createdAt={job.created_at} /> : <div><JobBadge status={job.status} /><p>{job.status === 'unknown' ? '请求结果正在核实，请勿重复生成同一任务。' : job.status === 'failed' ? job.failure_reason || job.error_message || '本次未生成可用结果，请查看失败原因。' : '任务已取消。'}</p></div>}</div>}</section><aside className="review-sidebar"><p className="eyebrow">修图记录</p><p className="model-record">{job.model_statement || MODEL_STATEMENT}</p>{job.face_check?.reason && <Notice>{job.face_check.reason} {job.face_check.original_faces} → {job.face_check.result_faces}</Notice>}{job.cloud_quality?.fallback && <Notice kind="error">{job.error_message}</Notice>}<h3>{job.style_name}</h3>{job.status === 'failed' && <Notice kind="error">{job.failure_reason || job.error_message || '本次未生成可用结果。'}</Notice>}{!!resource.data.versions?.length && <label className="compact-label">同一原片的版本（最近 100 个）<select value={viewId} disabled={busy || !!transitionTo} onChange={e => setViewId(e.target.value)}>{resource.data.versions.map(v => <option key={v.id} value={v.id}>{date(v.created_at)} · {v.name} · {v.id.slice(0, 8)}（{v.parent_job_id ? '基于 ' + v.parent_job_id.slice(0, 8) : '源自原片'}） · {v.status === 'succeeded' ? reviewNames[v.review_status] : '未出片'}</option>)}{!resource.data.versions.some(v => v.id === viewId) && <option value={viewId}>当前版本</option>}</select></label>}{!!resource.data.reviews?.length && <details><summary>此版本审片记录（最近 30 条）</summary><ul>{resource.data.reviews.map((r,i) => <li key={i}>{date(r.created_at)} · {reviewNames[r.status]}{r.note && ' · ' + r.note}</li>)}</ul></details>}<dl className="detail-list"><div><dt>分类 / 档次</dt><dd>{categoryNames[job.category]} / {job.tier === 'standard' ? '普修' : '精修'}</dd></div><div><dt>确认积分</dt><dd>{job.credits} 积分</dd></div><div><dt>创建时间</dt><dd>{date(job.created_at)}</dd></div><div><dt>完成时间</dt><dd>{date(job.finished_at)}</dd></div>{Boolean(job.output_width) && <div><dt>结果尺寸</dt><dd>{job.output_width} × {job.output_height}</dd></div>}</dl>{resource.error && <Notice kind="error">{resource.error}</Notice>}<button className="text-link" onClick={() => setShowPrompt(v => !v)}>{showPrompt ? '收起本次修图要求' : '查看本次修图要求'}</button>{showPrompt && <p className="prompt-box">{job.prompt}</p>}{job.status === 'succeeded' && <><div className="review-checklist"><strong>交付前请逐项查看</strong><span>{portraitControls ? '人物身份与数量、五官和手部' : '主体形状、数量、结构与比例'}</span><span>{portraitControls ? '皮肤纹理、衣物细节与背景' : '真实文字、材质、纹理与场景内容'}</span><span>局部接缝、清晰度与整组色调</span></div><label className="compact-label">审片备注<textarea rows={3} value={note} onChange={e => setNote(e.target.value)} maxLength={1000} placeholder="记录需要调整的细节" disabled={!canReview || busy || !!transitionTo} /></label>{reviewError && <Notice kind="error">{reviewError}</Notice>}{canReview && <p className="micro subtle">修图师可直接确认。通过或标记返工后自动打开下一张照片，最后一张返回项目工作台。</p>}{canReview ? <div className="review-buttons"><Button className="full" busy={busy} disabled={!!transitionTo || !!job.cloud_quality?.fallback} onClick={() => review('approved')}><Check size={16} />审片通过</Button><div><Button variant="secondary" disabled={busy || !!transitionTo} onClick={() => review('rework')}>标记需返工</Button><Button variant="ghost" disabled={busy || !!transitionTo} onClick={() => review('rejected')}>不采用</Button></div></div> : <Notice>当前角色没有审片权限，可请负责人或审片员确认。</Notice>}</>}</aside></div></Modal>{retry && <RetryJobDialog job={job} onClose={() => setRetry(false)} onCreated={next => { setRetry(false); resource.setData({ job: next }); setViewId(next.id); void onSaved().catch(e => notify(errorText(e), 'error')); }} />}{local && resource.data.asset && <LocalRetouch asset={resource.data.asset} parentJobId={job.review_status === 'approved' ? job.id : undefined} onClose={() => setLocal(false)} onSaved={id => { setLocal(false); setViewId(id); void onSaved(); }} />}{rework && <ReworkDialog job={job} onClose={() => setRework(false)} onCreated={async newJob => { resource.setData({ job: newJob }); setViewId(newJob.id); setNote(newJob.review_note || ''); setShowPrompt(false); setRework(false); await onSaved(); }} />}</>;
}

function RetryJobDialog({ job, onClose, onCreated }: { job: Job; onClose: () => void; onCreated: (job: Job) => void }) {
  const { data, notify } = useStudio();
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const templateId = job.template_id || String(job.recipe_snapshot.template_id || '') || data.templates.find(t => t.category === job.category && t.tier === job.tier && t.style_name === job.style_name && t.status === 'published')?.id;
  const payload = {
    asset_ids: [job.asset_id], project_id: job.project_id, template_id: templateId,
    custom_prompt: String(job.recipe_snapshot.custom_prompt || ''),
    options: job.recipe_snapshot.options || {},
    ...(job.parent_job_id ? { parent_job_id: job.parent_job_id } : {}),
  };
  async function confirm() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      if (!quote) { setQuote(await api<Quote>('/jobs/quote', 'POST', payload)); return; }
      const result = await api<{ jobs: Job[] }>('/jobs', 'POST', {
        ...payload, max_credits: quote.total_credits, idempotency_key: 'retry-' + job.id,
      });
      const next = result.jobs[0];
      if (!next) throw new Error('未取得任务记录，请先回项目核对。');
      notify('已打开重新处理任务，可在这里查看真实进度。');
      onCreated(next);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <Modal title="重新修图" onClose={() => !busy && onClose()} footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>返回</Button><Button busy={busy} disabled={!templateId || !!quote && quote.total_credits > quote.available} onClick={confirm}>{quote ? `确认使用 ${quote.total_credits} 积分` : '获取重新处理报价'}</Button></>}>
    <p>沿用这张照片的原片、风格和处理要求，先核对当前报价。确认后创建一项新任务。</p>
    <Notice>{job.failure_reason || job.error_message || '原任务已结束，可以重新确认报价。'}</Notice>
    <dl className="detail-list"><div><dt>照片</dt><dd>{job.filename}</dd></div><div><dt>风格</dt><dd>{job.style_name}</dd></div></dl>
    {quote && <div className="quote-mini"><span>本次 {quote.total_credits} 积分</span><span>可用 {quote.available} 积分</span></div>}
    {quote && quote.total_credits > quote.available && <Notice kind="error">可用积分不足。</Notice>}
    {!templateId && <Notice>原配方不可用，请返回项目选择其他配方。</Notice>}
    {error && <Notice kind="error">{error}</Notice>}
  </Modal>;
}

const regionalEdits = [
  {label:'背景去杂物',prompt:'仅移除选区内的路人或杂物，根据周围背景自然补全，保留前景人物、发丝与投影。'},
  {label:'老照片修复',prompt:'修复选区内的划痕、裂纹和退色，保留原有五官与年代质感，避免补造无法辨认的身份特征。'},
  {label:'服装修整',prompt:'只减轻选区衣料上的细小褶皱，保护印花文字、面料织纹与衣服轮廓。'},
  {label:'局部创意布光',prompt:'仅在框选区域轻微调整光影方向，保持肤色和轮廓，与外围现有光线平滑衔接。'}
];

function ReworkDialog({ job, onClose, onCreated }: { job: Job; onClose: () => void; onCreated: (newJob: Job) => Promise<void> }) {
  const { data, notify } = useStudio();
  const [templateId, setTemplateId] = useState(data.templates.find(t => t.category === job.category && t.tier === job.tier && t.style_name === job.style_name && t.status === 'published')?.id || '');
  const [custom, setCustom] = useState(String(job.recipe_snapshot.custom_prompt || '').slice(0, 2000));
  const [regionalPreset,setRegionalPreset] = useState('');
  const [baseOutput, setBaseOutput] = useState(job.review_status === 'approved');
  const [region, setRegion] = useState<Region | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requestKey = useRef<{ signature: string; key: string } | null>(null);
  const oldOptions = job.style_key !== 'local_skin' && job.recipe_snapshot.options && typeof job.recipe_snapshot.options === 'object' ? job.recipe_snapshot.options as Record<string, unknown> : {};
  const { region: _previous, ...options } = oldOptions;
  const payload = { asset_ids: [job.asset_id], project_id: job.project_id, template_id: templateId, custom_prompt: custom.trim(), options: { ...options, background_mode: region ? 'locked' : 'preserve_content', ...(region ? { region } : {}) }, ...(baseOutput && job.review_status === 'approved' ? { parent_job_id: job.id } : {}) };
  const signature = JSON.stringify(payload);
  useEffect(() => { setQuote(null); setError(''); }, [signature]);
  async function getQuote() { setBusy(true); setError(''); try { setQuote(await api<Quote>('/jobs/quote', 'POST', payload)); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } }
  async function submit() { if (!quote) return; setBusy(true); setError(''); if (requestKey.current?.signature !== signature) requestKey.current = { signature, key: uid() }; try { const result = await api<{ jobs: Job[] }>('/jobs', 'POST', { ...payload, max_credits: quote.total_credits, idempotency_key: requestKey.current.key }); const newJob = result.jobs[0]; if (!newJob) throw new Error('提交已返回，但未取得任务记录，请先查看任务列表。'); notify('返工版本已加入队列，原有候选保留。'); await onCreated(newJob); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } }
  return <Modal title="生成返工版本" onClose={() => !busy && onClose()} wide footer={<><span className="subtle">{quote ? `服务端报价：${quote.total_credits} 积分` : region ? '局部返工，提交前获取报价' : '整图重新生成，提交前获取报价'}</span>{quote ? <Button busy={busy} disabled={quote.total_credits > quote.available} onClick={submit}>确认使用 {quote.total_credits} 积分</Button> : <Button busy={busy} disabled={!templateId || !custom.trim() || Boolean(regionalPreset && !region) || Boolean(region && (!region.width || !region.height))} onClick={getQuote}>获取返工报价</Button>}</>}><div className="rework-layout"><RegionSelector src={baseOutput && job.output_url ? job.output_url : (job.asset_original_url || job.original_url)} region={region} onChange={setRegion} /><div className="form-stack"><Notice>这是一次新的收费生成。平台技术故障或明显质量问题请提交审片备注，由运营人员核查补偿。</Notice><label>使用哪个版本<select value={baseOutput ? 'approved' : 'original'} onChange={e => { setBaseOutput(e.target.value === 'approved'); setRegion(null); }}><option value="original">从原片重新处理</option>{job.review_status === 'approved' && <option value="approved">基于这张已通过的候选继续</option>}</select></label><label>返工配方<select value={templateId} onChange={e => setTemplateId(e.target.value)}><option value="" disabled>选择已发布配方</option>{data.templates.filter(t => t.category === job.category && t.status === 'published').map(t => <option key={t.id} value={t.id}>{t.style_name} · {t.tier === 'standard' ? '普修' : '精修'}</option>)}</select></label><label>局部专项<select value={regionalPreset} onChange={e=>{const value=e.target.value;setRegionalPreset(value);const item=regionalEdits.find(entry=>entry.label===value);if(item)setCustom(item.prompt);}}><option value="">自定义返工</option>{regionalEdits.map(item=><option key={item.label} value={item.label}>{item.label}</option>)}</select></label>{regionalPreset && !region && <Notice>先在左侧框选要处理的区域，再确认报价。</Notice>}<label>本次返工要求（可直接编辑原有要求）<textarea value={custom} onChange={e => setCustom(e.target.value)} rows={6} maxLength={2000} placeholder="请具体说明需要修改的部位、程度，以及需要保留的细节。" /></label>{region ? <Notice kind="success">已框选局部区域，区域外采用原底图回贴保护。</Notice> : <Notice>当前没有选区，将按整张照片重新生成。</Notice>}{quote && <div className="quote-mini"><span>本次 {quote.total_credits} 积分</span><span>可用 {quote.available} 积分</span></div>}{quote && quote.total_credits > quote.available && <Notice kind="error">可用积分不足。</Notice>}{error && <Notice kind="error">{error}</Notice>}</div></div></Modal>;
}
