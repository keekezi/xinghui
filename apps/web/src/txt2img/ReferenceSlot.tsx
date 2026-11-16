// 参考图：拖入、点选、粘贴（粘贴和整页拖入由 Workbench 接）。只放一张，显示缩略图、尺寸、移除。
import { useEffect, useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import { setReference, t2i, toast } from './state';
import { Icon, IconBtn } from './ui';

/** 从一次拖放或粘贴里挑出第一张图片 */
export function firstImage(list: FileList | DataTransferItemList | null | undefined): File | null {
  if (!list) return null;
  for (let i = 0; i < list.length; i++) {
    const it = list[i]!;
    if (it instanceof File) { if (it.type.startsWith('image/')) return it; continue; }
    if (it.kind === 'file' && it.type.startsWith('image/')) { const f = it.getAsFile(); if (f) return f; }
  }
  return null;
}

/** 把一个文件设为参考图；读不出来时用提示条说明 */
export async function putReference(file: Blob, name?: string): Promise<void> {
  try {
    await setReference(file, name ?? (file instanceof File ? file.name : '粘贴的图片'));
  } catch {
    toast('这张图片读不出来，换一张 JPG 或 PNG 试试');
  }
}

/** 参考图的预览地址：跟着 blob 建，换图或卸载时释放 */
export function useRefUrl(): string | null {
  const blob = t2i.use((s) => s.draft.reference?.blob ?? null);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) { setUrl(null); return; }
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url;
}

export function ReferenceSlot(): ReactNode {
  const ref = t2i.use((s) => s.draft.reference);
  const url = useRefUrl();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);

  const drop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(false);
    const f = firstImage(e.dataTransfer.files);
    if (f) void putReference(f);
    else toast('只能放图片');
  };

  return (
    <div
      className={`t2i-ref ${ref ? 'has-image' : ''} ${over ? 'is-over' : ''}`}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)} onDrop={drop}
    >
      <input
        ref={input} type="file" accept="image/*" hidden
        onChange={(e) => { const f = e.target.files?.[0]; if (f) void putReference(f); e.target.value = ''; }}
      />
      {ref ? (
        <div className="t2i-ref-card" key={url ?? 'x'}>
          <button type="button" className="t2i-ref-thumb" onClick={() => input.current?.click()} title="换一张参考图">
            {url && <img src={url} alt="参考图" draggable={false} />}
          </button>
          <div className="t2i-ref-info">
            <span className="t2i-ref-name" title={ref.name}>{ref.name}</span>
            <span className="t2i-ref-size num">{ref.width}×{ref.height}</span>
            <span className="t2i-badge is-accent">参考图模式</span>
          </div>
          <IconBtn icon="trash" label="移除参考图" onClick={() => void setReference(null)} />
        </div>
      ) : (
        <button type="button" className="t2i-ref-drop" onClick={() => input.current?.click()}>
          <Icon name="upload" size={18} />
          <span>拖入、点选或粘贴一张图</span>
          <em>模型会参照它来画。不放就是纯文字出图</em>
        </button>
      )}
    </div>
  );
}
