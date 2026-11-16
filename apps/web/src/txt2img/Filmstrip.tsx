// 暗房版底片条：最近 30 张缩略图横排，点一张进大图；右端是队列、今日用量、容量三个读数。
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import type { AssetMeta } from './types';
import { openDialog, setTab, t2i } from './state';
import { useNear } from './AssetCard';
import { useThumbUrl } from './urls';
import { QueueBadge } from './QueuePanel';
import { bytesText, timeText } from './ui';
import './canvas.css';

const RECENT = 30;

function Frame({ asset, fresh }: { asset: AssetMeta; fresh: boolean }): ReactNode {
  const [ref, near] = useNear<HTMLButtonElement>();
  const url = useThumbUrl(near ? asset.id : null);
  return (
    <button
      ref={ref} type="button" className={`t2i-film-frame ${fresh ? 'is-fresh' : ''} ${asset.favorite ? 'is-fav' : ''}`}
      title={`${asset.title} · ${timeText(asset.createdAt)}`} aria-label={`看大图：${asset.title}`}
      onClick={() => openDialog({ type: 'viewer', assetId: asset.id, scope: 'assets' })}
    >
      {url ? <img src={url} alt="" draggable={false} /> : <span className="t2i-film-ph" />}
    </button>
  );
}

export function Filmstrip(): ReactNode {
  const assets = t2i.use((s) => s.assets);
  const today = t2i.use((s) => s.today.ok);
  const storage = t2i.use((s) => s.storage);
  const recent = useMemo(() => {
    const out: AssetMeta[] = [];
    for (const a of assets) {
      if (a.trashedAt) continue;
      out.push(a);
      if (out.length >= RECENT) break;
    }
    return out;
  }, [assets]);
  const ratio = storage.quota > 0 ? storage.usage / storage.quota : 0;
  const now = Date.now();

  return (
    <div className="t2i-film" aria-label="最近的图">
      <div className="t2i-film-track">
        {recent.length === 0 && <span className="t2i-film-empty">出的图会排在这里</span>}
        {recent.map((a) => <Frame key={a.id} asset={a} fresh={now - a.createdAt < 4000} />)}
        {recent.length >= RECENT && <button type="button" className="t2i-film-more" onClick={() => setTab('assets')}>全部资产</button>}
      </div>
      <div className="t2i-film-reads">
        <QueueBadge />
        <button type="button" className="t2i-film-read" title="看用量" onClick={() => setTab('usage')}>今日 <b className="num">{today}</b> 张</button>
        <button type="button" className={`t2i-film-read ${ratio > 0.8 ? 'is-warn' : ''}`} title="容量、清理与备份" onClick={() => openDialog({ type: 'storage' })}>
          <span className="t2i-film-meter" aria-hidden="true"><i style={{ transform: `scaleX(${Math.min(1, Math.max(0.02, ratio))})` }} /></span>
          <span className="num">{bytesText(storage.assetBytes)}</span>
        </button>
      </div>
    </div>
  );
}
