import { useEffect, useRef, useState } from 'react';
import { errorText } from './api';
import { useStudio } from './store';
import { Button, Modal, Notice } from './ui';

type Spec = { format: string; edge: number };

export function DeliveryExport({ ids, onClose }: { ids: string[]; onClose: () => void }) {
  const { data, notify } = useStudio();
  const [specs, setSpecs] = useState<Spec[]>([{ format: 'original', edge: 0 }]);
  const [watermark, setWatermark] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const flight = useRef<AbortController | null>(null);
  useEffect(() => () => flight.current?.abort(), []);
  function change(index: number, patch: Partial<Spec>) {
    setSpecs(rows => rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  }
  async function download() {
    if (flight.current) return;
    const controller = new AbortController();
    flight.current = controller;
    setBusy(true); setError('');
    const timer = window.setTimeout(() => controller.abort(), 300000);
    try {
      const response = await fetch('/api/export', {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': data.csrf_token },
        body: JSON.stringify({ job_ids: ids, variants: specs, watermark }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error?.message || '下载失败，请刷新后重试。');
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url; link.download = '星绘-交付照片.zip'; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      notify('交付 ZIP 已开始下载。'); onClose();
    } catch (e) {
      setError(controller.signal.aborted ? '导出等待超时，请减少照片或规格后重试。' : errorText(e));
    } finally { clearTimeout(timer); flight.current = null; setBusy(false); }
  }
  const duplicate = new Set(specs.map(row => row.format + '/' + row.edge)).size !== specs.length;
  return <Modal title="导出已通过照片" onClose={() => !busy && onClose()}
    footer={<Button busy={busy} disabled={duplicate || !ids.length} onClick={download}>下载 {ids.length} 张照片 · {specs.length} 种规格</Button>}>
    <div className="form-stack">{specs.map((row, i) => <fieldset key={i} disabled={busy}>
      <legend>规格 {i+1}</legend><div className="row-actions">
        <label>格式<select value={row.format} onChange={e => change(i, { format: e.target.value })}>
          <option value="original">保留候选格式</option><option value="jpeg">JPEG</option><option value="png">PNG</option><option value="webp">WebP</option></select></label>
        <label>最长边<select value={row.edge} onChange={e => change(i, { edge: Number(e.target.value) })}>
          <option value={0}>原尺寸</option><option value={2048}>2048 像素</option><option value={1080}>1080 像素</option></select></label>
        {specs.length > 1 && <Button variant="ghost" onClick={() => setSpecs(specs.filter((_, j) => i !== j))}>移除规格</Button>}
      </div></fieldset>)}
      {specs.length < 4 && <Button variant="secondary" disabled={busy} onClick={() => setSpecs([...specs, { format: 'jpeg', edge: 1080 }])}>添加交付规格</Button>}
      <label className="checkbox-row"><input type="checkbox" checked={watermark} disabled={busy} onChange={e => setWatermark(e.target.checked)} />右下角添加 XINGHUI 样片水印</label>
      <p className="micro subtle">按原比例缩小，较小的照片保持实际尺寸。同一 ZIP 中按规格分目录。</p>
      {duplicate && <Notice kind="error">请移除重复规格或调整格式、尺寸。</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
    </div>
  </Modal>;
}
