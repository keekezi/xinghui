// 「更多调整」抽屉：平时不用打开。五根滑杆，双击任意一根回到默认（这张照片的规则配方；还没算出来时是界面默认值）。
// 「轮廓」引擎还不支持：标成「即将支持」并禁用，不假装有效。
import { baseline, closePanel, DEFAULT_ADJUST, resetAll, setAdjust, snapshot, store, type Adjust } from '../state';
import { Btn, Slider } from './controls';

const ROWS: { key: keyof Adjust; name: string; note: string; soon?: boolean }[] = [
  { key: 'even', name: '匀肤', note: '把色块匀开，不碰毛孔纹理' },
  { key: 'blemish', name: '祛瑕', note: '只去临时的痘印，痣留着' },
  { key: 'light', name: '补光', note: '眼窝、鼻下、面部中轴' },
  { key: 'glow', name: '柔光', note: '高光处一层很薄的光晕' },
  { key: 'shape', name: '轮廓', note: '默认是 0：不动脸型', soon: true },
];

export function Drawer() {
  const open = store.use((s) => s.panel === 'drawer');
  const adjust = store.use((s) => s.adjust);
  const live = store.use((s) => !!s.photo && s.engine === 'ready');
  const rule = store.use((s) => s.auto.rule);
  const base = rule ? rule.adjust : DEFAULT_ADJUST;
  return (
    <aside className={`drawer ${open ? 'is-open' : ''}`} aria-hidden={!open} aria-label="更多调整">
      <header className="panel-head">
        <h2>更多调整</h2>
        <button type="button" className="x" onClick={closePanel} aria-label="关闭" tabIndex={open ? 0 : -1}>×</button>
      </header>
      <div className="drawer-body">
        {ROWS.map((r, i) => (
          <div className="adj" key={r.key} style={{ transitionDelay: open ? `${0.08 + i * 0.05}s` : '0s' }}>
            <div className="adj-top">
              <span className="adj-name">
                {r.name}
                {r.soon && <em className="soon">即将支持</em>}
              </span>
              <span className={`adj-val num ${adjust[r.key] !== base[r.key] ? 'is-changed' : ''}`}>{adjust[r.key]}</span>
            </div>
            <Slider label={r.name} value={adjust[r.key]} onStart={snapshot} onChange={(v) => setAdjust(r.key, v)} onReset={() => setAdjust(r.key, r.key === 'shape' ? DEFAULT_ADJUST.shape : baseline().adjust[r.key])} disabled={r.soon} />
            <p className="adj-note">{r.note}</p>
          </div>
        ))}
      </div>
      <footer className="drawer-foot">
        <Btn onClick={resetAll} tabIndex={open ? 0 : -1}>恢复默认</Btn>
        {!live && <p>设计稿阶段，这几根滑杆只有补光和柔光会在画面上示意。</p>}
      </footer>
    </aside>
  );
}
