// 用户列表：搜索（用户名、昵称、邮箱）、按档位 / 角色 / 状态筛选、按 cursor 往下翻。点一行打开详情抽屉。
// 窄屏下表格每一行变成一张卡片（admin.css 的 .adm-table 规则）。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Btn } from '../components/controls';
import { Spinner } from '../settings/fields';
import { ROLE_NAME, adminError, dateText, daysLeft, int, listUsers, timeText } from './api';
import type { AdminUser } from './api';
import { UserDrawer } from './UserDrawer';
import { Badge, EmptyRow, ErrorBox, Loading, Pick, PlanBadge, SearchInput, useDebounced } from './ui';

const PLAN_OPTS = [{ id: '', label: '全部档位' }, { id: 'free', label: '免费' }, { id: 'lite', label: '轻享' }, { id: 'pro', label: '专业' }, { id: 'studio', label: '影楼' }] as const;
const ROLE_OPTS = [{ id: '', label: '全部角色' }, { id: 'user', label: '用户' }, { id: 'staff', label: '员工' }, { id: 'admin', label: '管理员' }] as const;
const STATE_OPTS = [{ id: '', label: '全部状态' }, { id: '0', label: '正常' }, { id: '1', label: '已禁用' }] as const;

export function Users({ myId }: { myId: number }) {
  const [q, setQ] = useState('');
  const [plan, setPlan] = useState<string>('');
  const [role, setRole] = useState<string>('');
  const [disabled, setDisabled] = useState<string>('');
  const dq = useDebounced(q.trim(), 300);
  const [items, setItems] = useState<AdminUser[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'more' | 'error'>('loading');
  const [error, setError] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (cursor: string | null) => {
    const my = ++seq.current;
    setState(cursor ? 'more' : 'loading');
    try {
      const page = await listUsers({ q: dq, plan, role, disabled, cursor });
      if (my !== seq.current) return;
      setItems((cur) => (cursor ? [...cur, ...page.items.filter((u) => !cur.some((c) => c.id === u.id))] : page.items));
      setNext(page.next);
      setState('ready');
    } catch (e) {
      if (my !== seq.current) return;
      setError(adminError(e));
      setState('error');
    }
  }, [dq, plan, role, disabled]);
  useEffect(() => { void load(null); }, [load]);

  /** 抽屉里改了东西：只刷新那一行，不打乱列表位置 */
  const onChanged = useCallback((u: AdminUser) => {
    setItems((cur) => cur.map((c) => (c.id === u.id ? u : c)));
  }, []);

  const filtered = !!(dq || plan || role || disabled);
  return (
    <div className="adm-users">
      <div className="adm-filters">
        <SearchInput label="搜索用户" placeholder="用户名、昵称或邮箱" value={q} onChange={setQ} />
        <Pick label="档位" value={plan} options={PLAN_OPTS} onChange={setPlan} />
        <Pick label="角色" value={role} options={ROLE_OPTS} onChange={setRole} />
        <Pick label="状态" value={disabled} options={STATE_OPTS} onChange={setDisabled} />
        {filtered && <Btn variant="quiet" className="adm-mini" onClick={() => { setQ(''); setPlan(''); setRole(''); setDisabled(''); }}>清空筛选</Btn>}
      </div>

      {state === 'loading' && !items.length ? <Loading /> : state === 'error' && !items.length ? <ErrorBox text={error} onRetry={() => void load(null)} /> : (
        <div className={`adm-table-wrap ${state === 'loading' ? 'is-busy' : ''}`}>
          {items.length === 0 ? <EmptyRow text={filtered ? '没有符合条件的用户。换个关键词或清空筛选。' : '还没有用户。'} /> : (
            <table className="adm-table adm-users-table">
              <thead>
                <tr><th>用户</th><th>角色</th><th>档位</th><th>到期</th><th className="is-num">余额</th><th>注册</th><th>最后登录</th><th>状态</th></tr>
              </thead>
              <tbody>
                {items.map((u, i) => {
                  const left = u.plan.periodEnd ? daysLeft(u.plan.periodEnd) : null;
                  return (
                    <tr
                      key={u.id} className={`adm-row-click ${u.disabled ? 'is-off' : ''}`} style={{ ['--d' as string]: Math.min(i, 12) } as CSSProperties}
                      tabIndex={0} data-user={u.username} aria-label={`查看 ${u.username} 的详情`}
                      onClick={() => setOpen(u.id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(u.id); } }}
                    >
                      <td className="adm-cell-user" data-label="用户">
                        <span className="adm-avatar" aria-hidden="true">{(u.nickname || u.username).slice(0, 1)}</span>
                        <span className="adm-who">
                          <strong>{u.username}{u.id === myId && <em>（你）</em>}</strong>
                          <small>{u.nickname !== u.username ? u.nickname : ''}{u.email ? `${u.nickname !== u.username ? ' · ' : ''}${u.email}` : ''}</small>
                        </span>
                      </td>
                      <td data-label="角色">{u.role === 'admin' ? <Badge tone="accent">{ROLE_NAME.admin}</Badge> : u.role === 'staff' ? <Badge tone="ok">{ROLE_NAME.staff}</Badge> : <span className="adm-muted">{ROLE_NAME.user}</span>}</td>
                      <td data-label="档位"><PlanBadge plan={u.plan.id} /></td>
                      <td data-label="到期" className={left !== null && left <= 3 ? 'is-warn' : ''}>{u.plan.periodEnd ? <>{dateText(u.plan.periodEnd)}<small className="adm-muted">{left !== null && left >= 0 ? ` 剩 ${left} 天` : ' 已到期'}</small></> : <span className="adm-muted">—</span>}</td>
                      <td data-label="余额" className="is-num num">{int(u.credits.total)}</td>
                      <td data-label="注册">{dateText(u.createdAt)}</td>
                      <td data-label="最后登录">{u.lastLoginAt ? timeText(u.lastLoginAt) : <span className="adm-muted">没登录过</span>}</td>
                      <td data-label="状态">{u.disabled ? <Badge tone="danger">已禁用</Badge> : u.mustChangePassword ? <Badge tone="warn">待改密码</Badge> : <Badge tone="ok">正常</Badge>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          <div className="adm-more">
            <span className="adm-muted">已显示 {items.length} 个</span>
            {next && <Btn variant="ghost" disabled={state === 'more'} onClick={() => void load(next)}>{state === 'more' ? <><Spinner size={12} />正在加载</> : '加载更多'}</Btn>}
            {state === 'error' && items.length > 0 && <span className="adm-error-inline">{error}</span>}
          </div>
        </div>
      )}

      {open !== null && <UserDrawer userId={open} myId={myId} onClose={() => setOpen(null)} onChanged={onChanged} />}
    </div>
  );
}
