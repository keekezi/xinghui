// 出图前的账号这道门：没登录先登录（登录后自动接着做）、要改密码先改、积分明显不够先弹「积分不够」。
// 账号系统关着时一律放行，什么都不显示。
// 余额只是本机看到的数字，真正的判定在服务端（402）；这里拦的是「明显不够」，省得白传一趟照片。
import type { Tier } from '../api';
import type { ModelSpec } from '../mretouch/types';
import { account, openAuth, openPasswordChange, openShortage, unitPrice } from './store';

/** 账号系统开着（要计积分） */
export const billingOn = (): boolean => account.get().enabled;

/**
 * 能不能现在就做这件花 cost 积分的事。能做返回 true；不能做时弹出对应的窗口并返回 false，
 * 用户处理好以后（登录、改完密码）会自动调 retry 接着做。
 */
export function needCredits(cost: number, retry: () => void): boolean {
  const s = account.get();
  if (!s.enabled) return true;
  if (!s.me) {
    openAuth('login', retry, '生图要先登录，登录后会接着做刚才这一步。');
    return false;
  }
  if (s.me.mustChangePassword) {
    openPasswordChange(retry);
    return false;
  }
  if (cost > 0 && s.me.credits.total < cost) {
    openShortage(cost, s.me.credits.total);
    return false;
  }
  return true;
}

const fmt = (n: number) => n.toLocaleString('zh-CN');

/** 文生图：张数 × 档位单价（带参考图的另一档价） */
export function batchCost(tier: Tier, reference: boolean, count: number): { unit: number; total: number; line: string } {
  if (!billingOn()) return { unit: 0, total: 0, line: '' };
  const unit = unitPrice(reference ? 'txt2img_ref' : 'txt2img', tier);
  const total = unit * Math.max(0, count);
  const bal = account.get().me?.credits.total;
  return { unit, total, line: `共消耗 ${fmt(total)} 积分（每张 ${unit}）${bal === undefined ? '' : `，现有 ${fmt(bal)} 积分`}。` };
}

/** 模型修图的计费操作：局部重做按次，其余按档次（一键改造、精修、普修） */
export function retouchOp(spec: Pick<ModelSpec, 'kind'> & { tier?: string }, region: boolean): string {
  if (region) return 'region';
  if (spec.kind === 'transform') return 'mretouch_transform';
  return spec.tier === 'refined' ? 'mretouch_refined' : 'mretouch_standard';
}

/** 模型修图：每张单价 × 张数 */
export function retouchCost(spec: ModelSpec, count: number, region = false): { unit: number; total: number; line: string } {
  if (!billingOn()) return { unit: 0, total: 0, line: '' };
  const op = retouchOp(spec, region);
  const unit = unitPrice(op, region ? '-' : spec.out);
  const total = unit * Math.max(0, count);
  const bal = account.get().me?.credits.total;
  return { unit, total, line: `共消耗 ${fmt(total)} 积分（${region ? '每次' : '每张'} ${unit}）${bal === undefined ? '' : `，现有 ${fmt(bal)} 积分`}` };
}
