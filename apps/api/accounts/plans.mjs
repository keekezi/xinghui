// 套餐、加油包、积分单价的常量。价格调整改这里发版；积分单价的默认值写进 pricing 表后由管理员在后台改。
// 价格单位：CNY 是分，JPY 是元（日元没有更小的单位）。定价依据见 docs/计划/账号与积分方案.md 第 1、2 节。

export const DAY_MS = 24 * 3600 * 1000;
/** 套餐一个周期 30 天（不按自然月） */
export const PERIOD_DAYS = 30;
/** 加油包积分 365 天有效 */
export const PACK_DAYS = 365;
/** 赠送积分（注册送、管理员发）90 天有效 */
export const GIFT_DAYS = 90;
/** 注册送的积分 */
export const SIGNUP_GIFT = 100;

export const PLANS = Object.freeze([
  { id: 'free', name: '免费', credits: 0, price: { CNY: 0, JPY: 0 },
    perks: ['注册一次性送 100 积分（90 天有效）', '同时出图 4 张', '资产只存本机'],
    limits: { concurrency: 4, batchMax: 10 } },
  { id: 'lite', name: '轻享 Lite', credits: 600, price: { CNY: 4900, JPY: 980 },
    perks: ['每月 600 积分（约 60 张）', '同时出图 4 张'],
    limits: { concurrency: 4, batchMax: 20 } },
  { id: 'pro', name: '专业 Pro', credits: 2000, price: { CNY: 12900, JPY: 2480 },
    perks: ['每月 2,000 积分（约 200 张）', '同时出图 4 张', '批量单次 50 张'],
    limits: { concurrency: 4, batchMax: 50 } },
  { id: 'studio', name: '影楼 Studio', credits: 6000, price: { CNY: 29900, JPY: 5980 },
    perks: ['每月 6,000 积分（约 600 张）', '同时出图 4 张', '批量单次 200 张', '优先排队（预留）'],
    limits: { concurrency: 4, batchMax: 200 } },
]);
export const PLAN_IDS = PLANS.map((p) => p.id);
/** 档位高低：升级立即生效，降级到期生效 */
export const planRank = (id) => PLAN_IDS.indexOf(id);
export const planOf = (id) => PLANS.find((p) => p.id === id) || PLANS[0];

export const PACKS = Object.freeze([
  { id: 's', name: '加油包·小', credits: 300, price: { CNY: 2900, JPY: 600 }, validDays: PACK_DAYS },
  { id: 'm', name: '加油包·中', credits: 1000, price: { CNY: 8900, JPY: 1800 }, validDays: PACK_DAYS },
  { id: 'l', name: '加油包·大', credits: 3000, price: { CNY: 23900, JPY: 4800 }, validDays: PACK_DAYS },
]);
export const packOf = (id) => PACKS.find((p) => p.id === id) || null;

export const CURRENCIES = ['CNY', 'JPY'];

/** 订单能买的东西：plan:lite | plan:pro | plan:studio | pack:s | pack:m | pack:l */
export function itemOf(item) {
  if (typeof item !== 'string') return null;
  const [kind, id] = item.split(':');
  if (kind === 'plan' && id !== 'free') {
    const p = PLANS.find((x) => x.id === id);
    return p ? { kind, id, item, name: `${p.name} 月度套餐`, price: p.price, credits: p.credits } : null;
  }
  if (kind === 'pack') {
    const p = packOf(id);
    return p ? { kind, id, item, name: `${p.name}（${p.credits.toLocaleString('en-US')} 积分）`, price: p.price, credits: p.credits } : null;
  }
  return null;
}

/** 操作与默认单价（第 1 节）。tier '-' 表示不分档 */
export const OPS = Object.freeze([
  { op: 'txt2img', name: '文生图', prices: { '1k': 10, '2k': 12, '4k': 15 } },
  { op: 'txt2img_ref', name: '文生图带参考图', prices: { '1k': 12, '2k': 14, '4k': 17 } },
  { op: 'mretouch_standard', name: '模型修图·普修', prices: { '1k': 10, '2k': 12, '4k': 15 } },
  { op: 'mretouch_refined', name: '模型修图·精修', prices: { '1k': 15, '2k': 17, '4k': 20 } },
  { op: 'mretouch_transform', name: '模型修图·一键改造', prices: { '1k': 12, '2k': 14, '4k': 17 } },
  { op: 'region', name: '局部重做', prices: { '-': 6 } },
]);
export const opName = (op) => OPS.find((o) => o.op === op)?.name || op;
export const DEFAULT_PRICING = OPS.flatMap((o) => Object.entries(o.prices).map(([tier, credits]) => ({ op: o.op, tier, credits })));

/** 每个生图接口接受哪些 op；第一个是缺省值（/api/generate 另按有没有参考图决定） */
export const ENDPOINT_OPS = Object.freeze({
  generate: ['txt2img', 'txt2img_ref'],
  // 局部重做（region）也可以走 /api/retouch：发裁块 + 区域，见 docs/计划/账号与积分方案-服务端变更.md
  retouch: ['mretouch_standard', 'mretouch_refined', 'mretouch_transform', 'region'],
  patch: ['region'],
  look: ['txt2img'],
});

/** 保留的用户名：完全相同不可用；含下面这些片段的也不可用（防冒充官方） */
export const RESERVED_EXACT = new Set(['admin', 'root', 'system', 'administrator', 'superuser', 'support', 'official', 'staff',
  'moderator', 'api', 'null', 'undefined', 'guest', 'test', 'xinghui', 'service', '星绘', '管理员', '系统', '客服', '官方']);
export const RESERVED_PARTS = ['admin', 'xinghui', '星绘', '管理员', '官方', '客服'];

export const PAYMENT = Object.freeze({ enabled: false, message: '在线支付即将开通，请联系管理员开通' });
