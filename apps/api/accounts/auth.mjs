// 账号与安全：密码（scrypt）、会话（Cookie 里只放随机令牌，库里只存它的 SHA-256）、注册与登录的防滥用、来源校验。
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { RESERVED_EXACT, RESERVED_PARTS } from './plans.mjs';

export const SESSION_COOKIE = 'xh_session';
export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
/** 距上次续期超过这么久才写库并重发 Cookie */
const RENEW_AFTER_MS = 24 * 3600 * 1000;
export const BAD_LOGIN = '用户名或密码不对';

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** scrypt（N=16384, r=8, p=1, 64 字节），盐 16 字节。都存成十六进制 */
export function hashPassword(password, saltHex = randomBytes(16).toString('hex')) {
  return new Promise((resolve, reject) => {
    scrypt(String(password).normalize('NFKC'), Buffer.from(saltHex, 'hex'), 64, SCRYPT, (err, key) => (err ? reject(err) : resolve({ hash: key.toString('hex'), salt: saltHex })));
  });
}

export async function verifyPassword(password, hashHex, saltHex) {
  const { hash } = await hashPassword(password, saltHex);
  const a = Buffer.from(hash, 'hex'), b = Buffer.from(hashHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 用户不存在时也跑一次同样代价的 scrypt，免得从响应时间看出用户名存不存在 */
const DUMMY = { hash: '00'.repeat(64), salt: '11'.repeat(16) };
export const burnPassword = (password) => verifyPassword(password, DUMMY.hash, DUMMY.salt).then(() => false);

export const tokenHash = (token) => createHash('sha256').update(String(token)).digest('hex');
export const newToken = () => randomBytes(32).toString('base64url');

// ---------------------------------------------------------------------------
// 字段校验（HttpError 由调用方注入）
// ---------------------------------------------------------------------------
const CTRL = /[\u0000-\u001f\u007f]/;
export const usernameKey = (s) => String(s).normalize('NFKC').trim().toLowerCase();

export function makeValidators(HttpError) {
  const bad = (code, msg) => new HttpError(400, code, msg);
  return {
    /** 用户名 3–20 位：字母、数字、下划线、汉字；不区分大小写去重；保留字不可用 */
    username(v, { allowReserved = false } = {}) {
      if (typeof v !== 'string') throw bad('bad_username', '用户名必填');
      const s = v.normalize('NFKC').trim();
      const n = [...s].length;
      if (n < 3 || n > 20) throw bad('bad_username', '用户名要 3 到 20 个字');
      if (!/^[\p{Script=Han}A-Za-z0-9_]+$/u.test(s)) throw bad('bad_username', '用户名只能用字母、数字、下划线和汉字');
      const key = s.toLowerCase();
      if (!allowReserved && (RESERVED_EXACT.has(key) || RESERVED_PARTS.some((p) => key.includes(p)))) throw bad('reserved_username', '这个用户名是保留字，换一个吧');
      return { username: s, key };
    },
    /** 密码 8–64 位，至少含一个字母和一个数字 */
    password(v, field = 'password') {
      if (typeof v !== 'string' || !v) throw bad('bad_password', '密码必填');
      const n = [...v].length;
      if (n < 8 || n > 64) throw bad('bad_password', '密码要 8 到 64 位');
      if (!/\p{L}/u.test(v) || !/\p{Nd}/u.test(v)) throw bad('bad_password', '密码至少要有一个字母和一个数字');
      if (CTRL.test(v)) throw bad('bad_password', `${field === 'password' ? '密码' : '新密码'}里不能有控制字符`);
      return v;
    },
    /** 昵称选填，1–20 字，空串 / 缺省 → null（调用方用用户名补） */
    nickname(v) {
      if (v === undefined || v === null) return null;
      if (typeof v !== 'string') throw bad('bad_nickname', '昵称必须是文字');
      const s = v.normalize('NFKC').trim();
      if (!s) return null;
      if ([...s].length > 20) throw bad('bad_nickname', '昵称不超过 20 个字');
      if (CTRL.test(s) || /[<>]/.test(s)) throw bad('bad_nickname', '昵称里不能有控制字符或尖括号');
      return s;
    },
    /** 邮箱选填，只校验格式；缺省 → undefined（不动），空串 / null → null（清空） */
    email(v) {
      if (v === undefined) return undefined;
      if (v === null) return null;
      if (typeof v !== 'string') throw bad('bad_email', '邮箱格式不对');
      const s = v.trim();
      if (!s) return null;
      if (s.length > 100 || !/^[^\s@<>()",;:\\[\]]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(s)) throw bad('bad_email', '邮箱格式不对');
      return s;
    },
    currency(v) {
      if (v === undefined || v === null) return undefined;
      if (v !== 'CNY' && v !== 'JPY') throw bad('bad_currency', '币种只能是 CNY 或 JPY');
      return v;
    },
  };
}

// ---------------------------------------------------------------------------
// 防滥用：滑动窗口计数（内存里，重启清空）
// ---------------------------------------------------------------------------
export function makeWindow() {
  const hits = new Map();   // key → 时间戳数组（升序）
  const prune = (arr, since) => { let i = 0; while (i < arr.length && arr[i] <= since) i++; if (i) arr.splice(0, i); };
  return {
    count(key, windowMs, t = Date.now()) { const a = hits.get(key); if (!a) return 0; prune(a, t - windowMs); return a.length; },
    oldest(key) { const a = hits.get(key); return a && a.length ? a[0] : 0; },
    add(key, t = Date.now()) { let a = hits.get(key); if (!a) { a = []; hits.set(key, a); } a.push(t); if (a.length > 200) a.splice(0, a.length - 200); },
    clear(key) { hits.delete(key); },
    sweep(maxAgeMs, t = Date.now()) { for (const [k, a] of hits) { prune(a, t - maxAgeMs); if (!a.length) hits.delete(k); } },
  };
}

// ---------------------------------------------------------------------------
// Cookie
// ---------------------------------------------------------------------------
export function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

/** HTTPS 判定：请求本身是 TLS，或在反向代理后面（XH_TRUST_PROXY=1）且 X-Forwarded-Proto 是 https */
export const isHttps = (req, trustProxy) => !!req.socket.encrypted
  || (trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https');

export function sessionCookie(token, maxAgeSec, secure) {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
}

/** 来源校验：有 Origin 头时，必须与 Host 同源（主机名加端口相同），或在 XH_ALLOW_ORIGIN 里 */
export function originAllowed(req, allowOrigin) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (allowOrigin.includes('*') || allowOrigin.includes(origin)) return true;
  let u;
  try { u = new URL(String(origin)); } catch { return false; }
  const host = String(req.headers.host || '').trim().toLowerCase();
  return !!host && u.host.toLowerCase() === host;
}

export { RENEW_AFTER_MS };
