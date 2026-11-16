// 设备分档、显卡方案与共用的 GPU 设备。
//
// 共用设备：整个页面只建一个 WebGL2 上下文（一张画布），着色器只编译一次；会话只持有自己的纹理，
// 释放会话＝删纹理，不再丢弃上下文。
//
// 显卡方案（逐级降级，每次降级记下原因，见 profile.planHistory）：
//   A  分档选的格式：中间层 16 位浮点（需要 EXT_color_buffer_float 或 EXT_color_buffer_half_float）
//   B  全部 32 位浮点（需要 EXT_color_buffer_float）。提速之前的版本就是这一套，用户的 Mac 上实测可用
//   C  不用任何浮点渲染目标：浮点数据用 packHalf2x16 打包进 RGBA8（codec.ts），精度与 A 相同，只是慢一些
//   都不行 → 抛 EngineError('gpu', …)，界面退回示意效果。
// 每套方案先过一遍「自检」（几个 8×4 的小纹理：每种格式能不能当渲染目标、写进去的值读回来对不对、浮点纹理采样对不对、
// 有没有 GL 报错），自检不过就换下一套。会话创建时如果仍然出显卡错误（pipeline.ts 里的检查），调用 downgradePlan 再降一级。
// 地址栏 ?gfx=a|b|c 强制某一套（测试用；强制的方案失败时不再降级，直接报错）。
//
// 分档：第一次取设备时按核数、内存、最大纹理、渲染器是不是软件渲染、一次很小的着色器计时打分，
// 决定精修档的长边、柔光层缩小倍数。地址栏 ?tier=low|mid|high 可以强制档位。阈值都在下面的 TIER_* 常量里。
//
// 上下文丢失（webglcontextlost）：阻止默认行为、标记设备作废、通知界面（onGpuEvent）；下次 getDevice 新建画布和上下文。
import { GLContext, SHADER_HEAD } from './gl';
import { FENCE_TIMEOUT_MS, Gpu, GLSL_UPSAMPLE, type GpuFormats, type Program, type TexFormat, type WaitNote } from './gpu';
import { EvenSkinGPU, evenSkinFragments } from './evenSkin';
import { gradeFragment } from './grade';
import { codecGlsl } from './codec';
import { EngineError, GpuError, classifyError, drainGlErrors } from './errors';

export type TierName = 'low' | 'mid' | 'high';
export type GfxPlan = 'a' | 'b' | 'c';

/** 各档的精修档长边（像素）。预览档一律 PREVIEW_LONG_EDGE。 */
export const TIER_FULL_EDGE: Readonly<Record<TierName, number>> = { low: 1280, mid: 1600, high: 2048 };
/** 预览档长边：先用它出片，用户立刻看到修好的结果 */
export const PREVIEW_LONG_EDGE = 1024;
/** 柔光层的缩小倍数：低档缩得更狠（柔光本来就是大模糊，看不出区别） */
export const TIER_GLOW_DOWN: Readonly<Record<TierName, number>> = { low: 8, mid: 4, high: 4 };
/** 打分阈值：分数 ≥ high 为高档，≥ mid 为中档，其余低档 */
export const TIER_SCORE = { high: 2, mid: 0 } as const;

/** 三套方案用的纹理格式 */
export const PLAN_FORMATS: Readonly<Record<GfxPlan, GpuFormats>> = {
  a: { mid: 'rgba16f', work: 'rgba16f', one: 'r16f', exact: 'rgba32f' },
  b: { mid: 'rgba32f', work: 'rgba32f', one: 'r32f', exact: 'rgba32f' },
  // 方案 C 的格式名只是逻辑上的（物理上都是打包的 RGBA8）
  c: { mid: 'rgba16f', work: 'rgba16f', one: 'r16f', exact: 'rgba16f' },
};
export const PLAN_NAMES: Readonly<Record<GfxPlan, string>> = { a: '方案 A（16 位浮点）', b: '方案 B（32 位浮点）', c: '方案 C（RGBA8 打包）' };

/** 一次方案尝试的记录 */
export interface PlanAttempt { plan: GfxPlan; ok: boolean; reason: string; at: number }

/** WebGL 能力摘要（诊断信息用） */
export interface GpuCaps {
  renderer: string;
  vendor: string;
  version: string;
  glsl: string;
  maxTex: number;
  maxRenderbuffer: number;
  maxViewport: number[];
  extensions: string[];
  float32Target: boolean;
  float16Target: boolean;
  floatLinear: boolean;
  parallelCompile: boolean;
}

export interface DeviceProfile {
  tier: TierName;
  /** 是否由 ?tier= 强制 */
  forced: boolean;
  /** 精修档长边 */
  fullEdge: number;
  previewEdge: number;
  glowDown: number;
  /** 当前显卡方案 */
  plan: GfxPlan;
  /** 方案是否由 ?gfx= 强制 */
  planForced: boolean;
  /** 方案尝试历史（含降级原因） */
  planHistory: PlanAttempt[];
  /** 中间纹理用 16 位浮点（方案 A） */
  halfFloat: boolean;
  /** 32 位浮点可渲染 */
  float32: boolean;
  cores: number;
  memory: number | null;
  maxTex: number;
  /** 浮点（逻辑）纹理的最大边长：方案 C 的打包纹理物理宽度翻倍，所以是 maxTex/2 */
  maxEdge: number;
  renderer: string;
  software: boolean;
  /** 着色器计时（毫秒，256×256 一遍中等复杂度的片元着色器，含同步） */
  probeMs: number;
  score: number;
  reasons: string[];
  caps: GpuCaps;
}

export interface GpuDevice {
  readonly canvas: HTMLCanvasElement;
  readonly gpu: Gpu;
  /** 匀肤与频段工具（第一次用时取程序） */
  readonly bands: EvenSkinGPU;
  /** 合成着色器（第一次用时编译） */
  grade(): Program;
  readonly profile: DeviceProfile;
  /** 第几代设备（上下文丢失、降级后重建时加 1）；会话据此判断自己的纹理还在不在 */
  readonly generation: number;
  /** 上下文已丢失或设备已作废 */
  readonly dead: boolean;
  /** 预编译全部着色器；返回「是否都编译完了」的查询（没有并行编译扩展时恒为 true） */
  prewarm(): () => boolean;
}

export type GpuEvent = { type: 'lost' | 'restored' | 'downgraded'; generation: number; detail?: string };

let device: (GpuDevice & { kill(): void }) | null = null;
let generation = 0;
let tierCache: Pick<DeviceProfile, 'tier' | 'forced' | 'cores' | 'memory' | 'score' | 'reasons' | 'probeMs' | 'software'> | null = null;
/** 已作废的设备上发生过的栅栏兜底（设备重建后诊断信息里仍看得到） */
const waitLog: WaitNote[] = [];
function keepWaitNotes(d: GpuDevice | null) {
  if (!d) return;
  for (const n of d.gpu.waitNotes) if (!waitLog.includes(n)) waitLog.push(n);
  while (waitLog.length > 24) waitLog.shift();
}
/** 降级后从哪一套开始试 */
let planFloor = 0;
const history: PlanAttempt[] = [];
let lostCount = 0;
let lastCaps: GpuCaps | null = null;
const listeners = new Set<(e: GpuEvent) => void>();

/** 订阅设备事件（上下文丢失、恢复、降级） */
export function onGpuEvent(cb: (e: GpuEvent) => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
const emit = (e: GpuEvent) => listeners.forEach((l) => { try { l(e); } catch { /* 订阅方自己的错不影响引擎 */ } });

const PROBE = SHADER_HEAD + `uniform float k;
void main(){ vec2 p = gl_FragCoord.xy / 256.; float a = 0.;
  for (int i = 0; i < 48; i++) { a += sin(p.x * float(i) + k) * cos(p.y * float(i) - k) + exp(-a * a); }
  o = vec4(a, a * 0.5, 0., 1.); }`;

function urlParam(name: string): string | null {
  try {
    return new URLSearchParams(globalThis.location?.search ?? '').get(name);
  } catch {
    return null;
  }
}
function tierOverride(): TierName | null {
  const t = urlParam('tier');
  return t === 'low' || t === 'mid' || t === 'high' ? t : null;
}
function planOverride(): GfxPlan | null {
  const t = urlParam('gfx');
  return t === 'a' || t === 'b' || t === 'c' ? t : null;
}

function readCaps(gl: WebGL2RenderingContext, ctx: GLContext): GpuCaps {
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
  return {
    renderer: str(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER)),
    vendor: str(gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR)),
    version: str(gl.getParameter(gl.VERSION)),
    glsl: str(gl.getParameter(gl.SHADING_LANGUAGE_VERSION)),
    maxTex: Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0,
    maxRenderbuffer: Number(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)) || 0,
    maxViewport: Array.from((gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array | null) ?? []),
    extensions: gl.getSupportedExtensions() ?? [],
    float32Target: ctx.float32,
    float16Target: ctx.float16,
    floatLinear: !!gl.getExtension('OES_texture_float_linear'),
    parallelCompile: !!gl.getExtension('KHR_parallel_shader_compile'),
  };
}

function scoreTier(caps: GpuCaps, probeMs: number) {
  const nav = (globalThis.navigator ?? {}) as Navigator & { deviceMemory?: number };
  const cores = nav.hardwareConcurrency || 2;
  const memory = typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null;
  const maxTex = caps.maxTex;
  const software = /swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic/i.test(caps.renderer);
  const reasons: string[] = [];
  let score = 0;
  if (cores >= 8) { score += 2; reasons.push(`${cores} 核 +2`); } else if (cores >= 4) { score += 1; reasons.push(`${cores} 核 +1`); } else { score -= 1; reasons.push(`${cores} 核 −1`); }
  if (memory !== null) {
    if (memory >= 8) { score += 1; reasons.push(`内存 ${memory} GB +1`); } else if (memory <= 4) { score -= 1; reasons.push(`内存 ${memory} GB −1`); }
  }
  if (software) { score -= 3; reasons.push('软件渲染 −3'); }
  if (maxTex < 4096) { score -= 2; reasons.push(`最大纹理 ${maxTex} −2`); }
  if (probeMs < 1.5) { score += 1; reasons.push(`着色器计时 ${probeMs.toFixed(1)} ms +1`); }
  else if (probeMs > 20) { score -= 2; reasons.push(`着色器计时 ${probeMs.toFixed(1)} ms −2`); }
  else if (probeMs > 6) { score -= 1; reasons.push(`着色器计时 ${probeMs.toFixed(1)} ms −1`); }
  const forcedTier = tierOverride();
  let tier: TierName = score >= TIER_SCORE.high ? 'high' : score >= TIER_SCORE.mid ? 'mid' : 'low';
  if (maxTex < 2048) tier = 'low';
  if (forcedTier) { tier = forcedTier; reasons.push(`?tier=${forcedTier} 强制`); }
  return { tier, forced: !!forcedTier, cores, memory, score, reasons, probeMs, software };
}

/** 一次很小的着色器计时（三遍取最快，每遍读回 1 个像素强制完成）。RGBA8 + RGBA/UNSIGNED_BYTE 是任何显卡都合法的读法。 */
function probe(gpu: Gpu): number {
  const p = gpu.prog(PROBE);
  const t = gpu.tex(256, 256, 'rgba8');
  const px = new Uint8Array(4);
  const { gl } = gpu;
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    gpu.run(p, t, {}, { k: i });
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    best = Math.min(best, performance.now() - t0);
  }
  gpu.free(t);
  gpu.throwIfError('着色器计时');
  return best;
}

/** 方案需要的扩展；不满足时返回原因 */
function missing(plan: GfxPlan, ctx: GLContext): string | null {
  if (plan === 'a' && !ctx.float16) return '没有 16 位浮点渲染扩展（EXT_color_buffer_float / EXT_color_buffer_half_float）';
  if (plan === 'b' && !ctx.float32) return '没有 32 位浮点渲染扩展（EXT_color_buffer_float）';
  return null;
}

/**
 * 方案自检：这一套用到的每种格式各建一张 8×4 的小纹理，用着色器写进已知的值（经过 codec 的写法），
 * 读回比较；再用双线性放大（upsample，经过 codec 的读法）画一张 16×8 的图读回比较；最后查 GL 错误。
 * 能抓到：浮点目标不可渲染（帧缓冲不完整）、读回组合不合法、打包/解包写错、采样不到（纹理不完整时读到 0）。
 */
function selfTest(gpu: Gpu): void {
  const H = SHADER_HEAD + codecGlsl(gpu.packed);
  const WRITE = gpu.prog(H + `void main(){ vec2 p = vec2(FC());
    o = stF(vec4(p.x * 0.37 - 1.1, p.y * 0.5 + 0.25, -2.5 + p.x * p.y * 0.01, 0.75)); }`);
  const UPS = gpu.prog(H + GLSL_UPSAMPLE + `uniform sampler2D t; void main(){ o = stF(upsample(t, FCF(), 2.)); }`);
  const val = (x: number, y: number) => [x * 0.37 - 1.1, y * 0.5 + 0.25, -2.5 + x * y * 0.01, 0.75];
  const tol = (v: number) => 2e-3 * Math.max(1, Math.abs(v));
  const f = gpu.formats;
  const fmts = [...new Set<TexFormat>([f.work, f.mid, f.one, f.exact])];
  for (const fmt of fmts) {
    const single = fmt === 'r16f' || fmt === 'r32f';
    const t = gpu.tex(8, 4, fmt);
    try {
      gpu.run(WRITE, t, {});
      const px = gpu.read(t);
      for (let y = 0; y < 4; y++) for (let x = 0; x < 8; x++) {
        const want = val(x, y);
        for (let c = 0; c < (single ? 1 : 4); c++) {
          const got = px[(y * 8 + x) * 4 + c];
          if (!(Math.abs(got - want[c]) <= tol(want[c]))) throw new GpuError('gpu-selftest', `自检：${fmt} 写入 ${want[c].toFixed(3)} 读回 ${got}（${x},${y}）`);
        }
      }
      if (fmt === f.mid) {
        const big = gpu.tex(16, 8, f.mid);
        try {
          gpu.run(UPS, big, { t });
          const up = gpu.read(big);
          for (const [X, Y] of [[0, 0], [5, 3], [11, 6], [15, 7]] as const) {
            // 与 GLSL upsample 相同的双线性（夹取边缘）
            const px0 = (X + 0.5) / 2 - 0.5, py0 = (Y + 0.5) / 2 - 0.5;
            const x0 = Math.floor(px0), y0 = Math.floor(py0), ax = px0 - x0, ay = py0 - y0;
            const cx = (v: number) => Math.min(7, Math.max(0, v)), cy = (v: number) => Math.min(3, Math.max(0, v));
            for (let c = 0; c < 4; c++) {
              const s = (xx: number, yy: number) => val(cx(xx), cy(yy))[c];
              const want = (s(x0, y0) * (1 - ax) + s(x0 + 1, y0) * ax) * (1 - ay) + (s(x0, y0 + 1) * (1 - ax) + s(x0 + 1, y0 + 1) * ax) * ay;
              const got = up[(Y * 16 + X) * 4 + c];
              if (!(Math.abs(got - want) <= 2 * tol(want))) throw new GpuError('gpu-selftest', `自检：浮点纹理采样不对（${fmt}，期望 ${want.toFixed(3)}，得到 ${got}）`);
            }
          }
        } finally {
          gpu.free(big);
        }
      }
    } finally {
      gpu.free(t);
    }
  }
  gpu.throwIfError('方案自检');
}

function makeDevice(): GpuDevice & { kill(): void } {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  // 先用自己的参数取上下文（保留绘图缓冲以便 drawImage），GLContext 随后拿到的是同一个上下文
  const gl0 = canvas.getContext('webgl2', { alpha: false, premultipliedAlpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true });
  if (!gl0) {
    history.push({ plan: 'a', ok: false, reason: '取不到 WebGL2 上下文', at: Date.now() });
    throw new EngineError('gpu', 'gpu-no-webgl2', '此浏览器不支持 WebGL2（取不到 WebGL2 上下文）');
  }
  const gen = ++generation;
  let dead = false;
  canvas.addEventListener('webglcontextlost', (e) => {
    // 阻止默认行为：浏览器才会在条件允许时发 webglcontextrestored
    e.preventDefault();
    if (dead) return;
    dead = true;
    lostCount++;
    emit({ type: 'lost', generation: gen });
  });
  canvas.addEventListener('webglcontextrestored', () => emit({ type: 'restored', generation: gen }));

  const ctx = new GLContext(canvas, 'none');
  const caps = readCaps(ctx.gl, ctx);
  lastCaps = caps;
  const forced = planOverride();
  const order: GfxPlan[] = forced ? [forced] : (['a', 'b', 'c'] as GfxPlan[]).slice(planFloor);
  let gpu: Gpu | null = null;
  let plan: GfxPlan = 'a';
  const errors: string[] = [];
  for (const p of order) {
    const miss = missing(p, ctx);
    if (miss) { history.push({ plan: p, ok: false, reason: miss, at: Date.now() }); errors.push(`${p}: ${miss}`); continue; }
    const g = new Gpu(ctx, PLAN_FORMATS[p], p === 'c');
    try {
      drainGlErrors(ctx.gl);
      selfTest(g);
      gpu = g;
      plan = p;
      history.push({ plan: p, ok: true, reason: forced ? '?gfx 强制' : '自检通过', at: Date.now() });
      break;
    } catch (e) {
      const c = classifyError(e);
      history.push({ plan: p, ok: false, reason: `${c.code}：${c.message}`, at: Date.now() });
      errors.push(`${p}: ${c.message}`);
      g.dispose();
      if (ctx.gl.isContextLost()) break;
    }
  }
  if (!gpu) throw new EngineError('gpu', 'gpu-all-plans-failed', `三套显卡方案都不能用：${errors.join('；')}`, history.slice());

  const t = tierCache ?? scoreTier(caps, probe(gpu));
  tierCache = t;
  const maxEdge = plan === 'c' ? Math.floor(caps.maxTex / 2) : caps.maxTex;
  const fullEdge = Math.min(TIER_FULL_EDGE[t.tier], maxEdge);
  const profile: DeviceProfile = {
    ...t,
    fullEdge, previewEdge: Math.min(PREVIEW_LONG_EDGE, fullEdge), glowDown: TIER_GLOW_DOWN[t.tier],
    plan, planForced: !!forced, planHistory: history.slice(),
    halfFloat: plan === 'a', float32: ctx.float32,
    maxTex: caps.maxTex, maxEdge, renderer: caps.renderer, caps,
  };
  let bands: EvenSkinGPU | null = null;
  let grade: Program | null = null;
  const g = gpu;
  return {
    canvas, gpu: g, profile, generation: gen,
    get dead() { return dead || ctx.gl.isContextLost(); },
    get bands() { return (bands ??= new EvenSkinGPU(g)); },
    grade: () => (grade ??= g.prog(gradeFragment(g.packed))),
    prewarm: () => ctx.prewarm([...evenSkinFragments(g.packed), gradeFragment(g.packed)]),
    kill() { dead = true; },
  };
}

/** 取共用设备（第一次调用时创建上下文、选方案、计时、分档）。上下文丢失或降级后会重建。不支持时抛 EngineError。 */
export function getDevice(): GpuDevice {
  if (device && !device.dead) return device;
  keepWaitNotes(device);
  device = null;
  device = makeDevice();
  return device;
}

/**
 * 当前方案在真实会话上出了显卡错误：作废设备，下次 getDevice 从下一套方案开始试。
 * @returns 是否还有更低的方案可试（强制方案时为 false）
 */
export function downgradePlan(reason: string): boolean {
  if (planOverride()) return false;
  const cur = device?.profile.plan ?? (['a', 'b', 'c'] as GfxPlan[])[planFloor];
  const idx = ['a', 'b', 'c'].indexOf(cur);
  history.push({ plan: cur, ok: false, reason: `会话出错后降级：${reason}`, at: Date.now() });
  if (idx >= 2) return false;
  planFloor = idx + 1;
  if (device) { keepWaitNotes(device); device.kill(); device = null; }
  emit({ type: 'downgraded', generation, detail: reason });
  return true;
}

/** 只要分档结果（会创建共用设备）。不支持时抛错。 */
export function deviceProfile(): DeviceProfile {
  return getDevice().profile;
}

/** 当前设备的代数（会话据此判断设备换过没有） */
export function deviceGeneration(): number {
  return device && !device.dead ? device.generation : -1;
}

/** 诊断信息：方案历史、能力摘要、读回方法、上下文丢失次数 */
export function gpuDiagnostics() {
  return {
    plan: device?.profile.plan ?? null,
    planForced: !!planOverride(),
    planHistory: history.map((h) => ({ ...h })),
    caps: lastCaps ? { ...lastCaps, extensions: [...lastCaps.extensions] } : null,
    readPaths: device ? Object.fromEntries(device.gpu.readPaths) : {},
    readNotes: device ? [...device.gpu.readNotes] : [],
    /** 栅栏等待：次数、最久一次、走过兜底（超时后 flush / 同步等完）或被取消的那几次 */
    waits: {
      ...(device ? device.gpu.waitStats : { count: 0, maxMs: 0, fallbacks: 0, fenceDead: false }),
      timeoutMs: FENCE_TIMEOUT_MS,
      notes: [...waitLog, ...(device ? device.gpu.waitNotes.filter((n) => !waitLog.includes(n)) : [])].slice(-24).map((n) => ({ ...n, glErrors: [...n.glErrors] })),
    },
    contextLost: lostCount,
    generation,
  };
}

/**
 * 预热：创建设备并提交全部着色器的编译（空闲时调用，第一张照片就不用等编译）。
 * 有并行编译扩展时不阻塞，返回的函数用来查询是否编译完；没有时编译推迟到第一次用到。
 */
export function warmGpu(): () => boolean {
  return getDevice().prewarm();
}

/** 共用画布至少要这么大（只增不减）。浏览器可能把绘图缓冲限制得比要求的小：那样就报错，不再读错位置。 */
export function ensureCanvas(d: GpuDevice, w: number, h: number): void {
  if (d.canvas.width < w) d.canvas.width = w;
  if (d.canvas.height < h) d.canvas.height = h;
  const gl = d.gpu.gl;
  if (gl.drawingBufferWidth < w || gl.drawingBufferHeight < h) {
    if (gl.isContextLost()) return;
    throw new GpuError('gpu-drawing-buffer', `绘图缓冲只有 ${gl.drawingBufferWidth}×${gl.drawingBufferHeight}，不够 ${w}×${h}`);
  }
}

/** 没有会话时把画布缩回 1×1，交还绘图缓冲的显存。 */
export function shrinkCanvas(): void {
  if (device) device.canvas.width = device.canvas.height = 1;
}
