// 登录 / 注册弹窗（方案 6.2），以及管理员要求的「先改密码」弹窗。
// 被 401 拦下时自动弹出；登录成功后由 store.authDone 接着做刚才的操作。
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ApiError } from '../api';
import { Btn } from '../components/controls';
import { Dialog } from '../txt2img/ui';
import { changePassword, login, register, type Currency } from './api';
import { accToast, account, accUi, authDone, closeAuth, closePasswordChange, passwordChanged, refreshMe } from './store';
import { CURRENCY_NAME, defaultCurrency } from './format';
import { PRIVACY_NOTICE, TERMS_DRAFT_NOTE, TERMS_VERSION, USER_AGREEMENT, type TermsSection } from './terms';
import './account.css';

// ───────────── 校验（与服务端规则一致；最终以服务端为准） ─────────────

const RESERVED = ['admin', 'root', 'system', 'administrator', 'xinghui', '星绘', '管理员', '系统', '官方', '客服'];

export function usernameProblem(v: string): string | null {
  const s = v.trim();
  if (!s) return '请填用户名';
  const n = Array.from(s).length;
  if (n < 3 || n > 20) return '用户名 3–20 个字';
  if (!/^[\p{Script=Han}A-Za-z0-9_]+$/u.test(s)) return '用户名只能用字母、数字、下划线和中文';
  const key = s.normalize('NFKC').toLowerCase();
  if (RESERVED.some((r) => key === r || (r.length > 2 && key.includes(r)))) return '这个用户名是保留的，换一个';
  return null;
}
export function passwordProblem(v: string): string | null {
  if (!v) return '请填密码';
  if (v.length < 8 || v.length > 64) return '密码 8–64 位';
  if (!/[A-Za-z]/.test(v) || !/\d/.test(v)) return '密码要同时有字母和数字';
  return null;
}
export function emailProblem(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  if (s.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return '邮箱格式不对';
  return null;
}
/** 密码强度：0 弱、1 一般、2 强 */
export function passwordStrength(v: string): 0 | 1 | 2 {
  let score = 0;
  if (v.length >= 8) score++;
  if (v.length >= 12) score++;
  if (/[a-z]/.test(v) && /[A-Z]/.test(v)) score++;
  if (/\d/.test(v)) score++;
  if (/[^A-Za-z0-9]/.test(v)) score++;
  if (passwordProblem(v)) return 0;
  return score >= 4 ? 2 : score >= 3 ? 1 : 0;
}
const STRENGTH_TEXT = ['弱', '一般', '强'] as const;

/** 服务端错误落到哪个输入框 */
function fieldOf(e: ApiError): 'username' | 'password' | 'email' | null {
  const c = e.code.toLowerCase();
  if (c.includes('username') || c.includes('reserved') || c === 'user_exists' || c === 'name_taken') return 'username';
  if (c.includes('email')) return 'email';
  if (c.includes('password')) return 'password';
  return null;
}
function messageOf(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'offline') return '连不上星绘服务，请检查网络后再试。';
    if (e.code === 'rate_limited' || e.status === 429) return e.message || '操作太频繁，请稍后再试。';
    return e.message || '没有成功，请再试一次。';
  }
  return e instanceof Error ? e.message : '没有成功，请再试一次。';
}

// ───────────── 小控件 ─────────────

function Input({ id, label, hint, error, children }: { id: string; label: string; hint?: ReactNode; error?: string | null; children: ReactNode }): ReactNode {
  return (
    <div className={`acc-field ${error ? 'is-bad' : ''}`}>
      <label htmlFor={id}>{label}</label>
      {children}
      {error ? <p className="acc-field-err" role="alert" id={`${id}-err`}>{error}</p> : hint ? <p className="acc-field-hint">{hint}</p> : null}
    </div>
  );
}

export function PasswordInput({ id, value, onChange, autoComplete, error, placeholder, autoFocus }: { id: string; value: string; onChange: (v: string) => void; autoComplete: string; error?: boolean; placeholder?: string; autoFocus?: boolean }): ReactNode {
  const [show, setShow] = useState(false);
  return (
    <div className="acc-pass">
      <input
        id={id} className={`t2i-input ${error ? 'is-bad' : ''}`} type={show ? 'text' : 'password'} value={value} autoComplete={autoComplete}
        placeholder={placeholder} spellCheck={false} maxLength={64} onChange={(e) => onChange(e.target.value)} aria-invalid={error || undefined}
        data-autofocus={autoFocus || undefined}
      />
      <button type="button" className="acc-pass-eye" aria-label={show ? '隐藏密码' : '显示密码'} title={show ? '隐藏密码' : '显示密码'} aria-pressed={show} onClick={() => setShow((v) => !v)}>
        {show ? (
          <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" fill="none" stroke="currentColor" strokeWidth="1.3" /><circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>
        ) : (
          <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M2.5 2.5l11 11M6.4 6.5a2 2 0 0 0 2.9 2.9M4.2 4.6C2.5 5.8 1.5 8 1.5 8s2.4 4.5 6.5 4.5c1.3 0 2.4-.4 3.3-1M7 3.6c.3-.1.7-.1 1-.1 4.1 0 6.5 4.5 6.5 4.5s-.5 1-1.5 2.1" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>
        )}
      </button>
    </div>
  );
}

function Strength({ value }: { value: string }): ReactNode {
  if (!value) return null;
  const s = passwordStrength(value);
  return (
    <span className={`acc-strength is-${s}`} aria-label={`密码强度：${STRENGTH_TEXT[s]}`}>
      <i /><i /><i />
      <em>{STRENGTH_TEXT[s]}</em>
    </span>
  );
}

function TermsBlock({ doc }: { doc: { title: string; sections: TermsSection[] } }): ReactNode {
  return (
    <details className="acc-terms">
      <summary>{doc.title}</summary>
      <div className="acc-terms-body">
        <p className="acc-terms-draft">{TERMS_DRAFT_NOTE}版本：{TERMS_VERSION}</p>
        {doc.sections.map((s) => (
          <section key={s.title}>
            <h4>{s.title}</h4>
            <ul>{s.items.map((t, i) => <li key={i}>{t}</li>)}</ul>
          </section>
        ))}
      </div>
    </details>
  );
}
export { TermsBlock };

// ───────────── 登录 ─────────────

function LoginForm({ onSwitch }: { onSwitch: () => void }): ReactNode {
  const [name, setName] = useState('');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!name.trim() || !pass) { setErr('请填用户名（或邮箱）和密码'); return; }
    setBusy(true); setErr(null);
    try {
      const me = await login(name.trim(), pass);
      accToast(`欢迎回来，${me.nickname || me.username}`);
      authDone(me);
    } catch (x) {
      setErr(messageOf(x));
      setBusy(false);
    }
  };
  return (
    <form className="acc-form" onSubmit={submit} noValidate>
      <Input id="acc-login-name" label="用户名或邮箱">
        <input id="acc-login-name" className="t2i-input" type="text" value={name} autoComplete="username" spellCheck={false} maxLength={120} data-autofocus onChange={(e) => setName(e.target.value)} />
      </Input>
      <Input id="acc-login-pass" label="密码">
        <PasswordInput id="acc-login-pass" value={pass} onChange={setPass} autoComplete="current-password" />
      </Input>
      {err && <p className="acc-form-err" role="alert">{err}</p>}
      <Btn variant="primary" type="submit" className="acc-submit" disabled={busy}>{busy ? '正在登录…' : '登录'}</Btn>
      <p className="acc-switch">还没有账号？<button type="button" onClick={onSwitch}>注册一个</button></p>
    </form>
  );
}

// ───────────── 注册 ─────────────

function RegisterForm({ onSwitch }: { onSwitch: () => void }): ReactNode {
  const registration = account.use((s) => s.registration);
  const [f, setF] = useState({ username: '', password: '', confirm: '', nickname: '', email: '', currency: defaultCurrency() as Currency, agree: false });
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [server, setServer] = useState<{ field: 'username' | 'password' | 'email' | null; text: string } | null>(null);
  const put = (patch: Partial<typeof f>) => { setF((x) => ({ ...x, ...patch })); setServer(null); };

  const errs = useMemo(() => ({
    username: usernameProblem(f.username),
    password: passwordProblem(f.password),
    confirm: f.confirm !== f.password ? '两次输入的密码不一样' : null,
    email: emailProblem(f.email),
    nickname: Array.from(f.nickname.trim()).length > 20 ? '昵称最多 20 个字' : null,
    agree: f.agree ? null : '请先阅读并勾选同意',
  }), [f]);
  const show = (k: keyof typeof errs) => (touched ? errs[k] : null) ?? (server && server.field === k ? server.text : null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setTouched(true);
    if (Object.values(errs).some(Boolean)) return;
    setBusy(true); setServer(null);
    try {
      const me = await register({
        username: f.username.trim(), password: f.password, currency: f.currency,
        ...(f.nickname.trim() ? { nickname: f.nickname.trim() } : {}),
        ...(f.email.trim() ? { email: f.email.trim() } : {}),
      });
      const gift = me.credits.gift || me.credits.total;
      accToast(gift > 0 ? `注册成功。已送你 ${gift.toLocaleString('zh-CN')} 积分，90 天内有效。` : '注册成功，已登录。', 6000);
      authDone(me);
    } catch (x) {
      setServer({ field: x instanceof ApiError ? fieldOf(x) : null, text: messageOf(x) });
      setBusy(false);
    }
  };

  if (!registration) {
    return (
      <div className="acc-form">
        <p className="acc-closed">暂时关闭了注册。已经有账号可以直接登录；需要开通账号请联系管理员。</p>
        <p className="acc-switch"><button type="button" onClick={onSwitch}>去登录</button></p>
      </div>
    );
  }

  return (
    <form className="acc-form" onSubmit={submit} noValidate>
      <Input id="acc-reg-name" label="用户名" hint="3–20 个字，字母、数字、下划线或中文；登录用，注册后不能改" error={show('username')}>
        <input id="acc-reg-name" className={`t2i-input ${show('username') ? 'is-bad' : ''}`} type="text" value={f.username} autoComplete="username" spellCheck={false} maxLength={20} data-autofocus onChange={(e) => put({ username: e.target.value })} />
      </Input>
      <Input id="acc-reg-pass" label="密码" hint={<>8–64 位，同时有字母和数字 <Strength value={f.password} /></>} error={show('password')}>
        <PasswordInput id="acc-reg-pass" value={f.password} onChange={(v) => put({ password: v })} autoComplete="new-password" error={!!show('password')} />
      </Input>
      <Input id="acc-reg-confirm" label="确认密码" error={show('confirm')}>
        <PasswordInput id="acc-reg-confirm" value={f.confirm} onChange={(v) => put({ confirm: v })} autoComplete="new-password" error={!!show('confirm')} />
      </Input>
      <div className="acc-row">
        <Input id="acc-reg-nick" label="昵称（选填）" hint="不填就用用户名" error={show('nickname')}>
          <input id="acc-reg-nick" className="t2i-input" type="text" value={f.nickname} maxLength={20} onChange={(e) => put({ nickname: e.target.value })} />
        </Input>
        <Input id="acc-reg-email" label="邮箱（选填）" hint="可用来登录，不发验证邮件" error={show('email')}>
          <input id="acc-reg-email" className={`t2i-input ${show('email') ? 'is-bad' : ''}`} type="email" value={f.email} autoComplete="email" spellCheck={false} maxLength={120} onChange={(e) => put({ email: e.target.value })} />
        </Input>
      </div>
      <div className="acc-field">
        <span className="acc-label" id="acc-reg-cur">结算币种</span>
        <div className="acc-seg" role="radiogroup" aria-labelledby="acc-reg-cur">
          {(['CNY', 'JPY'] as const).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={f.currency === c} className={f.currency === c ? 'is-on' : ''} onClick={() => put({ currency: c })}>
              {CURRENCY_NAME[c]}
            </button>
          ))}
        </div>
        <p className="acc-field-hint">只影响价格怎么显示，积分都一样，之后可以在账户中心改</p>
      </div>
      <label className={`acc-agree ${show('agree') ? 'is-bad' : ''}`}>
        <input type="checkbox" checked={f.agree} onChange={(e) => put({ agree: e.target.checked })} />
        <span>我已阅读并同意《用户协议》和《隐私说明》</span>
      </label>
      {show('agree') && <p className="acc-field-err" role="alert">{show('agree')}</p>}
      <div className="acc-terms-list">
        <TermsBlock doc={USER_AGREEMENT} />
        <TermsBlock doc={PRIVACY_NOTICE} />
      </div>
      {server && !server.field && <p className="acc-form-err" role="alert">{server.text}</p>}
      <Btn variant="primary" type="submit" className="acc-submit" disabled={busy}>{busy ? '正在注册…' : '注册并登录'}</Btn>
      <p className="acc-gift-note"><i aria-hidden="true">✦</i> 注册即送 100 积分，约可出 10 张 1K 图</p>
      <p className="acc-switch">已经有账号？<button type="button" onClick={onSwitch}>去登录</button></p>
    </form>
  );
}

// ───────────── 弹窗 ─────────────

export function AuthDialog(): ReactNode {
  const req = accUi.use((s) => s.auth);
  const [tab, setTab] = useState<'login' | 'register'>(req?.tab ?? 'login');
  useEffect(() => { if (req) setTab(req.tab); }, [req]);
  if (!req) return null;
  return (
    <Dialog title={tab === 'login' ? '登录星绘' : '注册星绘账号'} size="sm" className="acc-dialog acc-auth" onClose={closeAuth}>
      {req.reason && <p className="acc-reason" role="status">{req.reason}</p>}
      <div className="acc-tabs" role="tablist" aria-label="登录或注册" style={{ ['--i' as string]: tab === 'login' ? 0 : 1 }}>
        <span className="acc-tabs-thumb" />
        <button type="button" role="tab" aria-selected={tab === 'login'} className={tab === 'login' ? 'is-on' : ''} onClick={() => setTab('login')}>登录</button>
        <button type="button" role="tab" aria-selected={tab === 'register'} className={tab === 'register' ? 'is-on' : ''} onClick={() => setTab('register')}>注册</button>
      </div>
      <div className="acc-tab-body" key={tab}>
        {tab === 'login' ? <LoginForm onSwitch={() => setTab('register')} /> : <RegisterForm onSwitch={() => setTab('login')} />}
      </div>
    </Dialog>
  );
}

// ───────────── 改密码（共用：强制改密码弹窗、账户中心「安全」页） ─────────────

export function PasswordForm({ forced, onDone }: { forced?: boolean; onDone: () => void }): ReactNode {
  const [f, setF] = useState({ old: '', next: '', confirm: '' });
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const put = (patch: Partial<typeof f>) => { setF((x) => ({ ...x, ...patch })); setErr(null); };
  const errs = {
    old: f.old ? null : '请填现在的密码',
    next: passwordProblem(f.next) ?? (f.next && f.next === f.old ? '新密码不能和旧密码一样' : null),
    confirm: f.confirm !== f.next ? '两次输入的新密码不一样' : null,
  };
  const show = (k: keyof typeof errs) => (touched ? errs[k] : null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setTouched(true);
    if (Object.values(errs).some(Boolean)) return;
    setBusy(true);
    try {
      await changePassword(f.old, f.next);
      setF({ old: '', next: '', confirm: '' });
      setTouched(false);
      accToast('密码已改好。其他设备上的登录已退出。');
      void refreshMe();
      onDone();
    } catch (x) {
      setErr(messageOf(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="acc-form acc-pass-form" onSubmit={submit} noValidate>
      <Input id="acc-pw-old" label={forced ? '现在的密码（管理员给你的那个）' : '现在的密码'} error={show('old')}>
        <PasswordInput id="acc-pw-old" value={f.old} onChange={(v) => put({ old: v })} autoComplete="current-password" error={!!show('old')} autoFocus />
      </Input>
      <Input id="acc-pw-new" label="新密码" hint={<>8–64 位，同时有字母和数字 <Strength value={f.next} /></>} error={show('next')}>
        <PasswordInput id="acc-pw-new" value={f.next} onChange={(v) => put({ next: v })} autoComplete="new-password" error={!!show('next')} />
      </Input>
      <Input id="acc-pw-confirm" label="再输一次新密码" error={show('confirm')}>
        <PasswordInput id="acc-pw-confirm" value={f.confirm} onChange={(v) => put({ confirm: v })} autoComplete="new-password" error={!!show('confirm')} />
      </Input>
      {err && <p className="acc-form-err" role="alert">{err}</p>}
      <Btn variant="primary" type="submit" className="acc-submit" disabled={busy}>{busy ? '正在保存…' : '改密码'}</Btn>
    </form>
  );
}

export function PasswordDialog(): ReactNode {
  const req = accUi.use((s) => s.password);
  if (!req) return null;
  return (
    <Dialog title="请先改密码" size="sm" className="acc-dialog acc-pw-dialog" onClose={closePasswordChange}>
      <p className="acc-reason" role="status">管理员要求你先换一个自己的密码。改好以后会接着做刚才的操作。</p>
      <PasswordForm forced onDone={passwordChanged} />
    </Dialog>
  );
}
