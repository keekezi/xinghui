// 设置 →「模型与密钥」：生图模型（主用、备用）、视觉模型、超时。
// 密钥只写不读：服务端只告诉这里「存没存、末四位」，输入框留空表示不改。保存只提交改动过的字段。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, explainError, getAdminConfig, getAdminToken, saveAdminConfig, setAdminToken, testProvider } from '../api';
import type { AdminConfig, AdminProvider, TestResult } from '../api';
import { Btn, Segmented } from '../components/controls';
import { toast } from '../state';
import { Field, Notice, SecretInput, Spinner, Switch, TextInput } from './fields';
import { BACKUP, DEFAULT_LABEL, PRIMARY, TIMEOUT_RANGE, buildPatch, errorArea, providersOf, toForm, unusableReason, validate, willHaveKey } from './form';
import type { Form, ProviderForm, VisionForm } from './form';

type Load = 'loading' | 'ready' | 'token' | 'disabled' | 'error';
interface TestState { busy: boolean; result?: TestResult; error?: string }

const PLACEHOLDER: Record<string, { base: string; model: string }> = {
  [PRIMARY]: { base: 'https://sub.fatesage.cn/v1', model: 'gpt-image-2.6-sunburst' },
  [BACKUP]: { base: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedream-…' },
};
const ROLE: Record<string, string> = { [PRIMARY]: '主用', [BACKUP]: '备用' };
const isAuth = (e: unknown) => e instanceof ApiError && (e.code === 'admin_token_required' || e.code === 'admin_token_invalid');

/** 配置文件只显示文件名：完整的服务器路径对使用者没用，还会露出目录结构（放在 title 里，鼠标悬停才看得到） */
const fileName = (path: string | undefined): string => (path ?? '').split(/[\/]/).pop() ?? '';

export function ModelsTab({ onDirty }: { onDirty: (dirty: boolean) => void }) {
  const [load, setLoad] = useState<Load>('loading');
  const [loadError, setLoadError] = useState('');
  const [cfg, setCfg] = useState<AdminConfig | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  /** 令牌：null 不需要；required 没填；invalid 填了但不对 */
  const [auth, setAuth] = useState<null | 'required' | 'invalid'>(null);
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ text: string; area: string | null } | null>(null);
  const [savedAt, setSavedAt] = useState(0);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  /** 哪一把密钥正在问「确定清除吗」 */
  const [clearAsk, setClearAsk] = useState<string | null>(null);
  const [shake, setShake] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const fetchConfig = useCallback(async () => {
    setLoad('loading');
    try {
      const c = await getAdminConfig();
      if (!alive.current) return;
      setCfg(c); setForm(toForm(c)); setAuth(null); setSaveError(null); setLoad('ready');
    } catch (e) {
      if (!alive.current) return;
      if (isAuth(e)) {
        setAuth((e as ApiError).code === 'admin_token_invalid' && getAdminToken() ? 'invalid' : 'required');
        setLoad('token');
      } else if (e instanceof ApiError && e.code === 'admin_disabled') setLoad('disabled');
      else {
        // 旧服务端没有这个接口时是 404；说清楚，别只写「服务端返回 404」
        setLoadError(e instanceof ApiError && e.status === 404 ? '这个服务端还没有「网页配置」接口（/api/admin/config）。把服务端更新到新版后再打开。' : explainError(e));
        setLoad('error');
      }
    }
  }, []);
  useEffect(() => { void fetchConfig(); }, [fetchConfig]);
  // 读完才知道要令牌：这时把焦点放进令牌输入框（窗口打开那一下输入框还不存在）
  useEffect(() => {
    if (load === 'token') document.querySelector<HTMLElement>('.set-dialog .set-token input')?.focus();
  }, [load]);

  const patch = useMemo(() => (cfg && form ? buildPatch(cfg, form) : null), [cfg, form]);
  const dirty = !!patch;
  const errors = useMemo(() => (form ? validate(form) : {}), [form]);
  const hasErrors = Object.keys(errors).length > 0;
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);

  const saved = useMemo(() => (cfg ? providersOf(cfg) : []), [cfg]);
  const savedOf = (id: string): AdminProvider | undefined => saved.find((p) => p.id === id);

  const edit = (fn: (f: Form) => Form) => { setForm((f) => (f ? fn(f) : f)); setSaveError(null); };
  const editProvider = (id: string, p: Partial<ProviderForm>) => {
    edit((f) => ({ ...f, providers: f.providers.map((x) => (x.id === id ? { ...x, ...p } : x)) }));
    // 改过配置，上一次的测试结果就不作数了
    setTests((t) => (t[`image:${id}`] && !t[`image:${id}`]!.busy ? { ...t, [`image:${id}`]: { busy: false } } : t));
  };
  const editVision = (p: Partial<VisionForm>) => {
    edit((f) => ({ ...f, vision: { ...f.vision, ...p } }));
    setTests((t) => (t.vision && !t.vision.busy ? { ...t, vision: { busy: false } } : t));
  };

  /** 保存。成功返回真。 */
  const save = async (): Promise<boolean> => {
    if (!cfg || !form || saving) return false;
    if (hasErrors) {
      setShake((n) => n + 1);
      requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return false;
    }
    if (!patch) return true;
    setSaving(true); setSaveError(null);
    try {
      const next = await saveAdminConfig(patch);
      if (!alive.current) return false;
      setCfg(next); setForm(toForm(next)); setAuth(null); setClearAsk(null); setSavedAt(Date.now());
      toast('已保存，立即生效');
      return true;
    } catch (e) {
      if (!alive.current) return false;
      if (isAuth(e)) setAuth(getAdminToken() ? 'invalid' : 'required');
      else if (e instanceof ApiError && e.code === 'bad_config') {
        const text = e.message || '配置有问题，服务端没有接受。';
        setSaveError({ text, area: errorArea(`${e.detail ?? ''} ${text}`) });
      } else setSaveError({ text: `没有保存成功：${explainError(e)}`, area: null });
      setShake((n) => n + 1);
      return false;
    } finally {
      if (alive.current) setSaving(false);
    }
  };

  const discard = () => {
    if (!cfg) return;
    setForm(toForm(cfg)); setSaveError(null); setClearAsk(null); setTests({});
  };

  /** 测试连接。有没保存的改动时先保存（测的是服务器上存的那份配置）。 */
  const runTest = async (key: string, target: 'image' | 'vision', id?: string) => {
    if (tests[key]?.busy) return;
    setTests((t) => ({ ...t, [key]: { busy: true } }));
    if (dirty && !(await save())) {
      if (alive.current) setTests((t) => ({ ...t, [key]: { busy: false, error: '改动还没保存成功，先处理上面的问题再测试。' } }));
      return;
    }
    try {
      const r = await testProvider(target, id);
      if (alive.current) setTests((t) => ({ ...t, [key]: { busy: false, result: r } }));
    } catch (e) {
      if (!alive.current) return;
      if (isAuth(e)) setAuth(getAdminToken() ? 'invalid' : 'required');
      const text = e instanceof ApiError && e.status === 404 ? '这个服务端还没有「测试连接」接口。' : explainError(e);
      setTests((t) => ({ ...t, [key]: { busy: false, error: e instanceof ApiError && e.detail ? `${text}（${e.detail}）` : text } }));
    }
  };

  const submitToken = async () => {
    const t = token.trim();
    if (!t) return;
    setAdminToken(t);
    setToken('');
    if (cfg) {
      // 表单还在（保存或测试时才发现令牌不对）：换好令牌，留着改动
      setAuth(null);
      toast('令牌已更新，再点一次保存');
    } else await fetchConfig();
  };

  const tokenBox = (
    <form className="set-token" onSubmit={(e) => { e.preventDefault(); void submitToken(); }}>
      <Field label="管理令牌" error={auth === 'invalid' ? '这个令牌不对，再核对一下。' : null} hint="就是服务器 .env 里 XH_ADMIN_TOKEN 的值。只在这个标签页里记住，关掉就忘。">
        {(id, desc) => <SecretInput id={id} aria-describedby={desc} value={token} onChange={setToken} invalid={auth === 'invalid'} placeholder="粘贴管理令牌" data-autofocus />}
      </Field>
      <Btn variant="primary" type="submit" disabled={!token.trim()}>确认</Btn>
    </form>
  );

  if (load === 'loading') {
    return <div className="set-state" role="status"><Spinner size={22} /><p>正在读取服务器上的配置</p></div>;
  }
  if (load === 'token') {
    return (
      <div className="set-state set-state-form">
        <span className="set-lock" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="10.5" width="14" height="9.5" rx="2.5" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" /><path d="M12 14.5v2" /></svg>
        </span>
        <h3>需要管理令牌</h3>
        <p>模型与密钥存在服务器上，改它之前要先确认是管理员。</p>
        {tokenBox}
      </div>
    );
  }
  if (load === 'disabled') {
    return (
      <div className="set-state">
        <h3>这台服务器没有开放网页配置</h3>
        <p>只有从服务器本机打开页面，或者服务器设了管理令牌，才能在网页里改密钥。</p>
        <ol className="set-steps">
          <li>打开服务器上项目目录里的 <code>.env</code> 文件</li>
          <li>加一行 <code>XH_ADMIN_TOKEN=一串只有你知道的字符</code></li>
          <li>重启服务（<code>npm start</code>），回到这里点「重试」，填入这个令牌</li>
        </ol>
        <Btn onClick={() => void fetchConfig()}>重试</Btn>
      </div>
    );
  }
  if (load === 'error' || !cfg || !form) {
    return (
      <div className="set-state">
        <h3>读不到配置</h3>
        <p>{loadError || '出错了，请再试一次。'}</p>
        <Btn onClick={() => void fetchConfig()}>重试</Btn>
      </div>
    );
  }

  const primary = form.providers.find((p) => p.id === PRIMARY)!;
  const backup = form.providers.find((p) => p.id === BACKUP)!;
  const primaryWhy = unusableReason(savedOf(PRIMARY), primary);
  const backupWhy = unusableReason(savedOf(BACKUP), backup);
  const nameOf = (p: ProviderForm) => p.label.trim() || DEFAULT_LABEL[p.id] || p.id;
  const areaError = (area: string) => (saveError?.area === area ? <p className="set-area-error" role="alert">{saveError.text}</p> : null);

  const testLine = (key: string, model: string): ReactNode => {
    const t = tests[key];
    if (!t || t.busy) return null;
    if (t.error) return <p className="set-test is-bad" role="status"><i aria-hidden="true" />{t.error}</p>;
    const r = t.result;
    if (!r) return null;
    if (!r.ok) return <p className="set-test is-bad" role="status"><i aria-hidden="true" />没连上（{r.ms} 毫秒）{r.detail ? `：${r.detail}` : ''}</p>;
    return (
      <p className={`set-test ${r.modelFound ? 'is-ok' : 'is-warn'}`} role="status">
        <i aria-hidden="true" />
        <span>
          连通，用时 <b className="num">{r.ms}</b> 毫秒。
          {r.modelFound
            ? `上游的模型列表里有「${model}」。`
            : r.models.length
              ? `上游的模型列表里没有「${model || '（空）'}」，可以从模型名的候选里挑一个（共 ${r.models.length} 个）。`
              : '上游没有给出模型列表，没法核对模型名。'}
          {r.detail ? `（${r.detail}）` : ''}
        </span>
      </p>
    );
  };

  const keyField = (who: string, name: string, f: { key: string; clearKey: boolean }, s: { keySet: boolean; keyTail: string } | undefined, onEdit: (p: { key?: string; clearKey?: boolean }) => void) => {
    const has = !!s?.keySet;
    const aside = f.clearKey && !f.key.trim() ? '保存后清除' : has ? <>已保存，末四位 <span className="num">••••{s?.keyTail}</span></> : '还没有保存密钥';
    return (
      <Field label="密钥" aside={aside} className="set-col-2" hint={has ? '留空表示不改。填了新的，保存后替换旧的。' : '只发给服务器保存，之后浏览器拿不到完整密钥。'}>
        {(id, desc) => (
          <>
            <SecretInput id={id} aria-describedby={desc} value={f.key} onChange={(v) => onEdit({ key: v, ...(v.trim() ? { clearKey: false } : {}) })} placeholder={has ? '留空表示不改' : '粘贴密钥，如 sk-…'} />
            {has && !f.key.trim() && (
              <div className="set-key-ops">
                {f.clearKey ? (
                  <>
                    <span className="set-key-pending">点「保存」后，服务器上{name}的密钥会被清除。</span>
                    <button type="button" className="set-link" onClick={() => onEdit({ clearKey: false })}>撤回</button>
                  </>
                ) : clearAsk === who ? (
                  <span className="set-confirm" role="alertdialog" aria-label="确认清除密钥">
                    <span>确定清除？清除后{name}不能用，要重新填才行。</span>
                    <button type="button" className="set-link is-danger" data-autofocus-confirm onClick={() => { onEdit({ clearKey: true }); setClearAsk(null); }}>清除</button>
                    <button type="button" className="set-link" onClick={() => setClearAsk(null)}>不清除</button>
                  </span>
                ) : (
                  <button type="button" className="set-link is-danger" onClick={() => setClearAsk(who)}>清除密钥</button>
                )}
              </div>
            )}
          </>
        )}
      </Field>
    );
  };

  const card = (p: ProviderForm, index: number) => {
    const s = savedOf(p.id);
    const key = `image:${p.id}`;
    const t = tests[key];
    const ph = PLACEHOLDER[p.id] ?? PLACEHOLDER[PRIMARY]!;
    const candidates = t?.result?.models ?? [];
    const listId = `set-models-${p.id}`;
    const why = unusableReason(s, p);
    const isActive = form.active === p.id;
    return (
      <article key={p.id} className={`set-card ${p.enabled ? 'is-on' : 'is-off'} ${isActive ? 'is-active' : ''}`} data-provider={p.id} style={{ animationDelay: `${index * 60}ms` }}>
        <header className="set-card-head">
          <span className="set-role">{ROLE[p.id] ?? '其他'}</span>
          <h4>{nameOf(p)}</h4>
          <span className={`set-chip ${why ? 'is-mute' : 'is-ok'}`}>{why ?? (isActive ? '正在使用' : '已就绪')}</span>
          <Switch checked={p.enabled} onChange={(v) => editProvider(p.id, { enabled: v })} label="启用" />
        </header>
        {areaError(`p.${p.id}`)}
        <div className="set-grid">
          <Field label="名称" hint="给自己看的名字，会显示在生成结果上。">
            {(id, desc) => <TextInput id={id} aria-describedby={desc} value={p.label} onChange={(v) => editProvider(p.id, { label: v })} placeholder={DEFAULT_LABEL[p.id] ?? '起个名字'} maxLength={40} />}
          </Field>
          <Field label="模型名" error={errors[`p.${p.id}.model`]} hint={candidates.length ? `测试连接拿到了 ${candidates.length} 个候选，点输入框可以挑。` : '要和上游的模型名一字不差。'}>
            {(id, desc) => (
              <>
                <TextInput id={id} aria-describedby={desc} value={p.model} onChange={(v) => editProvider(p.id, { model: v })} placeholder={ph.model} invalid={!!errors[`p.${p.id}.model`]} list={candidates.length ? listId : undefined} />
                {candidates.length > 0 && <datalist id={listId}>{candidates.map((m) => <option key={m} value={m} />)}</datalist>}
              </>
            )}
          </Field>
          <Field label="接口地址" className="set-col-2" error={errors[`p.${p.id}.base`]} hint="OpenAI 兼容接口的地址，一般以 /v1 结尾。">
            {(id, desc) => <TextInput id={id} aria-describedby={desc} value={p.base} onChange={(v) => editProvider(p.id, { base: v })} placeholder={ph.base} invalid={!!errors[`p.${p.id}.base`]} inputMode="url" />}
          </Field>
          {keyField(key, `「${nameOf(p)}」`, p, s, (x) => editProvider(p.id, x))}
        </div>
        <footer className="set-card-foot">
          <Btn className="set-test-btn" disabled={!!t?.busy || saving || !p.base.trim()} title={p.base.trim() ? '问上游要一次模型列表，不产生生图费用' : '先填接口地址'} onClick={() => void runTest(key, 'image', p.id)}>
            {t?.busy ? <><Spinner />正在测试</> : dirty ? '保存并测试' : '测试连接'}
          </Btn>
          {testLine(key, p.model.trim())}
        </footer>
      </article>
    );
  };

  const vt = tests.vision;
  const visionCandidates = vt?.result?.models ?? [];
  const visionHasKey = willHaveKey(cfg.vision, form.vision);

  return (
    <div className="set-models" ref={root}>
      <div className="set-scroll">
        {auth && (
          <Notice tone="warn" title={auth === 'invalid' ? '管理令牌不对' : '需要管理令牌'}>
            改动还在，换好令牌后再点一次保存。
            {tokenBox}
          </Notice>
        )}

        <section className="set-sec">
          <header className="set-sec-head">
            <h3>生图模型</h3>
            <p>修图台的「模型修图」和文生图工作台用它出图。先配主用；备用留给 Seedream，主用出不了图时顶上。</p>
          </header>
          <div className="set-cards">{form.providers.map(card)}</div>

          <div className="set-route">
            <div className="set-route-row">
              <div className="set-route-text">
                <strong>主用模型</strong>
                <small>{backupWhy ? `备用${backupWhy}，暂时只能用主用。` : primaryWhy ? `主用${primaryWhy}，可以先切到备用。` : '平时出图先找它。'}</small>
              </div>
              <Segmented
                label="主用模型" value={form.active}
                options={[
                  { id: PRIMARY, label: nameOf(primary), disabled: !!primaryWhy && form.active !== PRIMARY },
                  { id: BACKUP, label: nameOf(backup), disabled: !!backupWhy && form.active !== BACKUP },
                ]}
                onChange={(v) => edit((f) => ({ ...f, active: v }))}
              />
            </div>
            <Switch
              checked={form.fallback && !backupWhy && !primaryWhy} disabled={!!backupWhy || !!primaryWhy}
              onChange={(v) => edit((f) => ({ ...f, fallback: v }))}
              label="主用失败时自动换备用"
              note={backupWhy ? `备用${backupWhy}，配好并启用后才能打开。` : primaryWhy ? `主用${primaryWhy}，两个都能用时才有意义。` : '主用超时或报错时，同一次生成改由另一个模型出图，结果上会标明。'}
            />
          </div>
        </section>

        <section className="set-sec">
          <header className="set-sec-head">
            <h3>视觉模型<span className="set-tag">AI 微调用</span></h3>
            <p>看一眼缩小的预览图，判断这张照片怎么调。不配也能用，只是没有 AI 微调。</p>
          </header>
          <article className={`set-card ${visionHasKey ? 'is-on' : 'is-off'}`} data-provider="vision">
            {areaError('vision')}
            <div className="set-grid">
              <Field label="接口地址" error={errors['vision.base']}>
                {(id, desc) => <TextInput id={id} aria-describedby={desc} value={form.vision.base} onChange={(v) => editVision({ base: v })} placeholder="https://api.openai.com/v1" invalid={!!errors['vision.base']} inputMode="url" />}
              </Field>
              <Field label="模型名" error={errors['vision.model']} hint={visionCandidates.length ? `测试连接拿到了 ${visionCandidates.length} 个候选，点输入框可以挑。` : undefined}>
                {(id, desc) => (
                  <>
                    <TextInput id={id} aria-describedby={desc} value={form.vision.model} onChange={(v) => editVision({ model: v })} placeholder="能看图的模型，如 gpt-4o-mini" invalid={!!errors['vision.model']} list={visionCandidates.length ? 'set-models-vision' : undefined} />
                    {visionCandidates.length > 0 && <datalist id="set-models-vision">{visionCandidates.map((m) => <option key={m} value={m} />)}</datalist>}
                  </>
                )}
              </Field>
              {keyField('vision', '视觉模型', form.vision, cfg.vision, editVision)}
            </div>
            <footer className="set-card-foot">
              <Btn className="set-test-btn" disabled={!!vt?.busy || saving || !form.vision.base.trim()} title={form.vision.base.trim() ? '问上游要一次模型列表，不产生费用' : '先填接口地址'} onClick={() => void runTest('vision', 'vision')}>
                {vt?.busy ? <><Spinner />正在测试</> : dirty ? '保存并测试' : '测试连接'}
              </Btn>
              {testLine('vision', form.vision.model.trim())}
            </footer>
          </article>
        </section>

        <section className="set-sec">
          <header className="set-sec-head">
            <h3>超时</h3>
            <p>等上游多久算失败。生图慢，给宽一些；微调要快，等不到就按规则配方来。</p>
          </header>
          {areaError('timeouts')}
          <div className="set-grid set-grid-narrow">
            <Field label="生图超时" error={errors['t.image']} hint={`${TIMEOUT_RANGE.image[0]}–${TIMEOUT_RANGE.image[1]} 秒`}>
              {(id, desc) => <TextInput id={id} aria-describedby={desc} value={form.imageSec} onChange={(v) => edit((f) => ({ ...f, imageSec: v }))} invalid={!!errors['t.image']} inputMode="numeric" unit="秒" className="num" />}
            </Field>
            <Field label="AI 微调超时" error={errors['t.advice']} hint={`${TIMEOUT_RANGE.advice[0]}–${TIMEOUT_RANGE.advice[1]} 秒`}>
              {(id, desc) => <TextInput id={id} aria-describedby={desc} value={form.adviceSec} onChange={(v) => edit((f) => ({ ...f, adviceSec: v }))} invalid={!!errors['t.advice']} inputMode="numeric" unit="秒" className="num" />}
            </Field>
          </div>
        </section>

        <footer className="set-foot-note">
          <p title={cfg.file ? `服务器上的位置：${cfg.file}` : undefined}>配置文件：<code>{fileName(cfg.file) || '（服务端没有告知名称）'}</code>，保存在服务器上。</p>
          <p>密钥只保存在服务器上。浏览器拿不到完整密钥，这里只显示末四位。</p>
        </footer>
      </div>

      <div className={`set-bar ${dirty ? 'is-dirty' : ''}`}>
        <p key={shake} className={`set-bar-status ${shake ? 'is-shake' : ''}`} role="status">
          {saveError ? <span className="is-bad">{saveError.text}</span>
            : hasErrors ? <span className="is-bad">有 {Object.keys(errors).length} 处填得不对，改好才能保存。</span>
            : dirty ? <span className="is-dirty"><i aria-hidden="true" />有未保存的改动</span>
            : savedAt ? <span className="is-ok" key={savedAt}><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path className="set-tick" d="M3 8.5l3.2 3.2L13 5" pathLength={1} /></svg>已保存，立即生效</span>
            : <span>改完点「保存」，立即生效，不用重启。</span>}
        </p>
        <Btn variant="quiet" disabled={!dirty || saving} onClick={discard}>放弃改动</Btn>
        <Btn variant="primary" className="set-save" disabled={!dirty || saving} onClick={() => void save()}>
          {saving ? <><Spinner />正在保存</> : '保存'}
        </Btn>
      </div>
    </div>
  );
}
