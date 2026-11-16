// 对比：并排，或分屏滑杆（拖中间的把手）。a、b 是资产 id；b 也可以写成「ref:<参考图 id>」，拿这张图和它的参考图比。
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { Segmented } from '../components/controls';
import type { Id } from './types';
import { closeDialog, t2i } from './state';
import { getRef } from './db';
import { useImageUrl } from './urls';
import { Dialog, Icon, IconBtn } from './ui';
import './canvas.css';

const MODES = [{ id: 'split', label: '分屏' }, { id: 'side', label: '并排' }] as const;
type Mode = (typeof MODES)[number]['id'];

interface Side { url: string | null; title: string; sub: string }

/** 一侧的图：资产走底座的地址缓存；参考图自己读、自己回收 */
function useSide(id: Id): Side {
  const isRef = id.startsWith('ref:');
  const asset = t2i.use((s) => (isRef ? undefined : s.assets.find((a) => a.id === id)));
  const img = useImageUrl(isRef ? null : id);
  const [ref, setRef] = useState<{ url: string; width: number; height: number } | null>(null);
  useEffect(() => {
    if (!isRef) return;
    let url = '';
    let dead = false;
    getRef(id.slice(4)).then((r) => {
      if (dead || !r) return;
      url = URL.createObjectURL(r.blob);
      setRef({ url, width: r.width, height: r.height });
    }).catch(() => { /* 参考图读不到就留空 */ });
    return () => { dead = true; if (url) URL.revokeObjectURL(url); };
  }, [id, isRef]);
  if (isRef) return { url: ref?.url ?? null, title: '参考图', sub: ref ? `${ref.width}×${ref.height}` : '读取中' };
  return { url: img.url, title: asset?.title || '已删除的图', sub: asset ? `${asset.width}×${asset.height}` : '' };
}

export function Compare({ a, b, onClose }: { a: Id; b: Id; onClose?: () => void }): ReactNode {
  const [mode, setMode] = useState<Mode>('split');
  const [swap, setSwap] = useState(false);
  const [cut, setCut] = useState(0.5);
  const [dragging, setDragging] = useState(false);
  const left = useSide(swap ? b : a);
  const right = useSide(swap ? a : b);
  const box = useRef<HTMLDivElement>(null);

  const at = (e: ReactPointerEvent) => {
    const r = box.current?.getBoundingClientRect();
    if (r && r.width > 0) setCut(Math.max(0.02, Math.min(0.98, (e.clientX - r.left) / r.width)));
  };
  const key = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowLeft') { setCut((c) => Math.max(0.02, c - 0.05)); e.stopPropagation(); }
    else if (e.key === 'ArrowRight') { setCut((c) => Math.min(0.98, c + 0.05)); e.stopPropagation(); }
  };

  return (
    <Dialog title="对比" size="full" className="t2i-compare" onClose={onClose ?? closeDialog}>
      <div className="t2i-cmp">
        <div className="t2i-cmp-bar">
          <Segmented label="对比方式" value={mode} options={MODES} onChange={setMode} />
          <IconBtn icon="compare" label="左右对调" active={swap} onClick={() => setSwap((v) => !v)} />
          <span className="t2i-cmp-hint">{mode === 'split' ? '拖中间的把手，或按 ← →' : '两张并排，各自完整显示'}</span>
        </div>
        {mode === 'split' ? (
          <div
            ref={box} className={`t2i-cmp-split ${dragging ? 'is-dragging' : ''}`} style={{ ['--cut' as string]: `${cut * 100}%` } as CSSProperties}
            onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); setDragging(true); at(e); }}
            onPointerMove={(e) => { if (dragging) at(e); }}
            onPointerUp={() => setDragging(false)} onPointerCancel={() => setDragging(false)}
          >
            {right.url ? <img className="t2i-cmp-img" src={right.url} alt={right.title} draggable={false} /> : <span className="t2i-cmp-wait" />}
            {left.url && <img className="t2i-cmp-img is-top" src={left.url} alt={left.title} draggable={false} />}
            <span className="t2i-cmp-tag is-left">{left.title}<small className="num">{left.sub}</small></span>
            <span className="t2i-cmp-tag is-right">{right.title}<small className="num">{right.sub}</small></span>
            <div className="t2i-cmp-handle" role="slider" tabIndex={0} aria-label="分屏位置" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(cut * 100)} onKeyDown={key}>
              <span><Icon name="left" size={12} /><Icon name="right" size={12} /></span>
            </div>
          </div>
        ) : (
          <div className="t2i-cmp-side">
            {[left, right].map((s, i) => (
              <figure key={i}>
                {s.url ? <img src={s.url} alt={s.title} draggable={false} /> : <span className="t2i-cmp-wait" />}
                <figcaption>{s.title}<small className="num">{s.sub}</small></figcaption>
              </figure>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}
