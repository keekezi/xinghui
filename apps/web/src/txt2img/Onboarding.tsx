// 画布空状态（三步说明 + 六个「试试这个」）与首次进入的三步高亮引导。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Btn } from '../components/controls';
import { STARTERS, categoryOf } from './library/index';
import type { PromptTemplate } from './library/index';
import { applyTemplate, setPrefs, setUi, t2i, toast } from './state';
import { Icon } from './ui';

const STEPS: readonly { title: string; desc: string }[] = [
  { title: '选模板或直接写', desc: '模板库里有按行业分好的提示词，套用后只改几个词' },
  { title: '填变量、定画幅', desc: '产品名、场景填进输入框，画幅按平台选' },
  { title: '点生成', desc: '一次 1–8 张，出来的图自动存进「我的资产」' },
];

/** 画布空状态：C 的 Canvas 在没有任务时渲染它 */
export function CanvasEmpty(): ReactNode {
  const [busy, setBusy] = useState('');
  const use = async (tpl: PromptTemplate) => {
    setBusy(tpl.id);
    try {
      if (await applyTemplate(tpl)) {
        setUi({ libraryOpen: false });
        // 有变量就先聚焦第一个变量输入框，没有才聚焦正文
        window.requestAnimationFrame(() => (document.querySelector<HTMLElement>('.t2i-vars input') ?? document.querySelector<HTMLElement>('#t2i-prompt'))?.focus({ preventScroll: true }));
      }
    } catch {
      toast('套用失败，请再点一次');
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="t2i-blank">
      <div className="t2i-blank-in">
        <h2 className="t2i-blank-title"><span>写一句话，出一张能用的商业配图</span></h2>
        <ol className="t2i-blank-steps">
          {STEPS.map((s, i) => (
            <li key={s.title} style={{ ['--i' as string]: i } as CSSProperties}>
              <b className="num">{i + 1}</b>
              <div><strong>{s.title}</strong><span>{s.desc}</span></div>
            </li>
          ))}
        </ol>
        {STARTERS.length > 0 && (
          <>
            <p className="t2i-blank-sub">试试这个</p>
            <div className="t2i-starters">
              {STARTERS.map((t, i) => (
                <button
                  key={t.id} type="button" className={`t2i-starter ${busy === t.id ? 'is-busy' : ''}`} style={{ ['--i' as string]: i } as CSSProperties}
                  disabled={!!busy} title={t.use} onClick={() => void use(t)}
                >
                  <span className="t2i-starter-cat">{categoryOf(t.id)?.name ?? '模板'}<em className="num">{t.ratio}</em></span>
                  <strong>{t.title}</strong>
                  <span className="t2i-starter-use">{t.use}</span>
                  <span className="t2i-starter-go">套用<Icon name="right" size={11} /></span>
                </button>
              ))}
            </div>
          </>
        )}
        <p className="t2i-blank-foot">
          <button type="button" onClick={() => setUi({ libraryOpen: true })}><Icon name="library" size={13} />打开模板库看全部</button>
          <span>也可以把图片拖进来或粘贴，当参考图</span>
        </p>
      </div>
    </div>
  );
}

const TOUR: readonly { target: string; title: string; desc: string }[] = [
  { target: 'library', title: '第 1 步：选模板', desc: '模板库按行业分好了类。点一条模板，提示词、变量和画幅会直接填进编辑器。' },
  { target: 'composer', title: '第 2 步：填变量', desc: '把产品名、场景这些词填进输入框。不填就用默认值，也能直接出图。' },
  { target: 'generate', title: '第 3 步：生成', desc: '点这里出图，也可以按 Ctrl/⌘ + Enter。出来的图自动存进「我的资产」。' },
];

interface Box { x: number; y: number; w: number; h: number }

/** 找到这一步要高亮的元素（同名的取第一个看得见的） */
function findTarget(name: string): Box | null {
  const nodes = document.querySelectorAll<HTMLElement>(`.t2i [data-tour="${name}"]`);
  for (const n of nodes) {
    // 收起的抽屉（visibility: hidden）仍有尺寸，不能当目标
    if (window.getComputedStyle(n).visibility === 'hidden') continue;
    const r = n.getBoundingClientRect();
    if (r.width > 8 && r.height > 8 && r.bottom > 0 && r.right > 0 && r.left < window.innerWidth && r.top < window.innerHeight) {
      const x = Math.max(6, r.left - 6), y = Math.max(6, r.top - 6);
      return { x, y, w: Math.min(window.innerWidth - 6, r.right + 6) - x, h: Math.min(window.innerHeight - 6, r.bottom + 6) - y };
    }
  }
  return null;
}

/** 首次进入的三步高亮引导：可跳过，只出现一次 */
export function OnboardingTour(): ReactNode {
  const ready = t2i.use((s) => s.ready);
  const onboarded = t2i.use((s) => s.prefs.onboarded);
  const tab = t2i.use((s) => s.tab);
  const dialog = t2i.use((s) => s.dialog);
  const hasJobs = t2i.use((s) => s.jobs.length > 0);
  const [step, setStep] = useState(0);
  const [box, setBox] = useState<Box | null>(null);
  const [armed, setArmed] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  /** 引导层自己在视口里的位置。外层有 transform 时 position: fixed 是相对那一层算的，不减掉这个偏移高亮框会整体错位 */
  const [origin, setOrigin] = useState({ x: 0, y: 0 });
  const show = ready && !onboarded && tab === 'create' && !dialog && !hasJobs;

  // 等页面入场动画走完再出现
  useEffect(() => {
    if (!show) { setArmed(false); return; }
    const t = window.setTimeout(() => setArmed(true), 900);
    return () => window.clearTimeout(t);
  }, [show]);

  const measure = useCallback(() => {
    setBox(findTarget(TOUR[step]!.target));
    const r = host.current?.getBoundingClientRect();
    if (r) setOrigin((o) => (o.x === r.left && o.y === r.top ? o : { x: r.left, y: r.top }));
  }, [step]);
  useLayoutEffect(() => {
    if (!armed) return;
    measure();
    const t = window.setInterval(measure, 400);
    window.addEventListener('resize', measure);
    return () => { window.clearInterval(t); window.removeEventListener('resize', measure); };
  }, [armed, measure]);

  const done = useCallback(() => setPrefs({ onboarded: true }), []);
  useEffect(() => {
    if (!armed) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); done(); } };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, [armed, done]);

  if (!show || !armed) return null;
  const s = TOUR[step]!;
  const last = step === TOUR.length - 1;
  const vw = window.innerWidth, vh = window.innerHeight;
  const b = box ?? { x: vw / 2 - 1, y: vh / 2 - 1, w: 2, h: 2 };
  // 说明卡片放在高亮框旁边空间最大的一侧
  const cardW = Math.min(320, vw - 24), cardH = 190;
  const spaces = [
    { side: 'right', room: vw - (b.x + b.w) }, { side: 'left', room: b.x },
    { side: 'bottom', room: vh - (b.y + b.h) }, { side: 'top', room: b.y },
  ];
  const fit = spaces.find((p) => ((p.side === 'right' || p.side === 'left') ? p.room >= cardW + 28 : p.room >= cardH + 20))?.side ?? 'center';
  const clampX = (x: number) => Math.max(12, Math.min(vw - cardW - 12, x));
  const clampY = (y: number) => Math.max(12, Math.min(vh - cardH - 12, y));
  const pos =
    fit === 'right' ? { left: b.x + b.w + 16, top: clampY(b.y) }
    : fit === 'left' ? { left: b.x - cardW - 16, top: clampY(b.y) }
    : fit === 'bottom' ? { left: clampX(b.x + b.w / 2 - cardW / 2), top: b.y + b.h + 14 }
    : fit === 'top' ? { left: clampX(b.x + b.w / 2 - cardW / 2), top: b.y - cardH - 14 }
    : { left: clampX(vw / 2 - cardW / 2), top: clampY(vh / 2 - cardH / 2) };

  return (
    <div className="t2i-tour" ref={host} role="dialog" aria-modal="false" aria-label="新手引导">
      {/* 高亮框：四周压暗，框自己滑到下一步的位置 */}
      <div className="t2i-tour-hole" style={{ left: b.x - origin.x, top: b.y - origin.y, width: b.w, height: b.h }} />
      <div className="t2i-tour-card" key={step} style={{ left: pos.left - origin.x, top: pos.top - origin.y, width: cardW }}>
        <span className="t2i-tour-dots" aria-hidden="true">{TOUR.map((_, i) => <i key={i} className={i === step ? 'is-on' : ''} />)}</span>
        <strong>{s.title}</strong>
        <p>{s.desc}</p>
        <div className="t2i-tour-acts">
          <button type="button" className="t2i-tour-skip" onClick={done}>跳过引导</button>
          {step > 0 && <Btn onClick={() => setStep(step - 1)}>上一步</Btn>}
          <Btn variant="primary" onClick={() => (last ? done() : setStep(step + 1))}>{last ? '知道了，开始用' : '下一步'}</Btn>
        </div>
      </div>
    </div>
  );
}
