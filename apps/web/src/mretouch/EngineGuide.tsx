// 本机引擎用不了时的引导卡、很慢时的提示条（方案 1.3）。
// 引导卡：看片台的侧栏位（宽屏在照片右边、窄屏在照片下面，不压照片），写明原因和下一步（用模型修图 / 去配置生图模型 / 联系管理员 / 没有服务端）。
// 提示条：看片台右下，可关闭；「不再提示」记在本机（xh.mretouch.slowHintOff）。
import { useState, type ReactNode } from 'react';
import { diagnostics } from '../engine';
import { openSettings } from '../shell';
import { toast } from '../state';
import { Btn } from '../components/controls';
import { capStore, closeSlowHint, dismissSlowHint, serviceStore, useCapability } from './capability';
import { mr, setMode } from './store';
import { openRail } from './ModelStage';

/** 把焦点移到模型修图栏的第一项（窄屏先打开抽屉） */
export function focusRail() {
  openRail(true);
  window.setTimeout(() => {
    // 栏里第一个能操作的控件（窄屏的把手在前面，但宽屏时是隐藏的，所以只在栏的正文里找）
    const body = document.querySelector<HTMLElement>('.mr-railbox .mr-rail-body');
    const el = body?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)');
    el?.focus();
  }, 60);
}

async function copyDiag() {
  const text = JSON.stringify(diagnostics(), null, 2);
  try {
    await navigator.clipboard.writeText(text);
    toast('诊断信息已复制');
  } catch {
    toast('没能写进剪贴板，可以在命令面板里用「复制诊断信息」');
  }
}

/** 引导卡。只在 failed 时出现；点过「用模型修图」或已经有任务、成片后收起 */
export function EngineGuide(): ReactNode {
  const cap = useCapability();
  const service = mr.use((s) => s.service);
  const asked = serviceStore.use((s) => s.asked);
  const admin = serviceStore.use((s) => s.admin);
  const [hidden, setHidden] = useState(false);
  if (cap.local !== 'failed' || hidden) return null;

  let body: ReactNode;
  if (asked && !service) {
    body = <p className="mr-guide-line">当前页面也没有连接星绘服务，暂时无法修图。请用 <b>npm start</b> 启动的地址打开，或联系管理员。</p>;
  } else if (service && !service.configured) {
    body = (
      <>
        <p className="mr-guide-line">可以改用模型修图：把照片交给生图模型来修。</p>
        <div className="mr-guide-act">
          {admin ? (
            <Btn variant="primary" className="mr-guide-config" onClick={() => openSettings('models')}>去配置生图模型</Btn>
          ) : (
            <p className="mr-guide-note">生图还没有配置，请联系管理员。</p>
          )}
        </div>
      </>
    );
  } else {
    body = (
      <>
        <p className="mr-guide-line">可以改用模型修图：把照片交给生图模型来修。</p>
        <p className="mr-guide-sub">照片会发送给生图服务，按张计费，一张约半分钟。</p>
        <div className="mr-guide-act">
          <Btn
            variant="primary"
            className="mr-guide-go"
            onClick={() => {
              if (mr.get().mode !== 'model') setMode('model', { forced: true });
              setHidden(true);
              focusRail();
            }}
          >
            用模型修图
          </Btn>
        </div>
      </>
    );
  }

  return (
    <div className="mr-guide" role="region" aria-label="本机修图不可用">
      <h3 className="mr-guide-title">这台电脑跑不了本机修图</h3>
      <p className="mr-guide-why">
        {/* 原因码（gpu-no-webgl2 这类）只给开发看：放在悬停提示和「复制诊断信息」里，正文只写人话 */}
        <span title={cap.code ? `原因码：${cap.code}` : undefined}>原因：{cap.note}</span>
        <button type="button" className="mr-link" title={cap.code ? `原因码 ${cap.code}，连同浏览器与显卡信息一起复制` : '连同浏览器与显卡信息一起复制'} onClick={() => void copyDiag()}>复制诊断信息</button>
      </p>
      {body}
    </div>
  );
}

/** 很慢的提示条：本机修图模式下才出现 */
export function SlowHint(): ReactNode {
  const cap = useCapability();
  const off = mr.use((s) => s.slowHintOff);
  const closed = capStore.use((s) => s.slowHintClosed);
  const mode = mr.use((s) => s.mode);
  if (cap.local !== 'slow' || off || closed || mode !== 'local') return null;
  return (
    <div className="mr-slow" role="status">
      <p>这台电脑没有显卡加速，本机修图会比较慢。也可以改用模型修图。</p>
      <div className="mr-slow-act">
        <Btn variant="primary" className="mr-slow-go" onClick={() => { setMode('model'); closeSlowHint(); }}>改用模型修图</Btn>
        <Btn variant="quiet" className="mr-slow-off" onClick={dismissSlowHint}>不再提示</Btn>
      </div>
      <button type="button" className="mr-slow-x" aria-label="关闭" onClick={closeSlowHint}>×</button>
    </div>
  );
}
