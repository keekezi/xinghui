import { useEffect, useRef, useState } from 'react';
import { api, errorText } from '../api';
import { useResource, useStudio } from '../store';
import { Button, CompareSlider, Loading, Modal, Notice, PageHeading } from '../ui';
import type { Asset, Bootstrap, Project } from '../types';

type Tone = { id: string; name: string; parameters: { offsets: number[]; contrast: number }; version?:number };
type Target = { id: string; name: string; linked: boolean; allocated_mb:number };
type Catalog = { demo?: Tone; styles: Tone[]; targets: Target[]; can_open_branch?:boolean; transferable_mb?:number };
type Preview = { before: string; after: string };
const inputTypes = 'image/jpeg,image/png,image/webp';

export function StudioStyles() {
  const { data } = useStudio();
  return <StyleWorkspace key={data.active_tenant?.id} />;
}

function StyleWorkspace() {
  const { data, canEdit, canManage, notify, refresh, setBootstrap } = useStudio();
  const catalog = useResource<Catalog>('/styleops', { styles: [], targets: [] });
  const [name, setName] = useState('');
  const [before, setBefore] = useState<File>();
  const [after, setAfter] = useState<File>();
  const [consent, setConsent] = useState(false);
  const [id, select] = useState('demo');
  const [file, setFile] = useState<File>();
  const [project,setProject]=useState(''),[asset,setAsset]=useState('');
  const projects=useResource<{projects:Project[]}>('/projects',{projects:[]});
  const photos=useResource<{assets:Asset[]}>(project?'/assets?project_id='+project:null,{assets:[]});
  const [sampleConsent, setSampleConsent] = useState(false);
  const [strength, setStrength] = useState(100);
  const [preview, setPreview] = useState<Preview>();
  const [targetId, setTarget] = useState('');
  const [branchName,setBranchName]=useState('');
  const [branchSpace,setBranchSpace]=useState('64');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [deleteId, setDeleteId] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const styles = [...(catalog.data.demo ? [catalog.data.demo] : []), ...catalog.data.styles];
  const selected = styles.find(t => t.id === id);
  const target = catalog.data.targets.find(t => t.id === targetId);
  const ready = !!selected && (project ? !!asset : !file || sampleConsent);

  async function perform(run: (signal: AbortSignal) => Promise<void>) {
    if (controller.current) return;
    const request = new AbortController();
    controller.current = request;
    setBusy(true); setError('');
    const timer = window.setTimeout(() => request.abort(),120000);
    try { await run(request.signal); }
    catch (e) { setError(request.signal.aborted ? '操作超时，请刷新后重试。' : errorText(e)); }
    finally { clearTimeout(timer); controller.current = null; setBusy(false); }
  }
  function learn() {
    if (!before || !after || !consent) return;
    void perform(async signal => {
      const form = new FormData();
      form.set('before',before); form.set('after',after); form.set('name',name); form.set('authorized','yes');
      const response = await api<{ style: Tone }>('/styleops/learn','POST',form,signal);
      await catalog.reload();
      select(response.style.id); setPreview(undefined); notify('已保存门店调色参数，可以试样。');
    });
  }
  function render(action: 'preview'|'export') {
    if (!ready) return;
    void perform(async signal => {
      const form = new FormData();
      form.set('style_id',id); form.set('strength',String(strength)); form.set('action',action);
      if (project) {form.set('project_id',project);form.set('asset_id',asset);}
      else if (file) { form.set('file',file); form.set('authorized','yes'); }
      if (action === 'preview') {
        setPreview(await api<Preview>('/styleops/render','POST',form,signal));
        return;
      }
      const response = await fetch('/api/styleops/render', { method:'POST',credentials:'same-origin',signal,
        body:form,headers:{'X-CSRFToken':data.csrf_token} });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error?.message || '暂时无法导出调色结果');
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a'); link.href = url;
      const basename=project ? photos.data.assets.find(a=>a.id===asset)?.filename : file?.name;
      link.download = (basename?.replace(/\.[^.]+$/,'') || '门店试样') + '-调色.png'; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url),60000);
    });
  }
  function distribution(action: 'link'|'unlink'|'send') {
    if (!target) return;
    void perform(async signal => {
      await api('/styleops/distribute','POST',{action,target_id:target.id,style_id:id,expected_version:selected?.version},signal);
      await catalog.reload();
      notify(action === 'send' ? '预设参数已下发至' + target.name : action === 'link' ? '已建立下发关系' : '已解除下发关系');
    });
  }
  return <main className="page page-enter"><PageHeading title="门店风格" description="从同一张照片的修前、修后版本提取色调差异，用另一张试样核对效果。"/>
    {(error || catalog.error) && <Notice kind="error">{error || catalog.error}</Notice>}
    {catalog.loading ? <Loading/> : <div className="form-stack">
      <section className="surface-panel form-stack"><h2>调色试样</h2>
        <fieldset disabled={busy} className="form-stack">
          <label>选择预设<select aria-label="选择预设" value={id} onChange={e => {select(e.target.value);setPreview(undefined);}}>{styles.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
          {selected && <p className="micro subtle">红、绿、蓝通道偏移 {selected.parameters.offsets.join(' / ')}，对比度 {selected.parameters.contrast.toFixed(3)} 倍。</p>}
          <label>试样来源<select aria-label="试样来源" value={project} onChange={e=>{setProject(e.target.value);setAsset('');setPreview(undefined);}}>
            <option value="">本机文件或内置样片</option>{projects.data.projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          {project ? <label>项目原片<select aria-label="项目原片" value={asset} disabled={photos.loading} onChange={e=>{setAsset(e.target.value);setPreview(undefined);}}>
            <option value="">选择已入库原片</option>{photos.data.assets.filter(a=>a.project_id===project).map(a=><option value={a.id} key={a.id}>{a.filename}</option>)}</select></label> :
            <label>试样照片（留空使用内置家庭样片）<input type="file" accept={inputTypes} onChange={e => {setFile(e.target.files?.[0]);setPreview(undefined);setSampleConsent(false);}}/></label>}
          {!project && file && <label className="checkbox-row"><input type="checkbox" checked={sampleConsent} onChange={e => setSampleConsent(e.target.checked)}/>我已获授权处理此试样</label>}
          <label>应用强度 {strength}%<input type="range" min="0" max="100" value={strength} onChange={e => {setStrength(Number(e.target.value));setPreview(undefined);}}/></label>
          <div className="row-actions"><Button disabled={!ready || busy} onClick={() => render('preview')}>免费试样</Button>
          <Button variant="secondary" disabled={!preview || !ready || busy} onClick={() => render('export')}>下载原尺寸 PNG</Button>
          {canManage && id !== 'demo' && <Button variant="ghost" onClick={() => setDeleteId(id)}>删除本店预设</Button>}</div>
        </fieldset>{preview && <CompareSlider original={preview.before} output={preview.after} name="调色前后对照"/>}
      </section>
      {selected && selected.id !== 'demo' && <ToneVersions key={selected.id+'-'+selected.version} tone={selected}
        canManage={canManage} onChanged={async()=>{setPreview(undefined);await catalog.reload();}}/>}
      {canEdit && <section className="surface-panel form-stack"><h2>学习一对授权样片</h2><p>请选择同场景、同构图的两个版本。仅保存 RGB 通道偏移与亮度对比度，样片不进入门店图库。</p>
        <fieldset disabled={busy} className="form-stack"><label>预设名称<input maxLength={100} value={name} onChange={e => setName(e.target.value)}/></label>
          <label>修前照片<input type="file" accept={inputTypes} onChange={e => {setBefore(e.target.files?.[0]);setConsent(false);}}/></label>
          <label>修后照片<input type="file" accept={inputTypes} onChange={e => {setAfter(e.target.files?.[0]);setConsent(false);}}/></label>
          <label className="checkbox-row"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)}/>我已获授权使用这组样片提取门店风格</label>
          <Button disabled={busy || !consent || !before || !after || !name.trim()} onClick={learn}>提取并保存参数</Button>
        </fieldset></section>}
      {catalog.data.can_open_branch && <section className="surface-panel form-stack"><h2>开设试点分店</h2>
        <p>新店独立建账，店长 1 席、0 积分。照片空间从当前门店可用额度划出，目前可划拨 {catalog.data.transferable_mb||0} MiB。每个店长最多自助开设 8 家试点分店，每小时最多两家。</p>
        <label>分店名称<input value={branchName} maxLength={120} disabled={busy} onChange={e=>setBranchName(e.target.value)}/></label>
        <label>划拨照片空间（MiB）<input type="number" min="1" max={catalog.data.transferable_mb||0} value={branchSpace} onChange={e=>setBranchSpace(e.target.value)}/></label>
        <Button disabled={busy || !branchName.trim() || !Number.isInteger(Number(branchSpace)) || Number(branchSpace)<1 || Number(branchSpace)>(catalog.data.transferable_mb||0)} onClick={()=>void perform(async signal=>{
          const result=await api<{id:string;created:boolean}>('/styleops/branches','POST',{name:branchName.trim(),storage_mb:Number(branchSpace)},signal);
          await refresh(); await catalog.reload(); setTarget(result.id); setBranchName('');
          notify(result.created?'试点分店已开设并关联':'该分店已存在，可在接收门店中查看');})}>开设并关联分店</Button>
      </section>}
      {!!catalog.data.targets.length && <section className="surface-panel form-stack"><h2>向连锁门店下发</h2><p>仅可向本人拥有、已建立关系的门店复制预设名称和调色参数。</p>
        <label>接收门店<select value={targetId} disabled={busy} onChange={e => setTarget(e.target.value)}><option value="">选择门店</option>{catalog.data.targets.map(t => <option key={t.id} value={t.id}>{t.name} · {t.linked ? '已建立关系' : '未建立关系'}</option>)}</select></label>
        {target && <p className="micro subtle">本店向该分店划拨 {target.allocated_mb} MiB。解除预设下发关系仅停止后续分发。</p>}
        {target && <div className="row-actions"><Button variant="secondary" disabled={busy} onClick={() => distribution(target.linked ? 'unlink' : 'link')}>{target.linked ? '解除关系' : '建立下发关系'}</Button>
        <Button disabled={busy || !target.linked || id === 'demo'} onClick={() => distribution('send')}>下发当前门店预设</Button>
        <Button variant="ghost" disabled={busy} onClick={()=>void perform(async signal=>{
          setBootstrap(await api<Bootstrap>('/tenant/switch','POST',{tenant_id:target.id},signal));})}>切换至接收门店</Button></div>}
      </section>}
    </div>}{deleteId && <Modal title="删除本店调色预设" onClose={() => !busy && setDeleteId('')}
      footer={<Button variant="danger" busy={busy} onClick={() => void perform(async signal => {
        await api('/styleops/'+deleteId,'DELETE',undefined,signal);
        await catalog.reload(); select('demo'); setPreview(undefined); setDeleteId('');
      })}>确认删除</Button>}><p>删除「{selected?.name}」。已下发到其他门店的副本由接收方管理。</p></Modal>}</main>;
}

type HistoryRow={sequence:number;reason:string;source_version:number|null;parameters:Tone['parameters']};
const pastActions:Record<string,string>={learned:'从样片提取',existing:'原有预设',received:'门店下发',update:'手动更新',rollback:'恢复历史参数'};

function ToneVersions({tone,canManage,onChanged}:{tone:Tone;canManage:boolean;onChanged:()=>Promise<void>}) {
  const [page,setPage]=useState(1);
  const history=useResource<{revisions:HistoryRow[];total:number}>(`/styleops/${tone.id}/versions?page=${page}`,{revisions:[],total:0});
  const [offsets,setOffsets]=useState(tone.parameters.offsets.map(String));
  const [contrast,setContrast]=useState(String(tone.parameters.contrast));
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const {notify}=useStudio();
  async function write(action:'update'|'rollback',version?:number) {
    setBusy(true);setError('');
    try {
      await api(`/styleops/${tone.id}/versions`,'POST',{action,version,expected_version:tone.version,
        parameters:{offsets:offsets.map(Number),contrast:Number(contrast)}});
      await onChanged();notify('门店版本已核对保存。');
    } catch(e){setError(errorText(e));}finally{setBusy(false);}
  }
  return <section className="surface-panel form-stack"><h2>预设版本 · v{tone.version}</h2>
    {canManage && <form className="form-stack" onSubmit={e=>{e.preventDefault();void write('update');}}>
      <div className="form-two-cols">{['红通道偏移','绿通道偏移','蓝通道偏移'].map((label,i)=><label key={label}>{label}
        <input type="number" required min={-35} max={35} step={1} value={offsets[i]} onChange={e=>setOffsets(offsets.map((s,j)=>j===i?e.target.value:s))}/></label>)}
        <label>对比度<input type="number" required min=".75" max="1.25" step=".001" value={contrast} onChange={e=>setContrast(e.target.value)}/></label></div>
      <Button type="submit" disabled={busy || (Number(contrast)===tone.parameters.contrast && offsets.every((s,i)=>s!==''&&Number(s)===tone.parameters.offsets[i]))}>保存参数为新版本</Button>
    </form>}
    {(error||history.error)&&<Notice kind="error">{error||history.error}</Notice>}
    <ul>{history.data.revisions.map(r=><li key={r.sequence}>v{r.sequence} · {pastActions[r.reason]||r.reason}
      {r.source_version ? ' · 来源 v'+r.source_version : ''} · RGB {r.parameters.offsets.join(' / ')} · {r.parameters.contrast.toFixed(3)}
      {canManage && r.sequence!==tone.version && <button className="text-link" disabled={busy} onClick={()=>void write('rollback',r.sequence)}>恢复 v{r.sequence} 参数</button>}</li>)}</ul>
    {history.data.total>20 && <div className="row-actions"><Button variant="ghost" disabled={page<=1} onClick={()=>setPage(page-1)}>上一页</Button>
      <Button variant="ghost" disabled={page*20>=history.data.total} onClick={()=>setPage(page+1)}>下一页</Button></div>}
  </section>;
}
