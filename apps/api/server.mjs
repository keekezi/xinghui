// 星绘 · 薄服务端。两件事：
//   1. 替浏览器保管密钥，把请求转发给 OpenAI 兼容的上游（/api/*）；
//   2. 托管构建好的前端静态文件（XH_STATIC_DIR，默认 apps/web/dist），一条命令就能把整个网站跑起来。
// 纯 Node 内置模块（http、fs、zlib、crypto、全局 fetch/FormData/Blob），零第三方依赖。
//
// 接口（全部 JSON）：
//   GET  /api/health   是否配置了密钥（只回布尔）、模型名
//   POST /api/advice   缩小后的整图预览 + 引擎事实 + 规则配方 → 视觉模型的微调建议；任何失败都 200 + { advice: null, reason }
//   POST /api/patch    不含人脸的裁块 + 遮罩 + 提示词 → 生成补丁（containsFace 必须显式为 false，否则 400）
//   POST /api/look     提示词（可带一张已缩到很小的参考）→ 风格参考小图
//
// 安全约定：密钥只从环境变量读、不回给浏览器、不进日志；日志每个请求一行，只有方法/路径/状态/耗时/字节数，
// 出错时加一个 note（错误码；上游失败时加上游状态码、错误类别和抹掉敏感内容后的前 200 个字符）。
// 图片内容、提示词、查询串都不记。
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
const env = process.env;
const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
/** 仓库根目录（apps/api 的上两级）。Docker 镜像里也保持同样的目录结构。 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const config = Object.freeze({
  base: (env.XH_API_BASE || 'https://api.kabuai.cn/v1').replace(/\/+$/, ''),
  key: env.XH_API_KEY || '',
  visionModel: env.XH_VISION_MODEL || 'MiniMax-M3.1-flash',
  imageModel: env.XH_IMAGE_MODEL || 'gpt-image-2.5',
  port: num(env.PORT, 8787),
  host: env.XH_HOST || '127.0.0.1',
  /** 允许的来源：逗号分隔；'*' 表示任意；不设则不发 CORS 头（只允许同源） */
  allowOrigin: (env.XH_ALLOW_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean),
  bodyLimit: Math.round(num(env.XH_BODY_LIMIT_MB, 12) * 1024 * 1024),
  /** 真实上游实测一次 advice 约 10.7 秒；前端自己等 20 秒，这里给 18 秒 */
  adviceTimeoutMs: num(env.XH_ADVICE_TIMEOUT_MS, 18000),
  /** 生图慢：默认 180 秒（反向代理的读超时要比它长，见 deploy/nginx.conf.example） */
  imageTimeoutMs: num(env.XH_IMAGE_TIMEOUT_MS, 180000),
  /** 生图时额外带 response_format（如 b64_json）。有的上游要它才回 base64，有的上游带了反而报错，默认不带 */
  imageResponseFormat: env.XH_IMAGE_RESPONSE_FORMAT || '',
  /** 每个 IP 的令牌桶（API）：容量与每分钟补充量 */
  rateBurst: num(env.XH_RATE_BURST, 20),
  ratePerMin: num(env.XH_RATE_PER_MIN, 60),
  /** 静态文件单独一个更宽的桶（打开一次页面就有十来个请求） */
  staticBurst: num(env.XH_STATIC_RATE_BURST, 600),
  staticPerMin: num(env.XH_STATIC_RATE_PER_MIN, 3000),
  /** 在反向代理后面时设 1，按 X-Forwarded-For 的第一个地址限流（否则这个头可伪造，不信它） */
  trustProxy: env.XH_TRUST_PROXY === '1',
  lookSize: env.XH_LOOK_SIZE || '1024x1024',
  /** 前端静态文件目录（相对仓库根，也可写绝对路径）。目录不存在时只提供 API */
  staticDir: resolve(ROOT, env.XH_STATIC_DIR || 'apps/web/dist'),
  /** 设 0 时不记静态文件请求的日志 */
  logStatic: env.XH_LOG_STATIC !== '0',
});

const VERSION = '0.3.0';

// 与 packages/recipe 保持一致（服务端不引 TS，只做形状过滤；最终的范围锁在浏览器里由 mergeAdvice/clampRecipe 做）
const LOOK_IDS = ['toukou', 'genshoku', 'film', 'shitsukan'];
const SCENE_IDS = ['id', 'wedding', 'portrait', 'business'];
const NUMERIC_FIELDS = ['strength', 'even', 'blemish', 'light', 'glow'];

/** advice 预览图的上限 */
const PREVIEW_MAX_EDGE = 768;
const PREVIEW_MAX_BYTES = 1.5 * 1024 * 1024;
/** patch 裁块的上限（边长、像素） */
const PATCH_MAX_EDGE = 1024;
/** look 参考图的上限：缩到这么小，脸（如果有）已不可辨认 */
const LOOK_REF_MAX_EDGE = 64;
const PROMPT_MAX = 1000;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, code, message, extra, note) { super(message); this.status = status; this.code = code; this.extra = extra; this.note = note; }
}

/**
 * 抹掉看起来敏感的内容：密钥本身、Bearer/sk- 开头的令牌、data URL、长串 base64 / 十六进制 / 令牌样的字符。
 * 用于日志的 note（上游正文的前 200 个字符）。
 */
export function scrub(s) {
  let t = String(s);
  if (config.key) t = t.split(config.key).join('[密钥]');
  return t
    .replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]*/gi, '[data-url]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [密钥]')
    .replace(/\b(?:sk|ak|pk|key)[-_][A-Za-z0-9_-]{6,}/gi, '[密钥]')
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, '[长串]')
    .replace(/[\r\n\t]+/g, ' ');
}

function log(obj) {
  // 一行 JSON。调用方只传允许记的字段；这里再兜底删掉任何看起来像图片或密钥的字符串。
  // note 允许到 400 字（含上游诊断），其他字符串超过 200 字一律不记。
  const safe = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      if (v.startsWith('data:') || (config.key && v.includes(config.key))) continue;
      if (v.length > (k === 'note' ? 400 : 200)) continue;
    }
    safe[k] = v;
  }
  process.stdout.write(JSON.stringify({ t: new Date().toISOString(), ...safe }) + '\n');
}

/** data URL → { mime, buf }；不是 base64 data URL 返回 null */
function parseDataUrl(s, allowed) {
  if (typeof s !== 'string') return null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(s);
  if (!m || (allowed && !allowed.includes(m[1]))) return null;
  const buf = Buffer.from(m[2], 'base64');
  return buf.length ? { mime: m[1], buf } : null;
}

/** 从文件头读图片尺寸（PNG 的 IHDR、JPEG 的 SOFn），不解码像素。读不出返回 null。 */
export function imageSize(buf, mime) {
  if (mime === 'image/png') {
    if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  if (mime === 'image/jpeg') {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      // SOF0..SOF15，除去 DHT(C4)、JPG(C8)、DAC(CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
    return null;
  }
  return null;
}

function requireImage(s, field, allowed, maxEdge, maxBytes = Infinity) {
  const img = parseDataUrl(s, allowed);
  if (!img) throw new HttpError(400, 'bad_image', `${field} 必须是 ${allowed.join(' / ')} 的 base64 data URL`);
  if (img.buf.length > maxBytes) throw new HttpError(400, 'image_too_large', `${field} 超过 ${Math.round(maxBytes / 1024)} KB`);
  const size = imageSize(img.buf, img.mime);
  if (!size) throw new HttpError(400, 'bad_image', `${field} 读不出尺寸`);
  if (Math.max(size.w, size.h) > maxEdge) throw new HttpError(400, 'image_too_large', `${field} 长边 ${Math.max(size.w, size.h)} 超过 ${maxEdge}`);
  return { ...img, ...size };
}

function requirePrompt(p) {
  if (typeof p !== 'string' || !p.trim()) throw new HttpError(400, 'bad_prompt', 'prompt 必填');
  if (p.length > PROMPT_MAX) throw new HttpError(400, 'bad_prompt', `prompt 不超过 ${PROMPT_MAX} 字`);
  return p.trim();
}

function requireKey() {
  if (!config.key) throw new HttpError(503, 'no_key', '服务端没有配置 XH_API_KEY，暂时不能调用大模型；前端请继续使用规则配方');
}

// ---------------------------------------------------------------------------
// 限流：每 IP 令牌桶（API 一个，静态文件一个更宽的）
// ---------------------------------------------------------------------------
function makeLimiter(burst, perMin) {
  const buckets = new Map();
  const take = (ip) => {
    const now = Date.now();
    let b = buckets.get(ip);
    if (!b) { b = { tokens: burst, at: now }; buckets.set(ip, b); }
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 60000) * perMin);
    b.at = now;
    if (b.tokens >= 1) { b.tokens -= 1; return 0; }
    return Math.max(1, Math.ceil(((1 - b.tokens) / perMin) * 60));   // 还要等几秒
  };
  const sweep = () => {
    const now = Date.now();
    for (const [ip, b] of buckets) if (now - b.at > 10 * 60000) buckets.delete(ip);
  };
  return { take, sweep };
}
const apiLimiter = makeLimiter(config.rateBurst, config.ratePerMin);
const staticLimiter = makeLimiter(config.staticBurst, config.staticPerMin);
// 定期清掉满桶的旧条目，防止内存随 IP 数增长
const sweeper = setInterval(() => { apiLimiter.sweep(); staticLimiter.sweep(); }, 60000);
sweeper.unref();

// ---------------------------------------------------------------------------
// 上游调用（带超时与中断，失败时给出可诊断但不含敏感内容的说明）
// ---------------------------------------------------------------------------
const inflight = new Set();

/**
 * 网络错误的类别：沿 cause 链（fetch 的 TypeError → undici 的 UND_ERR_SOCKET → 系统的 ECONNRESET…）取错误码，
 * 用「/」连起来，如 UND_ERR_SOCKET/ECONNRESET。取不到就用错误名。只留字母数字下划线，不会带出任何正文。
 */
function netCode(e) {
  const out = [];
  let c = e;
  for (let i = 0; i < 4 && c && typeof c === 'object'; i++, c = c.cause) {
    const code = c.code || (i > 0 ? c.name : null);
    if (typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) && !out.includes(code)) out.push(code);
  }
  return out.length ? out.join('/') : 'unknown';
}

/** 上游非 2xx 时的诊断：状态码、content-type、抹掉敏感内容后正文的前 200 个字符 */
function statusNote(r) {
  const snippet = scrub((r.text || '').slice(0, 200));
  return `upstream_status=${r.status} ct=${(r.ct || '-').split(';')[0]} ms=${r.ms} body=${JSON.stringify(snippet)}`;
}

async function upstream(path, init, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error('timeout')), timeoutMs);
  inflight.add(ctl);
  const t0 = Date.now();
  try {
    const res = await fetch(config.base + path, {
      ...init, signal: ctl.signal,
      headers: { ...(init.headers || {}), Authorization: `Bearer ${config.key}` },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 留给调用方判断 */ }
    return { status: res.status, json, text, ct: res.headers.get('content-type') || '', ms: Date.now() - t0 };
  } catch (e) {
    const ms = Date.now() - t0;
    if (ctl.signal.aborted) {
      const byShutdown = ctl.signal.reason instanceof Error && ctl.signal.reason.message === 'shutdown';
      if (byShutdown) throw new HttpError(504, 'shutting_down', '服务正在退出，已中断上游请求', { detail: 'shutdown' }, `shutting_down ms=${ms}`);
      throw new HttpError(504, 'upstream_timeout', `上游 ${+(timeoutMs / 1000).toFixed(1)} 秒没有回应`, { detail: `timeout_after_ms: ${timeoutMs}` },
        `upstream_timeout after_ms=${ms} limit_ms=${timeoutMs}`);
    }
    const code = netCode(e);
    throw new HttpError(502, 'upstream_unreachable', '连不上上游，或上游中途断开了连接', { detail: `network_error: ${code}` },
      `upstream_unreachable net=${code} after_ms=${ms}`);
  } finally {
    clearTimeout(timer);
    inflight.delete(ctl);
  }
}

/** 从模型输出里取 JSON 对象：允许包在 ```json 代码块里，或前后有少量文字。 */
export function extractJson(content) {
  if (typeof content !== 'string') return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(content);
  const s = fenced ? fenced[1] : content;
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const v = JSON.parse(s.slice(a, b + 1));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/** 只留 advice 允许的字段与类型（数值的范围由浏览器的 mergeAdvice 管）。没有合法 confidence 视为无效。不认识的 look / scene 丢掉。 */
export function sanitizeAdvice(v) {
  if (!v || typeof v !== 'object') return null;
  const c = v.confidence;
  if (typeof c !== 'number' || !Number.isFinite(c) || c < 0 || c > 1) return null;
  const out = { confidence: c };
  for (const k of NUMERIC_FIELDS) if (typeof v[k] === 'number' && Number.isFinite(v[k])) out[k] = v[k];
  if (LOOK_IDS.includes(v.look)) out.look = v.look;
  if (SCENE_IDS.includes(v.scene)) out.scene = v.scene;
  if (v.fieldConfidence && typeof v.fieldConfidence === 'object') {
    const fc = {};
    for (const k of [...NUMERIC_FIELDS, 'look', 'scene']) {
      const x = v.fieldConfidence[k];
      if (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1) fc[k] = x;
    }
    if (Object.keys(fc).length) out.fieldConfidence = fc;
  }
  if (typeof v.reason === 'string') out.reason = v.reason.slice(0, 200);
  return out;
}

export const ADVICE_SYSTEM = [
  '你是影楼修图助理。网站的修图引擎已经按规则算好了一份「修图配方」，你只做微调建议。',
  '招牌是「修光不修脸」：不改脸型五官，只调光线、肤色均匀度和风格。',
  '只输出一个 JSON 对象，不要任何其他文字。字段（都可省略，只写想改的）：',
  '  look: 只能是这四个之一 —— "toukou"(透光，婚纱/七五三) | "genshoku"(原色，证件照) | "film"(胶片，写真) | "shitsukan"(质感，商务)',
  '  strength(总强度), even(匀肤), blemish(祛瑕), light(补光), glow(柔光): 0 到 1 的数',
  '  scene: 只能是这四个之一 —— "id"(证件照) | "wedding"(婚纱) | "portrait"(写真/日常人像) | "business"(商务形象)；看不出就省略',
  '  confidence: 0 到 1，必填，表示你对这些建议有多确定',
  '  reason: 一句中文理由，不超过 40 字',
  '数值只在给定配方附近小幅调整（±0.2 以内）。不在上面列表里的取值会被丢弃。看不清或没把握时输出 {"confidence": 0}。',
].join('\n');

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------
async function handleAdvice(body) {
  const preview = requireImage(body.preview, 'preview', ['image/jpeg'], PREVIEW_MAX_EDGE, PREVIEW_MAX_BYTES);
  const facts = body.facts && typeof body.facts === 'object' ? body.facts : {};
  const recipe = body.recipe && typeof body.recipe === 'object' ? body.recipe : {};
  requireKey();
  const userText = JSON.stringify({ facts, recipe }).slice(0, 4000);
  const payload = {
    model: config.visionModel,
    temperature: 0.2,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: ADVICE_SYSTEM },
      { role: 'user', content: [
        { type: 'text', text: `引擎实测事实与规则配方：${userText}` },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${preview.buf.toString('base64')}` } },
      ] },
    ],
  };
  let r;
  try {
    r = await upstream('/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }, config.adviceTimeoutMs);
  } catch (e) {
    const timeout = e.code === 'upstream_timeout';
    return { status: 200, body: { advice: null, reason: timeout ? 'upstream_timeout' : 'upstream_error', detail: e.extra?.detail }, note: e.note || e.code };
  }
  if (r.status < 200 || r.status >= 300) {
    return { status: 200, body: { advice: null, reason: 'upstream_error', detail: `upstream_status: ${r.status}` }, note: statusNote(r) };
  }
  const content = r.json?.choices?.[0]?.message?.content;
  const advice = sanitizeAdvice(extractJson(content));
  if (!advice) return { status: 200, body: { advice: null, reason: 'bad_output' }, note: `bad_output ms=${r.ms}` };
  return { status: 200, body: { advice, model: config.visionModel }, note: `ok ms=${r.ms}` };
}

function requireRegion(reg) {
  const ok = reg && typeof reg === 'object' && ['x', 'y', 'w', 'h', 'imageWidth', 'imageHeight'].every((k) => Number.isInteger(reg[k]) && reg[k] >= 0);
  if (!ok) throw new HttpError(400, 'bad_region', 'region 需要整数 x、y、w、h、imageWidth、imageHeight');
  if (reg.w < 1 || reg.h < 1 || reg.x + reg.w > reg.imageWidth || reg.y + reg.h > reg.imageHeight) {
    throw new HttpError(400, 'bad_region', 'region 超出原图范围');
  }
  return { x: reg.x, y: reg.y, w: reg.w, h: reg.h, imageWidth: reg.imageWidth, imageHeight: reg.imageHeight };
}

/**
 * 从生图接口的返回里取出图片，统一成 PNG/JPEG 的 data URL。
 * 认两种形态：data[0].b64_json（OpenAI 默认），data[0].url（不少中转站只给链接：服务端去下载，浏览器不直接连第三方）。
 * 失败时抛 502，并带上诊断（上游状态码、返回的是哪种形态）。
 */
async function imageFromUpstream(r, what) {
  if (r.status < 200 || r.status >= 300) {
    throw new HttpError(502, 'upstream_error', `上游没有返回${what}`, { upstreamStatus: r.status, detail: `upstream_status: ${r.status}` }, statusNote(r));
  }
  const d = r.json?.data?.[0];
  if (d && typeof d.b64_json === 'string' && d.b64_json) {
    const head = Buffer.from(d.b64_json.slice(0, 16), 'base64');
    const mime = head[0] === 0xff && head[1] === 0xd8 ? 'image/jpeg' : head[0] === 0x52 && head[1] === 0x49 ? 'image/webp' : 'image/png';
    return `data:${mime};base64,${d.b64_json}`;
  }
  if (d && typeof d.url === 'string' && /^https:\/\//i.test(d.url)) {
    const t0 = Date.now();
    let res;
    try {
      res = await fetch(d.url, { signal: AbortSignal.timeout(60000) });
    } catch (e) {
      throw new HttpError(502, 'upstream_error', `上游给了${what}链接，但下载失败`, { detail: `image_url_fetch: ${netCode(e)}` }, `image_url_fetch net=${netCode(e)} after_ms=${Date.now() - t0}`);
    }
    const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok || !/^image\/(png|jpeg|webp)$/.test(ct) || buf.length > 20 * 1024 * 1024) {
      throw new HttpError(502, 'upstream_error', `上游给的${what}链接不是可用的图片`, { detail: `image_url_status: ${res.status}` }, `image_url status=${res.status} ct=${ct || '-'} bytes=${buf.length}`);
    }
    return `data:${ct};base64,${buf.toString('base64')}`;
  }
  const shape = r.json ? Object.keys(r.json).slice(0, 6).join(',') : 'not_json';
  throw new HttpError(502, 'upstream_error', `上游返回里没有${what}`, { upstreamStatus: r.status, detail: 'no_image_in_response' }, `no_image shape=${shape} ms=${r.ms} body=${JSON.stringify(scrub((r.text || '').slice(0, 200)))}`);
}

async function handlePatch(body) {
  // 硬闸：人脸不发给生成模型。必须显式声明 containsFace: false；true、缺失、其他值一律拒绝。
  if (body.containsFace !== false) {
    throw new HttpError(400, 'face_not_allowed', '只接受不含人脸的裁块：请求必须带 containsFace: false（人脸区域不发给生成模型）');
  }
  const region = requireRegion(body.region);
  const image = requireImage(body.image, 'image', ['image/png', 'image/jpeg'], PATCH_MAX_EDGE);
  const mask = requireImage(body.mask, 'mask', ['image/png'], PATCH_MAX_EDGE);
  if (image.w !== region.w || image.h !== region.h) throw new HttpError(400, 'bad_region', '裁块尺寸与 region 不一致');
  if (mask.w !== image.w || mask.h !== image.h) throw new HttpError(400, 'bad_mask', '遮罩尺寸与裁块不一致');
  const prompt = requirePrompt(body.prompt);
  requireKey();
  const form = new FormData();
  form.append('model', config.imageModel);
  form.append('prompt', prompt);
  form.append('n', '1');
  if (config.imageResponseFormat) form.append('response_format', config.imageResponseFormat);
  form.append('image', new Blob([image.buf], { type: image.mime }), image.mime === 'image/png' ? 'image.png' : 'image.jpg');
  form.append('mask', new Blob([mask.buf], { type: 'image/png' }), 'mask.png');
  const r = await upstream('/images/edits', { method: 'POST', body: form }, config.imageTimeoutMs);
  const patch = await imageFromUpstream(r, '补丁');
  return { status: 200, body: { patch, region, model: config.imageModel }, note: `ok ms=${r.ms}` };
}

async function handleLook(body) {
  const prompt = requirePrompt(body.prompt);
  let ref = null;
  if (body.reference !== undefined && body.reference !== null) {
    // 参考图同样不许是可辨认的人脸原图：必须声明 containsFace: false，且长边 ≤ 64 像素
    if (body.containsFace !== false) throw new HttpError(400, 'face_not_allowed', '带参考图时必须声明 containsFace: false（参考图须已模糊化或缩到很小）');
    ref = requireImage(body.reference, 'reference', ['image/png', 'image/jpeg'], LOOK_REF_MAX_EDGE);
  }
  requireKey();
  let r;
  if (ref) {
    const form = new FormData();
    form.append('model', config.imageModel);
    form.append('prompt', prompt);
    form.append('n', '1');
    form.append('size', config.lookSize);
    if (config.imageResponseFormat) form.append('response_format', config.imageResponseFormat);
    form.append('image', new Blob([ref.buf], { type: ref.mime }), ref.mime === 'image/png' ? 'ref.png' : 'ref.jpg');
    r = await upstream('/images/edits', { method: 'POST', body: form }, config.imageTimeoutMs);
  } else {
    const payload = { model: config.imageModel, prompt, n: 1, size: config.lookSize };
    if (config.imageResponseFormat) payload.response_format = config.imageResponseFormat;
    r = await upstream('/images/generations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }, config.imageTimeoutMs);
  }
  const image = await imageFromUpstream(r, '图片');
  return { status: 200, body: { image, model: config.imageModel }, note: `ok ms=${r.ms}` };
}

const ROUTES = {
  'GET /api/health': async () => ({
    status: 200,
    body: { ok: true, version: VERSION, keyConfigured: !!config.key, models: { vision: config.visionModel, image: config.imageModel } },
  }),
  'POST /api/advice': handleAdvice,
  'POST /api/patch': handlePatch,
  'POST /api/look': handleLook,
};
const PATHS = new Set(Object.keys(ROUTES).map((k) => k.split(' ')[1]));

// ---------------------------------------------------------------------------
// 安全响应头
// ---------------------------------------------------------------------------
/**
 * 与本应用匹配的内容安全策略（Playwright 实测无报错，见 tests/api/run-static.cjs）：
 * - 分析 Worker 用 Blob URL 建（esbuild 构建）或同源脚本（vite 构建）：script-src / worker-src 允许 'self' blob:
 * - 图片有 blob:（缩略图、成片）和 data:（CSS 里的颗粒纹理）
 * - React 的 style={{…}} 写成内联样式属性：style-src 需要 'unsafe-inline'
 * - 只连同源的 /api 和 /samples
 */
export const CSP = [
  "default-src 'self'",
  "script-src 'self' blob:",
  "worker-src 'self' blob:",
  "img-src 'self' blob: data:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

// ---------------------------------------------------------------------------
// 静态文件
// ---------------------------------------------------------------------------
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.wasm': 'application/wasm',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.map', '.svg', '.txt', '.webmanifest']);

const staticOn = (() => {
  try { return statSync(config.staticDir).isDirectory() && existsSync(join(config.staticDir, 'index.html')); } catch { return false; }
})();

/** 读过的文件放内存里（按路径 + 修改时间 + 大小判断是否过期），gzip 结果一起缓存。总量有上限。 */
const fileCache = new Map();
let fileCacheBytes = 0;
const FILE_CACHE_MAX = 64 * 1024 * 1024;
const FILE_CACHE_ONE = 8 * 1024 * 1024;

async function loadFile(abs, st) {
  const sig = `${st.size}-${Math.floor(st.mtimeMs)}`;
  const hit = fileCache.get(abs);
  if (hit && hit.sig === sig) return hit;
  const raw = await readFile(abs);
  const ext = extname(abs).toLowerCase();
  const entry = { sig, raw, gz: null, etag: `"${createHash('sha1').update(raw).digest('base64url').slice(0, 20)}"`, ext };
  if (COMPRESSIBLE.has(ext) && raw.length > 1024) {
    const gz = gzipSync(raw, { level: 9 });
    if (gz.length < raw.length * 0.9) entry.gz = gz;
  }
  if (raw.length <= FILE_CACHE_ONE) {
    if (hit) fileCacheBytes -= hit.raw.length + (hit.gz?.length || 0);
    fileCache.set(abs, entry);
    fileCacheBytes += raw.length + (entry.gz?.length || 0);
    while (fileCacheBytes > FILE_CACHE_MAX && fileCache.size > 1) {
      const [k, v] = fileCache.entries().next().value;
      fileCache.delete(k);
      fileCacheBytes -= v.raw.length + (v.gz?.length || 0);
    }
  }
  return entry;
}

/**
 * 把 URL 路径换成静态目录里的绝对路径。不合法（解码失败、含空字节、反斜杠、点开头的段、跳出目录）返回 null。
 * 先解码再规范化，所以 /%2e%2e/.env、/assets/..%2f..%2f.env 这类写法同样被拦住。
 */
export function resolveStatic(urlPath, rootDir = config.staticDir) {
  let p;
  try { p = decodeURIComponent(urlPath); } catch { return null; }
  if (p.includes('\0') || p.includes('\\')) return null;
  const segs = p.split('/').filter((s) => s !== '');
  // 任何以点开头的段（.、..、.env、.git）一律不给
  if (segs.some((s) => s.startsWith('.'))) return null;
  const abs = resolve(rootDir, ...segs);
  if (abs !== rootDir && !abs.startsWith(rootDir + sep)) return null;
  return abs;
}

/** 静态请求。返回 { status, note }，响应已写完。 */
async function serveStatic(req, res, urlPath) {
  const base = { ...SECURITY_HEADERS };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...base, Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('405');
    return { status: 405, note: 'method_not_allowed', bytes: 3 };
  }
  const abs = resolveStatic(urlPath);
  if (!abs) {
    res.writeHead(404, { ...base, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('404');
    return { status: 404, note: 'rejected_path', bytes: 3 };
  }
  let file = abs, st = null, fallback = false;
  try { st = await stat(file); } catch { st = null; }
  if (st && st.isDirectory()) {
    file = join(file, 'index.html');
    try { st = await stat(file); } catch { st = null; }
  }
  if (!st || !st.isFile()) {
    // 单页应用回退：没有扩展名、也不在 /assets/ 下的路径回 index.html；缺了的资源文件老老实实 404（免得把 HTML 当脚本）
    const looksLikeFile = /\.[A-Za-z0-9]{1,8}$/.test(urlPath) || urlPath.startsWith('/assets/');
    if (looksLikeFile) {
      res.writeHead(404, { ...base, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('404');
      return { status: 404, note: 'not_found', bytes: 3 };
    }
    file = join(config.staticDir, 'index.html');
    try { st = await stat(file); } catch { st = null; }
    if (!st) {
      res.writeHead(404, { ...base, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404');
      return { status: 404, note: 'no_index', bytes: 3 };
    }
    fallback = true;
  }
  const entry = await loadFile(file, st);
  const ext = entry.ext;
  const isHtml = ext === '.html';
  const rel = file.slice(config.staticDir.length).split(sep).join('/');
  const headers = {
    ...base,
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    // 带内容哈希的 /assets/* 永久缓存；HTML 每次都要回源验证（ETag 命中时 304，很便宜）；其他文件缓存一小时
    'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : isHtml ? 'no-cache' : 'public, max-age=3600',
    ETag: entry.etag,
  };
  if (isHtml) {
    headers['Content-Security-Policy'] = CSP;
    headers['X-Frame-Options'] = 'DENY';
  }
  if (entry.gz) headers.Vary = 'Accept-Encoding';
  const inm = req.headers['if-none-match'];
  if (typeof inm === 'string' && inm.split(',').map((s) => s.trim().replace(/^W\//, '')).includes(entry.etag)) {
    res.writeHead(304, headers);
    res.end();
    return { status: 304, note: fallback ? 'spa_fallback' : undefined, bytes: 0 };
  }
  const gzipOk = !!entry.gz && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
  const body = gzipOk ? entry.gz : entry.raw;
  if (gzipOk) headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = String(body.length);
  res.writeHead(200, headers);
  if (req.method === 'HEAD') res.end();
  else res.end(body);
  return { status: 200, note: fallback ? 'spa_fallback' : undefined, bytes: req.method === 'HEAD' ? 0 : body.length };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin || !config.allowOrigin.length) return {};
  const ok = config.allowOrigin.includes('*') || config.allowOrigin.includes(origin);
  if (!ok) return {};
  return {
    'Access-Control-Allow-Origin': config.allowOrigin.includes('*') ? '*' : origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > config.bodyLimit) {
      reject(new HttpError(413, 'body_too_large', `请求体超过 ${Math.round(config.bodyLimit / 1048576)} MB`));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0, done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > config.bodyLimit) {
        done = true;
        reject(new HttpError(413, 'body_too_large', `请求体超过 ${Math.round(config.bodyLimit / 1048576)} MB`));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
    req.on('aborted', () => { if (!done) { done = true; reject(new HttpError(400, 'aborted', '客户端中断')); } });
  });
}

function clientIp(req) {
  if (config.trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

let shuttingDown = false;

async function handleStatic(req, res, path, t0, id) {
  let status = 500, note, bytesOut = 0;
  try {
    const wait = staticLimiter.take(clientIp(req));
    if (wait > 0) {
      res.writeHead(429, { ...SECURITY_HEADERS, 'Retry-After': String(wait), 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('429');
      status = 429; note = 'rate_limited'; bytesOut = 3;
    } else {
      ({ status, note, bytes: bytesOut } = await serveStatic(req, res, path));
    }
  } catch {
    status = 500; note = 'internal';
    if (!res.headersSent) { res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' }); res.end('500'); }
    else res.destroy();
  }
  if (config.logStatic) {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    log({ id, method: req.method, path: '(static)', status, ms: Math.round(ms), bytesIn: 0, bytesOut, ...(note ? { note } : {}) });
  }
}

async function handle(req, res) {
  const t0 = process.hrtime.bigint();
  const id = randomUUID().slice(0, 8);
  const path = (req.url || '/').split('?')[0];
  const isApi = path === '/api' || path.startsWith('/api/');
  if (!isApi && staticOn && !shuttingDown) return handleStatic(req, res, path, t0, id);

  let status = 500, bytesIn = 0, note;
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...corsHeaders(req) };
  let payload;
  try {
    if (shuttingDown) throw new HttpError(503, 'shutting_down', '服务正在退出');
    if (req.method === 'OPTIONS' && PATHS.has(path)) { status = 204; res.writeHead(204, headers); res.end(); return; }
    const route = ROUTES[`${req.method} ${path}`];
    if (!route) throw PATHS.has(path) ? new HttpError(405, 'method_not_allowed', '不支持的方法') : new HttpError(404, 'not_found', '没有这个接口');
    const wait = apiLimiter.take(clientIp(req));
    if (wait > 0) { headers['Retry-After'] = String(wait); throw new HttpError(429, 'rate_limited', `请求太频繁，${wait} 秒后再试`); }
    let body = {};
    if (req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') { req.resume(); throw new HttpError(415, 'unsupported_media_type', '只收 application/json'); }
      const raw = await readBody(req);
      bytesIn = raw.length;
      try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad_json', '请求体不是合法 JSON'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_json', '请求体必须是 JSON 对象');
    }
    const r = await route(body);
    status = r.status; payload = r.body; note = r.note;
  } catch (e) {
    if (e instanceof HttpError) {
      status = e.status;
      payload = { error: { code: e.code, message: e.message, ...(e.extra || {}) } };
      note = e.note || e.code;
    } else {
      status = 500;
      payload = { error: { code: 'internal', message: '服务端内部错误' } };
      note = 'internal';
    }
  }
  const out = Buffer.from(JSON.stringify(payload));
  if (!res.headersSent && !res.writableEnded) {
    headers['Content-Length'] = String(out.length);
    res.writeHead(status, headers);
    res.end(out);
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  // 只记这些。不记 body、不记 query；上游诊断只在 note 里，且已抹掉敏感内容。
  log({ id, method: req.method, path: PATHS.has(path) ? path : '(other)', status, ms: Math.round(ms), bytesIn, bytesOut: out.length, ...(note ? { note } : {}) });
}

export function start() {
  const server = http.createServer((req, res) => { handle(req, res).catch(() => { try { res.destroy(); } catch { /* 忽略 */ } }); });
  // 只限制「收完请求」的时间；生图要等上游 180 秒，那是响应阶段，不受它影响
  server.requestTimeout = 120000;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 5000;
  server.listen(config.port, config.host, () => {
    const addr = server.address();
    log({ msg: 'listening', host: config.host, port: typeof addr === 'object' && addr ? addr.port : config.port,
      keyConfigured: !!config.key, base: config.base, vision: config.visionModel, image: config.imageModel,
      static: staticOn ? 'on' : 'off' });
    log({ msg: staticOn ? `静态文件：${config.staticDir}` : `没有找到前端构建产物（${config.staticDir}/index.html），只提供 /api；先 npm run build，或设 XH_STATIC_DIR` });
  });
  const stop = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log({ msg: 'shutdown', signal: sig, inflight: inflight.size });
    server.close(() => { log({ msg: 'closed' }); process.exit(0); });
    server.closeIdleConnections?.();
    // 给进行中的请求 10 秒；到点中断上游并强制退出
    setTimeout(() => { for (const c of inflight) c.abort(new Error('shutdown')); }, 10000).unref();
    setTimeout(() => process.exit(1), 12000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  return server;
}

// 直接运行时启动（被 import 做单元测试时不启动）
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.mjs')) start();
