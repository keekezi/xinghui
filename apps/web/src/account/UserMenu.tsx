// 顶栏的头像按钮（昵称首字）和下拉菜单：账户中心、套餐与积分、管理后台（管理员）、退出。
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { setView } from '../shell';
import { account, signOut } from './store';
import { goAccount } from './CreditsChip';
import { planName } from './format';
import './account.css';

export function initialOf(name: string): string {
  const ch = Array.from(name.trim())[0] ?? '?';
  return ch.toUpperCase();
}

export function UserMenu(): ReactNode {
  const me = account.use((s) => s.me);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        root.current?.querySelector<HTMLElement>('.acc-avatar')?.focus();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const btns = Array.from(root.current?.querySelectorAll<HTMLElement>('.acc-menu-list button') ?? []);
        if (!btns.length) return;
        e.preventDefault();
        const i = btns.indexOf(document.activeElement as HTMLElement);
        btns[(i + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length]?.focus();
      }
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', key, true);
    root.current?.querySelector<HTMLElement>('.acc-menu-list button')?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);
  if (!me) return null;
  const name = me.nickname || me.username;
  const roleLabel = me.role === 'admin' ? '管理员' : me.role === 'staff' ? '员工' : '';
  const items: { id: string; label: string; run: () => void; danger?: boolean }[] = [
    { id: 'account', label: '账户中心', run: () => goAccount('overview') },
    { id: 'plans', label: '套餐与积分', run: () => goAccount('plans') },
    ...(me.role === 'admin' ? [{ id: 'admin', label: '管理后台', run: () => setView('admin') }] : []),
    { id: 'logout', label: '退出登录', run: () => { void signOut(); }, danger: true },
  ];
  return (
    <div ref={root} className={`acc-menu ${open ? 'is-open' : ''}`}>
      <button
        type="button" className={`acc-avatar ${me.role === 'admin' ? 'is-admin' : ''}`} aria-haspopup="menu" aria-expanded={open}
        aria-label={`账号：${name}`} title={`${name}（${planName(me.plan.id)}）`} onClick={() => setOpen((v) => !v)}
      >
        <span>{initialOf(name)}</span>
      </button>
      {open && (
        <div className="acc-menu-list" role="menu" aria-label="账号菜单">
          <div className="acc-menu-who">
            <b>{name}</b>
            <span>@{me.username} · {planName(me.plan.id)}{roleLabel ? ` · ${roleLabel}` : ''}</span>
          </div>
          {items.map((it, i) => (
            <button
              key={it.id} type="button" role="menuitem" data-id={it.id} className={it.danger ? 'is-danger' : ''}
              style={{ ['--i' as string]: i } as CSSProperties} onClick={() => { setOpen(false); it.run(); }}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
