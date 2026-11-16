// 生成按钮：写明张数；不能生成时禁用并把原因写在旁边。Ctrl/⌘ + Enter 走同一个 tryGenerate。
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { explainError } from '../api';
import { Btn } from '../components/controls';
import { draftProblem, finalPrompt, PROMPT_MAX } from './compose';
import { countJobs, generate } from './queue';
import { t2i, toast } from './state';
import type { Draft, T2iState } from './types';
import { Icon } from './ui';
import { account, plansStore } from '../account/store';
import { batchCost } from '../account/gate';
import { CreditCost } from '../account/CreditCost';

/** 这次点生成一共出几张：批量行数 × 每组张数 */
export function totalCount(d: Draft): number {
  return (d.batch ? Math.max(1, d.batch.values.length) : 1) * d.count;
}

/** 现在为什么不能生成。能生成返回 null */
export function generateBlock(s: Pick<T2iState, 'draft' | 'health'>): string | null {
  if (s.health === undefined) return '正在连接服务端…';
  if (s.health === null) return '没有连上服务端，暂时不能生成';
  if (!s.health.image.configured) return '还没有配置生图密钥';
  const text = finalPrompt(s.draft);
  if (!text.trim()) return '先写提示词，或者从模板库里套用一条';
  if (text.length > PROMPT_MAX) return `提示词超过 ${PROMPT_MAX} 字，删掉一些再生成`;
  if (s.health.image.tiers.length && !s.health.image.tiers.includes(s.draft.tier)) return '当前模型不支持这个清晰度档位';
  return draftProblem(s.draft);
}

let busy = false;
/** 生成：不能生成时用提示条说明原因。返回入队张数 */
export async function tryGenerate(): Promise<number> {
  if (busy) return 0;
  const why = generateBlock(t2i.get());
  if (why) { toast(why); return 0; }
  busy = true;
  try {
    const n = await generate();
    // 入队后把焦点从输入坞里拿走：暗房版的坞会压成一行，把画布让出来
    const at = document.activeElement;
    if (n > 0 && at instanceof HTMLElement && at.closest('.t2i-dock')) at.blur();
    return n;
  } catch (e) {
    toast(explainError(e));
    return 0;
  } finally {
    busy = false;
  }
}

export function GenerateButton({ compact }: { compact?: boolean }): ReactNode {
  const draft = t2i.use((s) => s.draft);
  const health = t2i.use((s) => s.health);
  const jobs = t2i.use((s) => s.jobs);
  const [sending, setSending] = useState(false);
  const why = useMemo(() => generateBlock({ draft, health }), [draft, health]);
  const n = totalCount(draft);
  const active = useMemo(() => { const c = countJobs(jobs); return c.running + c.queued; }, [jobs]);
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  // 消耗提示：张数 × 档位单价（带参考图另一档价）。余额、价目表变了跟着变
  account.use((s) => s.me);
  plansStore.use((s) => s.info);
  const cost = batchCost(draft.tier, !!draft.reference, n);

  const go = async () => {
    setSending(true);
    try { await tryGenerate(); } finally { setSending(false); }
  };

  return (
    <div className={`t2i-gen ${compact ? 'is-compact' : ''} ${why ? 'is-blocked' : ''}`}>
      {draft.reference && <span className="t2i-badge is-accent t2i-gen-ref" title="有参考图：模型会参照它的构图和内容来画">参考图模式</span>}
      {why && !compact && <p className="t2i-gen-why" role="status"><Icon name="info" size={12} />{why}</p>}
      <Btn
        variant="primary" className={`t2i-gen-btn ${active > 0 ? 'is-running' : ''}`} data-tour="generate"
        disabled={!!why || sending} onClick={go}
        title={why ?? `生成 ${n} 张（${mac ? '⌘' : 'Ctrl'} + Enter）${active > 0 ? `，前面还有 ${active} 张在出` : ''}`}
        aria-label={why ? `生成 ${n} 张，现在不能生成：${why}` : `生成 ${n} 张`}
      >
        <Icon name="create" size={15} />
        <span className="t2i-gen-text">生成 <b className="num" key={n}>{n}</b> 张</span>
        {!compact && <kbd className="t2i-gen-kbd">{mac ? '⌘' : 'Ctrl'} ↵</kbd>}
      </Btn>
      <CreditCost credits={cost.total} unit={n > 1 ? cost.unit : undefined} className="t2i-gen-cost" />
      {why && compact && <p className="t2i-gen-why is-compact" role="status">{why}</p>}
    </div>
  );
}
