// 用量：每一次生成尝试记一条流水，按天汇总。今日和累计都从流水来。
// 计费的口子在这里：接计费时把 UNIT_COST 换成真实点数、checkQuota 换成查额度，别的文件不用动。
import type { Tier } from '../api';
import type { LedgerEntry, UsageDay, UsageTotals } from './types';
import { allUsageDays, appendLedger, newId } from './db';
import { t2i } from './state';

/** 各档位的点数。现在都是 1；接计费时改这里 */
export const UNIT_COST: Record<Tier, number> = { '1k': 1, '2k': 1, '4k': 1 };

/** 计费口子：出图前问一次。现在恒通过 */
export function checkQuota(_units: number): Promise<{ ok: true } | { ok: false; reason: string }> {
  return Promise.resolve({ ok: true });
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 某个时间戳所在的本地日期 YYYY-MM-DD */
export function dayKeyOf(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function todayKey(): string {
  return dayKeyOf(Date.now());
}

export function emptyDay(day: string): UsageDay {
  return { day, ok: 0, failed: 0, cancelled: 0, units: 0, byTier: { '1k': 0, '2k': 0, '4k': 0 }, fallback: 0, msTotal: 0 };
}

const n0 = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** 纯函数：把一条流水加进当天汇总，返回新对象。只有成功的计入档位、点数、备用模型和耗时 */
export function addEntry(day: UsageDay, e: LedgerEntry): UsageDay {
  const out: UsageDay = { ...emptyDay(day.day), ...day, byTier: { '1k': n0(day.byTier?.['1k']), '2k': n0(day.byTier?.['2k']), '4k': n0(day.byTier?.['4k']) } };
  if (e.status === 'ok') {
    out.ok += 1;
    out.units += n0(e.units);
    if (e.tier in out.byTier) out.byTier[e.tier] += 1;
    if (e.fallback) out.fallback += 1;
    out.msTotal += n0(e.ms);
  } else if (e.status === 'failed') out.failed += 1;
  else if (e.status === 'cancelled') out.cancelled += 1;
  return out;
}

/** 纯函数：从流水重新汇总出每日数字，旧的在前（备份导入后重建用） */
export function daysFromLedger(entries: LedgerEntry[]): UsageDay[] {
  const map = new Map<string, UsageDay>();
  for (const e of entries) {
    const key = dayKeyOf(e.at);
    map.set(key, addEntry(map.get(key) ?? emptyDay(key), e));
  }
  return [...map.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

export function totalsOf(days: UsageDay[]): UsageTotals {
  const t: UsageTotals = { ok: 0, failed: 0, cancelled: 0, units: 0, byTier: { '1k': 0, '2k': 0, '4k': 0 }, days: 0 };
  for (const d of days) {
    const any = n0(d.ok) + n0(d.failed) + n0(d.cancelled);
    if (!any) continue;
    t.ok += n0(d.ok);
    t.failed += n0(d.failed);
    t.cancelled += n0(d.cancelled);
    t.units += n0(d.units);
    t.byTier['1k'] += n0(d.byTier?.['1k']);
    t.byTier['2k'] += n0(d.byTier?.['2k']);
    t.byTier['4k'] += n0(d.byTier?.['4k']);
    t.days += 1;
  }
  return t;
}

/** 纯函数：从已有的每日汇总里取最近 n 天（含 today），没有记录的天补零，旧的在前 */
export function fillRecent(days: UsageDay[], n: number, today = Date.now()): UsageDay[] {
  const map = new Map(days.map((d) => [d.day, d]));
  const out: UsageDay[] = [];
  const base = new Date(today);
  for (let i = Math.max(1, Math.floor(n)) - 1; i >= 0; i--) {
    // 用「年月日」构造，跨夏令时也不会漏天或重天
    const key = dayKeyOf(new Date(base.getFullYear(), base.getMonth(), base.getDate() - i, 12).getTime());
    out.push(map.get(key) ?? emptyDay(key));
  }
  return out;
}

/** 没写进库的流水（多半是空间满了）：先留在内存里，下次记流水时一起补写，不丢 */
const pending: LedgerEntry[] = [];
let writing: Promise<void> = Promise.resolve();

/** 从库里读出今日与累计，写进 t2i（启动、导入备份后调）。还没落库的流水也算在里面，数字不少算 */
export async function refreshUsage(): Promise<void> {
  const map = new Map((await allUsageDays()).map((d) => [d.day, d]));
  for (const e of pending) {
    const k = dayKeyOf(e.at);
    map.set(k, addEntry(map.get(k) ?? emptyDay(k), e));
  }
  const key = todayKey();
  t2i.set({ today: map.get(key) ?? emptyDay(key), totals: totalsOf([...map.values()]) });
}

/** 还有几条流水没落库（空间满时会大于 0） */
export function pendingLedger(): number {
  return pending.length;
}

/**
 * 记一条流水并刷新 t2i.today、t2i.totals（队列调）。不抛错、不打断出图。
 * 库写不进去时这条先留在内存里：今日与累计的数字照样加上，下次记流水时连同它一起补写。
 */
export async function record(entry: Omit<LedgerEntry, 'id' | 'at' | 'units'>): Promise<void> {
  const full: LedgerEntry = { ...entry, id: newId(), at: Date.now(), units: entry.status === 'ok' ? UNIT_COST[entry.tier] ?? 1 : 0 };
  pending.push(full);
  // 几张图同时出完时会并发调进来：排成一条队挨个写，同一条流水不会被两边各写一次
  const turn = writing.then(async () => {
    while (pending.length) {
      await appendLedger(pending[0]!);
      pending.shift();
    }
    await refreshUsage();
  });
  writing = turn.catch(() => { /* 失败由下面各自处理，队列继续往下走 */ });
  try {
    await turn;
  } catch (e) {
    console.warn(`[文生图] 有 ${pending.length} 条流水暂时没写进库，已留在内存里等下次补写：`, e);
    // 写不进去不代表读不出来：按「库里的 + 还没落库的」重算一遍，界面上的今日用量不少算
    try { await refreshUsage(); } catch { /* 连读都不行：数字保持原样，等下次 */ }
  }
}

/** 最近 n 天（含今天），没有记录的天补零，旧的在前 */
export async function recentDays(n: number): Promise<UsageDay[]> {
  return fillRecent(await allUsageDays(), n);
}
