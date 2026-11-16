// 积分单价：操作 × 档位的表格直接改（1–1000 的整数）。改过的格子高亮，保存前列出对比，保存后提示「之后的请求按新价扣」。
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { Btn } from '../components/controls';
import { Notice, Spinner } from '../settings/fields';
import { OP_NAME, TIER_NAME, adminError, getPricing, int, savePricing } from './api';
import type { PriceCell } from './api';
import { ConfirmDialog, ErrorBox, Loading, admToast } from './ui';

const TIERS = ['1k', '2k', '4k'] as const;
const OP_ORDER = ['txt2img', 'txt2img_ref', 'mretouch_standard', 'mretouch_refined', 'mretouch_transform', 'region'];
const key = (op: string, tier: string) => `${op}|${tier}`;
const valid = (s: string) => /^\d+$/.test(s) && +s >= 1 && +s <= 1000;

export function Pricing() {
  const [rows, setRows] = useState<PriceCell[] | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [ask, setAsk] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState(0);

  const load = useCallback(async () => {
    setBusy(true); setError(null);
    try {
      const r = await getPricing();
      setRows(r);
      setDraft(Object.fromEntries(r.map((c) => [key(c.op, c.tier), String(c.credits)])));
    } catch (e) { setError(adminError(e)); } finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const ops = useMemo(() => {
    if (!rows) return [];
    const names = new Map<string, string>();
    for (const r of rows) if (!names.has(r.op)) names.set(r.op, r.opName && r.opName !== r.op ? r.opName : OP_NAME[r.op] ?? r.op);
    const rank = (op: string) => { const i = OP_ORDER.indexOf(op); return i < 0 ? 99 : i; };
    return [...names.entries()].sort((a, b) => rank(a[0]) - rank(b[0]));
  }, [rows]);
  const orig = useMemo(() => new Map((rows ?? []).map((r) => [key(r.op, r.tier), r])), [rows]);
  const changes = useMemo(() => (rows ?? []).filter((r) => {
    const v = draft[key(r.op, r.tier)];
    return v !== undefined && v !== String(r.credits);
  }), [rows, draft]);
  const invalid = useMemo(() => Object.entries(draft).filter(([, v]) => !valid(v)).map(([k]) => k), [draft]);
  const dirty = changes.length > 0;

  // 有没保存的改动时，关页面先问一句
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const save = async () => {
    setSaving(true); setSaveError(null);
    try {
      const next = await savePricing(changes.map((r) => ({ op: r.op, tier: r.tier, credits: parseInt(draft[key(r.op, r.tier)]!, 10) })));
      const merged = next.length ? next : (rows ?? []).map((r) => ({ ...r, credits: parseInt(draft[key(r.op, r.tier)] ?? String(r.credits), 10) }));
      setRows(merged);
      setDraft(Object.fromEntries(merged.map((c) => [key(c.op, c.tier), String(c.credits)])));
      setAsk(false);
      setSavedAt(Date.now());
      admToast('单价已保存，之后的请求按新价扣');
    } catch (e) { setSaveError(adminError(e)); } finally { setSaving(false); }
  };

  if (busy && !rows) return <Loading />;
  if (error && !rows) return <ErrorBox text={error} onRetry={() => void load()} />;
  if (!rows) return null;
  const nameOf = (op: string) => ops.find(([o]) => o === op)?.[1] ?? OP_NAME[op] ?? op;

  return (
    <div className="adm-pricing">
      <div className="adm-table-wrap">
        <table className="adm-table adm-price-table">
          <thead><tr><th>操作</th>{TIERS.map((t) => <th key={t} className="is-num">{TIER_NAME[t]}</th>)}</tr></thead>
          <tbody>
            {ops.map(([op, name], i) => (
              <tr key={op} style={{ ['--d' as string]: i } as CSSProperties} data-op={op}>
                <th scope="row" data-label="操作">{name}</th>
                {/* 只有一档的操作（局部重做）：一个格子横跨三列 */}
                {(orig.has(key(op, '-')) ? ['-'] : TIERS).map((t) => {
                  const k = key(op, t);
                  const o = orig.get(k);
                  const single = t === '-';
                  if (!o) return <td key={t} data-label={TIER_NAME[t]} className="is-num adm-muted adm-price-na">—</td>;
                  const v = draft[k] ?? '';
                  const changed = v !== String(o.credits);
                  const bad = !valid(v);
                  return (
                    <td key={t} colSpan={single ? 3 : undefined} data-label={single ? '各档同价' : TIER_NAME[t]} className={`is-num adm-price-cell ${single ? 'is-single' : ''} ${changed ? 'is-changed' : ''} ${bad ? 'is-bad' : ''}`}>
                      {single && <span className="adm-price-single adm-muted">不分档</span>}
                      <input
                        className="num" inputMode="numeric" aria-label={`${name} ${single ? '' : `${TIER_NAME[t]} `}单价`} data-cell={k} value={v} aria-invalid={bad || undefined}
                        onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value.replace(/[^\d]/g, '').slice(0, 4) }))}
                        onKeyDown={(e) => {
                          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                          e.preventDefault();
                          const n = (parseInt(v, 10) || 0) + (e.key === 'ArrowUp' ? 1 : -1);
                          setDraft((d) => ({ ...d, [k]: String(Math.max(1, Math.min(1000, n))) }));
                        }}
                      />
                      {changed && !bad && <small className="adm-price-was num">原 {o.credits}</small>}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {invalid.length > 0 && <Notice tone="error" title="有单价不对">每个单价都要是 1 到 1000 之间的整数。标红的格子改好后才能保存。</Notice>}
      <p className="adm-muted adm-pricing-note">2K / 4K 是成片档位（本机放大），上游成本和 1K 一样，所以只多收少量。局部重做只有一档。</p>

      <div className={`adm-savebar ${dirty ? 'is-dirty' : ''}`}>
        <span className="adm-savebar-status" role="status">
          {dirty ? <>改了 <b className="num">{changes.length}</b> 个单价，还没保存</> : savedAt ? '已保存，之后的请求按新价扣' : '单价和服务器上的一致'}
        </span>
        <Btn variant="quiet" disabled={!dirty || saving} onClick={() => setDraft(Object.fromEntries(rows.map((c) => [key(c.op, c.tier), String(c.credits)])))}>撤销改动</Btn>
        <Btn variant="primary" className="adm-save" disabled={!dirty || invalid.length > 0 || saving} onClick={() => { setSaveError(null); setAsk(true); }}>
          {saving && <Spinner size={12} />}保存单价
        </Btn>
      </div>

      {ask && (
        <ConfirmDialog
          title="确认改单价" ok="保存" busy={saving} error={saveError} onOk={() => void save()} onClose={() => setAsk(false)}
          body={
            <>
              <ul className="adm-diff">
                {changes.map((r) => {
                  const n = parseInt(draft[key(r.op, r.tier)]!, 10);
                  return (
                    <li key={key(r.op, r.tier)}>
                      <span>{nameOf(r.op)} · {TIER_NAME[r.tier] ?? r.tier}</span>
                      <span className="num"><s>{int(r.credits)}</s> → <b className={n > r.credits ? 'is-up' : 'is-down'}>{int(n)}</b></span>
                    </li>
                  );
                })}
              </ul>
              <p className="adm-muted">保存后，之后的请求按新价扣；已经在进行中的请求还按原价。</p>
            </>
          }
        />
      )}
    </div>
  );
}
