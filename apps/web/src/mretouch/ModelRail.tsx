// 模型修图栏（方案 1.6、3、5.1、5.2、6.2、6.3）：模板选择（品类修图 / 一键改造）、档次、风格、强度与保护项、
// 补充要求、底图、尺寸、保脸、存进资产、同意、提交按钮、常用配方。没有 props，从 store 读。
// 宽屏是一条竖栏（暗房在右、影楼在左，位置由 App 的布局决定）；宽度 ≤ 760 时变成底部抽屉，提交按钮吸在抽屉底部。
// 外壳由 C 包的 ModelStage.ModelRailBox 提供：栏的位置、修图方式开关、窄屏的把手与底部抽屉都在外壳里；
// 这里只管栏的内容，宽屏时自己内部滚动、提交区吸底，窄屏时在抽屉里提交区同样吸底。两套外观结构相同，差别全在 rail.css。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { getHealth, TIER_LABEL, TIERS } from '../api';
import type { Health, Tier } from '../api';
import { Btn, Segmented, Slider } from '../components/controls';
import { openSettings } from '../shell';
import { store, toast } from '../state';
import { Icon, IconBtn, Select, Switch } from '../txt2img/ui';
import { localAvailable } from './base';
import {
  CONSENT_TEXT, CONSENT_TITLE, KEEP_FACE_HINT, OBJECT_NOTE, OPTION_LABEL, SAVE_ASSETS_HINT, SKIN_GENTLE_MAX, SKIN_GENTLE_TICK,
  SKIN_HINT, SKIN_HINT_GENTLE, SKIN_QUICK, TIER_HINT, TIER_NAME,
} from './catalog/common';
import { TRANSFORM_GROUPS, TRANSFORMS, categoryKind, categoryOf, styleOf, transformOf } from './catalog/index';
import { CategoryPicker, KIND_LABEL, markOf } from './CategoryPicker';
import { CUSTOM_MAX, PROMPT_MAX, compile, defaultBase, isPortrait, normalizeSpec, skinLabel, skinMax } from './compile';
import { openRail } from './ModelStage';
import { account, batchCap, plansStore, unitPrice } from '../account/store';
import { billingOn, needCredits, retouchCost } from '../account/gate';
import { CreditCost } from '../account/CreditCost';
import { estimateMs, submit } from './runner';
import {
  BATCH_LIMIT, DEFAULT_SPEC, applyFavorite, approvedVersion, askBatch, countJobs, jobOf, mr, removeFavorite, saveFavorite,
  setConsent, setSaveToAssets, setSpec,
} from './store';
import type { BaseKind, CategoryDef, ModelSpec, RecipeTier, RetouchOptions, StyleDef, TransformDef } from './types';
import '../txt2img/ui.css';
import './rail.css';

type RecipeSpec = Extract<ModelSpec, { kind: 'recipe' }>;
type TransformSpec = Extract<ModelSpec, { kind: 'transform' }>;

/** 这一次打开页面里，两种模板各自上次停在哪（切回来时恢复） */
const lastTemplate: { recipe: { category: string; tier: RecipeTier; style: string } | null; transform: { transform: string; option: string | null } | null } = { recipe: null, transform: null };

/** 风格小卡片的色调示意：按风格的名称和说明归到一类色块（颜色在 rail.css 的变量里） */
export function toneOf(s: StyleDef): string {
  const t = `${s.key} ${s.name} ${s.hint}`;
  if (/mono|黑白|灰阶/.test(t)) return 'mono';
  if (/sepia|旧影|泛黄|faithful|faded|colorize/.test(t)) return 'sepia';
  if (/朱|红|喜庆|vermilion|chinese/.test(t)) return 'red';
  if (/夜|暗|低调|dark|night|moody|lowkey|spotlight|executive|dusk|蓝调/.test(t)) return 'night';
  if (/日落|金|暖|奶油|golden|sunset|warm|cream|bakery|lantern|烛/.test(t)) return 'warm';
  if (/冷|都市|cool|urban|coastal|海|水/.test(t)) return 'cool';
  if (/绿|园林|林|森|fresh|forest|garden|outdoor|natural|botanical|山野/.test(t)) return 'green';
  if (/粉彩|柔彩|童话|pastel|storybook|playful|活力|鲜明|vivid|pop/.test(t)) return 'pastel';
  if (/胶片|film|cinema|电影|复古/.test(t)) return 'film';
  if (/柔|雾|轻透|airy|soft|milky|日光|明亮|bright|清新|daylight|sunny/.test(t)) return 'airy';
  return 'neutral';
}

function minutes(ms: number): string {
  if (!ms) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `大约 ${Math.max(10, Math.round(s / 10) * 10)} 秒`;
  return `大约 ${Math.round(s / 60)} 分钟`;
}

/** 栏里的一段：影楼外观显示编号 01–05，暗房只显示标题 */
function Step({ no, title, extra, children, className = '' }: { no?: string; title: string; extra?: ReactNode; children: ReactNode; className?: string }): ReactNode {
  return (
    <section className={`mr-step ${className}`} aria-label={title}>
      <header className="mr-step-head">
        {no && <span className="mr-step-no num" aria-hidden="true">{no}</span>}
        <h3>{title}</h3>
        {extra && <span className="mr-step-extra">{extra}</span>}
      </header>
      <div className="mr-step-body">{children}</div>
    </section>
  );
}

function Check({ checked, onChange, disabled, children, title }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; children: ReactNode; title?: string }): ReactNode {
  return (
    <label className={`mr-check ${checked ? 'is-on' : ''} ${disabled ? 'is-off' : ''}`} title={title}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="mr-check-box" aria-hidden="true"><Icon name="check" size={12} /></span>
      <span className="mr-check-text">{children}</span>
    </label>
  );
}

function StyleGrid({ cat, value, onPick }: { cat: CategoryDef; value: string; onPick: (key: string) => void }): ReactNode {
  return (
    <div className="mr-styles" role="radiogroup" aria-label="风格" key={cat.key}>
      {cat.styles.map((s, i) => (
        <button
          key={s.key}
          type="button"
          role="radio"
          aria-checked={s.key === value}
          className={`mr-style ${s.key === value ? 'is-on' : ''}`}
          style={{ ['--d' as string]: `${i * 40}ms` } as CSSProperties}
          title={`${s.name}：${s.hint}`}
          onClick={() => onPick(s.key)}
        >
          <span className={`mr-swatch is-${toneOf(s)}`} aria-hidden="true"><i /></span>
          <b>{s.name}</b>
          <span className="mr-style-hint">{s.hint}</span>
        </button>
      ))}
    </div>
  );
}

function TransformList({ value, onPick }: { value: string; onPick: (id: string) => void }): ReactNode {
  return (
    <div className="mr-tfs">
      {TRANSFORM_GROUPS.map((g) => (
        <div key={g} className="mr-tf-group" role="radiogroup" aria-label={g}>
          <span className="mr-tf-group-name">{g}</span>
          <div className="mr-tf-chips">
            {TRANSFORMS.filter((t) => t.group === g).map((t) => (
              <button key={t.id} type="button" role="radio" aria-checked={t.id === value} className={`mr-tf ${t.id === value ? 'is-on' : ''}`} title={t.hint} onClick={() => onPick(t.id)}>
                {t.name}
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** 一键改造的正文：只读框 +「改写」；改写后是可编辑的自由提示词，KEEP_TRANSFORM 仍自动追加 */
function TransformBody({ tf, spec, put }: { tf: TransformDef; spec: TransformSpec; put: (patch: Partial<TransformSpec>) => void }): ReactNode {
  const opt = tf.options?.find((o) => o.id === spec.option) ?? tf.options?.[0];
  const text = tf.body.replace('{选项}', opt?.text ?? '');
  const editing = spec.body !== null;
  const area = useRef<HTMLTextAreaElement>(null);
  return (
    <div className={`mr-tf-body ${editing ? 'is-editing' : ''}`}>
      <p className="mr-tf-hint">{tf.hint}</p>
      {tf.options?.length && !editing ? (
        <div className="mr-row">
          <span className="mr-row-label">{tf.optionLabel}</span>
          <Segmented<string> label={tf.optionLabel ?? '选项'} value={opt?.id ?? ''} options={tf.options.map((o) => ({ id: o.id, label: o.label }))} onChange={(v) => put({ option: v })} />
        </div>
      ) : null}
      {editing ? (
        <textarea
          ref={area}
          className="mr-textarea mr-tf-text"
          value={spec.body ?? ''}
          rows={6}
          aria-label="改写后的提示词"
          onChange={(e) => put({ body: e.target.value })}
        />
      ) : (
        <p className="mr-tf-text is-read" aria-label="提示词正文">{text}</p>
      )}
      <div className="mr-tf-actions">
        {editing ? (
          <Btn variant="quiet" onClick={() => put({ body: null })}><Icon name="restore" size={14} /> 恢复原文</Btn>
        ) : (
          <Btn variant="quiet" onClick={() => { put({ body: text }); requestAnimationFrame(() => area.current?.focus()); }}><Icon name="edit" size={14} /> 改写</Btn>
        )}
        <span className="mr-tf-keep">「人物身份、构图不变」的要求会自动加在后面</span>
      </div>
    </div>
  );
}

function Favorites({ title }: { title: string }): ReactNode {
  const favorites = mr.use((s) => s.favorites);
  const [naming, setNaming] = useState<string | null>(null);
  const done = () => {
    if (naming === null) return;
    saveFavorite(naming);
    setNaming(null);
    toast('已存为常用，下次在这里点一下就能用');
  };
  return (
    <div className="mr-favs">
      <div className="mr-favs-head">
        <span className="mr-row-label">常用配方</span>
        {naming === null && (
          <Btn variant="quiet" className="mr-fav-save" onClick={() => setNaming(title)}><Icon name="star" size={14} /> 存为常用</Btn>
        )}
      </div>
      {naming !== null && (
        <div className="mr-fav-name">
          <input
            className="mr-input"
            value={naming}
            maxLength={40}
            autoFocus
            aria-label="常用配方的名字"
            onChange={(e) => setNaming(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') done(); if (e.key === 'Escape') { e.stopPropagation(); setNaming(null); } }}
          />
          <Btn variant="primary" onClick={done}>存</Btn>
          <Btn variant="quiet" onClick={() => setNaming(null)}>取消</Btn>
        </div>
      )}
      {favorites.length ? (
        <ul className="mr-fav-list">
          {favorites.map((f) => (
            <li key={f.id} className="mr-fav">
              <button type="button" className="mr-fav-use" title="用这套要求" onClick={() => { applyFavorite(f.id); toast(`已换成「${f.name}」`); }}>{f.name}</button>
              <IconBtn icon="close" label={`删掉「${f.name}」`} className="mr-fav-x" onClick={() => removeFavorite(f.id)} />
            </li>
          ))}
        </ul>
      ) : naming === null ? (
        <p className="mr-note">把这一整套要求存起来，下次一点就恢复。最多存 12 条，只存在这台电脑上。</p>
      ) : null}
      {favorites.length >= 12 && naming !== null && <p className="mr-note">已经有 12 条了，再存会挤掉最早的一条。</p>}
    </div>
  );
}

export function ModelRail(): ReactNode {
  const spec = mr.use((s) => s.spec);
  const consent = mr.use((s) => s.consent);
  const service = mr.use((s) => s.service);
  const saveAssets = mr.use((s) => s.saveToAssets);
  const lastStyles = mr.use((s) => s.lastStyles);
  const jobs = mr.use((s) => s.jobs);
  const concurrency = mr.use((s) => s.concurrency);
  mr.use((s) => s.photos); // 已通过版本变了要重算「修其余 N 张」
  account.use((s) => s.me); // 余额、套餐上限变了要重算消耗提示
  plansStore.use((s) => s.info);
  const photos = store.use((s) => s.photos);
  const currentId = store.use((s) => s.currentId);
  store.use((s) => s.engine); // 引擎状态变了要重算本机成片能不能用
  const local = localAvailable();

  const [picker, setPicker] = useState(false);
  const [health, setHealth] = useState<Health | null | 'pending'>('pending');

  useEffect(() => {
    let alive = true;
    getHealth().then((h) => { if (alive) setHealth(h); }).catch(() => { if (alive) setHealth(null); });
    return () => { alive = false; };
  }, [service]);

  const compiled = useMemo(() => compile(spec), [spec]);
  const portrait = isPortrait(spec);
  const max = skinMax(spec);
  const cat = spec.kind === 'recipe' ? categoryOf(spec.category) ?? null : null;
  const tf = spec.kind === 'transform' ? transformOf(spec.transform) ?? null : null;
  const gentle = cat ? cat.gentle : !!tf?.gentle;
  const kind = cat ? categoryKind(cat) : 'portrait';
  const base: BaseKind = spec.base === 'local' && !local ? 'original' : spec.base;
  const env = () => ({ localAvailable: local, localTouched: store.get().auto.touched, fromRefine: false });

  const put = (patch: Partial<RecipeSpec> | Partial<TransformSpec>) => setSpec({ ...spec, ...patch } as ModelSpec);
  const putOptions = (patch: Partial<RetouchOptions>) => put({ options: { ...spec.options, ...patch } });

  const toRecipe = (category: string, tier?: RecipeTier) => {
    const c = categoryOf(category) ?? categoryOf(DEFAULT_SPEC.kind === 'recipe' ? DEFAULT_SPEC.category : 'portrait')!;
    const style = styleOf(c, lastStyles[c.key]).key;
    const options = c.gentle ? { ...spec.options, skin: Math.min(spec.options.skin, SKIN_GENTLE_MAX) } : spec.options;
    const next: RecipeSpec = {
      kind: 'recipe', category: c.key, tier: tier ?? (spec.kind === 'recipe' ? spec.tier : lastTemplate.recipe?.tier ?? 'standard'), style,
      options, custom: spec.custom, base: spec.base, out: spec.out, keepFace: spec.keepFace, provider: spec.provider,
    };
    setSpec({ ...next, base: defaultBase(next, env()) });
  };
  const toTransform = (id: string) => {
    const t = transformOf(id) ?? TRANSFORMS[0];
    const options = t.gentle ? { ...spec.options, skin: Math.min(spec.options.skin, SKIN_GENTLE_MAX) } : spec.options;
    const keep = spec.kind === 'transform' && spec.transform === t.id;
    const next: TransformSpec = {
      kind: 'transform', transform: t.id, option: keep ? spec.option : lastTemplate.transform?.transform === t.id ? lastTemplate.transform.option : t.options?.[0]?.id ?? null,
      body: keep ? spec.body : null, options, custom: spec.custom, base: spec.base, out: spec.out, keepFace: spec.keepFace, provider: spec.provider,
    };
    setSpec({ ...next, base: defaultBase(next, env()) });
  };
  const switchTemplate = (k: ModelSpec['kind']) => {
    if (k === spec.kind) return;
    if (spec.kind === 'recipe') lastTemplate.recipe = { category: spec.category, tier: spec.tier, style: spec.style };
    else lastTemplate.transform = { transform: spec.transform, option: spec.option };
    if (k === 'recipe') toRecipe(lastTemplate.recipe?.category ?? (DEFAULT_SPEC.kind === 'recipe' ? DEFAULT_SPEC.category : 'portrait'), lastTemplate.recipe?.tier);
    else toTransform(lastTemplate.transform?.transform ?? TRANSFORMS[0].id);
  };

  // ───── 提交 ─────
  const counts = countJobs(jobs);
  const busy = counts.running + counts.queued;
  const curJob = currentId ? jobOf(currentId) : undefined;
  const restIds = photos.filter((p) => !approvedVersion(p.id)).map((p) => p.id);
  // 账号系统开着时，一批的张数再按套餐的批量上限收一道（me.limits.batchMax）
  const batchMax = Math.min(BATCH_LIMIT, batchCap());
  const batchIds = restIds.slice(0, batchMax);
  const allOpen = restIds.length === photos.length;
  const providers = (service?.providers ?? []).filter((p) => p.enabled);
  const hasServer = service ? true : health === 'pending' ? null : !!health;
  const configured = service ? service.configured : health && health !== 'pending' ? health.image.configured : null;
  const adminOpen = health && health !== 'pending' ? health.admin.open : false;

  let reason: string | null = null;
  if (!photos.length) reason = '先放进要修的照片';
  else if (hasServer === false) reason = '当前页面没有连接星绘服务，暂时无法修图';
  else if (configured === false) reason = '生图模型还没有配置';
  else if (compiled.blockers.length) reason = compiled.blockers[0];
  else if (!consent) reason = '先勾选上面的同意，才能把照片发出去';
  const oneReason = reason ?? (curJob ? (curJob.status === 'unconfirmed' ? '这一张的结果待确认，先在看片台核对' : '这一张已经在队列里了') : null);
  const batchReason = reason ?? (busy ? `队列里还有 ${busy} 张，做完再提交下一批` : !batchIds.length ? '每一张都已经有通过的成片了' : null);

  const ready = (): ModelSpec => normalizeSpec(spec, { localAvailable: localAvailable() });
  const go = (ids: number[]) => {
    // 账号这道门：没登录先登录（登录后自动接着提交）；单张时积分明显不够直接弹「积分不够」。整批的总价在确认框里写明再查
    const cost = ids.length > 1 ? retouchCost(ready(), 1).unit : retouchCost(ready(), ids.length).total;
    if (!needCredits(cost, () => go(ids))) return;
    try {
      if (ids.length > 1) askBatch(ids, ready());
      else if (submit(ids, ready()) == null) toast('没有可以提交的照片');
      openRail(false); // 窄屏：收起抽屉，让出看片台

    } catch (e) {
      toast(e instanceof Error ? e.message : '提交没有成功，请再试一次');
    }
  };
  const oneCost = retouchCost(ready(), 1);
  const batchCost = retouchCost(ready(), batchIds.length);
  const batchLabel = busy ? `队列里还有 ${busy} 张` : allOpen ? `修全部 ${batchIds.length} 张` : `修其余 ${batchIds.length} 张`;
  const providerLine = providers.length
    ? `模型：${(providers.find((p) => p.id === spec.provider) ?? providers[0]).label}${spec.provider ? (spec.provider === providers[0].id ? '（主用）' : '（备用）') : '（主用）'}${!spec.provider && providers.length > 1 ? '，失败时换备用' : ''}`
    : null;

  const reshapeNote = compiled.reshape ? compiled.notices[0] : null;
  const otherNotices = compiled.reshape ? compiled.notices.slice(1) : compiled.notices;
  const customLen = Array.from(spec.custom).length;
  const promptLen = Array.from(compiled.prompt).length;
  const title = compiled.title || '模型修图';

  return (
    <div className="mr-rail" data-kind={spec.kind}>
      <div className="mr-body">
        <div className="mr-template">
          <span className="mr-row-label">模板</span>
          <Segmented<ModelSpec['kind']> label="模板" value={spec.kind} options={[{ id: 'recipe', label: '品类修图' }, { id: 'transform', label: '一键改造' }]} onChange={switchTemplate} />
        </div>

        {spec.kind === 'recipe' ? (
          <>
            <Step no="01" title="摄影品类">
              <button type="button" className="mr-cat-pick" data-group={cat?.group} onClick={() => setPicker(true)} aria-haspopup="dialog">
                <span className="mr-cat-mark" aria-hidden="true">{cat ? markOf(cat) : '?'}</span>
                <span className="mr-cat-text"><b>{cat?.name ?? '请选择品类'}</b><span>{cat?.hint}</span></span>
                <span className="mr-cat-change">更换 <Icon name="down" size={12} /></span>
              </button>
              {cat && <p className="mr-kind-line"><span className={`mr-cat-kind is-${kind}`}>{KIND_LABEL[kind]}</span>{kind === 'object' ? OBJECT_NOTE : cat.multi ? '多人照片：把关只比对主要人物' : kind === 'gentle' ? '轻修：保住年龄感与自然纹理' : '可调强度与保护项'}</p>}
              {cat?.notice && <p className="mr-notice is-info" key={cat.key}><Icon name="info" size={14} />{cat.notice}</p>}
            </Step>
            <Step no="02" title="修图档次">
              <Segmented<RecipeTier> label="修图档次" value={spec.tier} options={[{ id: 'standard', label: TIER_NAME.standard }, { id: 'refined', label: TIER_NAME.refined }]} onChange={(tier) => put({ tier })} />
              <p className="mr-note" key={spec.tier}>{TIER_HINT[kind === 'object' ? 'object' : 'person'][spec.tier]}。{billingOn() ? `普修每张 ${unitPrice('mretouch_standard', spec.out)} 积分，精修每张 ${unitPrice('mretouch_refined', spec.out)} 积分。` : '两档同价，都按一张计。'}</p>
            </Step>
            {cat && (
              <Step no="03" title="风格" extra={<span className="mr-step-sub">{styleOf(cat, spec.style).name}</span>}>
                <StyleGrid cat={cat} value={styleOf(cat, spec.style).key} onPick={(style) => put({ style })} />
              </Step>
            )}
          </>
        ) : (
          <Step no="01" title="一键改造" extra={tf ? <span className="mr-step-sub">{tf.name}</span> : null}>
            <TransformList value={spec.transform} onPick={toTransform} />
            {tf && <TransformBody key={tf.id} tf={tf} spec={spec} put={put} />}
          </Step>
        )}

        <Step no={spec.kind === 'recipe' ? '04' : '02'} title="细节与保护">
          {portrait ? (
            <>
              <div className="mr-skin">
                <div className="mr-skin-head">
                  <span className="mr-row-label">皮肤修饰</span>
                  <span className="mr-skin-val"><b className="num">{Math.min(spec.options.skin, max)}%</b> · <span key={skinLabel(Math.min(spec.options.skin, max))} className="mr-skin-label">{skinLabel(Math.min(spec.options.skin, max))}</span></span>
                </div>
                <Slider label="皮肤修饰强度" value={Math.min(spec.options.skin, max)} min={0} max={max} onChange={(v) => putOptions({ skin: v })} onReset={() => putOptions({ skin: Math.min(30, max) })} />
                <div className="mr-quick" role="group" aria-label="快捷强度">
                  {SKIN_QUICK.filter((q) => q.value <= max).map((q) => (
                    <button key={q.value} type="button" className={Math.min(spec.options.skin, max) === q.value ? 'is-on' : ''} onClick={() => putOptions({ skin: q.value })}>
                      {q.label}<span className="num">{q.value}</span>
                    </button>
                  ))}
                  {gentle && <span className="mr-quick-cap">{SKIN_GENTLE_TICK}</span>}
                </div>
                <p className="mr-note">{gentle ? SKIN_HINT_GENTLE : SKIN_HINT}</p>
              </div>
              <div className="mr-checks">
                <Check checked={gentle || spec.options.preserveMoles} disabled={gentle} title={gentle ? '儿童与新生儿固定保留' : undefined} onChange={(v) => putOptions({ preserveMoles: v })}>{OPTION_LABEL.preserveMoles}</Check>
                {!gentle && spec.kind === 'recipe' && (
                  <>
                    <Check checked={spec.options.darkCircles} onChange={(v) => putOptions({ darkCircles: v })}>{OPTION_LABEL.darkCircles}</Check>
                    <Check checked={spec.options.strayHair} onChange={(v) => putOptions({ strayHair: v })}>{OPTION_LABEL.strayHair}</Check>
                  </>
                )}
              </div>
            </>
          ) : (
            <p className="mr-object-note"><Icon name="info" size={14} />{OBJECT_NOTE}</p>
          )}
        </Step>

        <Step no={spec.kind === 'recipe' ? '05' : '03'} title="补充要求" extra={<span className={`mr-count num ${customLen > CUSTOM_MAX ? 'is-over' : ''}`}>{customLen} / {CUSTOM_MAX}</span>}>
          <textarea
            className="mr-textarea"
            id="mr-custom"
            rows={3}
            value={spec.custom}
            placeholder={portrait ? '比如：头纱边缘的杂线去掉；左脸的痘印处理干净' : '比如：瓶身上的指纹去掉，标签保持原样'}
            aria-label="补充要求"
            onChange={(e) => put({ custom: e.target.value })}
          />
          {reshapeNote && <p className="mr-notice is-neutral" key="reshape"><Icon name="info" size={14} />{reshapeNote}</p>}
          {otherNotices.map((n) => <p key={n} className="mr-notice is-info"><Icon name="info" size={14} />{n}</p>)}
          {compiled.blockers.map((b) => <p key={b} className="mr-notice is-block" role="alert"><Icon name="warn" size={14} />{b}</p>)}
          <details className="mr-preview">
            <summary>看整段提示词 <span className={`num ${promptLen > PROMPT_MAX ? 'is-over' : ''}`}>{promptLen} / {PROMPT_MAX} 字</span></summary>
            <pre>{compiled.prompt}</pre>
          </details>
          <Favorites title={title} />
        </Step>

        <Step title="底图 · 尺寸 · 保脸" className="mr-step-out">
          <div className="mr-row">
            <span className="mr-row-label">底图</span>
            <span className="mr-row-ctl" title={!local ? '本机修图不可用' : undefined}>
              <Segmented<BaseKind> label="底图" value={base} options={[{ id: 'local', label: '本机成片', disabled: !local }, { id: 'original', label: '原片' }]} onChange={(b) => put({ base: b })} />
            </span>
          </div>
          <p className="mr-note">{!local ? '本机修图不可用，只能以原片为底。' : base === 'local' ? '在本机调好的成片上继续，模型不推翻已有的色调。' : '直接把原片交给模型。'}</p>
          <div className="mr-row">
            <span className="mr-row-label">尺寸</span>
            <span className="mr-row-ctl">
              <Segmented<Tier> label="成片尺寸" value={spec.out} options={TIERS.map((t) => ({ id: t, label: TIER_LABEL[t] }))} onChange={(out) => put({ out })} />
            </span>
          </div>
          <p className="mr-note">{spec.out === '1k' ? '模型原生尺寸，比例与原片一致。' : '模型原生约 150 万像素，2K、4K 在本机放大，只让尺寸够用，不增加细节。'}</p>
          {portrait && (
            <div className="mr-switch-row">
              <Switch checked={compiled.reshape ? false : spec.keepFace} disabled={compiled.reshape} onChange={(v) => put({ keepFace: v })} label="保脸" />
              <p className="mr-note">{compiled.reshape ? '这一版按你的要求改脸型或身材，不做保脸合成；成片出来后可以在看片台手动打开。' : KEEP_FACE_HINT}</p>
            </div>
          )}
          <div className="mr-switch-row">
            <Switch checked={saveAssets} onChange={setSaveToAssets} label="成片存进我的资产" />
            {!saveAssets && <p className="mr-note">{SAVE_ASSETS_HINT}</p>}
          </div>
          {providerLine && (
            <div className="mr-provider">
              <span>{providerLine}</span>
              {providers.length > 1 && (
                <Select<string>
                  label="用哪个模型"
                  value={spec.provider ?? 'auto'}
                  options={[{ id: 'auto', label: '自动' }, { id: providers[0].id, label: '主用' }, { id: providers[1].id, label: '备用' }]}
                  onChange={(v) => put({ provider: v === 'auto' ? null : v })}
                />
              )}
            </div>
          )}
        </Step>
      </div>

      <div className="mr-foot">
        <Check checked={consent} onChange={setConsent}>
          <b>{CONSENT_TITLE}</b>。{CONSENT_TEXT}
        </Check>
        {(oneReason || configured === false) && (
          <p className="mr-why" role="status" key={oneReason ?? 'cfg'}>
            {oneReason}
            {configured === false && (adminOpen ? (
              <button type="button" className="mr-why-act" onClick={() => openSettings('models')}>去配置生图模型</button>
            ) : '，请联系管理员')}
          </p>
        )}
        <div className="mr-go">
          <Btn variant="primary" className="mr-go-one" disabled={!!oneReason || !currentId} onClick={() => go([currentId])}>
            修这一张
            <CreditCost credits={oneCost.unit} inline className="mr-go-cost" />
          </Btn>
          {photos.length > 1 && (
            <Btn className="mr-go-all" disabled={!!batchReason} title={batchReason ?? undefined} onClick={() => go(batchIds)}>
              {batchLabel}
            </Btn>
          )}
        </div>
        <p className="mr-meta">
          按张计费，每次重做也算一张{photos.length > 1 && !batchReason ? ` · ${batchIds.length} 张${minutes(estimateMs(batchIds.length))}（同时做 ${concurrency} 张）` : ''}
          {photos.length > 1 && !batchReason && batchCost.total > 0 ? ` · 整批 ${batchCost.total.toLocaleString('zh-CN')} 积分` : ''}
          {restIds.length > batchMax ? ` · ${batchMax < BATCH_LIMIT ? '你的套餐' : ''}一次最多 ${batchMax} 张，其余的下一批再做` : ''}
        </p>
      </div>

      {picker && spec.kind === 'recipe' && <CategoryPicker value={spec.category} onPick={(k) => toRecipe(k)} onClose={() => setPicker(false)} />}
    </div>
  );
}
