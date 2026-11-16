// 服务端接口的浏览器端封装：生图（文生图、带照片的 AI 生图）、管理配置、健康检查。
// 接口约定见 apps/api/说明.md。这里只做三件事：发请求、把错误变成能给人看的话、把生成结果整理成「比例精确、尺寸到位」的成片。
//
// 关于尺寸：有的上游不认 size 参数、固定出约 150 万像素的图（实测 gpt-image-2.6-sunburst 就是这样，画幅只认提示词）。
// 所以服务端负责把比例写进提示词并照常带 size；这里拿到图以后做两步：
//   1. 居中裁到与目标比例完全一致（通常只裁掉一两个像素）；
//   2. 所选档位（2K / 4K）比模型给的大时，在本机用分步重采样放大到目标长边，并在结果里如实标 upscaled。

export type Tier = '1k' | '2k' | '4k';
export const TIERS: readonly Tier[] = ['1k', '2k', '4k'];
export const TIER_LABEL: Record<Tier, string> = { '1k': '1K', '2k': '2K', '4k': '4K' };
/** 各档成片的长边（像素）。1K 不放大：模型给多大就是多大（上限见 TIER_MAX_EDGE）。 */
export const TIER_LONG_EDGE: Record<Tier, number> = { '1k': 1536, '2k': 2048, '4k': 3840 };

export interface Ratio { w: number; h: number }

export interface ProviderInfo { id: string; label: string; model: string; enabled: boolean }
export interface Health {
  ok: boolean;
  version: string;
  /** 视觉模型（AI 微调）是否配了密钥 */
  keyConfigured: boolean;
  models: { vision: string; image: string };
  image: { configured: boolean; active: string; fallback: boolean; providers: ProviderInfo[]; tiers: Tier[]; /** 服务端支持 requestId；没有这个字段当作不支持 */ idempotent?: boolean };
  admin: { open: boolean; tokenRequired: boolean };
  /** 账号系统。缺这个字段或 enabled=false：按「没有账号系统」处理（不登录、不计积分） */
  accounts?: { enabled: boolean; registration: boolean };
}

/** 生图接口成功响应里的计费信息（账号系统开着时才有） */
export interface Billing { charged: number; balance: number; requestId: string }

export class ApiError extends Error {
  code: string;
  status: number;
  detail: string | null;
  /**
   * 请求有没有真的发出去（fetch 已调用）。为假时可以确定没到服务端、没计费：
   * 没有服务端（offline）、发之前就取消了（aborted）。
   * 另：status 为 0 且 code 为 upstream_timeout 的，是浏览器这边等满超时（结果不明）；服务端等满超时是 status 504。
   */
  sent: boolean;
  /** 错误体里 error 之外的附加字段（402 带 need、balance） */
  data: Record<string, unknown>;
  constructor(status: number, code: string, message: string, detail?: string | null, sent = true, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail ?? null;
    this.sent = sent;
    this.data = data;
  }
  /** 需要登录 */
  get needLogin(): boolean { return this.code === 'login_required'; }
  /** 积分不够 */
  get noCredits(): boolean { return this.code === 'insufficient_credits'; }
  /** 管理员要求先改密码 */
  get mustChangePassword(): boolean { return this.code === 'password_change_required'; }
  /** 同时出图数到了套餐上限 */
  get tooManyRunning(): boolean { return this.code === 'too_many_running'; }
  /** 账号类的拦截（登录、积分、改密码）：重试同样的请求不会好，要用户先处理 */
  get accountBlock(): boolean { return this.needLogin || this.noCredits || this.mustChangePassword; }
}

/** 402 里的「还差多少」：need 是这次要的积分，balance 是现有余额 */
export function creditShortage(e: unknown): { need: number; balance: number } | null {
  if (!(e instanceof ApiError) || !e.noCredits) return null;
  const need = Number(e.data.need), balance = Number(e.data.balance);
  return { need: Number.isFinite(need) ? need : 0, balance: Number.isFinite(balance) ? balance : 0 };
}

/** 给人看的错误说明（界面上直接用） */
export function explainError(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case 'no_image_key': return '还没有配置生图密钥。到「设置 → 模型与密钥」里填上就能用。';
      case 'no_key': return '还没有配置视觉模型的密钥（AI 微调用）。到「设置 → 模型与密钥」里填。';
      case 'consent_required': return '把照片发给生图服务前，需要先勾选同意。';
      case 'config_write_failed': return '服务器写不了配置文件，请检查 data 目录的写权限。';
      case 'upstream_timeout': return '模型这次太慢，超时了。可以再试一次。';
      case 'upstream_unreachable': return '连不上生图服务，或者中途断开了。检查网络和「设置」里的地址后再试。';
      case 'upstream_error': return `生图服务没有返回图片${e.detail ? `（${e.detail}）` : ''}。`;
      case 'rate_limited': return e.message;
      case 'admin_token_required': case 'admin_token_invalid': return '管理令牌不对或没有填。';
      case 'admin_disabled': return '这台服务器没有开放网页配置（没有设置 XH_ADMIN_TOKEN，且不是本机访问）。';
      case 'offline': return '连不上星绘服务，请检查网络，或联系管理员确认服务已启动。';
      case 'aborted': return '已取消。';
      case 'request_unknown': return '服务器上已经没有这次的结果了（可能超过 15 分钟或网络变了），这张可能已经计费，请决定是否重做。';
      case 'request_cancelled': return '这次请求已经取消了，没有结果可取。';
      case 'request_conflict': return '同一个请求编号对应了不同的内容，服务端没有处理。请重新提交这一张。';
      case 'cancelled': return '已取消。这一张可能仍会计费。';
      case 'bad_request_id': return '请求编号格式不对（程序错误），请刷新页面后再试。';
      case 'bad_resume': return '核对请求的格式不对（程序错误），请刷新页面后再试。';
      case 'login_required': return '生图要先登录。登录后会接着做刚才这一步。';
      case 'insufficient_credits': {
        const s = creditShortage(e);
        return s && s.need > 0 ? `积分不够：这次要 ${s.need} 积分，现有 ${s.balance}，还差 ${Math.max(0, s.need - s.balance)}。去「套餐与积分」买加油包或升级套餐。` : '积分不够。去「套餐与积分」买加油包或升级套餐。';
      }
      case 'password_change_required': return '管理员要求你先改密码，改完就能继续用。';
      case 'too_many_running': return '同时出图的张数到了你套餐的上限，等前面的出完再继续。升级套餐可以同时出更多张。';
      case 'bad_region_op': return '局部重做的选区信息不对（程序错误），请重新框选后再试。';
      case 'bad_op': return '请求的操作类型不对（程序错误），请刷新页面后再试。';
      case 'registration_closed': return '暂时关闭了注册，请联系管理员。';
      case 'account_disabled': return '这个账号已被停用，请联系管理员。';
      default: return e.message || '出错了，请再试一次。';
    }
  }
  if (e instanceof DOMException && e.name === 'AbortError') return '已取消。';
  return e instanceof Error && e.message ? e.message : '出错了，请再试一次。';
}

const ADMIN_TOKEN_KEY = 'xh.adminToken';
export function getAdminToken(): string {
  try { return window.sessionStorage.getItem(ADMIN_TOKEN_KEY) || ''; } catch { return ''; }
}
export function setAdminToken(token: string) {
  try {
    if (token) window.sessionStorage.setItem(ADMIN_TOKEN_KEY, token);
    else window.sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch { /* 存不了就只在这次请求里用 */ }
}

const online = () => window.location.protocol === 'http:' || window.location.protocol === 'https:';

// ---------------------------------------------------------------------------
// 账号钩子：账号模块（account/store.ts）启动时登记，这里不直接依赖它，免得循环引用。
// ---------------------------------------------------------------------------
export interface AccountHooks {
  /** 服务端开了账号系统（这时生图请求才带 op 字段；关着时请求体和以前一字不差） */
  enabled?: boolean;
  /** 被 401 / password_change_required 拦下：弹登录（或改密码），用户处理完返回 true，放弃返回 false */
  resolve?: (e: ApiError) => Promise<boolean>;
  /** 被 402 拦下（只通知，不重试） */
  insufficient?: (e: ApiError) => void;
  /** 成功响应里带了 billing */
  billing?: (b: Billing) => void;
}
export const accountHooks: AccountHooks = {};

export interface CallOpts {
  signal?: AbortSignal;
  admin?: boolean;
  timeoutMs?: number;
  /** 被登录拦下时不弹窗、不重试（账号接口自己用） */
  noAuthRetry?: boolean;
}

/** 发请求。被 401 拦下时（账号系统开着）弹登录，登录成功后自动把同一个请求再发一次 */
export async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, opts: CallOpts = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await callOnce<T>(method, path, body, opts);
      const billing = (res as { billing?: Billing } | null)?.billing;
      if (billing && typeof billing.balance === 'number') accountHooks.billing?.(billing);
      return res;
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      if (e.noCredits) accountHooks.insufficient?.(e);
      if (!opts.noAuthRetry && attempt < 2 && (e.needLogin || e.mustChangePassword) && accountHooks.resolve) {
        if (opts.signal?.aborted) throw new ApiError(0, 'aborted', '已取消', null, false);
        const ok = await accountHooks.resolve(e);
        if (opts.signal?.aborted) throw new ApiError(0, 'aborted', '已取消', null, false);
        if (ok) continue;
      }
      throw e;
    }
  }
}

async function callOnce<T>(method: 'GET' | 'POST', path: string, body: unknown, opts: CallOpts): Promise<T> {
  if (!online()) throw new ApiError(0, 'offline', '没有服务端', null, false);
  // 发请求之前就已经取消了（比如还在给照片转码时点了取消）：不发，免得白花一次生图费用
  if (opts.signal?.aborted) throw new ApiError(0, 'aborted', '已取消', null, false);
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.admin) {
    const t = getAdminToken();
    if (t) headers['X-Admin-Token'] = t;
  }
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  opts.signal?.addEventListener('abort', onAbort);
  const timer = opts.timeoutMs ? window.setTimeout(() => ctl.abort(), opts.timeoutMs) : 0;
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal });
  } catch (e) {
    if (opts.signal?.aborted) throw new ApiError(0, 'aborted', '已取消');
    if (ctl.signal.aborted) throw new ApiError(0, 'upstream_timeout', '等了太久，已放弃');
    throw new ApiError(0, 'offline', e instanceof Error ? e.message : '网络错误');
  } finally {
    if (timer) window.clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
  let json: unknown = null;
  try { json = await res.json(); } catch { /* 不是 JSON */ }
  if (!res.ok) {
    const obj = (json && typeof json === 'object' ? json : {}) as Record<string, unknown> & { error?: Record<string, unknown> };
    const err = obj.error as { code?: string; message?: string; detail?: string } | undefined;
    // 附加字段：402 的 need / balance 可能放在 error 里，也可能和 error 并列，两处都收
    const data: Record<string, unknown> = { ...obj, ...(obj.error ?? {}) };
    delete data.error;
    throw new ApiError(res.status, err?.code || `http_${res.status}`, err?.message || `服务端返回 ${res.status}`, err?.detail, true, data);
  }
  if (json === null) throw new ApiError(res.status, 'bad_response', '服务端返回的不是 JSON');
  return json as T;
}

let healthCache: Promise<Health | null> | null = null;
/** 服务端在不在、生图配没配。失败返回 null（当作没有服务端）。fresh 为真时重新问。 */
export function getHealth(fresh = false): Promise<Health | null> {
  if (!healthCache || fresh) {
    healthCache = call<Health>('GET', '/api/health', undefined, { timeoutMs: 4000 }).catch(() => null);
  }
  return healthCache;
}

// ---------------------------------------------------------------------------
// 图片工具
// ---------------------------------------------------------------------------
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error('读不出图片'));
    r.readAsDataURL(blob);
  });
}

export async function dataUrlToBlob(url: string): Promise<Blob> {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!m) throw new Error('不是图片数据');
  const bin = atob(m[2]!);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: m[1] });
}

function canvasOf(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}
function toBlob(c: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('图片编码失败'))), type, quality));
}

/** 把任意图片缩到长边不超过 maxEdge 的 JPEG（发给服务端用）。不放大。 */
export async function shrinkToJpeg(src: Blob, maxEdge: number, quality = 0.92): Promise<{ blob: Blob; width: number; height: number }> {
  const bmp = await createImageBitmap(src);
  try {
    const k = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
    const c = canvasOf(w, h);
    const g = c.getContext('2d')!;
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(bmp, 0, 0, w, h);
    return { blob: await toBlob(c, 'image/jpeg', quality), width: w, height: h };
  } finally { bmp.close(); }
}

/** 目标尺寸：长边按档位，短边按比例四舍五入。native 是模型实际给的尺寸（1K 档据此决定不放大）。 */
export function targetSize(ratio: Ratio, tier: Tier, native?: { width: number; height: number }): { width: number; height: number } {
  const r = ratio.w / ratio.h;
  let long = TIER_LONG_EDGE[tier];
  if (tier === '1k' && native) {
    // 1K：用模型给的像素，只裁不放大。按比例能从 native 里裁出的最大矩形
    const w = Math.min(native.width, Math.round(native.height * r));
    const h = Math.min(native.height, Math.round(native.width / r));
    return { width: Math.max(1, w), height: Math.max(1, h) };
  }
  if (native) long = Math.max(long, 1);
  return r >= 1 ? { width: long, height: Math.max(1, Math.round(long / r)) } : { width: Math.max(1, Math.round(long * r)), height: long };
}

/**
 * 把模型给的图整理成目标尺寸：居中裁到目标比例，再缩放到目标宽高。
 * 放大超过 1.5 倍时分步进行（每步不超过 1.5 倍），比一步拉到位更干净。
 */
export async function fitToTarget(src: Blob, width: number, height: number, type = 'image/png'): Promise<{ blob: Blob; upscaled: boolean; native: { width: number; height: number } }> {
  const bmp = await createImageBitmap(src);
  try {
    const native = { width: bmp.width, height: bmp.height };
    const r = width / height;
    let sw = bmp.width, sh = Math.round(bmp.width / r);
    if (sh > bmp.height) { sh = bmp.height; sw = Math.round(bmp.height * r); }
    const sx = Math.round((bmp.width - sw) / 2), sy = Math.round((bmp.height - sh) / 2);
    if (sw === width && sh === height && sx === 0 && sy === 0) return { blob: src, upscaled: false, native };
    let cur = canvasOf(sw, sh);
    cur.getContext('2d')!.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
    const upscaled = width > sw + 1;
    let cw = sw, ch = sh;
    while (cw !== width || ch !== height) {
      const k = width / cw;
      const step = k > 1.5 ? 1.5 : k < 0.5 ? 0.5 : k;
      const nw = step === k ? width : Math.round(cw * step);
      const nh = step === k ? height : Math.round(ch * step);
      const next = canvasOf(nw, nh);
      const g = next.getContext('2d')!;
      g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
      g.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
      cur = next; cw = nw; ch = nh;
    }
    return { blob: await toBlob(cur, type, type === 'image/jpeg' ? 0.95 : undefined), upscaled, native };
  } finally { bmp.close(); }
}

// ---------------------------------------------------------------------------
// 生图
// ---------------------------------------------------------------------------
export interface GenResult {
  /** 整理后的成片（PNG）：比例与请求完全一致，尺寸到所选档位 */
  blob: Blob;
  /** blob 的 object URL。用完由调用方 URL.revokeObjectURL */
  url: string;
  width: number;
  height: number;
  /** 模型实际给的尺寸 */
  native: { width: number; height: number };
  /** 模型给的原图（未裁剪、未放大）。「我的资产」只存这一张，2K / 4K 在查看和导出时现场放大，省空间 */
  nativeBlob: Blob;
  /** 是否在本机放大过（上游给的比所选档位小） */
  upscaled: boolean;
  model: string;
  provider: string;
  /** 主模型失败后由备用模型出的图 */
  fallback: boolean;
  /** 服务端等上游用了多久 */
  ms: number;
}

interface GenResponse { image: string; width: number; height: number; model: string; provider: string; fallback?: boolean; ms: number }

async function finish(res: GenResponse, ratio: Ratio, tier: Tier): Promise<GenResult> {
  const raw = await dataUrlToBlob(res.image);
  const want = targetSize(ratio, tier, { width: res.width, height: res.height });
  const fit = await fitToTarget(raw, want.width, want.height);
  return {
    blob: fit.blob, url: URL.createObjectURL(fit.blob), width: want.width, height: want.height,
    native: fit.native, nativeBlob: raw, upscaled: fit.upscaled, model: res.model, provider: res.provider, fallback: !!res.fallback, ms: res.ms,
  };
}

/** 生图最长等多久（比服务端的上游超时略长） */
const GEN_TIMEOUT_MS = 330000;

/** 文生图。reference 可选（参考图，服务端走图生图）。 */
/** 计费用的操作类型（方案 5.3）。服务端按它和 tier 查单价，并校验它与接口匹配 */
export type BillOp = 'txt2img' | 'txt2img_ref' | 'mretouch_standard' | 'mretouch_refined' | 'mretouch_transform' | 'region';

export async function generateImage(opts: { prompt: string; negative?: string; ratio: Ratio; tier: Tier; reference?: Blob; provider?: string; signal?: AbortSignal }): Promise<GenResult> {
  const body: Record<string, unknown> = { prompt: opts.prompt, ratio: opts.ratio, tier: opts.tier };
  if (accountHooks.enabled) body.op = opts.reference ? 'txt2img_ref' : 'txt2img';
  if (opts.negative?.trim()) body.negative = opts.negative.trim();
  if (opts.provider) body.provider = opts.provider;
  if (opts.reference) body.reference = await blobToDataUrl((await shrinkToJpeg(opts.reference, 2048)).blob);
  const res = await call<GenResponse>('POST', '/api/generate', body, { signal: opts.signal, timeoutMs: GEN_TIMEOUT_MS });
  return finish(res, opts.ratio, opts.tier);
}

/**
 * 带照片的 AI 生图：把照片（缩到长边 2048 以内）发给生图模型按提示词重画。
 * 成片比例与 sourceRatio（原照片的宽高）完全一致。调用前必须已经得到用户明确同意（consent）。
 * requestId：幂等键（^[A-Za-z0-9_-]{22,64}$，用 newRequestId() 生成）。带上以后服务端对同一个 id 只调一次上游，
 * 断线后可以用 resumeRetouch 取回。成功的响应里可能多 replayed: true（服务端回放了留存的结果），这里不区分。
 */
export async function retouchImage(opts: {
  image: Blob; sourceRatio: Ratio; prompt: string; tier: Tier; provider?: string; signal?: AbortSignal; requestId?: string;
  /** 计费操作：mretouch_standard / mretouch_refined / mretouch_transform / region（账号系统开着时才发） */
  op?: BillOp;
  /** 局部重做（op 为 region）时必带：选区在原图上的整数像素位置与原图尺寸，服务端据此核对 */
  region?: { x: number; y: number; w: number; h: number; imageWidth: number; imageHeight: number };
}): Promise<GenResult> {
  const small = await shrinkToJpeg(opts.image, 2048);
  // 转码期间点了取消：不发
  if (opts.signal?.aborted) throw new ApiError(0, 'aborted', '已取消', null, false);
  const body: Record<string, unknown> = {
    image: await blobToDataUrl(small.blob), prompt: opts.prompt, tier: opts.tier, consent: true,
    ratio: opts.sourceRatio,
  };
  if (opts.provider) body.provider = opts.provider;
  if (opts.requestId) body.requestId = opts.requestId;
  if (accountHooks.enabled && opts.op) {
    body.op = opts.op;
    if (opts.op === 'region' && opts.region) body.region = opts.region;
  }
  const res = await call<GenResponse>('POST', '/api/retouch', body, { signal: opts.signal, timeoutMs: GEN_TIMEOUT_MS });
  return finish(res, opts.sourceRatio, opts.tier);
}

/** 新的幂等键：16 个随机字节转 32 位十六进制（服务端要求 22–64 位、不接受 crypto.randomUUID() 的带横线格式） */
export function newRequestId(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** 核对一次最多等多久：服务端那头还在跑时会一直等到出结果，所以和生图同一个上限 */
const RESUME_TIMEOUT_MS = GEN_TIMEOUT_MS;

/** 只取回 requestId 对应的结果，不生成。查不到抛 ApiError（code 为 'request_unknown'） */
export async function resumeRetouch(opts: { requestId: string; sourceRatio: Ratio; tier: Tier; signal?: AbortSignal }): Promise<GenResult> {
  const body = { requestId: opts.requestId, resume: true, consent: true, tier: opts.tier, ratio: opts.sourceRatio };
  const res = await call<GenResponse>('POST', '/api/retouch', body, { signal: opts.signal, timeoutMs: RESUME_TIMEOUT_MS });
  return finish(res, opts.sourceRatio, opts.tier);
}

/** 通知服务端中断这次请求。尽力而为，失败不抛错 */
export async function cancelRetouch(requestId: string): Promise<void> {
  try {
    await call<{ cancelled: boolean }>('POST', '/api/retouch/cancel', { requestId }, { timeoutMs: 8000 });
  } catch {
    // 服务端旧版没有这个接口、或已断线：没什么可做的
  }
}

// ---------------------------------------------------------------------------
// 管理配置（设置窗口用）
// ---------------------------------------------------------------------------
export interface AdminProvider {
  id: string;
  label: string;
  base: string;
  model: string;
  /** 已经存了密钥（密钥本身不回传） */
  keySet: boolean;
  /** 密钥末四位，方便确认是哪一把；没有密钥时为空串 */
  keyTail: string;
  enabled: boolean;
}
export interface AdminConfig {
  vision: { base: string; model: string; keySet: boolean; keyTail: string };
  image: {
    /** 当前主用的生图模型（provider id） */
    active: string;
    /** 主用失败时是否自动换备用 */
    fallback: boolean;
    providers: AdminProvider[];
  };
  timeouts: { imageMs: number; adviceMs: number };
  /** 配置文件在服务器上的位置（只读，给人看） */
  file: string;
}
/** 保存时：key 传字符串表示换成这把；不传表示不动；传 null 表示清空 */
export interface AdminPatch {
  vision?: { base?: string; model?: string; key?: string | null };
  image?: {
    active?: string;
    fallback?: boolean;
    providers?: Array<{ id: string; label?: string; base?: string; model?: string; key?: string | null; enabled?: boolean }>;
  };
  timeouts?: { imageMs?: number; adviceMs?: number };
}
export interface TestResult { ok: boolean; ms: number; modelFound: boolean; models: string[]; detail: string | null }

export const getAdminConfig = () => call<AdminConfig>('GET', '/api/admin/config', undefined, { admin: true, timeoutMs: 8000 });
export async function saveAdminConfig(patch: AdminPatch): Promise<AdminConfig> {
  const cfg = await call<AdminConfig>('POST', '/api/admin/config', patch, { admin: true, timeoutMs: 8000 });
  healthCache = null;
  return cfg;
}
/** 测试连接：问上游的模型列表，看配置的模型在不在。不产生生图费用。 */
export const testProvider = (target: 'image' | 'vision', providerId?: string) =>
  call<TestResult>('POST', '/api/admin/test', { target, providerId }, { admin: true, timeoutMs: 30000 });
