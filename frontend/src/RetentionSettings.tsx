import { useEffect, useState } from 'react';
import { api, errorText } from './api';
import { useResource, useStudio } from './store';
import { Button, Notice } from './ui';

export function RetentionSettings() {
  const { data,canManage }=useStudio();
  return canManage ? <RetentionForm key={data.active_tenant?.id}/> : null;
}

function RetentionForm() {
  const rule=useResource<{days:number}>('/v1/privacy/retention',{days:7});
  const { notify }=useStudio();
  const [days,setDays]=useState(7),[busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>setDays(rule.data.days),[rule.data.days]);
  async function save() {
    setBusy(true); setError('');
    try {
      rule.setData(await api('/v1/privacy/retention','PATCH',{days}));
      notify('新上传照片的保存期限已更新。');
    } catch(e) {setError(errorText(e));}
    finally {setBusy(false);}
  }
  return <section className="surface-panel form-stack"><h2>照片保存期限</h2>
    <p>从原片入库起计时，原片及其修图版本共用同一截止时间。此设置从下一次上传生效。需要提前移除已有照片时，可在项目内删除。</p>
    <label>新上传照片保留<select value={days} disabled={busy || rule.loading} onChange={e=>setDays(Number(e.target.value))}>
      {[1,2,3,4,5,6,7].map(day=><option value={day} key={day}>{day} 天</option>)}</select></label>
    {(error || rule.error) && <Notice kind="error">{error || rule.error}</Notice>}
    <Button busy={busy} disabled={rule.loading || !!rule.error || days===rule.data.days} onClick={save}>保存期限</Button>
  </section>;
}
