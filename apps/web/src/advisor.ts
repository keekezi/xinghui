// AI 微调（可选功能）：问服务端的视觉大模型「这张照片按规则配方修，还要不要微调」。
//
// 原则：
// - 规则配方永远先出片，这里绝不挡出片：只在出片之后、浏览器空闲时才发请求。
// - 没有服务端（直接打开单文件、静态托管没带 API）、服务端没配密钥、请求失败或超时：整个功能静默关闭，
//   不报错、不弹提示，界面维持规则配方。
// - 发出去的只有一张缩小的原片预览（长边 ≤ 768、JPEG 质量 0.8），外加引擎实测的事实数字和规则配方。原图不离开浏览器。
// - 每张照片最多请求一次（结果记在该张的状态里，见 state.ts 的 AutoInfo）；批量时只为「当前张」请求。
//
// 本模块只管网络和预览图编码；什么时候请求、拿到建议后怎么应用，在 state.ts。
import type { FullRecipe, RecipeFacts } from '@xinghui/recipe';
import type { FullSession } from './engine';

/** 预览图长边上限（服务端也按 768 校验） */
export const PREVIEW_EDGE = 768;
const PREVIEW_QUALITY = 0.8;
/** 健康检查超时 */
const HEALTH_TIMEOUT_MS = 3000;
/** 建议请求超时（真实上游实测约 11 秒） */
const ADVICE_TIMEOUT_MS = 20000;
/** 用户设置存在本机浏览器里：'0' 关，其他（含没设过）开 */
const SETTING_KEY = 'xh.ai';

// ———— 设置 ————

export function settingOn(): boolean {
  try {
    return window.localStorage.getItem(SETTING_KEY) !== '0';
  } catch {
    return true; // 隐私模式等读不了本地存储：按默认（开）
  }
}
export function saveSetting(on: boolean) {
  try {
    window.localStorage.setItem(SETTING_KEY, on ? '1' : '0');
  } catch {
    // 存不了就只在这次打开期间有效
  }
}

// ———— 健康检查 ————

let probing: Promise<boolean> | null = null;
/**
 * 本次打开期间停用：/api/health 只说密钥配没配（keyConfigured），说不出视觉模型在这个密钥下存不存在。
 * 服务端对上游失败一律回 200 + { advice: null, detail: 'upstream_status: 404' }；第一次见到 404（模型不存在 / 不对这个分组开放）
 * 就在这次打开期间不再请求，免得每张照片都打一次注定失败的上游。刷新页面后重新试。
 */
let offForSession = false;
/** 这次打开期间是不是已经因为上游 404 停用了 */
export function disabledForSession(): boolean {
  return offForSession;
}

/** 带超时的 fetch。外部 signal 中断时同样中断。 */
async function fetchWithTimeout(url: string, init: RequestInit, ms: number, outer?: AbortSignal): Promise<Response> {
  const ctl = new AbortController();
  const timer = window.setTimeout(() => ctl.abort(), ms);
  const onOuter = () => ctl.abort();
  if (outer) {
    if (outer.aborted) ctl.abort();
    else outer.addEventListener('abort', onOuter, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    window.clearTimeout(timer);
    outer?.removeEventListener('abort', onOuter);
  }
}

/**
 * 页面加载后调用一次：GET /api/health（同源相对路径，3 秒超时）。
 * 只有回答是 JSON 且 keyConfigured === true 才算可用。不是 http(s) 打开的页面（file://）直接判为不可用、不发请求。
 * 多次调用返回同一个结果。
 */
export function probe(): Promise<boolean> {
  if (offForSession) return Promise.resolve(false);
  if (!probing) {
    probing = (async () => {
      if (typeof window === 'undefined' || !/^https?:$/.test(window.location.protocol)) return false;
      try {
        const r = await fetchWithTimeout('/api/health', { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store' }, HEALTH_TIMEOUT_MS);
        if (!r.ok) return false;
        const j: unknown = await r.json();
        return !!j && typeof j === 'object' && (j as { keyConfigured?: unknown }).keyConfigured === true;
      } catch {
        return false;
      }
    })();
  }
  return probing;
}

// ———— 预览图 ————

/**
 * 用会话已有的原片像素画一张长边 ≤ 768 的缩小图，编成 JPEG data URL。
 * 不重新解码大图：会话里的原片画布（看片台的「原片」层也用它）缩小一次即可，几毫秒。
 */
export async function encodePreview(session: FullSession): Promise<string | null> {
  const c = document.createElement('canvas');
  try {
    session.render(c, { look: 'toukou', strength: 0, even: 0, blemish: 0, light: 0, glow: 0 }, true, PREVIEW_EDGE);
  } catch {
    return null;
  }
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', PREVIEW_QUALITY));
  c.width = c.height = 0;
  if (!blob) return null;
  return new Promise<string | null>((resolve) => {
    const fr = new FileReader();
    fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : null);
    fr.onerror = () => resolve(null);
    fr.readAsDataURL(blob);
  });
}

// ———— 建议 ————

export interface AdviceReply {
  /** 模型的原始建议（已由服务端过滤字段）；合并与范围锁由调用方用 mergeAdvice 做 */
  advice: unknown;
  model: string | null;
  reason: string | null;
}

/**
 * POST /api/advice。20 秒超时，可由 signal 取消。
 * 返回 null：没拿到可用的建议（网络错误、超时、非 200、advice 为 null）。被取消时也返回 null，调用方自己判断是否过期。
 */
export async function requestAdvice(preview: string, facts: RecipeFacts, recipe: FullRecipe, signal: AbortSignal): Promise<AdviceReply | null> {
  if (offForSession) return null;
  try {
    const r = await fetchWithTimeout(
      '/api/advice',
      { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ preview, facts, recipe }), cache: 'no-store' },
      ADVICE_TIMEOUT_MS,
      signal,
    );
    if (!r.ok) return null;
    const j: unknown = await r.json();
    if (!j || typeof j !== 'object') return null;
    const o = j as { advice?: unknown; model?: unknown; detail?: unknown };
    if (!o.advice && typeof o.detail === 'string' && /upstream_status:\s*404\b/.test(o.detail)) offForSession = true;
    if (!o.advice || typeof o.advice !== 'object') return null;
    const reasonRaw = (o.advice as { reason?: unknown }).reason;
    return {
      advice: o.advice,
      model: typeof o.model === 'string' ? o.model.slice(0, 60) : null,
      reason: typeof reasonRaw === 'string' && reasonRaw.trim() ? reasonRaw.trim().slice(0, 120) : null,
    };
  } catch {
    return null;
  }
}
