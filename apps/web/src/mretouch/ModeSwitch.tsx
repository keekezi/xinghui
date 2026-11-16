// 「本机修图 / 模型修图」分段开关（方案 1.1–1.3）。放在风格栏顶部，两套外观共用。
// 引擎用不了、由系统切到模型修图时（mr.modeForced），本机那一侧置灰，悬停说明原因。
import type { ReactNode } from 'react';
import { Segmented } from '../components/controls';
import { store } from '../state';
import { mr, setMode } from './store';
import type { GuardLevel, RetouchMode } from './types';
import './mretouch.css';

export const MODE_LINE: Record<RetouchMode, string> = {
  local: '在这台电脑上修，不上传、不花钱、不动脸。',
  model: '交给生图模型精修或改造。照片要发出去，按张计费，一张约半分钟。',
};

export function ModeSwitch(): ReactNode {
  const mode = mr.use((s) => s.mode);
  const forced = mr.use((s) => s.modeForced);
  const engineNote = store.use((s) => s.engineNote);
  const engineCode = store.use((s) => s.engineCode);
  // 正文只写人话；原因码只放在悬停提示里（引导卡的「复制诊断信息」里也有）
  const why = forced ? (engineNote ?? '这台电脑不支持图形加速，本机修图用不了') : undefined;
  const tip = forced ? `本机修图用不了：${why}${engineCode ? `（原因码 ${engineCode}）` : ''}` : undefined;
  return (
    <div className={`mr-mode${forced ? ' is-forced' : ''}`} data-mode={mode}>
      <div className="mr-mode-seg" title={tip}>
        <Segmented<RetouchMode>
          label="修图方式"
          value={mode}
          options={[
            { id: 'local', label: '本机修图', disabled: forced, title: tip },
            { id: 'model', label: '模型修图' },
          ]}
          onChange={(m) => setMode(m)}
        />
      </div>
      <p className="mr-mode-line" key={mode}>
        {forced ? <span className="mr-mode-why">{why}。</span> : null}
        {MODE_LINE[mode]}
      </p>
    </div>
  );
}

export const GUARD_TEXT: Record<GuardLevel, string> = {
  consistent: '与原片一致',
  review: '有出入，请复核',
  mismatch: '出入明显',
  unknown: '没找到人脸，请自己核对',
  na: '非人像，不做脸部比对',
};

/**
 * 把关色点（方案 4.2）。各包共用：看片台徽标、版本条、胶片条角标。
 * reshape 为真（按要求改了脸型或身材）时，mismatch 用中性色，不标红（定稿第 2 条）。
 */
export function GuardDot({ level, reshape = false, label }: { level: GuardLevel; reshape?: boolean; label?: boolean }): ReactNode {
  const neutral = reshape && (level === 'mismatch' || level === 'review');
  const text = neutral ? '按你的要求改了脸型 / 身材，请在特写里确认效果' : GUARD_TEXT[level];
  return (
    <span className={`mr-dot is-${level}${neutral ? ' is-reshape' : ''}`} title={label ? undefined : text}>
      <i aria-hidden="true" />
      {label ? <span className="mr-dot-text">{text}</span> : <span className="mr-sr">{text}</span>}
    </span>
  );
}
