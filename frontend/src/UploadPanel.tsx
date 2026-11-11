import { useRef, useSyncExternalStore } from 'react';
import { CheckCircle2, FileImage, Pause, Play, X } from 'lucide-react';
import { fileSize } from './api';
import { Button } from './ui';
import { UploadQueue } from './uploadQueue';

const labels = { waiting: '等待上传', checking: '核对原片', sending: '已传', confirming: '服务器正在校验', paused: '已暂停', done: '已入库' };
export function UploadPanel({queue, selectedCount, next, canEdit}: {
  queue: UploadQueue; selectedCount: number; next: () => void; canEdit: boolean;
}) {
  const rows = useSyncExternalStore(queue.subscribe, queue.snapshot);
  const picker = useRef<HTMLInputElement>(null);
  const target = useRef('');
  return <aside className="upload-sidebar" aria-label="上传队列">
    <h2>上传队列 <small>({rows.length})</small></h2>
    <input hidden type="file" aria-label="重新选择原片续传" accept="image/jpeg,image/png,image/webp" ref={picker}
      onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) queue.resume(target.current, file); }} />
    {rows.length === 0 && <p className="queue-empty">选择原片后，可以在这里查看进度和续传。</p>}
    <ul>{rows.map(row => {
      const sent = Math.min(row.size, row.received + (row.phase === 'sending' ? row.inFlight || 0 : 0));
      const percent = Math.floor(100 * sent / row.size);
      return <li key={row.key}>
        <div className="queue-thumb">{row.asset ? <img src={row.asset.thumbnail_url} alt="" loading="lazy"/> : <FileImage aria-hidden="true"/>}</div>
        <div className="queue-detail"><strong title={row.name}>{row.name}</strong>
          <span role="status">{row.phase === 'done' && <CheckCircle2 size={15}/>} {labels[row.phase]}{['sending','paused'].includes(row.phase) && ' · ' + percent + '%'}</span>
          {['sending','waiting','paused','confirming'].includes(row.phase) && <progress max={row.size} value={sent} aria-label={row.name + ' 传输进度'}/>}
          {row.phase !== 'done' && <small>{fileSize(sent)} / {fileSize(row.size)}</small>}
          {row.note && row.note !== '已暂停' && <p>{row.note}</p>}
          {canEdit && row.phase === 'paused' && <button className="queue-resume" onClick={() => {
            if (queue.hasFile(row.key)) queue.resume(row.key);
            else { target.current = row.key; picker.current?.click(); }
          }}><Play size={13}/>继续上传</button>}
        </div>
        {canEdit && <button className="icon-btn" aria-label={(row.phase === 'paused' || row.phase === 'done' ? '移除队列记录 ' : '暂停上传 ') + row.name}
          onClick={() => ['done','paused'].includes(row.phase) ? void queue.discard(row.key) : queue.pause(row.key)}>
          {row.phase === 'done' || row.phase === 'paused' ? <X size={15}/> : <Pause size={15}/>}</button>}
      </li>;
    })}</ul>
    <footer>{selectedCount > 0 && <small>{selectedCount} 张已选</small>}
      <Button className="full" disabled={!selectedCount || !canEdit} onClick={next}><FileImage size={17}/>设置修图配方</Button>
    </footer>
  </aside>;
}
