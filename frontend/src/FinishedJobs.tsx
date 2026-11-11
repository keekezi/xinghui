import {useEffect,useRef,useState} from 'react';
import {Bell} from 'lucide-react';
import {api,date,errorText} from './api';
import {useLanguage} from './i18n';
import {usePolling,useResource,useStudio} from './store';
import {Modal,Notice} from './ui';
import {JobReviewDialog} from './pages/Jobs';
import type {Job} from './types';

type Entry={job:string;project:string;file:string;state:string;fallback:boolean;at:string};
function read(key:string){try{return Number(localStorage.getItem(key))||0;}catch{return 0;}}
export function FinishedJobs(){
  const {data,notify}=useStudio();
  const ja=useLanguage()==='ja';
  const key='xinghui-notices/'+data.user?.id+'/'+data.active_tenant?.id;
  const [open,setOpen]=useState(false),[job,setJob]=useState<Job|null>(null),[seen,setSeen]=useState(()=>read(key));
  const identity=useRef(key);identity.current=key;
  const resource=useResource<{items:Entry[]}>('/notifications',{items:[]});
  usePolling(resource.reload,true,15000);
  const list=resource.data.items;
  const latest=list[0]?Date.parse(list[0].at):0;
  useEffect(()=>{
    if(open&&latest>seen){
      try{localStorage.setItem(key,String(latest));}catch{/* Marker remains in the active tab. */}
      setSeen(latest);
    }
  },[open,latest,key,seen]);
  async function review(id:string){
    try{const response=await api<{job:Job}>('/jobs/'+id);if(identity.current===key){setJob(response.job);setOpen(false);}}
    catch(e){notify(errorText(e),'error');}
  }
  const unread=list.filter(row=>Date.parse(row.at)>seen).length;
  return <><button type="button" className="i18n-open" aria-label="制作通知" onClick={()=>{setOpen(true);void resource.reload();}}><Bell size={17}/>{!!unread&&<b>{unread}</b>}</button>
    {open&&<Modal title="制作通知" onClose={()=>setOpen(false)}>
      {resource.error&&<Notice kind="error">{resource.error}</Notice>}
      {!list.length&&<p>{ja?'新しい完了通知はありません。':'暂无制作完成通知。'}</p>}
      {list.map(row=><button key={row.job} className="ops-task" onClick={()=>review(row.job)}><span>{row.file}<br/><small>{date(row.at)}</small></span><b>{row.fallback?(ja?'要確認':'质检回退'):row.state==='succeeded'?(ja?'確認へ':'查看候选'):row.state==='failed'?(ja?'失敗':'制作失败'):(ja?'キャンセル済み':'已取消')}</b></button>)}
    </Modal>}
    {job&&<JobReviewDialog job={job} onClose={()=>setJob(null)} onSaved={resource.reload}/>}</>;
}
