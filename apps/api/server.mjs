// 星绘 · 薄服务端。三件事：
//   1. 替浏览器保管密钥，把请求转发给 OpenAI 兼容的上游（/api/*）；
//   2. 托管构建好的前端静态文件（XH_STATIC_DIR，默认 apps/web/dist），一条命令就能把整个网站跑起来；
//   3. 模型配置可在网页上改（/api/admin/*），存进一个配置文件，保存后立即生效。
// 纯 Node 内置模块（http、fs、zlib、crypto、全局 fetch/FormData/Blob），零第三方依赖。
//
// 接口（全部 JSON）：
//   GET  /api/health         视觉密钥是否配置（只回布尔）、模型名、生图是否可用、管理接口是否开放
//   POST /api/advice         缩小后的整图预览 + 引擎事实 + 规则配方 → 视觉模型的微调建议；任何失败都 200 + { advice: null, reason }
//   POST /api/patch          不含人脸的裁块 + 遮罩 + 提示词 → 生成补丁（containsFace 必须显式为 false，否则 400）
//   POST /api/look           提示词（可带一张已缩到很小的参考）→ 风格参考小图
//   POST /api/generate       文生图（可带参考图）：提示词 + 比例 + 档位 → 图片与它的实际尺寸；主用失败时自动换备用
//   POST /api/retouch        带照片的 AI 生图：照片 + 提示词，consent 必须显式为 true；可带 requestId 做幂等（同一 id 只调一次上游，断线后 resume 取回）
//   POST /api/retouch/cancel 取消带 requestId 的模型修图：还在跑就中断上游，已有结果就删掉
//   GET  /api/admin/config   读模型配置（密钥只回「有没有」和末四位）
//   POST /api/admin/config   改模型配置（写配置文件，立即生效）
//   POST /api/admin/test     测试连接（GET 上游的 /models，不收费）
//   账号、积分、套餐、订单与管理后台的接口在 accounts/ 下（accounts/routes.mjs），XH_ACCOUNTS=0 时整个关闭。
//   账号系统开着时，生图接口（generate / retouch / patch / look）要登录并按积分计费（先冻结，成功结算，失败退回）。
//
// 安全约定：密钥只在服务端（环境变量或配置文件），不回给浏览器、不进日志；日志每个请求一行，只有方法/路径/状态/耗时/字节数，
// 出错时加一个 note（错误码；上游失败时加上游状态码、错误类别和抹掉敏感内容后的前 200 个字符）。
// 图片内容、提示词、请求体、查询串都不记。
import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createAccounts } from './accounts/routes.mjs';

// ---------------------------------------------------------------------------
// 配置：静态部分（端口、限流等，启动后不变）+ 模型配置（可在运行时改，见下一节）
// ---------------------------------------------------------------------------
const env = process.env;
const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const trimBase = (v) => String(v || '').trim().replace(/\/+$/, '');
/** 仓库根目录（apps/api 的上两级）。Docker 镜像里也保持同样的目录结构。 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const config = Object.freeze({
  port: num(env.PORT, 8787),
  host: env.XH_HOST || '127.0.0.1',
  /** 允许的来源：逗号分隔；'*' 表示任意；不设则不发 CORS 头（只允许同源） */
  allowOrigin: (env.XH_ALLOW_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean),
  /** generate / retouch 会带长边 2048 的图，默认 16 MB */
  bodyLimit: Math.round(num(env.XH_BODY_LIMIT_MB, 16) * 1024 * 1024),
  /** 生图时额外带 response_format（如 b64_json）。有的上游要它才回 base64，有的上游带了反而报错，默认不带 */
  imageResponseFormat: env.XH_IMAGE_RESPONSE_FORMAT || '',
  /** 每个 IP 的令牌桶（一般 API）：容量与每分钟补充量 */
  rateBurst: num(env.XH_RATE_BURST, 20),
  ratePerMin: num(env.XH_RATE_PER_MIN, 60),
  /** 生图接口（generate / retouch）单独一个更紧的桶，免得被刷额度 */
  genBurst: num(env.XH_GEN_RATE_BURST, 8),
  genPerMin: num(env.XH_GEN_RATE_PER_MIN, 12),
  /** 管理接口单独一个更紧的桶；令牌错误同样消耗，防爆破 */
  adminBurst: num(env.XH_ADMIN_RATE_BURST, 10),
  adminPerMin: num(env.XH_ADMIN_RATE_PER_MIN, 20),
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
  /** 管理令牌。设了：/api/admin/* 必须带它；没设：只允许本机回环地址直连 */
  adminToken: env.XH_ADMIN_TOKEN || '',
  /** 网页上改的模型配置存在这里（相对仓库根，也可写绝对路径） */
  configFile: resolve(ROOT, env.XH_CONFIG_FILE || 'data/config.json'),
  /** 带 requestId 的模型修图结果在内存里留多久（毫秒，从结果产生时算）、最多几条、合计多少字节。不落盘，重启即清空 */
  resultTtlMs: num(env.XH_RESULT_TTL_MS, 900000),
  resultMax: num(env.XH_RESULT_MAX, 12),
  resultMaxBytes: Math.round(num(env.XH_RESULT_MAX_MB, 160) * 1024 * 1024),
});

const VERSION = '0.6.0';

// 与 packages/recipe 保持一致（服务端不引 TS，只做形状过滤；最终的范围锁在浏览器里由 mergeAdvice/clampRecipe 做）
const LOOK_IDS = ['toukou', 'genshoku', 'film', 'shitsukan'];
const SCENE_IDS = ['id', 'wedding', 'portrait', 'business'];
const NUMERIC_FIELDS = ['strength', 'even', 'blemish', 'light', 'glow'];

class HttpError extends Error {
  constructor(status, code, message, extra, note) { super(message); this.status = status; this.code = code; this.extra = extra; this.note = note; }
}

// ---------------------------------------------------------------------------
// 模型配置：有效配置 = 环境变量默认值 ← 被配置文件覆盖。视觉与生图各自一套 base / key / model。
// 生图固定两个槽位：primary（主）与 backup（备，留给以后配 seedream），都按 OpenAI 兼容的 images 接口调用。
// ---------------------------------------------------------------------------
const PROVIDER_IDS = ['primary', 'backup'];

function envModels() {
  const visionBase = trimBase(env.XH_API_BASE || 'https://api.kabuai.cn/v1');
  const backup = { base: trimBase(env.XH_IMAGE2_API_BASE), key: env.XH_IMAGE2_API_KEY || '', model: env.XH_IMAGE2_MODEL || '' };
  return {
    vision: { base: visionBase, key: env.XH_API_KEY || '', model: env.XH_VISION_MODEL || 'MiniMax-M3.1-flash' },
    image: {
      active: env.XH_IMAGE_ACTIVE === 'backup' ? 'backup' : 'primary',
      fallback: env.XH_IMAGE_FALLBACK !== '0',
      providers: [
        {
          id: 'primary', label: env.XH_IMAGE_LABEL || 'GPT Image',
          base: trimBase(env.XH_IMAGE_API_BASE) || visionBase, key: env.XH_IMAGE_API_KEY || env.XH_API_KEY || '',
          model: env.XH_IMAGE_MODEL || 'gpt-image-2.6-sunburst', enabled: true,
        },
        { id: 'backup', label: env.XH_IMAGE2_LABEL || 'Seedream（备用）', ...backup, enabled: !!(backup.base && backup.key && backup.model) },
      ],
    },
    timeouts: {
      /** 生图慢：默认 300 秒（反向代理的读超时要比它长，见 deploy/nginx.conf.example） */
      imageMs: num(env.XH_IMAGE_TIMEOUT_MS, 300000),
      /** 真实上游实测一次 advice 约 10.7 秒；前端自己等 20 秒，这里给 18 秒 */
      adviceMs: num(env.XH_ADVICE_TIMEOUT_MS, 18000),
    },
  };
}

/** 环境变量给的默认值（不变） */
const DEFAULTS = envModels();
/** 当前生效的模型配置（可变：保存配置时整体替换各段，已经在跑的请求继续用它开始时拿到的那份） */
export const models = structuredClone(DEFAULTS);
/** 出现过的所有密钥（含已经被换掉的）与管理令牌：scrub 与日志兜底都按它抹 */
const knownSecrets = new Set();
function rememberSecrets() {
  for (const k of [models.vision.key, ...models.image.providers.map((p) => p.key), config.adminToken]) if (k && k.length >= 4) knownSecrets.add(k);
}
const secretList = () => [...knownSecrets].sort((a, b) => b.length - a.length);

const provider = (id, m = models) => m.image.providers.find((p) => p.id === id);
const activeProvider = () => provider(models.image.active);
/** 这个槽位能不能用来出图：启用了、有密钥、有地址 */
const usable = (p) => !!(p && p.enabled && p.key && p.base);

const badConfig = (message) => new HttpError(400, 'bad_config', message);
const BLANK_OR_CTRL = /[\s\u0000-\u001f\u007f]/;

function checkBase(v, where) {
  if (typeof v !== 'string') throw badConfig(`${where}的地址（base）必须是字符串`);
  const s = trimBase(v);
  if (!s) return '';
  if (s.length > 300) throw badConfig(`${where}的地址（base）太长（不超过 300 个字符）`);
  if (!/^https?:\/\//i.test(s)) throw badConfig(`${where}的地址（base）必须以 http:// 或 https:// 开头`);
  let u;
  try { u = new URL(s); } catch { throw badConfig(`${where}的地址（base）不是合法的 URL`); }
  if (BLANK_OR_CTRL.test(s) || !u.hostname) throw badConfig(`${where}的地址（base）不是合法的 URL`);
  if (u.username || u.password) throw badConfig(`${where}的地址（base）里不能带用户名或密码`);
  if (u.search || u.hash) throw badConfig(`${where}的地址（base）里不能带 ? 或 #`);
  return s;
}
function checkModel(v, where) {
  if (typeof v !== 'string') throw badConfig(`${where}的模型名（model）必须是字符串`);
  const s = v.trim();
  if (s.length > 100) throw badConfig(`${where}的模型名（model）不超过 100 个字符`);
  if (BLANK_OR_CTRL.test(s)) throw badConfig(`${where}的模型名（model）里不能有空白或控制字符`);
  return s;
}
function checkLabel(v, where) {
  if (typeof v !== 'string') throw badConfig(`${where}的名称（label）必须是字符串`);
  const s = v.trim();
  if (!s) throw badConfig(`${where}的名称（label）不能为空`);
  if ([...s].length > 40) throw badConfig(`${where}的名称（label）不超过 40 个字`);
  if (/[\u0000-\u001f\u007f]/.test(s)) throw badConfig(`${where}的名称（label）里不能有控制字符`);
  return s;
}
/** 返回 undefined 表示不动。网页提交时空串 = 不动；配置文件里空串 = 清空（盖掉环境变量里的密钥）。 */
function checkKey(v, where, fromFile) {
  if (v === null) return '';
  if (typeof v !== 'string') throw badConfig(`${where}的密钥（key）必须是字符串；要清空请传 null`);
  const s = v.trim();
  if (!s) return fromFile ? '' : undefined;
  if (s.length > 500) throw badConfig(`${where}的密钥（key）不超过 500 个字符`);
  if (BLANK_OR_CTRL.test(s)) throw badConfig(`${where}的密钥（key）里不能有空白或控制字符`);
  return s;
}
function checkBool(v, what) {
  if (typeof v !== 'boolean') throw badConfig(`${what}必须是 true 或 false`);
  return v;
}
function checkMs(v, what, lo, hi) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) throw badConfig(`${what}必须是 ${lo} 到 ${hi} 之间的整数（毫秒）`);
  return v;
}
function section(v, name) {
  if (v === undefined) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw badConfig(`${name} 必须是对象`);
  return v;
}

/**
 * 在 cur 的基础上应用一份修改，返回新的配置对象（不动 cur）。字段缺省 = 不动。任何一处不合法就抛 400 bad_config，整份都不生效。
 * 网页提交（AdminPatch）和读配置文件用的是同一套校验；区别只有密钥的空串（见 checkKey）。
 */
export function applyConfigPatch(cur, patch, fromFile = false) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw badConfig('配置必须是 JSON 对象');
  const next = structuredClone(cur);
  const endpoint = (target, src, where) => {
    if (src.base !== undefined) target.base = checkBase(src.base, where);
    if (src.model !== undefined) target.model = checkModel(src.model, where);
    if (src.key !== undefined) { const k = checkKey(src.key, where, fromFile); if (k !== undefined) target.key = k; }
  };
  const vision = section(patch.vision, 'vision');
  if (vision) endpoint(next.vision, vision, '视觉模型');
  const image = section(patch.image, 'image');
  if (image) {
    if (image.active !== undefined) {
      if (!PROVIDER_IDS.includes(image.active)) throw badConfig('主用的生图模型（image.active）只能是 primary 或 backup');
      next.image.active = image.active;
    }
    if (image.fallback !== undefined) next.image.fallback = checkBool(image.fallback, '自动换备用（image.fallback）');
    if (image.providers !== undefined) {
      if (!Array.isArray(image.providers)) throw badConfig('image.providers 必须是数组');
      for (const src of image.providers) {
        if (!src || typeof src !== 'object' || Array.isArray(src)) throw badConfig('image.providers 里的每一项必须是对象');
        if (!PROVIDER_IDS.includes(src.id)) throw badConfig('image.providers 里的 id 只能是 primary 或 backup');
        const target = provider(src.id, next);
        const where = src.id === 'primary' ? '主生图模型' : '备用生图模型';
        endpoint(target, src, where);
        if (src.label !== undefined) target.label = checkLabel(src.label, where);
        if (src.enabled !== undefined) target.enabled = checkBool(src.enabled, `${where}的启用开关（enabled）`);
      }
    }
  }
  const timeouts = section(patch.timeouts, 'timeouts');
  if (timeouts) {
    if (timeouts.imageMs !== undefined) next.timeouts.imageMs = checkMs(timeouts.imageMs, '生图超时（timeouts.imageMs）', 10000, 1800000);
    if (timeouts.adviceMs !== undefined) next.timeouts.adviceMs = checkMs(timeouts.adviceMs, 'AI 微调超时（timeouts.adviceMs）', 3000, 120000);
  }
  return next;
}

/** 配置文件里只存与环境变量默认值不同的字段（没改过的密钥不会被抄进文件；以后换环境变量照样生效） */
function overridesOf(m) {
  const diff = (a, b, keys) => { const o = {}; for (const k of keys) if (a[k] !== b[k]) o[k] = a[k]; return o; };
  const out = {};
  const vision = diff(m.vision, DEFAULTS.vision, ['base', 'key', 'model']);
  if (Object.keys(vision).length) out.vision = vision;
  const image = diff(m.image, DEFAULTS.image, ['active', 'fallback']);
  const providers = [];
  for (const id of PROVIDER_IDS) {
    const d = diff(provider(id, m), provider(id, DEFAULTS), ['label', 'base', 'key', 'model', 'enabled']);
    if (Object.keys(d).length) providers.push({ id, ...d });
  }
  if (providers.length) image.providers = providers;
  if (Object.keys(image).length) out.image = image;
  const timeouts = diff(m.timeouts, DEFAULTS.timeouts, ['imageMs', 'adviceMs']);
  if (Object.keys(timeouts).length) out.timeouts = timeouts;
  return out;
}

/** 启动时读配置文件。返回 'none'（没有文件）| 'loaded' | 'invalid'（内容不合法，整份忽略）| 'unreadable:<错误码>' */
function loadConfigFile() {
  let raw;
  try { raw = readFileSync(config.configFile, 'utf8'); } catch (e) { return e && e.code === 'ENOENT' ? 'none' : `unreadable:${(e && e.code) || 'unknown'}`; }
  try {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;   // 记事本存的文件开头可能有 BOM
    Object.assign(models, applyConfigPatch(DEFAULTS, JSON.parse(text), true));
    return 'loaded';
  } catch { return 'invalid'; }
}

/** 原子写：先写同目录的临时文件（权限 0600），再 rename 覆盖。失败抛 500，内存里的配置不动。 */
function saveConfigFile(m) {
  const tmp = `${config.configFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(config.configFile), { recursive: true });
    writeFileSync(tmp, JSON.stringify(overridesOf(m), null, 2) + '\n', { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* Windows 上权限位不起作用 */ }
    renameSync(tmp, config.configFile);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
    const code = typeof e?.code === 'string' && /^[A-Z0-9_]{1,20}$/.test(e.code) ? e.code : 'unknown';
    throw new HttpError(500, 'config_write_failed', '配置文件写不进去（检查配置文件所在目录的写权限）', { detail: `fs_error: ${code}` }, `config_write_failed fs=${code}`);
  }
}

const configFileState = loadConfigFile();
rememberSecrets();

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
/**
 * 抹掉看起来敏感的内容：所有配置过的密钥（视觉、两个生图槽位，含已被换掉的）与管理令牌、Bearer/sk- 开头的令牌、
 * data URL、长串 base64 / 十六进制 / 令牌样的字符。用于日志的 note（上游正文的前 200 个字符）。
 */
export function scrub(s) {
  let t = String(s);
  for (const k of secretList()) t = t.split(k).join('[密钥]');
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
  const secrets = secretList();
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      if (v.startsWith('data:') || secrets.some((x) => v.includes(x))) continue;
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
  if (mime === 'image/webp') {
    if (buf.length < 30 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') return null;
    const kind = buf.toString('latin1', 12, 16);
    if (kind === 'VP8 ') {
      if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
      return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    }
    if (kind === 'VP8L') {
      if (buf[20] !== 0x2f) return null;
      const bits = buf.readUInt32LE(21);
      return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8X') return { w: buf.readUIntLE(24, 3) + 1, h: buf.readUIntLE(27, 3) + 1 };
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

function requireVisionKey() {
  if (!models.vision.key) throw new HttpError(503, 'no_key', '服务端没有配置视觉模型的密钥（XH_API_KEY，或在「设置 → 模型与密钥」里填），暂时不能调用大模型；前端请继续使用规则配方');
}

/** patch / look 用当前主用的生图槽位 */
function requireActiveImage() {
  const p = activeProvider();
  if (!usable(p)) throw new HttpError(503, 'no_key', '服务端没有配置生图密钥（XH_IMAGE_API_KEY / XH_API_KEY，或在「设置 → 模型与密钥」里填），或主用的生图模型没有启用');
  return p;
}

// ---------------------------------------------------------------------------
// 管理鉴权
// ---------------------------------------------------------------------------
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const hostnameOf = (hostHeader) => String(hostHeader || '').trim().toLowerCase().replace(/:\d+$/, '');

/**
 * 本机直连：对端是回环地址，且请求里没有 X-Forwarded-For / Forwarded / X-Real-IP（有这些头说明经过了反向代理，对端地址是代理的，不算本机）。
 * 另外两条防的是浏览器里的恶意网页借用户的浏览器打本机端口：Host 必须是 localhost / 127.0.0.1 / [::1]（挡 DNS 重绑定），
 * 带 Origin 时它也必须是本机的页面（挡跨站请求）。
 */
function isLocalDirect(req) {
  if (!LOOPBACK.has(req.socket.remoteAddress || '')) return false;
  const h = req.headers;
  if (h['x-forwarded-for'] || h.forwarded || h['x-real-ip']) return false;
  if (!LOOPBACK_HOSTS.has(hostnameOf(h.host))) return false;
  if (h.origin) {
    let host;
    try { host = new URL(String(h.origin)).hostname.toLowerCase(); } catch { return false; }
    if (!LOOPBACK_HOSTS.has(host)) return false;
  }
  return true;
}

const sha = (s) => createHash('sha256').update(String(s)).digest();

/** 管理令牌：'none'（没设令牌或请求没带）| 'ok' | 'invalid' */
function checkAdminToken(req) {
  if (!config.adminToken) return 'none';
  const auth = String(req.headers.authorization || '');
  const given = String(req.headers['x-admin-token'] || '') || (/^Bearer\s+(.+)$/i.exec(auth)?.[1] || '').trim();
  if (!given) return 'none';
  // 两边先各算一次 SHA-256 再做定长的常数时间比较：不泄露令牌长度，也不会因为长度不同抛错
  return timingSafeEqual(sha(given), sha(config.adminToken)) ? 'ok' : 'invalid';
}

/** 没有账号系统时的管理鉴权（账号系统开着时改由 accounts.adminGate 做：管理员会话也放行） */
function requireAdmin(req) {
  if (config.adminToken) {
    const tk = checkAdminToken(req);
    if (tk === 'none') throw new HttpError(401, 'admin_token_required', '管理接口需要管理令牌（请求头 X-Admin-Token）');
    if (tk === 'invalid') throw new HttpError(401, 'admin_token_invalid', '管理令牌不对');
    return;
  }
  if (!isLocalDirect(req)) throw new HttpError(403, 'admin_disabled', '这台服务器没有开放网页配置：没有设置 XH_ADMIN_TOKEN 时只允许在本机直接访问');
}

// ---------------------------------------------------------------------------
// 限流：每 IP 令牌桶（一般 API、生图、管理、静态文件各一个）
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
const genLimiter = makeLimiter(config.genBurst, config.genPerMin);
const adminLimiter = makeLimiter(config.adminBurst, config.adminPerMin);
const staticLimiter = makeLimiter(config.staticBurst, config.staticPerMin);
// 定期清掉满桶的旧条目，防止内存随 IP 数增长
const sweeper = setInterval(() => { for (const l of [apiLimiter, genLimiter, adminLimiter, staticLimiter]) l.sweep(); }, 60000);
sweeper.unref();

// ---------------------------------------------------------------------------
// 上游调用（带超时与中断，失败时给出可诊断但不含敏感内容的说明）
// ---------------------------------------------------------------------------
const inflight = new Set();

/** 中断信号的原因（Error 的 message），没有返回空串 */
const abortWhy = (signal) => (signal && signal.reason instanceof Error ? signal.reason.message : '');
const cancelledError = (ms) => new HttpError(499, 'cancelled', '这次请求已取消，已中断上游请求', { detail: 'cancelled' }, `cancelled after_ms=${ms}`);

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

/**
 * 调上游。target 是 { base, key }（视觉配置或某个生图槽位）。signal 是这次请求的中断信号：客户端中途断开时中断上游，不白花钱等。
 * 返回 { status, json, text, ct, ms }；网络错误、超时、中断都抛 HttpError。
 */
async function upstream(target, path, init, timeoutMs, signal) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error('timeout')), timeoutMs);
  // 外层信号的原因是 cancelled（调了取消接口）时照原样带过来，其余一律当作客户端断开
  const onOuter = () => ctl.abort(new Error(abortWhy(signal) === 'cancelled' ? 'cancelled' : 'client_closed'));
  if (signal) { if (signal.aborted) onOuter(); else signal.addEventListener('abort', onOuter, { once: true }); }
  inflight.add(ctl);
  const t0 = Date.now();
  try {
    const res = await fetch(target.base + path, {
      ...init, signal: ctl.signal,
      headers: { ...(init.headers || {}), Authorization: `Bearer ${target.key}` },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 留给调用方判断 */ }
    return { status: res.status, json, text, ct: res.headers.get('content-type') || '', ms: Date.now() - t0 };
  } catch (e) {
    const ms = Date.now() - t0;
    if (ctl.signal.aborted) {
      const why = ctl.signal.reason instanceof Error ? ctl.signal.reason.message : '';
      if (why === 'shutdown') throw new HttpError(504, 'shutting_down', '服务正在退出，已中断上游请求', { detail: 'shutdown' }, `shutting_down ms=${ms}`);
      if (why === 'client_closed') throw new HttpError(499, 'client_closed', '客户端已断开，已中断上游请求', { detail: 'client_closed' }, `client_closed after_ms=${ms}`);
      if (why === 'cancelled') throw cancelledError(ms);
      throw new HttpError(504, 'upstream_timeout', `上游 ${+(timeoutMs / 1000).toFixed(1)} 秒没有回应`, { detail: `timeout_after_ms: ${timeoutMs}` },
        `upstream_timeout after_ms=${ms} limit_ms=${timeoutMs}`);
    }
    const code = netCode(e);
    throw new HttpError(502, 'upstream_unreachable', '连不上上游，或上游中途断开了连接', { detail: `network_error: ${code}` },
      `upstream_unreachable net=${code} after_ms=${ms}`);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuter);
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
  '这是本机修图的微调：不改脸型五官，只调光线、肤色均匀度和风格。',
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
async function handleAdvice(body, ctx) {
  const preview = requireImage(body.preview, 'preview', ['image/jpeg'], PREVIEW_MAX_EDGE, PREVIEW_MAX_BYTES);
  const facts = body.facts && typeof body.facts === 'object' ? body.facts : {};
  const recipe = body.recipe && typeof body.recipe === 'object' ? body.recipe : {};
  requireVisionKey();
  const vision = models.vision;
  const userText = JSON.stringify({ facts, recipe }).slice(0, 4000);
  const payload = {
    model: vision.model,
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
    r = await upstream(vision, '/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }, models.timeouts.adviceMs, ctx.signal);
  } catch (e) {
    if (e.code === 'client_closed') throw e;
    const timeout = e.code === 'upstream_timeout';
    return { status: 200, body: { advice: null, reason: timeout ? 'upstream_timeout' : 'upstream_error', detail: e.extra?.detail }, note: e.note || e.code };
  }
  if (r.status < 200 || r.status >= 300) {
    return { status: 200, body: { advice: null, reason: 'upstream_error', detail: `upstream_status: ${r.status}` }, note: statusNote(r) };
  }
  const content = r.json?.choices?.[0]?.message?.content;
  const advice = sanitizeAdvice(extractJson(content));
  if (!advice) return { status: 200, body: { advice: null, reason: 'bad_output' }, note: `bad_output ms=${r.ms}` };
  return { status: 200, body: { advice, model: vision.model }, note: `ok ms=${r.ms}` };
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
 * 从生图接口的返回里取出图片，统一成 { url: data URL, mime, buf }。
 * 认两种形态：data[0].b64_json（OpenAI 默认），data[0].url（不少中转站只给链接：服务端去下载，浏览器不直接连第三方）。
 * 失败时抛 502，并带上诊断（上游状态码、返回的是哪种形态）。
 */
async function imageFromUpstream(r, what, signal) {
  if (r.status < 200 || r.status >= 300) {
    throw new HttpError(502, 'upstream_error', `上游没有返回${what}`, { upstreamStatus: r.status, detail: `upstream_status: ${r.status}` }, statusNote(r));
  }
  const d = r.json?.data?.[0];
  if (d && typeof d.b64_json === 'string' && d.b64_json) {
    const buf = Buffer.from(d.b64_json, 'base64');
    const mime = buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : buf[0] === 0x52 && buf[1] === 0x49 ? 'image/webp' : 'image/png';
    return { url: `data:${mime};base64,${d.b64_json}`, mime, buf };
  }
  if (d && typeof d.url === 'string' && /^https:\/\//i.test(d.url)) {
    const t0 = Date.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 60000);
    const onOuter = () => ctl.abort();
    if (signal) { if (signal.aborted) onOuter(); else signal.addEventListener('abort', onOuter, { once: true }); }
    try {
      let res, buf;
      try {
        res = await fetch(d.url, { signal: ctl.signal });
        buf = Buffer.from(await res.arrayBuffer());
      } catch (e) {
        if (signal?.aborted) {
          if (abortWhy(signal) === 'cancelled') throw cancelledError(Date.now() - t0);
          throw new HttpError(499, 'client_closed', '客户端已断开，已中断下载', { detail: 'client_closed' }, `client_closed after_ms=${Date.now() - t0}`);
        }
        throw new HttpError(502, 'upstream_error', `上游给了${what}链接，但下载失败`, { detail: `image_url_fetch: ${netCode(e)}` }, `image_url_fetch net=${netCode(e)} after_ms=${Date.now() - t0}`);
      }
      const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!res.ok || !/^image\/(png|jpeg|webp)$/.test(ct) || buf.length > 40 * 1024 * 1024) {
        throw new HttpError(502, 'upstream_error', `上游给的${what}链接不是可用的图片`, { detail: `image_url_status: ${res.status}` }, `image_url status=${res.status} ct=${ct || '-'} bytes=${buf.length}`);
      }
      return { url: `data:${ct};base64,${buf.toString('base64')}`, mime: ct, buf };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onOuter);
    }
  }
  const shape = r.json ? Object.keys(r.json).slice(0, 6).join(',') : 'not_json';
  throw new HttpError(502, 'upstream_error', `上游返回里没有${what}`, { upstreamStatus: r.status, detail: 'no_image_in_response' }, `no_image shape=${shape} ms=${r.ms} body=${JSON.stringify(scrub((r.text || '').slice(0, 200)))}`);
}

const fileName = (stem, mime) => `${stem}.${mime === 'image/png' ? 'png' : 'jpg'}`;

async function handlePatch(body, ctx) {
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
  const p = requireActiveImage();
  return billed(ctx, 'patch', { op: body.op, tier: '-', rid: body.requestId }, () => runPatch(p, prompt, image, mask, region, ctx));
}

async function runPatch(p, prompt, image, mask, region, ctx) {
  const form = new FormData();
  form.append('model', p.model);
  form.append('prompt', prompt);
  form.append('n', '1');
  if (config.imageResponseFormat) form.append('response_format', config.imageResponseFormat);
  form.append('image', new Blob([image.buf], { type: image.mime }), fileName('image', image.mime));
  form.append('mask', new Blob([mask.buf], { type: 'image/png' }), 'mask.png');
  const r = await upstream(p, '/images/edits', { method: 'POST', body: form }, models.timeouts.imageMs, ctx.signal);
  const patch = await imageFromUpstream(r, '补丁', ctx.signal);
  return { status: 200, body: { patch: patch.url, region, model: p.model }, note: `ok ms=${r.ms}` };
}

async function handleLook(body, ctx) {
  const prompt = requirePrompt(body.prompt);
  let ref = null;
  if (body.reference !== undefined && body.reference !== null) {
    // 参考图同样不许是可辨认的人脸原图：必须声明 containsFace: false，且长边 ≤ 64 像素
    if (body.containsFace !== false) throw new HttpError(400, 'face_not_allowed', '带参考图时必须声明 containsFace: false（参考图须已模糊化或缩到很小）');
    ref = requireImage(body.reference, 'reference', ['image/png', 'image/jpeg'], LOOK_REF_MAX_EDGE);
  }
  const p = requireActiveImage();
  return billed(ctx, 'look', { op: body.op, tier: '1k', rid: body.requestId }, async () => {
    const r = await postImage(p, { prompt, size: config.lookSize, image: ref, stem: 'ref' }, ctx.signal);
    const image = await imageFromUpstream(r, '图片', ctx.signal);
    return { status: 200, body: { image: image.url, model: p.model }, note: `ok ms=${r.ms}` };
  });
}

// ---------------------------------------------------------------------------
// 生图：文生图（/api/generate）与带照片的 AI 生图（/api/retouch）
// ---------------------------------------------------------------------------
const GEN_PROMPT_MAX = 4000;
const GEN_NEGATIVE_MAX = 1000;
const GEN_IMAGE_MAX_EDGE = 2048;
const GEN_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const RATIO_MAX = 3;
/** 各档请求尺寸的预算：长边上限与像素上限 */
export const TIER_BUDGET = Object.freeze({
  '1k': { edge: 1536, pixels: 1_600_000 },
  '2k': { edge: 2048, pixels: 4_200_000 },
  '4k': { edge: 3840, pixels: 8_294_400 },
});
const TIER_IDS = Object.keys(TIER_BUDGET);

/**
 * 请求尺寸（发给上游的 size）：在档位的长边上限和像素预算之内，宽高都是 16 的倍数，比例尽量贴近 ratio。
 * 从能放下的最大长边往下看 12 档（每档 16 像素）：先找出最小的比例误差，再取误差与它相差不到 0.3% 的最大一档
 * （比例能对上就对上，但不为了一点点误差把尺寸让小）。
 */
export function requestSize(ratio, tier) {
  const { edge, pixels } = TIER_BUDGET[tier];
  const r = Math.max(ratio.w, ratio.h) / Math.min(ratio.w, ratio.h);   // 长边 / 短边，≥ 1
  const top = Math.max(16, Math.floor(Math.min(edge, Math.sqrt(pixels * r)) / 16) * 16);
  const fits = [];
  for (let long = top, i = 0; i < 12 && long >= 16; i++, long -= 16) {
    const short = Math.min(long, Math.max(16, Math.round(long / r / 16) * 16));
    if (long * short > pixels) continue;
    const err = Math.abs(long / short - r) / r;
    fits.push({ long, short, err });
  }
  const least = Math.min(...fits.map((c) => c.err));
  const best = fits.find((c) => c.err <= least + 0.003) || { long: 16, short: 16 };
  return ratio.w >= ratio.h ? { width: best.long, height: best.short } : { width: best.short, height: best.long };
}

const gcd = (a, b) => (b ? gcd(b, a % b) : a);

/**
 * 比例的最简整数近似：两项都不超过 maxTerm（默认 32），相对误差不超过 tol（默认 0.4%）。项数从小往大找，所以结果是最简的那个。
 * 例：1280×1707 → 3:4，1086×1448 → 3:4，941×1672 → 9:16，1920×1080 → 16:9。找不到返回 null。
 */
export function approxRatio(w, h, maxTerm = 32, tol = 0.004) {
  if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)) return null;
  const r = w / h;
  for (let m = 1; m <= maxTerm; m++) {
    const a = r >= 1 ? m : Math.round(m * r);
    const b = r >= 1 ? Math.round(m / r) : m;
    if (a < 1 || b < 1) continue;
    if (Math.abs(a / b - r) / r <= tol) { const g = gcd(a, b); return { a: a / g, b: b / g }; }
  }
  return null;
}

/** 写进提示词末尾的比例说明。有的上游不认 size 参数，画幅只认提示词（实测 gpt-image-2.6-sunburst 就是这样）。 */
export function ratioSentence(w, h) {
  const ap = approxRatio(w, h);
  let text, a, b;
  if (ap) { ({ a, b } = ap); text = `${a}:${b}`; }
  else {
    const k = Number.isInteger(w) && Number.isInteger(h) ? 1 : 1000 / Math.max(w, h);
    a = Math.max(1, Math.round(w * k)); b = Math.max(1, Math.round(h * k));
    text = `approximately ${a}:${b}`;
  }
  const shape = a === b ? 'square' : a < b ? 'portrait, taller than wide' : 'landscape, wider than tall';
  return `Output image aspect ratio ${text} (${shape}).`;
}

/** 组装发给生图模型的提示词：用户提示词 +（可选）Avoid +比例说明 +（带照片时）保持构图 */
export function buildPrompt(prompt, negative, ratio, keepFraming = false) {
  let out = prompt;
  if (negative) out += `\n\nAvoid: ${negative}`;
  out += `\n\n${ratioSentence(ratio.w, ratio.h)}`;
  if (keepFraming) out += ' Keep the same framing and composition as the input photo.';
  return out;
}

function requireGenPrompt(p) {
  if (typeof p !== 'string' || !p.trim()) throw new HttpError(400, 'bad_prompt', 'prompt 必填');
  if (p.length > GEN_PROMPT_MAX) throw new HttpError(400, 'bad_prompt', `prompt 不超过 ${GEN_PROMPT_MAX} 字`);
  return p.trim();
}

function requireRatio(v, fallback) {
  if (v === undefined || v === null) {
    if (!fallback) throw new HttpError(400, 'bad_ratio', 'ratio 必填：{ w, h }，都是正数');
    v = fallback;
  }
  const ok = typeof v === 'object' && !Array.isArray(v) && [v.w, v.h].every((x) => typeof x === 'number' && Number.isFinite(x) && x > 0);
  if (!ok) throw new HttpError(400, 'bad_ratio', 'ratio 需要 { w, h }，都是正的有限数');
  if (Math.max(v.w, v.h) / Math.min(v.w, v.h) > RATIO_MAX) throw new HttpError(400, 'bad_ratio', `长短边之比不超过 ${RATIO_MAX}`);
  return { w: v.w, h: v.h };
}

function requireTier(v) {
  if (v === undefined || v === null) return '1k';
  if (!TIER_IDS.includes(v)) throw new HttpError(400, 'bad_tier', `tier 只能是 ${TIER_IDS.join(' / ')}`);
  return v;
}

/**
 * 决定这次用哪个槽位、失败了换不换。请求里显式指定了 provider 就只用它，不回退。
 * 没指定：主用的能用就用它，开着回退且另一个能用时另一个做后手；主用的不能用（没启用或没密钥）而另一个能用时直接用另一个。
 */
function pickProviders(requested) {
  if (requested !== undefined && requested !== null && requested !== '') {
    if (!PROVIDER_IDS.includes(requested)) throw new HttpError(400, 'bad_provider', 'provider 只能是 primary 或 backup');
    const p = provider(requested);
    if (!usable(p)) throw new HttpError(503, 'no_image_key', '指定的生图模型没有启用，或没有配置密钥');
    return { first: p, alt: null, viaFallback: false };
  }
  const act = activeProvider();
  const other = provider(act.id === 'primary' ? 'backup' : 'primary');
  const altOk = models.image.fallback && usable(other);
  if (usable(act)) return { first: act, alt: altOk ? other : null, viaFallback: false };
  if (altOk) return { first: other, alt: null, viaFallback: true };
  throw new HttpError(503, 'no_image_key', '服务端没有可用的生图密钥：到「设置 → 模型与密钥」里填，或设置 XH_IMAGE_API_KEY');
}

/** 发一次生图请求：有 image 走 /images/edits（multipart），没有走 /images/generations（JSON）。照常带 size，认不认由上游。 */
function postImage(p, job, signal) {
  // 计费用：记下「请求已经发给上游」（取消时据此决定退回还是照扣）
  if (typeof job.onSend === 'function') job.onSend();
  if (job.image) {
    const form = new FormData();
    form.append('model', p.model);
    form.append('prompt', job.prompt);
    form.append('n', '1');
    form.append('size', job.size);
    if (config.imageResponseFormat) form.append('response_format', config.imageResponseFormat);
    form.append('image', new Blob([job.image.buf], { type: job.image.mime }), fileName(job.stem || 'image', job.image.mime));
    return upstream(p, '/images/edits', { method: 'POST', body: form }, models.timeouts.imageMs, signal);
  }
  const payload = { model: p.model, prompt: job.prompt, n: 1, size: job.size };
  if (config.imageResponseFormat) payload.response_format = config.imageResponseFormat;
  return upstream(p, '/images/generations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }, models.timeouts.imageMs, signal);
}

async function generateWith(p, job, signal) {
  const r = await postImage(p, job, signal);
  const img = await imageFromUpstream(r, '图片', signal);
  const dim = imageSize(img.buf, img.mime);
  if (!dim || !dim.w || !dim.h) {
    throw new HttpError(502, 'upstream_error', '上游返回的图片读不出尺寸', { detail: 'image_size_unreadable' }, `image_size_unreadable mime=${img.mime} bytes=${img.buf.length} ms=${r.ms}`);
  }
  return { image: img.url, width: dim.w, height: dim.h, model: p.model, provider: p.id, ms: r.ms };
}

const UPSTREAM_FAILURES = new Set(['upstream_error', 'upstream_unreachable', 'upstream_timeout']);

/** 出图，主用报错或连不上时按配置换另一个槽位再试一次（主用超时不换）。两个都失败返回主用的错误，detail 里附 fallback_also_failed。 */
async function runImageJob(requested, job, tier, signal, picked) {
  const { first, alt, viaFallback } = picked || pickProviders(requested);
  const done = (out, fallback, extra = '') => ({
    status: 200, body: { ...out, fallback },
    note: `ok ms=${out.ms} provider=${out.provider} native=${out.width}x${out.height} tier=${tier}${fallback ? ' fallback=1' : ''}${extra}`,
  });
  try {
    return done(await generateWith(first, job, signal), viaFallback);
  } catch (e1) {
    if (!alt || !(e1 instanceof HttpError) || !UPSTREAM_FAILURES.has(e1.code)) throw e1;
    // 主用是「等满超时」才失败的，不再换备用：再等一轮会超过浏览器和反向代理的等待时间，用户早就看不到结果了
    if (e1.code === 'upstream_timeout') throw e1;
    try {
      return done(await generateWith(alt, job, signal), true, ` first=${first.id}:${e1.code}`);
    } catch (e2) {
      if (!(e2 instanceof HttpError) || !UPSTREAM_FAILURES.has(e2.code)) throw e2;
      const detail = `${e1.extra?.detail || e1.code}; fallback_also_failed (${alt.id}: ${e2.extra?.detail || e2.code})`;
      throw new HttpError(e1.status, e1.code, e1.message, { ...(e1.extra || {}), detail },
        `${e1.note || e1.code} | fallback_also_failed provider=${alt.id} ${e2.note || e2.code}`.slice(0, 400));
    }
  }
}

async function handleGenerate(body, ctx) {
  const prompt = requireGenPrompt(body.prompt);
  let negative = '';
  if (body.negative !== undefined && body.negative !== null) {
    if (typeof body.negative !== 'string') throw new HttpError(400, 'bad_prompt', 'negative 必须是字符串');
    if (body.negative.length > GEN_NEGATIVE_MAX) throw new HttpError(400, 'bad_prompt', `negative 不超过 ${GEN_NEGATIVE_MAX} 字`);
    negative = body.negative.trim();
  }
  const ratio = requireRatio(body.ratio);
  const tier = requireTier(body.tier);
  let image = null;
  if (body.reference !== undefined && body.reference !== null) {
    image = requireImage(body.reference, 'reference', ['image/jpeg', 'image/png'], GEN_IMAGE_MAX_EDGE, GEN_IMAGE_MAX_BYTES);
  }
  const size = requestSize(ratio, tier);
  const job = { prompt: buildPrompt(prompt, negative, ratio), size: `${size.width}x${size.height}`, image, stem: 'reference' };
  if (!accounts) return runImageJob(body.provider, job, tier, ctx.signal);
  const picked = pickProviders(body.provider);   // 没有可用的生图密钥时在冻结之前就回 503
  return billed(ctx, 'generate', { op: body.op, tier, hasReference: !!image, rid: body.requestId }, () => runImageJob(body.provider, job, tier, ctx.signal, picked));
}

async function handleRetouch(body, ctx) {
  // 与 /api/patch 的 containsFace 硬闸并列的另一条明确通道：整张照片（可能有人脸）发给生图模型，必须有用户的明确同意。
  if (body.consent !== true) {
    throw new HttpError(400, 'consent_required', '把照片发给生图模型需要用户明确同意：请求必须带 consent: true');
  }
  const rid = requireRequestId(body.requestId, true);
  if (body.resume !== undefined && body.resume !== true) throw new HttpError(400, 'bad_resume', 'resume 只能是 true（只取回结果，不生成）');
  if (body.resume === true && !rid) throw new HttpError(400, 'bad_resume', '带 resume 时必须同时带 requestId');
  if (rid) return retouchIdempotent(rid, body, ctx);
  // 不带 requestId：与 0.4.0 完全一样，客户端一断开就中断上游
  const { job, tier } = retouchJob(body);
  if (!accounts) return runImageJob(body.provider, job, tier, ctx.signal);
  const op = retouchOp(body, job);
  const picked = pickProviders(body.provider);
  return billed(ctx, 'retouch', { op, tier }, () => runImageJob(body.provider, job, tier, ctx.signal, picked));
}

/**
 * /api/retouch 的计费 op。局部重做（op: 'region'）也走这个接口：必须带合法的 region，且发来的裁块长边不超过 1024，
 * 免得把整张图报成 6 积分的局部重做。
 */
function retouchOp(body, job) {
  const op = accounts.billing.resolveOp('retouch', body.op);
  if (op === 'region') {
    let okRegion = true;
    try { requireRegion(body.region); } catch { okRegion = false; }
    if (!okRegion || Math.max(job.image.w, job.image.h) > PATCH_MAX_EDGE) {
      throw new HttpError(400, 'bad_region_op', '局部重做只接受不超过 1024 像素的裁块', { detail: okRegion ? 'image_too_large' : 'bad_region' });
    }
  }
  return op;
}

/**
 * 计费包一层（没有账号系统时原样跑）：op 校验 → 冻结（不够 402，超出同时出图数 429）→ 跑 → 成功结算并在响应里加 billing，失败退回。
 * rid 是计费键：客户端带了就用它（格式同 requestId，用过的再用回 409），没带服务端自己生成。
 */
async function billed(ctx, endpoint, { op, tier, hasReference = false, rid }, run) {
  if (!accounts) return run();
  const realOp = endpoint === 'retouch' ? op : accounts.billing.resolveOp(endpoint, op, { hasReference });
  const key = rid !== undefined && rid !== null ? requireRequestId(rid) : `srv_${randomUUID().replace(/-/g, '')}`;
  const bill = accounts.billing.begin(ctx.user, { rid: key, op: realOp, tier });
  try {
    const r = await run();
    if (r.status === 200) {
      const billing = bill.settle();
      return { ...r, body: { ...r.body, billing }, note: `${r.note || ''} charged=${bill.amount} uid=${ctx.user.id}`.trim() };
    }
    bill.refund();
    return r;
  } catch (e) {
    bill.refund();
    throw e;
  } finally {
    bill.release();
  }
}

/** 校验照片、提示词、档位、比例，组装发给上游的任务 */
function retouchJob(body) {
  const image = requireImage(body.image, 'image', ['image/jpeg', 'image/png'], GEN_IMAGE_MAX_EDGE, GEN_IMAGE_MAX_BYTES);
  const prompt = requireGenPrompt(body.prompt);
  const tier = requireTier(body.tier);
  const ratio = requireRatio(body.ratio, { w: image.w, h: image.h });
  const size = requestSize(ratio, tier);
  return { job: { prompt: buildPrompt(prompt, '', ratio, true), size: `${size.width}x${size.height}`, image, stem: 'image' }, tier };
}

// ---------------------------------------------------------------------------
// 模型修图的幂等（requestId）：同一 id 只调一次上游；结果在内存里短留，断线后用 resume 取回。不落盘，不进日志。
//
// - requestId 由浏览器生成，至少 128 位随机（22 到 64 个 [A-Za-z0-9_-]），别人猜不中。
// - 另外按客户端 IP 绑定：一条记录只认发起它的 IP（XH_TRUST_PROXY=1 时是 X-Forwarded-For 的第一个地址）。
//   别的 IP 来取回或取消，看到的和「没有这条记录」一样。没有选「随响应返回取回令牌」：
//   最需要取回的恰好是连接断了、响应没送到的时候，那时浏览器拿不到令牌。
// - 带 requestId 的请求在客户端断开后不中断上游，跑完把结果留下；只有调用取消接口才中断。
//   不带 requestId 的请求照旧：客户端一断开就中断上游。
// - 留存上限：结果产生后 XH_RESULT_TTL_MS（默认 15 分钟）；已完成的最多 XH_RESULT_MAX 条（默认 12）、
//   合计 XH_RESULT_MAX_MB（默认 160 MB），超出时先丢最早完成的。还在跑的记录不淘汰。单个结果比字节上限还大时不留存。
// ---------------------------------------------------------------------------
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{22,64}$/;
/** 日志里只记 id 的前 8 位 */
const ridTag = (rid) => `rid=${rid.slice(0, 8)}`;

function requireRequestId(v, optional = false) {
  if (optional && (v === undefined || v === null)) return '';
  if (typeof v !== 'string' || !REQUEST_ID_RE.test(v)) {
    throw new HttpError(400, 'bad_request_id', 'requestId 必须是 22 到 64 个字母、数字、下划线或连字符（浏览器用至少 128 位的随机数生成）');
  }
  return v;
}

/** requestId → { owner, state: 'running' | 'done', ctl, promise, result, bytes, doneAt, detached } */
const retouchStore = new Map();
/** 取消过的 id（含取消时还没登记的）→ { owner, at }：留存期内同一 IP 拿这个 id 再来生成，直接拒绝，不调上游 */
const cancelledIds = new Map();
const CANCELLED_IDS_MAX = 2000;

/** 清掉过期的结果与取消记录 */
function sweepRetouch(now = Date.now()) {
  for (const [rid, e] of retouchStore) if (e.state === 'done' && now - e.doneAt > config.resultTtlMs) retouchStore.delete(rid);
  for (const [rid, c] of cancelledIds) if (now - c.at > config.resultTtlMs) cancelledIds.delete(rid);
}
const retouchSweeper = setInterval(() => sweepRetouch(), 30000);
retouchSweeper.unref();

/** 已完成的记录超过条数或字节上限时，从最早完成的开始丢 */
function evictRetouch() {
  for (;;) {
    let count = 0, bytes = 0, oldest = null;
    for (const [rid, e] of retouchStore) {
      if (e.state !== 'done') continue;
      count++; bytes += e.bytes;
      if (!oldest || e.doneAt < oldest[1].doneAt) oldest = [rid, e];
    }
    if (!oldest || (count <= config.resultMax && bytes <= config.resultMaxBytes)) return;
    retouchStore.delete(oldest[0]);
  }
}

/** 本 IP 名下、没过期的记录；别人的记录当作不存在 */
function ownEntry(rid, ip) {
  sweepRetouch();
  const e = retouchStore.get(rid);
  return e && e.owner === ip ? e : null;
}

/** 把别的请求产生的结果交给这次请求：成功的正文加 replayed: true（这次 HTTP 请求本身没有调上游） */
function replay(result, why, rid) {
  const body = result.status === 200 ? { ...result.body, replayed: true } : result.body;
  return { status: result.status, body, note: `${why} ${ridTag(rid)} status=${result.status}` };
}

/** 等一条进行中的记录出结果。等的这一方断开了就不等了，上游照常跑 */
function waitFor(entry, signal, rid) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new HttpError(499, 'client_closed', '客户端已断开', { detail: 'client_closed' }, `client_closed waiting ${ridTag(rid)}`));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then((r) => { signal.removeEventListener('abort', onAbort); resolve(r); });
  });
}

/** 失败也转成可留存的 { status, body, note } */
function toResult(e) {
  if (e instanceof HttpError) return { status: e.status, body: { error: { code: e.code, message: e.message, ...(e.extra || {}) } }, note: e.note || e.code };
  return { status: 500, body: { error: { code: 'internal', message: '服务端内部错误' } }, note: 'internal' };
}

/**
 * 记录的主人：没有账号系统时是客户端 IP（0.5.0 的规则）；有账号系统时是用户 id（换了网络也能取回，别的账号看不到）。
 */
const ownerOf = (ctx) => (accounts && ctx.user ? `u:${ctx.user.id}` : clientIp(ctx.req));

/** 取回 / 挂接时，响应里的 billing 换成现在的余额（不再扣；charged 仍是这张图当初的花费） */
function freshBilling(r, ctx) {
  if (!accounts || !r.body || !r.body.billing) return r;
  return { ...r, body: { ...r.body, billing: { ...r.body.billing, balance: accounts.billing.currentBalance(ctx.user.id) } } };
}

async function retouchIdempotent(rid, body, ctx) {
  const ip = ownerOf(ctx);
  const found = ownEntry(rid, ip);
  if (body.resume === true) {
    if (!found) throw new HttpError(404, 'request_unknown', '没有这次请求的记录', undefined, `resume_unknown ${ridTag(rid)}`);
    if (found.state === 'done') return freshBilling(replay(found.result, 'resume', rid), ctx);
    return freshBilling(replay(await waitFor(found, ctx.signal, rid), 'resume_waited', rid), ctx);
  }
  if (found) {
    if (found.state === 'done') return freshBilling(replay(found.result, 'replayed', rid), ctx);
    return freshBilling(replay(await waitFor(found, ctx.signal, rid), 'attached', rid), ctx);
  }
  if (retouchStore.has(rid)) throw new HttpError(409, 'request_conflict', '这个 requestId 已被占用，请换一个新的', undefined, `request_conflict ${ridTag(rid)}`);
  const tomb = cancelledIds.get(rid);
  if (tomb && tomb.owner === ip && Date.now() - tomb.at <= config.resultTtlMs) {
    throw new HttpError(409, 'request_cancelled', '这次请求已经取消过，重做请换一个新的 requestId', undefined, `request_cancelled ${ridTag(rid)}`);
  }
  // 校验全部放在登记之前：参数不对、没有可用的生图密钥都不留记录
  const { job, tier } = retouchJob(body);
  const op = accounts ? retouchOp(body, job) : null;
  const picked = pickProviders(body.provider);
  // 冻结放在所有校验之后、登记之前：积分不够（402）、同时出图数满了（429）、计费键用过（409）都不留记录
  const bill = accounts ? accounts.billing.begin(ctx.user, { rid, op, tier }) : null;
  const ctl = new AbortController();
  const t0 = Date.now();
  const entry = { owner: ip, state: 'running', ctl, promise: null, result: null, bytes: 0, doneAt: 0, detached: false, sent: false, bill };
  job.onSend = () => { entry.sent = true; };
  // 上游只认这条记录自己的中断信号（取消接口；退出时由 inflight 统一中断），不认发起请求的客户端连接
  entry.promise = runImageJob(body.provider, job, tier, ctl.signal, picked).then((r) => r, toResult).then((result) => {
    // 计费：出图成功结算（断线后跑完的也一样），失败退回；取消时已经在取消接口里结过，这里的退回是空操作
    if (bill) {
      try {
        if (result.status === 200) {
          const billing = bill.settle();
          if (billing) result = { ...result, body: { ...result.body, billing }, note: `${result.note || ''} charged=${bill.amount} uid=${ctx.user.id}` };
        } else bill.refund();
      } catch (e) {
        log({ msg: 'billing_error', note: `${ridTag(rid)} ${e instanceof HttpError ? e.code : 'internal'}` });
      } finally { bill.release(); }
    }
    if (retouchStore.get(rid) === entry) {
      const bytes = Buffer.byteLength(JSON.stringify(result.body));
      if (bytes > config.resultMaxBytes) retouchStore.delete(rid);
      else { Object.assign(entry, { state: 'done', result, bytes, doneAt: Date.now(), ctl: null }); evictRetouch(); }
    }
    if (entry.detached) log({ msg: 'retouch_background', status: result.status, ms: Date.now() - t0, note: `${String(result.note || '').slice(0, 300)} ${ridTag(rid)}` });
    return result;
  });
  retouchStore.set(rid, entry);
  try {
    const result = await waitFor(entry, ctx.signal, rid);
    return { ...result, note: `${result.note || ''} ${ridTag(rid)}`.trim() };
  } catch {
    // 发起请求的客户端断开了：上游继续跑，结果留给 resume
    entry.detached = true;
    throw new HttpError(499, 'client_closed', '客户端已断开，结果会留在服务端等取回', { detail: 'client_closed' }, `client_closed detached ${ridTag(rid)}`);
  }
}

/** POST /api/retouch/cancel { requestId } → { cancelled }。false 表示本 IP 名下没有这条记录 */
function handleRetouchCancel(body, ctx) {
  const rid = requireRequestId(body.requestId);
  const ip = ownerOf(ctx);
  const e = ownEntry(rid, ip);
  // 记下取消：取消先于生成请求到达（请求体还在上传）时，随后到的生成请求不再调上游。别人名下的 id 不记
  if (e || !retouchStore.has(rid)) {
    cancelledIds.delete(rid);
    cancelledIds.set(rid, { owner: ip, at: Date.now() });
    while (cancelledIds.size > CANCELLED_IDS_MAX) cancelledIds.delete(cancelledIds.keys().next().value);
  }
  if (!e) return { status: 200, body: { cancelled: false }, note: `cancel ${ridTag(rid)} found=0` };
  retouchStore.delete(rid);
  const running = e.state === 'running';
  let billing;
  if (running && e.bill) {
    // 计费：请求还没发给上游 → 退回；已经发出 → 照扣（上游已经计费）
    if (e.sent) e.bill.settle(); else e.bill.refund('取消，请求还没发给上游，退回');
    billing = { charged: e.sent ? e.bill.amount : 0, balance: accounts.billing.currentBalance(ctx.user.id), requestId: rid };
  }
  if (running) e.ctl.abort(new Error('cancelled'));
  return { status: 200, body: billing ? { cancelled: true, billing } : { cancelled: true }, note: `cancel ${ridTag(rid)} found=1 ${running ? 'running' : 'done'}${billing ? ` charged=${billing.charged}` : ''}` };
}

// ---------------------------------------------------------------------------
// 健康检查与管理接口
// ---------------------------------------------------------------------------
function handleHealth(_body, ctx) {
  const img = models.image;
  const act = activeProvider();
  const other = provider(act.id === 'primary' ? 'backup' : 'primary');
  return {
    status: 200,
    body: {
      ok: true, version: VERSION,
      keyConfigured: !!models.vision.key,
      models: { vision: models.vision.model, image: act.model },
      image: {
        configured: usable(act) || (img.fallback && usable(other)),
        active: img.active, fallback: img.fallback,
        // 只列 id / 名称 / 模型 / 是否可用；不含地址和任何密钥信息。没配密钥的槽位一律算未启用
        providers: img.providers.map((p) => ({ id: p.id, label: p.label, model: p.model, enabled: !!(p.enabled && p.key) })),
        tiers: TIER_IDS,
        // /api/retouch 支持 requestId：断线后可取回结果，可取消
        idempotent: true,
      },
      admin: { open: !config.adminToken && isLocalDirect(ctx.req), tokenRequired: !!config.adminToken },
      accounts: accounts ? accounts.health() : { enabled: false, registration: false },
    },
  };
}

/** 密钥只回「有没有」和末四位（长度不足 8 时连末四位也不给） */
const keyInfo = (key) => ({ keySet: !!key, keyTail: key && key.length >= 8 ? key.slice(-4) : '' });

function adminView() {
  const v = models.vision;
  return {
    vision: { base: v.base, model: v.model, ...keyInfo(v.key) },
    image: {
      active: models.image.active, fallback: models.image.fallback,
      providers: models.image.providers.map((p) => ({ id: p.id, label: p.label, base: p.base, model: p.model, ...keyInfo(p.key), enabled: p.enabled })),
    },
    timeouts: { imageMs: models.timeouts.imageMs, adviceMs: models.timeouts.adviceMs },
    file: config.configFile,
  };
}

function handleAdminSave(body) {
  const next = applyConfigPatch(models, body);
  saveConfigFile(next);          // 写不进去就抛错，内存里的配置保持原样
  Object.assign(models, next);   // 立即生效
  rememberSecrets();
  return { status: 200, body: adminView(), note: 'saved' };
}

/** 测试连接：GET <base>/models（不收费）。除鉴权与参数错误外始终 200。 */
async function handleAdminTest(body, ctx) {
  let target, label;
  if (body.target === 'vision') { target = models.vision; label = 'vision'; }
  else if (body.target === 'image') {
    const id = body.providerId === undefined || body.providerId === null || body.providerId === '' ? models.image.active : body.providerId;
    if (!PROVIDER_IDS.includes(id)) throw new HttpError(400, 'bad_provider', 'providerId 只能是 primary 或 backup');
    target = provider(id); label = `image:${id}`;
  } else throw new HttpError(400, 'bad_target', "target 只能是 'image' 或 'vision'");
  const result = (ok, ms, list, detail) => ({
    status: 200,
    body: { ok, ms, modelFound: ok && !!target.model && list.includes(target.model), models: list, detail },
    note: `test ${label} ok=${ok ? 1 : 0} ms=${ms}${detail ? ` ${detail.replace(/\s+/g, '')}` : ''}`,
  });
  if (!target.base) return result(false, 0, [], 'no_base');
  if (!target.key) return result(false, 0, [], 'no_key');
  let r;
  try {
    r = await upstream(target, '/models', { method: 'GET' }, 15000, ctx.signal);
  } catch (e) {
    if (!(e instanceof HttpError) || !UPSTREAM_FAILURES.has(e.code)) throw e;
    return result(false, 0, [], e.extra?.detail || e.code);
  }
  if (r.status < 200 || r.status >= 300) return result(false, r.ms, [], `upstream_status: ${r.status}`);
  if (r.json === null || typeof r.json !== 'object') return result(false, r.ms, [], 'not_json');
  const rows = Array.isArray(r.json) ? r.json : Array.isArray(r.json.data) ? r.json.data : [];
  const list = [];
  for (const row of rows) {
    const id = typeof row === 'string' ? row : row && typeof row.id === 'string' ? row.id : null;
    if (id && id.length <= 200 && !list.includes(id)) list.push(id);
    if (list.length >= 200) break;
  }
  return result(true, r.ms, list, null);
}

// ---------------------------------------------------------------------------
// 路由表：每条路由自带限流桶；admin 为真的先过管理鉴权
// ---------------------------------------------------------------------------
// auth: 'user' 表示账号系统开着时要登录（没有账号系统时不看）
const ROUTES = {
  'GET /api/health': { run: handleHealth, limiter: apiLimiter },
  'POST /api/advice': { run: handleAdvice, limiter: apiLimiter },
  'POST /api/patch': { run: handlePatch, limiter: apiLimiter, auth: 'user' },
  'POST /api/look': { run: handleLook, limiter: apiLimiter, auth: 'user' },
  'POST /api/generate': { run: handleGenerate, limiter: genLimiter, auth: 'user' },
  // resume（只取回）走一般桶，其余占生图桶。要看请求体才分得出，所以这条路由读完请求体再限流
  'POST /api/retouch': { run: handleRetouch, limiter: null, limiterFor: (body) => (body.resume === true ? apiLimiter : genLimiter), auth: 'user' },
  'POST /api/retouch/cancel': { run: handleRetouchCancel, limiter: apiLimiter, auth: 'user' },
  'GET /api/admin/config': { run: () => ({ status: 200, body: adminView() }), limiter: adminLimiter, admin: true },
  'POST /api/admin/config': { run: handleAdminSave, limiter: adminLimiter, admin: true },
  'POST /api/admin/test': { run: handleAdminTest, limiter: adminLimiter, admin: true },
};
const PATHS = new Set(Object.keys(ROUTES).map((k) => k.split(' ')[1]));

/** 账号系统（start() 里按 XH_ACCOUNTS 建；被 import 做单元测试时不建，也不碰数据库） */
let accounts = null;
const LIMITERS = { api: apiLimiter, admin: adminLimiter };

/**
 * 找路由：先找本文件的，再找账号系统的（固定路径、带参数的）。返回 { route, params, logPath } 或 null；
 * known 表示这个路径存在（方法不对时回 405）。
 */
function findRoute(method, path) {
  const key = `${method} ${path}`;
  if (ROUTES[key]) return { route: ROUTES[key], params: {}, logPath: path };
  if (!accounts) return null;
  const a = accounts.routes[key];
  if (a) return { route: { ...a, limiter: LIMITERS[a.limiter], admin: a.auth === 'admin' }, params: {}, logPath: path };
  for (const p of accounts.patterns) {
    if (p.method !== method) continue;
    const m = p.re.exec(path);
    if (!m) continue;
    const params = {};
    p.keys.forEach((k, i) => { params[k] = m[i + 1]; });
    return { route: { ...p.route, limiter: LIMITERS[p.route.limiter], admin: true }, params, logPath: p.tpl };
  }
  return null;
}
/** 路径存在（不管方法），以及日志里记的路径（带参数的记模板，不记 id） */
function knownPath(path) {
  if (PATHS.has(path)) return path;
  if (!accounts) return null;
  if (Object.keys(accounts.routes).some((k) => k.split(' ')[1] === path)) return path;
  const p = accounts.patterns.find((x) => x.re.test(path));
  return p ? p.tpl : null;
}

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
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token, Authorization',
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

  let status = 500, bytesIn = 0, note, logPath = PATHS.has(path) ? path : '(other)';
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...corsHeaders(req) };
  let payload;
  // 客户端中途断开（响应还没写完连接就关了）时触发：正在等的上游请求随之中断
  const gone = new AbortController();
  const onClose = () => { if (!res.writableFinished) gone.abort(new Error('client_closed')); };
  res.on('close', onClose);
  try {
    if (shuttingDown) throw new HttpError(503, 'shutting_down', '服务正在退出');
    logPath = knownPath(path) || '(other)';
    if (req.method === 'OPTIONS' && logPath !== '(other)') { status = 204; res.writeHead(204, headers); res.end(); return; }
    const found = findRoute(req.method, path);
    if (!found) throw logPath !== '(other)' ? new HttpError(405, 'method_not_allowed', '不支持的方法') : new HttpError(404, 'not_found', '没有这个接口');
    const { route, params } = found;
    const ctx = { req, signal: gone.signal, headers, params, query: new URL(req.url || '/', 'http://x').searchParams, auth: null, user: null, actor: null };
    const limited = (wait) => { headers['Retry-After'] = String(wait); req.resume(); return new HttpError(429, 'rate_limited', `请求太频繁，${wait} 秒后再试`); };
    // 账号系统：先认出是谁（读 Cookie 里的会话）。管理员会话调管理接口时走一般桶，不占管理桶（那个桶是给令牌防爆破的）
    if (accounts) ctx.auth = accounts.authenticate(req, headers);
    const limiter = route.admin && ctx.auth?.user?.role === 'admin' ? apiLimiter : route.limiter;
    if (limiter) { const wait = limiter.take(clientIp(req)); if (wait > 0) throw limited(wait); }
    try {
      // 改状态的请求校验来源（账号系统开着时；有 Cookie 就有被跨站借用的可能）
      if (accounts && req.method === 'POST') accounts.checkOrigin(req);
      // 管理鉴权放在限流之后（令牌错误也消耗额度，防爆破）、读请求体之前
      if (route.admin) {
        if (accounts) ctx.actor = accounts.adminGate(req, ctx.auth).actor;
        else requireAdmin(req);
      } else if (accounts && route.auth === 'user') {
        ctx.user = accounts.requireUser(ctx.auth, { allowMustChange: !!route.mustChangeOk });
      }
    } catch (e) { req.resume(); throw e; }
    if (accounts && ctx.auth && !ctx.user && route.auth !== 'user') ctx.user = ctx.auth.user;
    let body = {};
    if (req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') { req.resume(); throw new HttpError(415, 'unsupported_media_type', '只收 application/json'); }
      const raw = await readBody(req);
      bytesIn = raw.length;
      try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad_json', '请求体不是合法 JSON'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_json', '请求体必须是 JSON 对象');
    }
    if (route.limiterFor) { const wait = route.limiterFor(body).take(clientIp(req)); if (wait > 0) throw limited(wait); }
    const r = await route.run(body, ctx);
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
  } finally {
    res.off('close', onClose);
  }
  const out = Buffer.from(JSON.stringify(payload));
  if (!res.headersSent && !res.writableEnded && !res.destroyed) {
    headers['Content-Length'] = String(out.length);
    res.writeHead(status, headers);
    res.end(out);
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  // 只记这些。不记 body、不记 query；上游诊断只在 note 里，且已抹掉敏感内容。管理接口同样不记请求体。
  log({ id, method: req.method, path: logPath, status, ms: Math.round(ms), bytesIn, bytesOut: out.length, ...(note ? { note } : {}) });
}

export function start() {
  const server = http.createServer((req, res) => { handle(req, res).catch(() => { try { res.destroy(); } catch { /* 忽略 */ } }); });
  // 只限制「收完请求」的时间；生图要等上游几分钟，那是响应阶段，不受它影响
  server.requestTimeout = 120000;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 5000;
  // 账号系统：XH_ACCOUNTS=0 时不建（不碰数据库，行为与 0.5.0 一样）。数据库打不开就不启动
  let accountsInfo = null;
  if (env.XH_ACCOUNTS !== '0') {
    try {
      accounts = createAccounts({ HttpError, log, env, ROOT, serverConfig: config, clientIp, isLocalDirect, checkAdminToken });
    } catch (e) {
      log({ msg: `账号数据库打不开，服务没有启动（检查 XH_DB_FILE 与目录的写权限）：${String(e?.code || e?.message || e).slice(0, 150)}` });
      process.exit(1);
    }
  }
  const ready = accounts ? accounts.init().then((info) => { accountsInfo = info; }) : Promise.resolve();
  ready.then(() => server.listen(config.port, config.host, () => {
    const addr = server.address();
    const act = activeProvider();
    log({ msg: 'listening', host: config.host, port: typeof addr === 'object' && addr ? addr.port : config.port,
      keyConfigured: !!models.vision.key, base: models.vision.base, vision: models.vision.model, image: act.model,
      imageConfigured: usable(act) || (models.image.fallback && models.image.providers.some(usable)),
      admin: config.adminToken ? 'token' : 'local-only', configFile: configFileState,
      static: staticOn ? 'on' : 'off', accounts: accounts ? 'on' : 'off',
      ...(accountsInfo ? { refundedOnBoot: accountsInfo.refundedOnBoot } : {}) });
    log({ msg: staticOn ? `静态文件：${config.staticDir}` : `没有找到前端构建产物（${config.staticDir}/index.html），只提供 /api；先 npm run build，或设 XH_STATIC_DIR` });
    if (configFileState === 'invalid' || configFileState.startsWith('unreadable')) log({ msg: `配置文件读不了或内容不合法，已忽略，按环境变量运行：${config.configFile}` });
  }), (e) => {
    log({ msg: `账号系统初始化失败，服务没有启动：${String(e?.code || e?.message || e).slice(0, 150)}` });
    process.exit(1);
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
  // Windows 收不到 SIGTERM：父进程（测试、进程管理器）可以经 IPC 发 'shutdown' 触发同样的优雅退出
  if (typeof process.send === 'function') process.on('message', (m) => { if (m === 'shutdown') stop('message'); });
  return server;
}

// 直接运行时启动（被 import 做单元测试时不启动）
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.mjs')) start();
