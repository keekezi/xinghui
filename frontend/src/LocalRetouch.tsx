import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { api, errorText, uid } from './api';
import { InstructionPanel } from './InstructionPanel';
import { Button, CompareSlider, Modal, Notice } from './ui';
import type { Asset, Job } from './types';
import type { Region } from './RegionSelector';
import './local-retouch.css';

type Mask = 'ellipse' | 'rectangle';
const defaults = { smooth: 30, tone: 25, shine: 20, feather: 35 };
const controls = { smooth: '柔肤', tone: '匀肤', shine: '压低油光', feather: '边缘羽化' };
const axes = { x: '左侧', y: '顶部', width: '宽度', height: '高度' };
const toolNames = {
  skin: '自然修肤', red_spot: '局部红痘减淡（邻域颜色检测）', heal: '取样修补（小痘印、斑点）', clone: '仿制覆盖（碎发、衣物、背景）',
  dodge: '局部减淡', burn: '局部加深', volume: '面部光影层次', eye_shadow: '眼周阴影淡化',
  eye_white: '眼白降偏色', iris: '虹膜纹理', teeth: '牙齿减黄', fabric: '衣料明暗均衡',
  background: '局部背景填色', color_key: '同色背景替换（取色）', warp: '保守形体微调', lighting: '渐变布光',
  lanczos: '2 倍放大 · 常规插值', backproject: '2 倍放大 · 迭代重建',
  modnet_cutout: 'MODNet 人像抠图 · 透明 PNG', modnet_background: 'MODNet 人像换背景', intel_sr4: 'Intel 轻量四倍超分', realesrgan: '本地实验 · Real-ESRGAN 四倍超分',
};
type Tool = keyof typeof toolNames;
type Capabilities = Record<string,{installed?:boolean;available:boolean;reason:string;max_long_edge?:number | null}>;
type FaceCheck = {decision:'consistent'|'restore_base'|'undetermined';original_faces:number;result_faces:number;reason:string;cosines?:number[];landmark_offset_percent?:number[]};
type Props = { asset: Asset; parentJobId?: string; onClose: () => void; onSaved: (jobId: string, job:Job) => void };

export function LocalRetouch({ asset, parentJobId, onClose, onSaved }: Props) {
  const [region, setRegion] = useState<Region | null>(null);
  const [shape, setShape] = useState<Mask>('ellipse');
  const [tool, setTool] = useState<Tool>('skin');
  const [amount, setAmount] = useState(40);
  const [direction, setDirection] = useState(0);
  const [color, setColor] = useState('#d2d5d8');
  const [tolerance, setTolerance] = useState(35);
  const [sample, setSample] = useState<{x:number; y:number} | null>(null);
  const [picking, setPicking] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [capabilities,setCapabilities] = useState<Capabilities>({});
  const [portrait,setPortrait] = useState(false);
  const [faceCheck,setFaceCheck] = useState(false);
  const [faceInfo,setFaceInfo] = useState<FaceCheck | null>(null);
  const isModel = (name: string) => ['modnet_cutout','modnet_background','realesrgan','intel_sr4'].includes(name);
  type Stroke = { width:number; points: [number,number][] };
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [brush, setBrush] = useState(false);
  const [brushWidth, setBrushWidth] = useState(3);
  const [dimensions, setDimensions] = useState({width:asset.width, height:asset.height});
  const drawingBrush = useRef(false);
  const sampling = tool === 'clone' || tool === 'heal' || tool === 'color_key';
  const upscale = tool === 'lanczos' || tool === 'backproject' || isModel(tool);
  const [settings, setSettings] = useState(defaults);
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'preview' | 'save' | null>(null);
  const [loadError, setLoadError] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const key = useRef('');
  const start = useRef<{ x: number; y: number } | null>(null);
  const src = parentJobId ? '/api/media/jobs/' + parentJobId + '/output' : asset.url;
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => { const controller=new AbortController();
    api<{models:Capabilities;portrait:boolean}>('/retouch/capabilities?project_id='+encodeURIComponent(asset.project_id),'GET',undefined,controller.signal)
      .then(result=>{setCapabilities(result.models);setPortrait(result.portrait);if(!result.portrait)setFaceCheck(false);}).catch(()=>{});
    return ()=>controller.abort();
  }, [asset.id]);
  function invalidate() { setPreview(''); setError(''); setFallback(false); setFaceInfo(null); key.current = ''; }
  function reset() { invalidate(); setRegion(null); setShape('ellipse'); setSettings(defaults); setSample(null); setPicking(false); setStrokes([]); setBrush(false); setTool('skin'); setColor('#d2d5d8'); setTolerance(35); setDirection(0); setAmount(40); }
  function point(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const clamp = (n: number) => Math.max(0, Math.min(1, n));
    return { x: clamp((event.clientX - rect.left)/rect.width), y: clamp((event.clientY - rect.top)/rect.height) };
  }
  function draw(event: PointerEvent<HTMLDivElement>) {
    if (drawingBrush.current) {
      const { x, y } = point(event);
      setStrokes(list => {
        const last = list.at(-1);
        if (!last || last.points.length >= 256) return list;
        return [...list.slice(0,-1), {...last, points:[...last.points,[x,y]]}];
      });
      return;
    }
    if (!start.current) return;
    const end = point(event);
    setRegion({ x: Math.min(start.current.x, end.x), y: Math.min(start.current.y, end.y),
      width: Math.abs(start.current.x - end.x), height: Math.abs(start.current.y - end.y) });
  }
  async function run(action: 'preview' | 'save') {
    if ((!region && !upscale) || pending.current || loadError) return;
    const controller = new AbortController();
    pending.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 110000);
    const data = { asset_id: asset.id, project_id: asset.project_id, parent_job_id: parentJobId,
      region, shape, tool, amount, sample, color, tolerance, direction, protect:strokes, check_faces:faceCheck, ...settings, idempotency_key: key.current ||= uid() };
    setBusy(action); setError('');
    try {
      if (action === 'preview') {
        const result = await api<{image: string; quality: {fallback: boolean; faces?:FaceCheck}}>('/retouch/preview', 'POST', data, controller.signal);
        setPreview(result.image); setFallback(result.quality.fallback); setFaceInfo(result.quality.faces || null);
      } else {
        const result = await api<{job:Job}>('/retouch/save', 'POST', data, controller.signal);
        onSaved(result.job.id,result.job);
      }
    } catch (e) {
      setError(controller.signal.aborted ? '等待服务确认超时。可以使用相同参数重试。' : errorText(e));
    } finally {
      window.clearTimeout(timeout); pending.current = null; setBusy(null);
    }
  }
  const valid = !loadError && (!isModel(tool) || capabilities[tool]?.available) && (upscale || (!!region && region.width > 0 && region.height > 0)) && (!sampling || !!sample);
  return <Modal title="专业局部精修" wide onClose={() => { if (!busy) onClose(); }}
    footer={<div className="row-actions"><Button variant="ghost" disabled={!!busy} onClick={reset}>还原</Button>
      <Button variant="secondary" disabled={!valid || !!busy} busy={busy === 'preview'} onClick={() => run('preview')}>预览效果</Button>
      <Button disabled={!preview || !!busy} busy={busy === 'save'} onClick={() => run('save')}>保存待审候选</Button></div>}>
    <p className="subtle">{isModel(tool) ? (tool==='realesrgan' || tool==='intel_sr4' ? '使用四倍超分网络，输入限 100 万像素，另存最多 1600 万像素的 PNG 候选。' : '可使用已上传的 60MP 以内底图。模型定位人像后按原图颜色细化边缘，候选保留原尺寸。请检查头发和半透明边缘。') : upscale ? '放大整张工作底图，输入上限 400 万像素。保存 2 倍尺寸 PNG，消耗 0 积分。' :
      '在' + (parentJobId ? '已通过的候选' : '原片') + '上框选目标。蒙版外保留工作底图像素，保存原尺寸 PNG，消耗 0 积分。'}</p>
    <div className="local-retouch-layout"><section>
      <div className="local-retouch-stage"><div className="local-retouch-picture"
        onPointerDown={event => { if (busy || upscale || event.button !== 0 || loadError) return; event.preventDefault(); invalidate();
          if (sampling && picking) { setSample(point(event)); setPicking(false); return; }
          if (brush && region) {
            if (strokes.length >= 32) { setError('已达到 32 条保护笔迹，请撤销部分笔迹再画。'); return; }
            const {x,y} = point(event); drawingBrush.current = true;
            event.currentTarget.setPointerCapture(event.pointerId);
            setStrokes(old => [...old,{width:brushWidth,points:[[x,y]]}]); return;
          }
          start.current = point(event); event.currentTarget.setPointerCapture(event.pointerId); draw(event); }}
        onPointerMove={draw} onPointerUp={event => { draw(event); drawingBrush.current = false; start.current = null; }}
        onPointerCancel={() => { drawingBrush.current = false; start.current = null; }}>
        <img src={src} draggable={false} alt={'选择精修区域 · ' + asset.filename} onLoad={e=>setDimensions({width:e.currentTarget.naturalWidth,height:e.currentTarget.naturalHeight})} onError={() => setLoadError(true)} />
        {sampling && sample && <span aria-label="取样中心" className="local-retouch-source" style={{ left: sample.x*100+'%', top: sample.y*100+'%' }}>＋</span>}
        {!upscale && region && <span className="local-retouch-mask" style={{ left: region.x*100+'%', top: region.y*100+'%',
          width: region.width*100+'%', height: region.height*100+'%', borderRadius: shape === 'ellipse' ? '50%' : 0 }}/>}
        {!upscale && strokes.length > 0 && <svg aria-label="手绘保护区" viewBox={`0 0 ${dimensions.width} ${dimensions.height}`} className="local-retouch-brush">
          {strokes.map((stroke,i) => {
            const points = stroke.points.map(([x,y]) => [x*dimensions.width,y*dimensions.height]);
            const w = stroke.width/100*Math.min(dimensions.width,dimensions.height);
            return <g key={i}><circle cx={points[0][0]} cy={points[0][1]} r={w/2} fill="#ffcc55"/>
              <polyline points={points.map(p => p.join(',')).join(' ')} fill="none" stroke="#ffcc55" strokeWidth={w} strokeLinecap="round" strokeLinejoin="round"/></g>;
          })}
        </svg>}
      </div></div>
      {preview && <CompareSlider original={src} output={preview} name={asset.filename} originalLabel="处理基底"/>}
    </section><fieldset className="local-retouch-controls" disabled={!!busy}>
      <InstructionPanel names={Object.fromEntries(Object.entries(toolNames).filter(([k])=>!isModel(k)||capabilities[k]?.available))} onApply={row => { if(busy || !(row.tool in toolNames) || (isModel(row.tool) && !capabilities[row.tool]?.available)) return; invalidate(); setTool(row.tool as Tool); setPicking(false); setAmount(row.amount); setColor(row.color); if(row.tool === 'skin') setSettings({...settings,smooth:row.amount,tone:row.amount,shine:row.amount}); }}/>
      <label>处理工具<select value={tool} onChange={event => { invalidate(); setPicking(false); setTool(event.target.value as Tool); }}>
        {(Object.keys(toolNames) as Tool[]).filter(k=>!isModel(k)||capabilities[k]?.installed||capabilities[k]?.available).map(k => <option value={k} key={k} disabled={isModel(k)&&!capabilities[k]?.available}>{toolNames[k]}{isModel(k)&&!capabilities[k]?.available ? ' · 暂时繁忙' : ''}</option>)}</select></label>
      {tool==='modnet_background' && <label>背景颜色<input type="color" value={color} onChange={e=>{ invalidate(); setColor(e.target.value); }}/></label>}
      {tool==='modnet_cutout' && <p className="micro subtle">预览用浅灰色衬底，保存的 PNG 含透明通道。</p>}
      {isModel(tool) && capabilities[tool]?.max_long_edge && <p className="micro subtle">当前低内存节点限输入长边 {capabilities[tool].max_long_edge} 像素。</p>}
      {!upscale && <><label>蒙版形状<select value={shape} onChange={event => { invalidate(); setShape(event.target.value as Mask); }}>
        <option value="ellipse">椭圆</option><option value="rectangle">矩形</option></select></label>
      <div className="local-retouch-coords">{(Object.keys(axes) as (keyof Region)[]).map(axis => <label key={axis}>{axes[axis]} %
        <input type="number" min="0" max="100" step="0.1" value={region ? Math.round(region[axis]*1000)/10 : ''} onChange={event => {
          invalidate();
          const next = { ...(region || { x: .2, y: .2, width: .4, height: .4 }), [axis]: Math.min(1, Math.max(0, Number(event.target.value)/100)) };
          next.width = Math.min(1-next.x, next.width); next.height = Math.min(1-next.y, next.height); setRegion(next);
        }}/></label>)}</div>
      <Button variant="secondary" type="button" disabled={!region} onClick={() => {setPicking(false); setBrush(!brush);}}>{brush ? '返回框选' : '涂保护区（不处理）'}</Button>
      {brush && <label>笔刷直径 · 图像短边 {brushWidth}%<input type="range" min="1" max="20" value={brushWidth} onChange={e=>setBrushWidth(Number(e.target.value))}/></label>}
      {strokes.length>0 && <Button variant="ghost" onClick={()=>{ invalidate(); setStrokes(old=>old.slice(0,-1)); }}>撤销一笔 · {strokes.length}/32</Button>}
      {sampling && <><Button type="button" variant="secondary" onClick={() => setPicking(!picking)}>{picking ? '点击图像设置取样中心' : '选择取样中心'}</Button>
        <p className="micro subtle">{tool === 'color_key' ? '先框选要换色的区域，再点击要替换的背景颜色。衣物同色时请避开。' : '先框选要修的地方，再在附近相同材质上取样。'}</p></>}
      {(tool === 'background' || tool === 'color_key') && <label>填充颜色<input type="color" value={color} onChange={e => { invalidate(); setColor(e.target.value); }}/></label>}
      {tool === 'color_key' && <label>颜色容差 · {tolerance}%<input type="range" min="0" max="100" value={tolerance} onChange={e => { invalidate(); setTolerance(Number(e.target.value)); }}/></label>}
      {tool === 'red_spot' && <p className="micro subtle">按周围肤色减淡偏红的小斑点。请保留要识别的痣、雀斑和胎记，并在预览中核对。</p>}
      {(tool === 'lighting' || tool === 'warp') && <label>方向角 · {direction}°<input type="range" min="-180" max="180" value={direction} onChange={e => { invalidate(); setDirection(Number(e.target.value)); }}/></label>}
      {tool !== 'skin' && <label>处理强度 · {amount}%<input type="range" min="0" max="100" value={amount} onChange={e => { invalidate(); setAmount(Number(e.target.value)); }}/></label>}
      {(Object.keys(controls) as (keyof typeof controls)[]).filter(k => tool === 'skin' || k === 'feather').map(k => <label key={k}>{controls[k]} · {settings[k]}%
        <input aria-label={controls[k]} type="range" min="0" max="100" value={settings[k]} onChange={event => {
          invalidate(); setSettings({ ...settings, [k]: Number(event.target.value) });
        }}/></label>)}
      <p className="micro subtle">手工蒙版内的各类物体都会参与处理，请核对人物身份、纹理与边缘。</p></>}
      {upscale && !isModel(tool) && <p className="micro subtle">常规插值可作对照。迭代重建根据原图采样反复修正放大结果，不使用生成模型。</p>}
      {portrait && capabilities.face_qc?.available && <label><span><input style={{width:'auto'}} type="checkbox" checked={faceCheck}
        onChange={e=>{invalidate(); setFaceCheck(e.target.checked);}}/> 比较修前修后人脸</span>
        <small>照片在本站节点即时比较，人脸特征向量不保存。可信人物丢失或特征明显不同时恢复处理底图，交人工复核。</small></label>}
    </fieldset></div>
    {busy && <p role="status">{busy === 'preview' ? '正在计算精修预览…' : '正在生成原尺寸审片候选…'}</p>}
    {(error || loadError) && <Notice kind="error">{error || '底图读取失败，请关闭并刷新项目。'}</Notice>}
    {fallback && faceInfo?.decision!=='restore_base' && <Notice>选区亮度或颜色变化超出技术阈值，预览已恢复底图。请减小强度或改选区后重试。</Notice>}
    {faceInfo && <Notice><strong>{{consistent:'外观信号一致',restore_base:'已退回底图，待人工复核',undetermined:'无法判断，待人工复核'}[faceInfo.decision]}</strong>。底图检出 {faceInfo.original_faces} 人，结果检出 {faceInfo.result_faces} 人。{faceInfo.reason}
      {faceInfo.cosines && ' 各人余弦相似度 '+faceInfo.cosines.join('、')+'。'}
      {faceInfo.landmark_offset_percent && ' 五点平均位移（按图幅归一） '+faceInfo.landmark_offset_percent.join('%、')+'%。'}</Notice>}
  </Modal>;
}
