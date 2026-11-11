import { useState } from 'react';
import { api, errorText } from './api';
import { Button, Notice } from './ui';
type Suggestion = {tool:string; amount:number; color:string};
export function InstructionPanel({names,onApply}:{names:Record<string,string>;onApply:(row:Suggestion)=>void}){
  const [text,setText]=useState(''),[rows,setRows]=useState<Suggestion[]>([]),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  async function suggest(){
    setBusy(true);setRows([]);setError('');
    try{
      const result=await api<{suggestions:Suggestion[]}>('/retouch/instruction','POST',{instruction:text});
      setRows(result.suggestions);
      if(!result.suggestions.length)setError('未识别到支持的局部操作，请描述需要调整的部位和效果。');
    }catch(e){setError(errorText(e));}finally{setBusy(false);}
  }
  return <details className="surface-panel"><summary>文字修图助手 · 中文 / 日本語</summary>
    <label>修图要求<textarea rows={2} maxLength={500} value={text} disabled={busy} onChange={e=>{setText(e.target.value);setRows([]);setError('');}} placeholder="例：背景换成浅灰，皮肤再自然一点"/></label>
    <small>仅将这段文字发送给 MiniMax 生成参数，照片留在工作台。</small>
    <Button variant="secondary" busy={busy} disabled={!text.trim()} onClick={suggest}>生成建议</Button>
    {error&&<Notice>{error}</Notice>}
    {rows.map((row,i)=><Button key={i} variant="secondary" onClick={()=>onApply(row)}>采用 {names[row.tool]} · {row.amount}% {row.tool==='background'?row.color:''}</Button>)}
  </details>;
}
