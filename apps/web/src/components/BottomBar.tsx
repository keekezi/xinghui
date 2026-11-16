// 底栏：人物开关、强度滑杆、分屏对比、修图单、更多调整。
import { baseline, openPanel, setStrength, snapshot, store, togglePerson, toggleSplit, toggleZoom } from '../state';
import { Btn, Slider } from './controls';

export function BottomBar() {
  const strength = store.use((s) => s.strength);
  const personOn = store.use((s) => s.personOn);
  const split = store.use((s) => s.split);
  const zoomed = store.use((s) => s.zoomed);
  const panel = store.use((s) => s.panel);
  return (
    <footer className="bar">
      <div className="bar-l">
        <button type="button" className={`person ${personOn ? 'is-on' : ''}`} onClick={togglePerson} aria-pressed={personOn} title="点一下，这个人不修">
          <span className="person-face" />
          人物 1
          <i className="person-check" />
        </button>
      </div>

      <div className="bar-c">
        <span className="bar-label">强度</span>
        <Slider label="强度" value={strength} onStart={snapshot} onChange={setStrength} onReset={() => setStrength(baseline().strength)} />
        <span className="bar-value num">{strength}</span>
      </div>

      <div className="bar-r">
        <Btn variant="quiet" active={split} onClick={toggleSplit} title="分屏对比（C）">
          <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><rect x="2.5" y="3.5" width="15" height="13" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M10 2v16" stroke="currentColor" strokeWidth="1.4" /></svg>
          <span className="btn-text">对比</span>
        </Btn>
        <Btn variant="quiet" active={zoomed} onClick={toggleZoom} title="放大看细节（Z）">
          <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M13 13l4.5 4.5M6.5 8.5h4M8.5 6.5v4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
          <span className="btn-text">放大</span>
        </Btn>
        <Btn variant="quiet" active={panel === 'sheet'} onClick={() => openPanel('sheet')} title="看看这张照片修了什么">
          <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M5 2.5h10v15l-2.5-1.6L10 17.5l-2.5-1.6L5 17.5z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" /><path d="M7.5 7h5M7.5 10.5h5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
          <span className="btn-text">修图单</span>
        </Btn>
        <Btn variant="quiet" active={panel === 'drawer'} onClick={() => openPanel('drawer')} title="更多调整">
          <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M3 6h7M14 6h3M3 14h3M10 14h7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /><circle cx="12" cy="6" r="2" fill="none" stroke="currentColor" strokeWidth="1.4" /><circle cx="8" cy="14" r="2" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
          <span className="btn-text">更多调整</span>
        </Btn>
      </div>
    </footer>
  );
}
