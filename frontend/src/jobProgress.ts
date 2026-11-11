import type { JobStatus } from './types';

export type JobProgressState = {
  active: boolean;
  value: number | null;
  stage: number;
  label: string;
  description: string;
};

// The backend reports workflow milestones (5 / 15 / 95 / 100), not provider token progress.
// Keep those values visible without a timer inventing intermediate completion.
export function jobProgressState(status: JobStatus, progress = 0): JobProgressState {
  const value = Number.isFinite(progress) ? Math.min(99, Math.max(0, Math.round(progress))) : 0;
  if (status === 'queued') return { active: true, value: 0, stage: -1, label: '等待修图', description: '照片已进入队列，轮到后自动开始。' };
  if (status === 'processing') {
    if (value >= 95) return { active: true, value, stage: 2, label: '保存并检查结果', description: '照片正在取回并检查，保存完成后即可审片。' };
    if (value >= 15) return { active: true, value, stage: 1, label: '正在生成', description: '正在处理照片的光影与细节，请稍候。' };
    return { active: true, value, stage: 0, label: '准备照片', description: '正在检查原片和本次修图要求。' };
  }
  if (status === 'succeeded') return { active: false, value: 100, stage: 3, label: '生成完成', description: '照片已保存，可以放大查看细节并审片。' };
  if (status === 'unknown') return { active: false, value: null, stage: -1, label: '结果待核实', description: '任务结果正在核实，请勿重复提交同一张照片。' };
  if (status === 'cancelled') return { active: false, value: null, stage: -1, label: '任务已取消', description: '本次任务已停止。' };
  return { active: false, value: null, stage: -1, label: '生成失败', description: '本次未生成可用结果，请查看任务详情。' };
}

export function elapsedSeconds(createdAt: string | null | undefined, now: number): number | null {
  if (!createdAt) return null;
  const created = Date.parse(createdAt);
  return Number.isFinite(created) && Number.isFinite(now) ? Math.max(0, Math.floor((now - created) / 1000)) : null;
}

export function formatElapsed(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return total + '秒';
  if (total < 3600) return Math.floor(total / 60) + '分' + String(total % 60).padStart(2, '0') + '秒';
  return Math.floor(total / 3600) + '小时' + String(Math.floor(total % 3600 / 60)).padStart(2, '0') + '分';
}
