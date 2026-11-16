// 消耗提示：「消耗 N 积分」。账号系统关着时不渲染任何东西（现有界面和测试不受影响）。
// 余额不够时变成提醒色，但不禁用按钮：点了会弹「积分不够」卡片，告诉还差多少、去哪补。
import type { ReactNode } from 'react';
import { account } from './store';
import './account.css';

export function CreditCost({ credits, unit, inline, className = '' }: { credits: number; /** 多张时附带写每张的单价 */ unit?: number; /** 放在按钮里面时用紧凑样式 */ inline?: boolean; className?: string }): ReactNode {
  const enabled = account.use((s) => s.enabled);
  const balance = account.use((s) => s.me?.credits.total);
  if (!enabled || credits <= 0) return null;
  const short = balance !== undefined && balance < credits;
  const title = `${unit ? `每张 ${unit} 积分，` : ''}这次共消耗 ${credits.toLocaleString('zh-CN')} 积分${balance === undefined ? '（登录后扣）' : `，现有 ${balance.toLocaleString('zh-CN')}`}${short ? '，不够了' : ''}`;
  return (
    <span className={`acc-cost ${inline ? 'is-inline' : ''} ${short ? 'is-short' : ''} ${className}`} title={title} aria-label={title} data-credits={credits}>
      <i aria-hidden="true">✦</i>
      <span className="acc-cost-label">消耗</span>
      <b className="num" key={credits}>{credits.toLocaleString('zh-CN')}</b>
      <span className="acc-cost-unit">积分</span>
    </span>
  );
}
