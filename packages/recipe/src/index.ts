// 修图配方：类型、四个风格的元数据、范围锁、规则保底、大模型建议的合并。
//
// 一份「修图配方」是一个 JSON 对象，决定一张照片怎么修：
//   { engine, look, strength, even, blemish, light, glow, scene }
// 来源有三种——默认值、规则保底（ruleRecipe，纯函数，只看引擎实测的事实）、视觉大模型的微调建议（mergeAdvice）。
// 不管来源是哪个，最后都要过一次范围锁 clampRecipe：越界的夹回、类型不对的换默认值、未知字段丢弃。
// 原则：规则保底永远可用（没网、没密钥、模型胡说时照样出片），大模型只能在规则配方附近小幅调整。
//
// 本文件不依赖引擎（engine 反过来引用这里的 LookId），可以在浏览器、Node、服务端共用。

export type LookId = 'toukou' | 'genshoku' | 'film' | 'shitsukan';

export interface LookMeta { id: LookId; name: string; nameJa: string; hint: string }

export const LOOKS: readonly LookMeta[] = [
  { id: 'toukou', name: '透光', nameJa: '透光', hint: '婚纱 · 七五三 · 成人式' },
  { id: 'genshoku', name: '原色', nameJa: '原色', hint: '証明写真 · 就活 · 学校' },
  { id: 'film', name: '胶片', nameJa: 'フィルム', hint: '前撮り · 情侣 · 写真' },
  { id: 'shitsukan', name: '质感', nameJa: '質感', hint: '商务形象 · 杂志风' },
];

/**
 * 配方。M0 只有前三个字段，界面在用；其余字段可选（缺省时按 DEFAULT_FULL_RECIPE 补齐）。
 * 数值都是 0..1，对应界面滑杆 / 100。
 */
export interface Recipe {
  /** 生成这份配方时的引擎版本（数值的含义随引擎版本可能变化） */
  engine: string;
  look: LookId;
  /** 总强度 0..1 */
  strength: number;
  /** 匀肤 0..1 */
  even?: number;
  /** 祛瑕 0..1 */
  blemish?: number;
  /** 补光 0..1 */
  light?: number;
  /** 柔光 0..1 */
  glow?: number;
  /** 场景提示：证件照 / 婚纱 / 写真 / 商务；null 表示未知 */
  scene?: SceneHint | null;
}

export const DEFAULT_RECIPE: Recipe = { engine: '0.1', look: 'toukou', strength: 0.7 };

// ---------------------------------------------------------------------------
// 补全的配方类型
// ---------------------------------------------------------------------------

/** 当前引擎版本（M2：加入球谐完整补光后数值含义有变化，升到 0.2）。 */
export const ENGINE_VERSION = '0.2';

export type SceneHint = 'id' | 'wedding' | 'portrait' | 'business';

export interface SceneMeta { id: SceneHint; name: string; nameJa: string }

export const SCENES: readonly SceneMeta[] = [
  { id: 'id', name: '证件照', nameJa: '証明写真' },
  { id: 'wedding', name: '婚纱', nameJa: 'ウェディング' },
  { id: 'portrait', name: '写真', nameJa: 'ポートレート' },
  { id: 'business', name: '商务', nameJa: 'ビジネス' },
];

/** 所有字段都齐的配方（范围锁的输出）。 */
export interface FullRecipe extends Recipe {
  even: number;
  blemish: number;
  light: number;
  glow: number;
  scene: SceneHint | null;
}

/** 数值字段名 */
export type NumericField = 'strength' | 'even' | 'blemish' | 'light' | 'glow';
export const NUMERIC_FIELDS: readonly NumericField[] = ['strength', 'even', 'blemish', 'light', 'glow'];

/** 「范围锁」：每个数值字段的合法范围（闭区间）。任何来源的配方都先被夹进这里。 */
export const RANGES: Readonly<Record<NumericField, readonly [number, number]>> = {
  strength: [0, 1],
  even: [0, 1],
  blemish: [0, 1],
  light: [0, 1],
  glow: [0, 1],
};

/** 与界面默认值一致（apps/web 的 DEFAULT_ADJUST：匀肤 70、祛瑕 100、补光 60、柔光 30）。 */
export const DEFAULT_FULL_RECIPE: Readonly<FullRecipe> = {
  engine: ENGINE_VERSION, look: 'toukou', strength: 0.7, even: 0.7, blemish: 1, light: 0.6, glow: 0.3, scene: null,
};

const LOOK_IDS: readonly LookId[] = LOOKS.map((l) => l.id);
const SCENE_IDS: readonly SceneHint[] = SCENES.map((s) => s.id);

export const isLookId = (v: unknown): v is LookId => typeof v === 'string' && (LOOK_IDS as readonly string[]).includes(v);
export const isSceneHint = (v: unknown): v is SceneHint => typeof v === 'string' && (SCENE_IDS as readonly string[]).includes(v);

const clampTo = (v: number, [a, b]: readonly [number, number]) => Math.min(b, Math.max(a, v));
/** 保留 3 位小数，避免浮点尾巴进 JSON */
const round3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * 范围锁：接受任何东西（大模型输出、URL 参数、旧版本存档），返回一份合法的完整配方。
 * - 数值字段：有限数字则夹到 RANGES；否则用 fallback 的值。数字字符串（"0.5"）也接受。
 * - look / scene：不在枚举里就用 fallback 的值（scene 可为 null）。
 * - engine：非空字符串原样保留（标明来源版本），否则用 ENGINE_VERSION。
 * - 未知字段一律丢弃。
 */
export function clampRecipe(input: unknown, fallback: Readonly<FullRecipe> = DEFAULT_FULL_RECIPE): FullRecipe {
  const src = (input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const num = (k: NumericField): number => {
    const raw = src[k];
    const v = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    return round3(clampTo(Number.isFinite(v) ? v : fallback[k], RANGES[k]));
  };
  const engine = typeof src.engine === 'string' && src.engine.trim() !== '' && src.engine.length <= 16 ? src.engine : ENGINE_VERSION;
  return {
    engine,
    look: isLookId(src.look) ? src.look : fallback.look,
    strength: num('strength'),
    even: num('even'),
    blemish: num('blemish'),
    light: num('light'),
    glow: num('glow'),
    scene: src.scene === null ? null : isSceneHint(src.scene) ? src.scene : fallback.scene,
  };
}

// ---------------------------------------------------------------------------
// 规则保底
// ---------------------------------------------------------------------------

/**
 * 规则保底的输入：引擎能实测出来的事实（不许编）。除 hasFace 外都可缺省，缺省的规则不触发。
 * 用 factsFrom() 从引擎会话（report、stats、尺寸）取。
 */
export interface RecipeFacts {
  /** 找到了可信的人脸（Report.hasFace） */
  hasFace: boolean;
  /** 皮肤中位线性亮度（GradeStats.skinY；sRGB 约 0.12 ≈ 96、0.2 ≈ 124、0.45 ≈ 178）；没有皮肤为 0 */
  skinY?: number;
  /** 修掉的瑕疵个数（Report.blemishesRemoved） */
  blemishes?: number;
  /** 保留的痣个数（Report.molesKept） */
  moles?: number;
  /** 匀肤在默认力度下的色块下降比例（Report.blotchReduction）——越高说明中频色块越多 */
  blotchReduction?: number;
  /** 匀肤后的纹理保留比例（Report.textureKept） */
  textureKept?: number;
  /** 白平衡偏移量：中性化增益 R、B 两路 |ln| 的较大者（0 = 不偏色，0.1 ≈ 明显偏色） */
  wbShift?: number;
  /** 宽 / 高 */
  aspect?: number;
  /** 人脸框面积占画面比例（Report.faceFrac） */
  faceFrac?: number;
  /** 完整补光在 light=1 时阴影侧平均提亮（EV，Report.lightLift）；简化补光时缺省 */
  lightLift?: number;
  /** 用户或店员选的场景（不是猜的） */
  scene?: SceneHint | null;
}

/** 从引擎会话取事实。参数用结构类型，不依赖引擎包。 */
export function factsFrom(s: {
  width: number; height: number;
  report: { hasFace: boolean; blemishesRemoved: number; molesKept: number; blotchReduction: number; textureKept: number; faceFrac?: number; lightLift?: number };
  stats?: { skinY: number; wbGain: readonly number[] };
}, scene: SceneHint | null = null): RecipeFacts {
  const r = s.report;
  const f: RecipeFacts = {
    hasFace: r.hasFace, blemishes: r.blemishesRemoved, moles: r.molesKept,
    blotchReduction: r.blotchReduction, textureKept: r.textureKept,
    aspect: s.height > 0 ? s.width / s.height : undefined, scene,
  };
  if (r.faceFrac !== undefined) f.faceFrac = r.faceFrac;
  if (r.lightLift !== undefined) f.lightLift = r.lightLift;
  if (s.stats) {
    f.skinY = s.stats.skinY;
    const g = s.stats.wbGain;
    if (g.length >= 3 && g[0] > 0 && g[2] > 0) f.wbShift = Math.max(Math.abs(Math.log(g[0])), Math.abs(Math.log(g[2])));
  }
  return f;
}

/** 各场景的起点配方（还没看照片时的「店里的规矩」）。 */
export const SCENE_BASE: Readonly<Record<SceneHint | 'none', Omit<FullRecipe, 'engine' | 'scene'>>> = {
  // 证件照：颜色忠实（原色）、轻修、几乎不加柔光——证件照要像本人
  id: { look: 'genshoku', strength: 0.6, even: 0.5, blemish: 1, light: 0.5, glow: 0.1 },
  // 婚纱：透光、匀肤和柔光多一点
  wedding: { look: 'toukou', strength: 0.75, even: 0.7, blemish: 1, light: 0.6, glow: 0.45 },
  // 写真：胶片
  portrait: { look: 'film', strength: 0.7, even: 0.6, blemish: 1, light: 0.5, glow: 0.3 },
  // 商务形象：质感，匀肤收着（男性商务照留皮肤质感）
  business: { look: 'shitsukan', strength: 0.65, even: 0.55, blemish: 1, light: 0.55, glow: 0.15 },
  // 不知道场景：界面默认值
  none: { look: 'toukou', strength: 0.7, even: 0.7, blemish: 1, light: 0.6, glow: 0.3 },
};

/** 一条规则：when 为真时 apply 在当前配方上做调整。按表的顺序依次执行，后面的规则看得到前面的结果。 */
export interface Rule {
  id: string;
  /** 给人看的说明（修图单、日志可以引用） */
  note: string;
  when(f: RecipeFacts): boolean;
  apply(r: FullRecipe, f: RecipeFacts): Partial<FullRecipe>;
}

const has = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * 规则表。阈值的依据写在每条旁边；改阈值时同步改 tests/recipe 的断言。
 * 只在 SCENE_BASE 给出的起点上加减，最后整体过范围锁。
 */
export const RULES: readonly Rule[] = [
  {
    id: 'no-face',
    note: '没找到人脸：只调色。强度降低，皮肤相关全关，不选透光（透光的中间调提亮和柔光是给人像的）',
    when: (f) => !f.hasFace,
    apply: (r) => ({
      strength: Math.min(0.5, r.strength * 0.6), even: 0, blemish: 0, light: 0, glow: Math.min(r.glow, 0.15),
      look: r.look === 'toukou' ? 'genshoku' : r.look,
    }),
  },
  {
    id: 'very-dark',
    note: '皮肤很暗（中位线性亮度 < 0.12，约 sRGB 96）：多给补光',
    when: (f) => f.hasFace && has(f.skinY) && f.skinY > 0 && f.skinY < 0.12,
    apply: (r) => ({ light: r.light + 0.25 }),
  },
  {
    id: 'dark',
    note: '皮肤偏暗（0.12–0.2）：补光加一点',
    when: (f) => f.hasFace && has(f.skinY) && f.skinY >= 0.12 && f.skinY < 0.2,
    apply: (r) => ({ light: r.light + 0.12 }),
  },
  {
    id: 'bright',
    note: '皮肤已经很亮（> 0.45，约 sRGB 178）：少补光、少柔光，防止脸发白',
    when: (f) => f.hasFace && has(f.skinY) && f.skinY > 0.45,
    apply: (r) => ({ light: r.light - 0.2, glow: r.glow - 0.15 }),
  },
  {
    id: 'even-light',
    note: '光本来就匀（完整补光算出的阴影侧提亮 < 0.08 EV）：补光减一点，别把立体感补没了',
    when: (f) => f.hasFace && has(f.lightLift) && f.lightLift < 0.08,
    apply: (r) => ({ light: r.light - 0.2 }),
  },
  {
    id: 'many-blemishes',
    note: '瑕疵多（≥ 12 个）：祛瑕保持满，但匀肤不超过 0.6——斑点交给祛瑕，匀肤开大会把皮肤抹平',
    when: (f) => f.hasFace && has(f.blemishes) && f.blemishes >= 12,
    apply: (r) => ({ blemish: 1, even: Math.min(r.even, 0.6) }),
  },
  {
    id: 'blotchy',
    note: '色块明显（默认力度下色块下降 > 0.45，说明中频色块多）且瑕疵不多：匀肤加一点',
    when: (f) => f.hasFace && has(f.blotchReduction) && f.blotchReduction > 0.45 && !(has(f.blemishes) && f.blemishes >= 12),
    apply: (r) => ({ even: r.even + 0.1 }),
  },
  {
    id: 'texture-risk',
    note: '纹理保留偏低（< 0.85）：匀肤减 0.15，守住「匀肤不磨皮」',
    when: (f) => f.hasFace && has(f.textureKept) && f.textureKept < 0.85,
    apply: (r) => ({ even: r.even - 0.15 }),
  },
  {
    id: 'color-cast',
    note: '有人像且偏色明显（白平衡偏移 > 0.12）：强度不低于 0.7，让白平衡校正够量（没有人脸时保持「只轻调色」）',
    when: (f) => f.hasFace && has(f.wbShift) && f.wbShift > 0.12,
    apply: (r) => ({ strength: Math.max(r.strength, 0.7) }),
  },
  {
    id: 'small-face',
    note: '脸很小（人脸框 < 2% 画面：全身照、合影）：补光和柔光减半，脸上的细节修了也看不出，反而容易出边',
    when: (f) => f.hasFace && has(f.faceFrac) && f.faceFrac > 0 && f.faceFrac < 0.02,
    apply: (r) => ({ light: r.light * 0.5, glow: r.glow * 0.5 }),
  },
];

/** 规则保底，带执行记录（哪些规则触发了）。 */
export function ruleTrace(facts: RecipeFacts): { recipe: FullRecipe; applied: string[] } {
  const scene = facts.scene && isSceneHint(facts.scene) ? facts.scene : null;
  let r: FullRecipe = { engine: ENGINE_VERSION, ...SCENE_BASE[scene ?? 'none'], scene };
  const applied: string[] = [];
  for (const rule of RULES) {
    if (!rule.when(facts)) continue;
    r = clampRecipe({ ...r, ...rule.apply(r, facts) }, r);
    applied.push(rule.id);
  }
  return { recipe: clampRecipe(r), applied };
}

/** 规则保底：纯函数，同样的事实永远得到同样的配方。 */
export function ruleRecipe(facts: RecipeFacts): FullRecipe {
  return ruleTrace(facts).recipe;
}

// ---------------------------------------------------------------------------
// 大模型微调建议的合并
// ---------------------------------------------------------------------------

/**
 * 视觉大模型给的微调建议（服务端 /api/advice 返回）。只给想改的字段；confidence 0..1。
 * fieldConfidence 可选，按字段覆盖整体置信度。
 */
export interface Advice {
  look?: unknown;
  strength?: unknown;
  even?: unknown;
  blemish?: unknown;
  light?: unknown;
  glow?: unknown;
  scene?: unknown;
  confidence?: unknown;
  fieldConfidence?: unknown;
  reason?: unknown;
}

/** 大模型每个数值字段最多能把规则配方挪多远（「只做微调」）。 */
export const ADVICE_MAX_DELTA: Readonly<Record<NumericField, number>> = {
  strength: 0.2, even: 0.2, blemish: 0.3, light: 0.25, glow: 0.2,
};
/** 整体置信度低于它的建议整份不采纳 */
export const ADVICE_MIN_CONFIDENCE = 0.4;
/** 换风格需要的置信度（换风格是大改动） */
export const ADVICE_LOOK_CONFIDENCE = 0.7;
/** 设场景提示需要的置信度 */
export const ADVICE_SCENE_CONFIDENCE = 0.6;

const conf01 = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null);

/**
 * 把建议合并进规则配方，仍过范围锁。
 * - advice 缺失、不是对象、没有合法的 confidence、或 confidence < 0.4：原样返回规则配方（过范围锁）。
 * - 数值字段：新值 = 规则值 + clamp(建议值 − 规则值, ±ADVICE_MAX_DELTA) × 置信度。非法数值忽略该字段。
 * - look：置信度 ≥ 0.7 且是合法风格才换；没有人脸时不许换成透光。
 * - scene：置信度 ≥ 0.6 且合法才设。
 * - facts.hasFace === false 时，不许把 even/blemish/light 调得比规则配方高（没有脸就不修皮肤）。
 */
export function mergeAdvice(base: FullRecipe, advice: unknown, facts?: Pick<RecipeFacts, 'hasFace'>): FullRecipe {
  const b = clampRecipe(base);
  if (advice === null || typeof advice !== 'object' || Array.isArray(advice)) return b;
  const a = advice as Advice;
  const c = conf01(a.confidence);
  if (c === null || c < ADVICE_MIN_CONFIDENCE) return b;
  const fc = (a.fieldConfidence !== null && typeof a.fieldConfidence === 'object' ? a.fieldConfidence : {}) as Record<string, unknown>;
  const confOf = (k: string) => conf01(fc[k]) ?? c;
  const out: FullRecipe = { ...b };
  const noFace = facts?.hasFace === false;
  for (const k of NUMERIC_FIELDS) {
    const raw = a[k];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    const ck = confOf(k);
    if (ck < ADVICE_MIN_CONFIDENCE) continue;
    const d = Math.max(-ADVICE_MAX_DELTA[k], Math.min(ADVICE_MAX_DELTA[k], raw - b[k]));
    let v = b[k] + d * ck;
    if (noFace && (k === 'even' || k === 'blemish' || k === 'light')) v = Math.min(v, b[k]);
    out[k] = v;
  }
  if (isLookId(a.look) && confOf('look') >= ADVICE_LOOK_CONFIDENCE && !(noFace && a.look === 'toukou')) out.look = a.look;
  if (isSceneHint(a.scene) && confOf('scene') >= ADVICE_SCENE_CONFIDENCE) out.scene = a.scene;
  return clampRecipe(out, b);
}
