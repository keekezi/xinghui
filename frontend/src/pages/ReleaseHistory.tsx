import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { uiText, useLanguage } from '../i18n';
import { currentRelease, releaseHistory, useReleaseReadState, type ReleaseEntry } from '../releaseHistory';
import { PageHeading } from '../ui';
import '../release-history.css';

function ReleaseCard({ release, read, onRead }: { release: ReleaseEntry; read: boolean; onRead: () => void }) {
  const [open, setOpen] = useState(false);
  const panelId = `release-details-${release.id}`;
  return <article id={`release-${release.id}`} className="xh-release-card" tabIndex={-1} aria-labelledby={`release-title-${release.id}`}>
    <div className="xh-release-line"><span className="xh-release-label">{uiText(release.label)}</span>{release.id === currentRelease.id && <span className="xh-release-current">{uiText('当前版本')}</span>}<time dateTime={release.date}>{release.date}</time></div>
    <h2 id={`release-title-${release.id}`}>{!read && <span className="xh-release-dot" role="img" aria-label={uiText('未读更新')} />}{uiText(release.title)}</h2>
    <p className="xh-release-summary">{uiText(release.summary)}</p>
    <button className="xh-release-disclosure" aria-expanded={open} aria-controls={panelId} onClick={() => { setOpen(!open); if (!open) onRead(); }}>
      <span>{uiText(open ? '收起详情' : release.initial ? '查看首次上线完整功能' : '查看更新详情')}{!open && <small> · {release.points.length} {uiText('项')}</small>}</span><ChevronDown size={17} aria-hidden className={open ? 'is-open' : ''} />
    </button>
    <div id={panelId} className={`xh-release-details ${open ? 'is-open' : ''}`} aria-hidden={!open} inert={!open}>
      <div><ul className={release.initial ? 'xh-release-initial' : ''}>{release.points.map(point => <li key={point.title}><h3>{uiText(point.title)}</h3><p>{uiText(point.body)}</p></li>)}</ul>{release.releaseId && <p className="xh-release-build">{uiText('发布编号')} <code>{release.releaseId}</code></p>}</div>
    </div>
  </article>;
}

export function ReleaseHistory({ userId, initialVersion = '' }: { userId: number; initialVersion?: string }) {
  useLanguage();
  const { readIds, unreadCount, markRead } = useReleaseReadState(userId);
  const [activeId, setActiveId] = useState(currentRelease.id);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const target = useRef<{ id: string; top: number; arrived: boolean } | null>(null);
  const navigate = useCallback((id: string) => {
    if (!releaseHistory.some(release => release.id === id)) return;
    const card = document.getElementById(`release-${id}`);
    if (!card) return;
    const topbar = document.querySelector('.topbar')?.getBoundingClientRect().bottom || 76;
    const top = Math.max(0, Math.min(document.documentElement.scrollHeight - window.innerHeight, window.scrollY + card.getBoundingClientRect().top - topbar - 20));
    target.current = { id, top, arrived: true };
    setActiveId(id);
    setPreviewId(null);
    window.scrollTo({ top, behavior: 'instant' });
    card.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (initialVersion) navigate(initialVersion);
  }, [initialVersion, navigate]);

  useEffect(() => {
    let frame = 0;
    const paint = () => {
      frame = 0;
      const cards = root.current?.querySelectorAll<HTMLElement>('.xh-release-card');
      if (!cards?.length) return;
      const top = (document.querySelector('.topbar')?.getBoundingClientRect().bottom || 76) + 50;
      let id = cards[0].id.slice(8);
      for (const card of cards) if (card.getBoundingClientRect().top <= top) id = card.id.slice(8);
      if (target.current && Math.abs(window.scrollY - target.current.top) < 2) id = target.current.id;
      else if (target.current?.arrived) target.current = null;
      setActiveId(id);
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(paint); };
    const resume = () => { target.current = null; schedule(); };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    if (root.current) observer?.observe(root.current);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    window.addEventListener('wheel', resume, { passive: true });
    window.addEventListener('touchstart', resume, { passive: true });
    schedule();
    return () => {
      window.cancelAnimationFrame(frame); observer?.disconnect();
      window.removeEventListener('scroll', schedule); window.removeEventListener('resize', schedule);
      window.removeEventListener('wheel', resume); window.removeEventListener('touchstart', resume);
    };
  }, []);

  const preview = releaseHistory.find(release => release.id === previewId);
  return <main className="page page-enter xh-release-history" ref={root}>
    <PageHeading eyebrow="星绘-image · 产品更新" title="迭代记录" description="按版本查看星绘的功能更新与问题修复。" actions={<span className="xh-release-current-date">{uiText('当前更新')} · {currentRelease.date}</span>} />
    <div className="xh-release-reading"><span aria-live="polite">{unreadCount ? `${uiText('未读更新')} ${unreadCount} ${uiText('条')}` : uiText('全部更新已读')}</span><p>{uiText('展开详情后标为已读；已读记录按账号保存在本浏览器。')}</p></div>
    <div className="xh-release-timeline">
      <nav className="xh-release-rail" aria-label={uiText('按版本浏览迭代记录')} onMouseLeave={() => setPreviewId(null)} onKeyDown={event => {
        const links = Array.from(event.currentTarget.querySelectorAll<HTMLAnchorElement>('a'));
        const index = links.indexOf(event.target as HTMLAnchorElement);
        if (event.key === 'Escape') { setPreviewId(null); return; }
        const next = { ArrowUp: Math.max(0, index - 1), ArrowDown: Math.min(links.length - 1, index + 1), Home: 0, End: links.length - 1 }[event.key];
        if (index >= 0 && next !== undefined) { event.preventDefault(); links[next].focus(); }
      }}>
        {releaseHistory.map(release => <a key={release.id} href={`#/app/releases?version=${release.id}`} className="xh-release-tick" aria-controls={`release-${release.id}`} aria-current={activeId === release.id ? 'location' : undefined} aria-label={`${release.date} ${uiText(release.title)}`} aria-describedby={previewId === release.id ? 'xh-release-preview' : undefined} onFocus={() => setPreviewId(release.id)} onBlur={() => setPreviewId(null)} onPointerEnter={event => { if (event.pointerType !== 'touch') setPreviewId(release.id); }} onClick={event => {
          if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault(); event.stopPropagation();
          window.history.replaceState(window.history.state, '', `#/app/releases?version=${release.id}`);
          navigate(release.id);
        }}><span className="xh-release-tick-line" /><small>{release.date.slice(5).replace('-', '/')}</small>{!readIds.has(release.id) && <span className="xh-release-dot" aria-hidden />}</a>)}
        {preview && <div className="xh-release-preview" id="xh-release-preview" role="tooltip"><span>{uiText(preview.label)}</span><strong>{uiText(preview.title)}</strong><p>{uiText(preview.summary)}</p></div>}
      </nav>
      <div className="xh-release-list">{releaseHistory.map(release => <ReleaseCard key={release.id} release={release} read={readIds.has(release.id)} onRead={() => markRead(release.id)} />)}</div>
    </div>
  </main>;
}
