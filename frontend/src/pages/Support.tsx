import {useState} from 'react';
import {api,errorText} from '../api';
import {usePolling,useResource,useStudio} from '../store';
import {useLanguage} from '../i18n';
import {Button,Loading,Notice,PageHeading} from '../ui';

type Ticket={id:string;subject:string;language:string;closed:boolean;discussion:{text:string;time:string;staff:boolean}[]};
export function SupportPage(){
  const lang=useLanguage(), ja=lang==='ja';
  const {data}=useStudio();
  const list=useResource<{tickets:Ticket[]}>('/support',{tickets:[]});
  usePolling(list.reload,true,30000);
  const [selected,select]=useState(''),[subject,title]=useState(''),[content,write]=useState(''),[busy,setBusy]=useState(false),[error,fail]=useState('');
  const ticket=list.data.tickets.find(t=>t.id===selected);
  async function send(close=false){
    setBusy(true);fail('');
    try{
      const result=await api<Ticket>(ticket?'/support/'+ticket.id:'/support','POST',ticket?{action:close?'close':'reply',text:content}:{subject,text:content,language:lang});
      select(result.id);write('');title('');await list.reload();
    }catch(e){fail(errorText(e));}finally{setBusy(false);}
  }
  return <main className="operations"><PageHeading title={ja?'サポート窓口':'帮助工单'} description={data.user?.is_staff?(ja?'各店舗からの問い合わせを確認し、回答を送信できます。':'查看各门店的问题，在工单内回复。'):(ja?'操作した画面と困っている内容をお知らせください。':'写明遇到问题的页面和操作，运营人员会在工单内回复。')}/>
  <div className="ops-columns"><section className="surface-panel">
  {ticket?<><h2>{ticket.subject}</h2>{ticket.discussion.map((m,i)=><article key={i}><small>{m.staff?(ja?'運営':'运营回复'):(ja?'店舗':'门店留言')} · {new Date(m.time).toLocaleString(lang)}</small><p style={{whiteSpace:'pre-wrap'}}>{m.text}</p></article>)}</>:<label>{ja?'件名':'工单标题'}<input value={subject} maxLength={100} onChange={e=>title(e.target.value)}/></label>}
  {!ticket?.closed&&<><label>{ja?'内容':'问题或回复'}<textarea rows={4} maxLength={1200} value={content} onChange={e=>write(e.target.value)}/></label>
    <Button busy={busy} disabled={!content.trim()||(!ticket&&!subject.trim())} onClick={()=>send()}>{ja?'送信':'发送'}</Button>
    {ticket&&<Button variant="secondary" disabled={busy} onClick={()=>send(true)}>{ja?'解決済みにする':'标记已解决'}</Button>}</>}
  {error&&<Notice kind="error">{error}</Notice>}</section>
  <section className="surface-panel"><Button disabled={busy} variant="secondary" onClick={()=>{select('');write('');title('');fail('');}}>{ja?'新規問い合わせ':'新建工单'}</Button>
  {list.loading?<Loading/>:list.data.tickets.map(t=><button key={t.id} className="ops-task" disabled={busy} onClick={()=>{select(t.id);write('');fail('');}}><span>{t.subject}</span><small>{t.closed?(ja?'解決済み':'已解决'):(ja?'受付中':'处理中')}</small></button>)}
  {list.error&&<Notice kind="error">{list.error}</Notice>}</section></div></main>;
}
