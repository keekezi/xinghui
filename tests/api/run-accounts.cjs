// 账号与积分的服务端测试：真服务 + 假上游 + 临时数据库文件（tmp/accounts-test-<pid>/，跑完删除）。
// 覆盖：注册校验、保留字、大小写重名、登录与锁定、统一错误文案、IP 注册限流、会话 Cookie、Origin 校验、改密码作废其他会话、
// must_change_password 拦截、管理员引导只建一次、禁用即登出；计费（冻结 → 结算 / 退回、402、op 伪造、档位价格、resume 与挂接不重复扣、
// 取消、断线后照常结算、重启退回残留冻结、同时出图数、扣款顺序、过期清零、套餐周期、升降级）；订单与已收款发放；管理接口；统计；XH_ACCOUNTS=0。
// 用法：node tests/api/run-accounts.cjs（npm run test:accounts）。不需要网络。失败退出码 1。
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { existsSync, mkdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SERVER = join(__dirname, '../../apps/api/server.mjs');
const KEY = 'sk-test-SECRET-0123456789abcdef';
const ADMIN_TOKEN = 'adm-TOKEN-SECRET-5566778899';
const BOSS = 'boss', BOSS_PW = 'Boss-pass-123', BOSS_PW2 = 'Boss-new-456';
const WORK = join(__dirname, '../../tmp', `accounts-test-${process.pid}`);
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
const DAY = 86400000;

let pass = 0, fail = 0;
function check(ok, what, detail) {
  if (ok) pass++; else fail++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail !== undefined ? `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(50); } return false; }
const newId = () => crypto.randomBytes(18).toString('base64url');

// ---------- 测试图片 ----------
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
function png(w, h, v = 128) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h, v); for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0;
  return 'data:image/png;base64,' + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}
const TINY = png(4, 4).split(',')[1];

// ---------- 假上游 ----------
const fake = { mode: 'ok', delay: 400, calls: [] };
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    fake.calls.push({ path: req.url });
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (!req.url.startsWith('/v1/images/')) return send(404, { error: 'nope' });
    const ok = () => send(200, { data: [{ b64_json: TINY }] });
    if (fake.mode === 'http500') return send(500, { error: { message: 'boom' } });
    if (fake.mode === 'slow') return setTimeout(() => { if (!res.destroyed) ok(); }, fake.delay);
    if (fake.mode === 'slow500') return setTimeout(() => { if (!res.destroyed) send(500, { error: { message: 'late boom' } }); }, fake.delay);
    ok();
  });
});
const imgCalls = () => fake.calls.filter((c) => c.path.startsWith('/v1/images/')).length;

// ---------- 起真服务 ----------
let base = '';
function startServer(env, ipc = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: { PATH: process.env.PATH, PORT: '0', XH_CONFIG_FILE: join(WORK, `config-${crypto.randomUUID()}.json`), XH_API_BASE: base, XH_API_KEY: KEY,
        XH_IMAGE_TIMEOUT_MS: '4000', XH_RATE_BURST: '2000', XH_GEN_RATE_BURST: '2000', XH_ADMIN_RATE_BURST: '2000', XH_TRUST_PROXY: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])],
    });
    const st = { child, out: '', port: 0 };
    child.stdout.on('data', (d) => {
      st.out += d;
      const m = /"msg":"listening".*?"port":(\d+)/.exec(st.out);
      if (m && !st.port) { st.port = Number(m[1]); resolve(st); }
    });
    child.stderr.on('data', (d) => { st.out += d; });
    child.on('exit', (code) => { st.exitCode = code; if (!st.port) reject(new Error('服务没有启动：' + st.out)); });
  });
}
const waitExit = (st, ms) => new Promise((resolve) => {
  if (st.exitCode !== undefined) return resolve(st.exitCode);
  const t = setTimeout(() => resolve('timeout'), ms);
  st.child.on('exit', (c) => { clearTimeout(t); resolve(c); });
});
async function stop(st) { st.child.kill(); await waitExit(st, 5000); }

let ipSeq = 0;
const nextIp = () => { ipSeq++; return `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`; };

/** 原始请求：可中途断开 */
function raw(st, method, path, body, headers = {}, abortAfterMs = 0) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port: st.port, method, path, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, text, headers: res.headers });
      });
    });
    r.on('error', () => resolve({ aborted: true }));
    if (data) r.write(data);
    r.end();
    if (abortAfterMs) setTimeout(() => r.destroy(), abortAfterMs);
  });
}

/** 带 Cookie 罐的客户端；每个客户端一个固定的 X-Forwarded-For 地址 */
function client(st, ip = nextIp()) {
  const c = { st, ip, cookie: '', lastSetCookie: null };
  c.req = async (method, path, body, headers = {}, abortAfterMs = 0) => {
    const h = { 'X-Forwarded-For': c.ip, ...(c.cookie ? { Cookie: c.cookie } : {}), ...headers };
    const r = await raw(c.st, method, path, body, h, abortAfterMs);
    const sc = r.headers && r.headers['set-cookie'];
    if (sc) {
      const line = Array.isArray(sc) ? sc[0] : sc;
      c.lastSetCookie = line;
      const m = /^xh_session=([^;]*)/.exec(line);
      if (m) c.cookie = m[1] ? `xh_session=${m[1]}` : '';
    }
    return r;
  };
  c.get = (p, h) => c.req('GET', p, undefined, h);
  c.post = (p, b = {}, h) => c.req('POST', p, b, h);
  return c;
}
async function newUser(st, name, extra = {}) {
  const c = client(st);
  const r = await c.post('/api/auth/register', { username: name, password: 'Passw0rd-x', ...extra });
  if (r.status !== 200) throw new Error(`注册 ${name} 失败：${r.text}`);
  c.user = r.json.user;
  return c;
}
async function adminClient(st, pw = BOSS_PW2) {
  const c = client(st);
  const r = await c.post('/api/auth/login', { username: BOSS, password: pw });
  if (r.status !== 200) throw new Error('管理员登录失败：' + r.text);
  return c;
}

const genBody = (x = {}) => ({ prompt: '一只陶瓷杯', ratio: { w: 1, h: 1 }, ...x });
const rtBody = (x = {}) => ({ consent: true, image: png(64, 64), prompt: '修一下', ...x });
const patchBody = (x = {}) => ({ containsFace: false, region: { x: 0, y: 0, w: 32, h: 32, imageWidth: 64, imageHeight: 64 }, image: png(32, 32), mask: png(32, 32, 255), prompt: '抚平', ...x });
const credits = async (c) => (await c.get('/api/me')).json.user.credits;

function openDb(file) { const d = new DatabaseSync(file); d.exec('PRAGMA busy_timeout = 5000'); return d; }

(async () => {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${upstream.address().port}/v1`;
  const DBF = join(WORK, 'main.db');
  const S = await startServer({ XH_DB_FILE: DBF, XH_BOOTSTRAP_ADMIN_USER: BOSS, XH_BOOTSTRAP_ADMIN_PASSWORD: BOSS_PW }, true);
  const db = openDb(DBF);

  // ===================================================================
  console.log('启动与健康检查');
  {
    const h = await raw(S, 'GET', '/api/health');
    check(h.status === 200 && h.json.version === '0.6.2' && JSON.stringify(h.json.accounts) === '{"enabled":true,"registration":true}', 'health：version 0.6.2，accounts { enabled: true, registration: true }', h.json.accounts);
    check(/"accounts":"on"/.test(S.out) && S.out.includes(`已创建管理员 ${BOSS}`) && !S.out.includes(BOSS_PW), '启动日志：accounts on、「已创建管理员 boss」，不含密码');
    check(existsSync(DBF) && db.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value === '1', '数据库文件建好，schema_version = 1');
    const admins = db.prepare("SELECT username, must_change_password AS m, role FROM users WHERE role='admin'").all();
    check(admins.length === 1 && admins[0].username === BOSS && admins[0].m === 1, '引导出一个管理员，must_change_password=1', admins);
    const pr = db.prepare('SELECT COUNT(*) AS n FROM pricing').get().n;
    check(pr === 16, '默认单价 16 行', pr);
  }

  // ===================================================================
  console.log('注册校验');
  {
    const c = client(S);
    const reg = (b) => c.post('/api/auth/register', { password: 'Passw0rd-x', ...b });
    const cases = [
      [{}, 'bad_username', '缺用户名'], [{ username: 'ab' }, 'bad_username', '2 个字太短'], [{ username: 'a'.repeat(21) }, 'bad_username', '21 个字太长'],
      [{ username: 'bad name!' }, 'bad_username', '空格和感叹号'], [{ username: 'admin' }, 'reserved_username', 'admin'], [{ username: 'ADMIN' }, 'reserved_username', 'ADMIN（大小写）'],
      [{ username: 'root' }, 'reserved_username', 'root'], [{ username: 'system' }, 'reserved_username', 'system'], [{ username: '星绘' + '官方' }, 'reserved_username', '星绘官方'],
      [{ username: '星绘小助手' }, 'reserved_username', '含「星绘」'], [{ username: 'my_admin1' }, 'reserved_username', '含 admin'],
      [{ username: 'okname1', password: 'a1b2c3' }, 'bad_password', '密码太短'], [{ username: 'okname1', password: 'abcdefghij' }, 'bad_password', '密码没有数字'],
      [{ username: 'okname1', password: '1234567890' }, 'bad_password', '密码没有字母'], [{ username: 'okname1', password: 'a1' + 'x'.repeat(63) }, 'bad_password', '密码 65 位'],
      [{ username: 'okname1', email: 'x@' }, 'bad_email', '邮箱格式'], [{ username: 'okname1', currency: 'USD' }, 'bad_currency', '币种'],
      [{ username: 'okname1', nickname: '长'.repeat(21) }, 'bad_nickname', '昵称 21 字'],
    ];
    for (const [b, code, what] of cases) {
      const r = await reg(b);
      check(r.status === 400 && r.json.error.code === code && !r.headers['set-cookie'], `注册被拒：${what} → 400 ${code}`, r.json?.error?.code);
    }
    check(db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 1, '被拒的注册一个都没进库');
    const pwFail = await reg({ username: 'zh中文名_1', password: 'Passw0rd-x' });
    check(pwFail.status === 200 && pwFail.json.user.username === 'zh中文名_1', '中文 + 字母 + 下划线的用户名可以注册');
  }

  console.log('注册成功、Cookie、Me 形状');
  let alice;
  {
    alice = client(S);
    const t0 = Date.now();
    const r = await alice.post('/api/auth/register', { username: 'Alice_01', password: 'Passw0rd-a', nickname: '爱丽丝', email: 'Alice@Example.com' });
    const u = r.json.user;
    check(r.status === 200 && u.username === 'Alice_01' && u.nickname === '爱丽丝' && u.email === 'Alice@Example.com' && u.role === 'user' && u.currency === 'CNY' && u.mustChangePassword === false,
      '注册成功即登录，回 Me', u);
    check(JSON.stringify(Object.keys(u)) === JSON.stringify(['id', 'username', 'nickname', 'email', 'role', 'currency', 'mustChangePassword', 'plan', 'credits', 'limits'])
      && JSON.stringify(u.plan) === '{"id":"free","periodEnd":null,"next":null}' && JSON.stringify(u.limits) === '{"concurrency":4,"batchMax":10}',
      'Me 字段与方案 5.1 一致；免费档 plan / limits', u.plan);
    check(u.credits.total === 100 && u.credits.gift === 100 && u.credits.plan === 0 && u.credits.pack === 0 && u.credits.nextExpire.amount === 100
      && Math.abs(u.credits.nextExpire.at - (t0 + 90 * DAY)) < 60000, '注册送 100 积分，90 天后到期', u.credits);
    const sc = alice.lastSetCookie;
    check(/^xh_session=[A-Za-z0-9_-]{40,}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/.test(sc), 'Cookie：HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000，HTTP 下不带 Secure', sc.replace(/=[^;]+/, '=…'));
    const token = alice.cookie.split('=')[1];
    const rows = db.prepare('SELECT token_hash FROM sessions').all().map((x) => x.token_hash);
    check(rows.includes(crypto.createHash('sha256').update(token).digest('hex')) && !rows.includes(token), '库里只存会话令牌的 SHA-256');
    const pwRow = db.prepare("SELECT pass_hash, pass_salt FROM users WHERE username_key='alice_01'").get();
    check(pwRow.pass_hash.length === 128 && pwRow.pass_salt.length === 32 && !pwRow.pass_hash.includes('Passw0rd'), '密码存 scrypt 64 字节哈希 + 16 字节盐');
    const me = await alice.get('/api/me');
    check(me.status === 200 && me.json.user.id === u.id, '/api/me 带 Cookie 回当前用户');
    const anon = await raw(S, 'GET', '/api/me');
    check(anon.status === 200 && anon.json.user === null, '/api/me 没登录回 { user: null }，不报错');
    const led = await alice.get('/api/me/ledger');
    check(led.status === 200 && led.json.items.length === 1 && led.json.items[0].kind === 'gift' && led.json.items[0].delta === 100 && led.json.items[0].balanceAfter === 100 && led.json.next === null
      && JSON.stringify(Object.keys(led.json.items[0])) === JSON.stringify(['id', 'at', 'delta', 'balanceAfter', 'kind', 'op', 'tier', 'note', 'orderNo']), '流水：一条 gift +100，字段与 LedgerItem 一致', led.json.items[0]);
    const https = client(S);
    await https.post('/api/auth/register', { username: 'secure_u', password: 'Passw0rd-s' }, { 'X-Forwarded-Proto': 'https' });
    check(/; Secure$/.test(https.lastSetCookie || ''), '反向代理说是 https（XH_TRUST_PROXY=1 + X-Forwarded-Proto）时 Cookie 加 Secure');
    const ja = client(S);
    const jr = await ja.post('/api/auth/register', { username: 'tanaka_1', password: 'Passw0rd-t' }, { 'Accept-Language': 'ja-JP,ja;q=0.9' });
    check(jr.json.user.currency === 'JPY', '没传币种时按 Accept-Language：ja 开头 → JPY');
    const dup1 = await client(S).post('/api/auth/register', { username: 'alice_01', password: 'Passw0rd-a' });
    const dup2 = await client(S).post('/api/auth/register', { username: 'Ａｌｉｃｅ_01', password: 'Passw0rd-a' });
    const dup3 = await client(S).post('/api/auth/register', { username: 'alice_02', password: 'Passw0rd-a', email: 'alice@EXAMPLE.com' });
    check(dup1.status === 409 && dup1.json.error.code === 'username_taken' && dup2.status === 409 && dup2.json.error.code === 'username_taken',
      '用户名不分大小写、全角半角（NFKC）去重 → 409 username_taken', [dup1.status, dup2.status]);
    check(dup3.status === 409 && dup3.json.error.code === 'email_taken', '邮箱不分大小写去重 → 409 email_taken');
  }

  console.log('IP 注册限流');
  {
    const ip = nextIp();
    const st = [];
    for (let i = 0; i < 6; i++) st.push((await client(S, ip).post('/api/auth/register', { username: `iplim_${i}`, password: 'Passw0rd-x' })).status);
    const r6 = await client(S, ip).post('/api/auth/register', { username: 'iplim_x', password: 'Passw0rd-x' });
    check(JSON.stringify(st.slice(0, 5)) === '[200,200,200,200,200]' && st[5] === 429 && r6.json.error.code === 'register_limited', '同一 IP 一小时注册 5 个，第 6 个 429 register_limited', st);
    const other = await client(S).post('/api/auth/register', { username: 'iplim_other', password: 'Passw0rd-x' });
    check(other.status === 200, '换个 IP 照常注册');
  }

  console.log('登录、统一错误文案、锁定');
  {
    const bob = await newUser(S, 'bob_1', { email: 'bob@example.com' });
    const bad1 = await client(S).post('/api/auth/login', { username: 'bob_1', password: 'wrong-pass-1' });
    const bad2 = await client(S).post('/api/auth/login', { username: 'nobody_here', password: 'Passw0rd-x' });
    const bad3 = await client(S).post('/api/auth/login', { username: '', password: '' });
    check(bad1.status === 401 && bad2.status === 401 && bad3.status === 401 && [bad1, bad2, bad3].every((r) => r.json.error.code === 'bad_credentials' && r.json.error.message === '用户名或密码不对'),
      '密码错、用户不存在、空：一律 401「用户名或密码不对」', [bad1.json.error.message, bad2.json.error.message]);
    const viaEmail = await client(S).post('/api/auth/login', { username: 'BOB@example.com', password: 'Passw0rd-x' });
    const viaUpper = await client(S).post('/api/auth/login', { username: 'BOB_1', password: 'Passw0rd-x' });
    check(viaEmail.status === 200 && viaUpper.status === 200 && viaEmail.json.user.id === bob.user.id, '可以用邮箱登录；用户名不分大小写');
    check(/^xh_session=[A-Za-z0-9_-]{40,};.*HttpOnly/.test(viaEmail.headers['set-cookie'][0]), '登录下发会话 Cookie');
    // 锁定：同一用户名 10 次失败（换着 IP，不触发 IP 限流）
    const fails = [];
    for (let i = 0; i < 10; i++) fails.push((await client(S).post('/api/auth/login', { username: 'bob_1', password: `nope-${i}x` })).status);
    const locked = await client(S).post('/api/auth/login', { username: 'bob_1', password: 'Passw0rd-x' });
    check(fails.every((s) => s === 401) && locked.status === 429 && locked.json.error.code === 'login_locked' && Number(locked.headers['retry-after']) > 800,
      '同一用户名 10 次失败后锁 15 分钟：密码对了也 429 login_locked', [fails.length, locked.status, locked.headers['retry-after']]);
    for (let i = 0; i < 10; i++) await client(S).post('/api/auth/login', { username: 'ghost_user', password: `nope-${i}x` });
    const ghost = await client(S).post('/api/auth/login', { username: 'ghost_user', password: 'whatever1' });
    check(ghost.status === 429 && ghost.json.error.code === 'login_locked', '不存在的用户名同样会锁，从锁定上看不出用户存不存在');
    const al = await client(S).post('/api/auth/login', { username: 'alice_01', password: 'Passw0rd-a' });
    check(al.status === 200, '别的用户不受影响');
    const ip = nextIp();
    const sts = [];
    for (let i = 0; i < 21; i++) sts.push((await client(S, ip).post('/api/auth/login', { username: `x${i}_user`, password: 'Passw0rd-x' })).status);
    check(sts.slice(0, 20).every((s) => s === 401) && sts[20] === 429, '同一 IP 每分钟 20 次登录，第 21 次 429', sts.slice(18));
  }

  console.log('Origin 与 Content-Type');
  {
    const c = client(S);
    const evil = await c.post('/api/auth/login', { username: 'alice_01', password: 'Passw0rd-a' }, { Origin: 'https://evil.example' });
    const same = await c.post('/api/auth/login', { username: 'alice_01', password: 'Passw0rd-a' }, { Origin: `http://127.0.0.1:${S.port}` });
    const nul = await c.post('/api/auth/login', { username: 'alice_01', password: 'Passw0rd-a' }, { Origin: 'null' });
    check(evil.status === 403 && evil.json.error.code === 'bad_origin' && same.status === 200 && nul.status === 403, 'POST 带别的站的 Origin → 403 bad_origin；同源放行；Origin: null 拒绝', [evil.status, same.status, nul.status]);
    const gen = await alice.post('/api/generate', genBody(), { Origin: 'https://evil.example' });
    check(gen.status === 403 && gen.json.error.code === 'bad_origin', '生图接口同样校验 Origin');
    const form = await raw(S, 'POST', '/api/auth/login', 'username=a&password=b', { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': nextIp() });
    check(form.status === 415, '表单格式的 POST 一律 415（浏览器表单发不出 JSON）');
    const getOk = await alice.get('/api/me', { Origin: 'https://evil.example' });
    check(getOk.status === 200, 'GET 不校验 Origin');
  }

  console.log('退出、改密码、资料');
  {
    const u = await newUser(S, 'carol_1');
    const other = client(S);
    await other.post('/api/auth/login', { username: 'carol_1', password: 'Passw0rd-x' });
    const wrongOld = await u.post('/api/me/password', { oldPassword: 'nope-1234', newPassword: 'NewPassw0rd' });
    const weak = await u.post('/api/me/password', { oldPassword: 'Passw0rd-x', newPassword: 'short1' });
    const same = await u.post('/api/me/password', { oldPassword: 'Passw0rd-x', newPassword: 'Passw0rd-x' });
    check(wrongOld.status === 400 && wrongOld.json.error.code === 'bad_old_password' && weak.json.error.code === 'bad_password' && same.json.error.code === 'same_password',
      '改密码：原密码错 / 新密码太弱 / 新旧相同 都 400', [wrongOld.json.error.code, weak.json.error.code, same.json.error.code]);
    const ok = await u.post('/api/me/password', { oldPassword: 'Passw0rd-x', newPassword: 'NewPassw0rd' });
    const meSelf = await u.get('/api/me');
    const meOther = await other.get('/api/me');
    check(ok.status === 200 && ok.json.ok === true && meSelf.json.user?.username === 'carol_1' && meOther.json.user === null, '改密码后其他会话全部作废，当前会话保留');
    const oldPw = await client(S).post('/api/auth/login', { username: 'carol_1', password: 'Passw0rd-x' });
    const newPw = await client(S).post('/api/auth/login', { username: 'carol_1', password: 'NewPassw0rd' });
    check(oldPw.status === 401 && newPw.status === 200, '旧密码登录不了，新密码可以');
    const third = client(S);
    await third.post('/api/auth/login', { username: 'carol_1', password: 'NewPassw0rd' });
    const pf = await u.post('/api/me/profile', { nickname: '  卡罗  ', currency: 'JPY', email: 'carol@example.com' });
    check(pf.status === 200 && pf.json.user.nickname === '卡罗' && pf.json.user.currency === 'JPY' && pf.json.user.email === 'carol@example.com', '改资料：昵称、币种、邮箱');
    const pfDup = await u.post('/api/me/profile', { email: 'ALICE@example.com' });
    const pfClear = await u.post('/api/me/profile', { email: '', nickname: '' });
    check(pfDup.status === 409 && pfDup.json.error.code === 'email_taken' && pfClear.json.user.email === null && pfClear.json.user.nickname === 'carol_1', '改资料：邮箱撞别人 409；清空邮箱；昵称清空回到用户名');
    const lo = await u.post('/api/auth/logout', {});
    check(lo.status === 200 && lo.json.ok === true && /^xh_session=; HttpOnly; SameSite=Lax; Path=\/; Max-Age=0/.test(lo.headers['set-cookie'][0]), '退出：清 Cookie（Max-Age=0）');
    const after = await raw(S, 'GET', '/api/me', undefined, { Cookie: third.cookie });
    const gone = await u.get('/api/me');
    check(gone.json.user === null && after.json.user?.username === 'carol_1', '退出只作废当前会话，别的设备不受影响');
    const anonGen = await raw(S, 'POST', '/api/generate', genBody(), { 'X-Forwarded-For': nextIp() });
    check(anonGen.status === 401 && anonGen.json.error.code === 'login_required', '没登录调生图 → 401 login_required');
    const anonRt = await raw(S, 'POST', '/api/retouch', rtBody(), {});
    const anonCancel = await raw(S, 'POST', '/api/retouch/cancel', { requestId: newId() }, {});
    const anonPatch = await raw(S, 'POST', '/api/patch', patchBody(), {});
    const anonLook = await raw(S, 'POST', '/api/look', { prompt: 'x' }, {});
    check([anonRt, anonCancel, anonPatch, anonLook].every((r) => r.status === 401), 'retouch / cancel / patch / look 没登录同样 401');
    const forged = await raw(S, 'GET', '/api/me', undefined, { Cookie: 'xh_session=' + crypto.randomBytes(32).toString('base64url') });
    check(forged.json.user === null, '伪造的会话令牌当作没登录');
  }

  console.log('管理员引导与强制改密码');
  let admin;
  {
    const a = client(S);
    const r = await a.post('/api/auth/login', { username: BOSS, password: BOSS_PW });
    check(r.status === 200 && r.json.user.role === 'admin' && r.json.user.mustChangePassword === true, '管理员首次登录：mustChangePassword = true');
    const users = await a.get('/api/admin/users');
    const cfg = await a.get('/api/admin/config');
    const gen = await a.post('/api/generate', genBody());
    const prof = await a.post('/api/me/profile', { nickname: 'x' });
    const me = await a.get('/api/me');
    check([users, cfg, gen, prof].every((x) => x.status === 403 && x.json.error.code === 'password_change_required') && me.status === 200,
      'must_change_password：管理接口、生图、改资料都 403 password_change_required；/api/me 照常', [users.status, cfg.status, gen.status, prof.status]);
    const ch = await a.post('/api/me/password', { oldPassword: BOSS_PW, newPassword: BOSS_PW2 });
    const users2 = await a.get('/api/admin/users');
    check(ch.status === 200 && users2.status === 200 && Array.isArray(users2.json.items), '改完密码后管理接口可用');
    admin = a;
  }

  console.log('管理接口权限');
  {
    const u = await newUser(S, 'dave_1');
    const paths = [['GET', '/api/admin/users'], ['GET', '/api/admin/users/1'], ['GET', '/api/admin/orders'], ['GET', '/api/admin/stats'], ['GET', '/api/admin/pricing'],
      ['GET', '/api/admin/settings'], ['GET', '/api/admin/config'], ['POST', '/api/admin/test'], ['POST', '/api/admin/users/1/credits'], ['POST', '/api/admin/settings']];
    const sts = [];
    for (const [m, p] of paths) sts.push((await u.req(m, p, m === 'POST' ? {} : undefined)).json?.error?.code);
    check(sts.every((c) => c === 'admin_required'), '普通用户调管理接口一律 403 admin_required', sts);
    const anon = await raw(S, 'GET', '/api/admin/users', undefined, { 'X-Forwarded-For': nextIp() });
    check(anon.status === 401 && anon.json.error.code === 'login_required', '没登录、经过代理（不是本机直连）→ 401');
    const local = await raw(S, 'GET', '/api/admin/users');
    check(local.status === 200, '本机直连且没设管理令牌：旧规则保留，放行');
    const T = await startServer({ XH_DB_FILE: join(WORK, 'token.db'), XH_ADMIN_TOKEN: ADMIN_TOKEN });
    const t1 = await raw(T, 'GET', '/api/admin/users', undefined, { 'X-Admin-Token': ADMIN_TOKEN, 'X-Forwarded-For': nextIp() });
    const t2 = await raw(T, 'GET', '/api/admin/users', undefined, { 'X-Admin-Token': 'wrong-token-xx', 'X-Forwarded-For': nextIp() });
    const t3 = await raw(T, 'GET', '/api/admin/users');
    const t4 = await raw(T, 'GET', '/api/admin/config', undefined, { 'X-Admin-Token': ADMIN_TOKEN });
    check(t1.status === 200 && t2.status === 401 && t2.json.error.code === 'admin_token_invalid' && t3.status === 401 && t3.json.error.code === 'admin_token_required' && t4.status === 200,
      '设了 XH_ADMIN_TOKEN：令牌放行（含原有 config），错令牌 401，本机直连不再放行', [t1.status, t2.status, t3.status, t4.status]);
    check(!T.out.includes(ADMIN_TOKEN), '日志不含管理令牌');
    await stop(T);
  }

  // ===================================================================
  console.log('计费：冻结 → 结算，档位价格');
  {
    const u = await newUser(S, 'erin_1');
    fake.mode = 'ok';
    const n0 = imgCalls();
    const g1 = await u.post('/api/generate', genBody());
    check(g1.status === 200 && g1.json.billing.charged === 10 && g1.json.billing.balance === 90 && /^srv_/.test(g1.json.billing.requestId), '文生图 1K：扣 10，billing { charged, balance, requestId }', g1.json.billing);
    const g2 = await u.post('/api/generate', genBody({ tier: '2k' }));
    const g4 = await u.post('/api/generate', genBody({ tier: '4k' }));
    const gr = await u.post('/api/generate', genBody({ reference: png(32, 32) }));
    check(g2.json.billing.charged === 12 && g4.json.billing.charged === 15 && gr.json.billing.charged === 12 && gr.json.billing.balance === 100 - 10 - 12 - 15 - 12,
      '2K 扣 12、4K 扣 15、带参考图 1K 扣 12', [g2.json.billing.charged, g4.json.billing.charged, gr.json.billing.charged, gr.json.billing.balance]);
    const ridG = newId();
    const gk = await u.post('/api/generate', genBody({ requestId: ridG }));
    const gk2 = await u.post('/api/generate', genBody({ requestId: ridG }));
    check(gk.json.billing.requestId === ridG && gk2.status === 409 && gk2.json.error.code === 'request_conflict', 'generate 可以带自己的 requestId 做计费键；用过的再用 409', gk2.status);
    const led = (await u.get('/api/me/ledger')).json.items;
    check(led[0].kind === 'spend' && led[0].delta === -10 && led[0].op === 'txt2img' && led[0].tier === '1k' && led.filter((l) => l.kind === 'spend').length === 5, '每次冻结记一条 spend，带 op / tier', led[0]);
    check(imgCalls() - n0 === 5, '上游一共调了 5 次');
    const holds = db.prepare('SELECT status FROM holds WHERE user_id = ?').all(u.user.id);
    check(holds.length === 5 && holds.every((h) => h.status === 'settled'), '冻结记录都已结算');
  }

  console.log('计费：op 校验（防报便宜的操作）');
  {
    const u = await newUser(S, 'frank_1');
    const n0 = imgCalls();
    const a = await u.post('/api/generate', genBody({ op: 'mretouch_refined' }));
    const b = await u.post('/api/generate', genBody({ op: 'txt2img', reference: png(32, 32) }));
    const c = await u.post('/api/retouch', rtBody({ op: 'txt2img' }));
    const d = await u.post('/api/patch', patchBody({ op: 'txt2img' }));
    const e = await u.post('/api/look', { prompt: 'x', op: 'region' });
    check([a, b, c, d, e].every((r) => r.status === 400 && r.json.error.code === 'bad_op') && imgCalls() === n0 && (await credits(u)).total === 100,
      'op 与接口不匹配一律 400 bad_op，不调上游、不扣', [a, b, c, d, e].map((r) => r.status));
    const ok = await u.post('/api/generate', genBody({ op: 'txt2img_ref', reference: png(32, 32) }));
    check(ok.status === 200 && ok.json.billing.charged === 12, '带参考图显式 op: txt2img_ref 照常');
    const r1 = await u.post('/api/retouch', rtBody({ op: 'mretouch_refined', tier: '2k' }));
    const r2 = await u.post('/api/retouch', rtBody({ op: 'mretouch_transform' }));
    const r3 = await u.post('/api/retouch', rtBody());
    check(r1.json.billing.charged === 17 && r2.json.billing.charged === 12 && r3.json.billing.charged === 10, '模型修图：精修 2K 17、一键改造 12、缺省按普修 10', [r1.json.billing?.charged, r2.json.billing?.charged, r3.json.billing?.charged]);
    const pt = await u.post('/api/patch', patchBody());
    const lk = await u.post('/api/look', { prompt: 'x' });
    check(pt.json.billing.charged === 6 && lk.json.billing.charged === 10, '/api/patch 局部重做 6；/api/look 按文生图 10');
  }

  console.log('计费：局部重做走 /api/retouch（op: region）');
  {
    const u = await newUser(S, 'region_1');
    const n0 = imgCalls();
    const region = { x: 10, y: 20, w: 512, h: 384, imageWidth: 3000, imageHeight: 4000 };
    const ok = await u.post('/api/retouch', rtBody({ op: 'region', region, image: png(512, 384), tier: '4k', requestId: newId() }));
    check(ok.status === 200 && ok.json.billing.charged === 6, 'op: region + 合法区域 + 裁块 ≤ 1024：扣 6（不分档位）', ok.json.billing);
    const big = await u.post('/api/retouch', rtBody({ op: 'region', region, image: png(2048, 1536) }));
    const none = await u.post('/api/retouch', rtBody({ op: 'region' }));
    const outside = await u.post('/api/retouch', rtBody({ op: 'region', region: { x: 0, y: 0, w: 100, h: 100, imageWidth: 50, imageHeight: 50 } }));
    check([big, none, outside].every((r) => r.status === 400 && r.json.error.code === 'bad_region_op' && r.json.error.message === '局部重做只接受不超过 1024 像素的裁块'),
      '整图冒充局部重做、缺 region、region 越界 → 400 bad_region_op', [big, none, outside].map((r) => r.json?.error?.code));
    check(imgCalls() - n0 === 1 && (await credits(u)).total === 94, '被拒的不调上游、不扣');
    const mr = await u.post('/api/retouch', rtBody({ op: 'mretouch_standard' }));
    check(mr.status === 200, 'op 是 mretouch_* 时不要求 region');
    const hold = db.prepare("SELECT tier FROM holds WHERE user_id = ? AND op = 'region'").get(u.user.id);
    check(hold.tier === '-', 'region 的冻结记录档位记 -');
  }

  console.log('计费：积分不够 402、失败退回');
  {
    const u = await newUser(S, 'gina_1');
    await admin.post(`/api/admin/users/${u.user.id}/credits`, { delta: -95, wallet: 'gift', note: '测试' });
    const n0 = imgCalls();
    const r = await u.post('/api/generate', genBody());
    check(r.status === 402 && r.json.error.code === 'insufficient_credits' && r.json.error.need === 10 && r.json.error.balance === 5 && imgCalls() === n0,
      '余额 5、要 10：402 insufficient_credits 带 need / balance，不调上游', r.json.error);
    const rr = await u.post('/api/retouch', rtBody({ requestId: newId() }));
    check(rr.status === 402 && imgCalls() === n0, '带 requestId 的模型修图同样 402，不调上游');
    await admin.post(`/api/admin/users/${u.user.id}/credits`, { delta: 95, wallet: 'gift' });
    fake.mode = 'http500';
    const f = await u.post('/api/generate', genBody());
    const c1 = await credits(u);
    const led = (await u.get('/api/me/ledger')).json.items;
    check(f.status === 502 && c1.total === 100 && led[0].kind === 'refund' && led[0].delta === 10 && led[1].kind === 'spend' && led[1].delta === -10,
      '上游失败：全额退回，流水里先 spend 后 refund', [f.status, c1.total, led[0].kind]);
    const fr = await u.post('/api/retouch', rtBody({ requestId: newId() }));
    check(fr.status === 502 && (await credits(u)).total === 100, '带 requestId 的失败同样退回');
    fake.mode = 'ok';
  }

  console.log('计费：resume、挂接不重复扣');
  {
    const u = await newUser(S, 'hank_1');
    fake.mode = 'ok';
    const rid = newId();
    const a = await u.post('/api/retouch', rtBody({ requestId: rid, op: 'mretouch_refined' }));
    const b = await u.post('/api/retouch', { requestId: rid, resume: true, consent: true });
    const c = await u.post('/api/retouch', rtBody({ requestId: rid, op: 'mretouch_refined' }));
    check(a.json.billing.charged === 15 && b.status === 200 && b.json.replayed === true && b.json.billing.charged === 15 && b.json.billing.balance === 85 && c.json.replayed === true
      && (await credits(u)).total === 85, 'resume 与同 id 重发：取回结果，不再扣（billing.balance 是现在的余额）', [a.json.billing, b.json.billing]);
    fake.mode = 'slow'; fake.delay = 600;
    const n0 = imgCalls();
    const rid2 = newId();
    const [x, y] = await Promise.all([u.post('/api/retouch', rtBody({ requestId: rid2 })), (async () => { await sleep(120); return u.post('/api/retouch', rtBody({ requestId: rid2 })); })()]);
    check(x.status === 200 && y.status === 200 && y.json.replayed === true && imgCalls() - n0 === 1 && (await credits(u)).total === 75, '挂接进行中的同一 requestId：只调一次上游、只扣一次', [imgCalls() - n0]);
    const spends = db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE request_id = ? AND kind = 'spend'").get(rid2).n;
    check(spends === 1, '流水里这个 requestId 只有一条 spend');
    const other = await newUser(S, 'hank_2');
    const steal = await other.post('/api/retouch', { requestId: rid, resume: true, consent: true });
    check(steal.status === 404 && steal.json.error.code === 'request_unknown', '记录绑定账号：别的账号取回看到 404');
    const moved = client(S);
    await moved.post('/api/auth/login', { username: 'hank_1', password: 'Passw0rd-x' });
    const fromNewIp = await moved.post('/api/retouch', { requestId: rid, resume: true, consent: true });
    check(fromNewIp.status === 200, '同一账号换了网络（IP）照样取回');
    fake.mode = 'ok';
  }

  console.log('计费：取消');
  {
    const u = await newUser(S, 'ivy_1');
    fake.mode = 'slow'; fake.delay = 1500;
    const rid = newId();
    const pending = u.post('/api/retouch', rtBody({ requestId: rid }));
    await sleep(250);
    const cc = await u.post('/api/retouch/cancel', { requestId: rid });
    const res = await pending;
    check(cc.status === 200 && cc.json.cancelled === true && cc.json.billing.charged === 10 && cc.json.billing.balance === 90 && res.status === 499,
      '已发给上游再取消：照扣（cancel 回 billing.charged 10）', cc.json);
    await sleep(100);
    const h = db.prepare('SELECT status FROM holds WHERE request_id = ?').get(rid);
    const led = (await u.get('/api/me/ledger')).json.items;
    check(h.status === 'settled' && !led.some((l) => l.kind === 'refund') && (await credits(u)).total === 90, '取消后冻结记为已结算，没有退回流水');
    const rid2 = newId();
    const c2 = await u.post('/api/retouch/cancel', { requestId: rid2 });
    const g2 = await u.post('/api/retouch', rtBody({ requestId: rid2 }));
    check(c2.json.cancelled === false && g2.status === 409 && g2.json.error.code === 'request_cancelled' && (await credits(u)).total === 90 && !db.prepare('SELECT 1 AS x FROM holds WHERE request_id = ?').get(rid2),
      '取消先到、请求还没发出：不冻结、不扣、不调上游', [g2.status]);
    fake.mode = 'ok';
  }

  console.log('计费：断线后上游跑完照常结算 / 失败照常退回');
  {
    const u = await newUser(S, 'jack_1');
    fake.mode = 'slow'; fake.delay = 800;
    const rid = newId();
    const r = await u.req('POST', '/api/retouch', rtBody({ requestId: rid }), {}, 200);
    check(r.aborted === true, '客户端 200 ms 后断开');
    const settled = await until(() => db.prepare('SELECT status FROM holds WHERE request_id = ?').get(rid)?.status === 'settled', 4000);
    const back = await u.post('/api/retouch', { requestId: rid, resume: true, consent: true });
    check(settled && back.status === 200 && back.json.billing.charged === 10 && (await credits(u)).total === 90, '断线后上游跑完：照常结算，resume 取回不再扣');
    fake.mode = 'slow500';
    const rid2 = newId();
    await u.req('POST', '/api/retouch', rtBody({ requestId: rid2 }), {}, 200);
    const refunded = await until(() => db.prepare('SELECT status FROM holds WHERE request_id = ?').get(rid2)?.status === 'refunded', 4000);
    check(refunded && (await credits(u)).total === 90, '断线后上游失败：照常退回');
    fake.mode = 'slow'; fake.delay = 800;
    const rid3 = newId();
    await u.req('POST', '/api/generate', genBody({ requestId: rid3 }), {}, 200);
    const r3 = await until(() => db.prepare('SELECT status FROM holds WHERE request_id = ?').get(rid3)?.status === 'refunded', 3000);
    check(r3 && (await credits(u)).total === 90, '不带幂等的 generate 断线：上游随之中断，退回');
    fake.mode = 'ok';
  }

  console.log('计费：同时出图数');
  {
    const u = await newUser(S, 'kate_1');
    fake.mode = 'slow'; fake.delay = 700;
    const first = u.post('/api/generate', genBody());
    const rest = [0, 1, 2].map(() => u.post('/api/generate', genBody()));
    await sleep(150);
    const fifth = await u.post('/api/generate', genBody());
    const rs = await Promise.all([first, ...rest]);
    check(rs.every((r) => r.status === 200) && fifth.status === 429 && fifth.json.error.code === 'too_many_running' && fifth.json.error.limit === 4, '免费档同时 4 张，第 5 张 429 too_many_running', { ok: rs.map((r) => r.status), fifth: fifth.json.error });
    check((await credits(u)).total === 60, '被拒的不扣，四张照常扣 40');
    const after = await u.post('/api/generate', genBody());
    check(after.status === 200, '前一张出完后可以再出');
    await admin.post(`/api/admin/users/${u.user.id}/plan`, { plan: 'pro' });
    const batch = [0, 1, 2, 3].map(() => u.post('/api/generate', genBody()));
    await sleep(150);
    const extra = await u.post('/api/retouch', rtBody({ requestId: newId() }));
    const rs2 = await Promise.all(batch);
    check(rs2.every((r) => r.status === 200) && extra.status === 429 && extra.json.error.limit === 4, '专业档同时 4 张，第 5 张 429', rs2.map((r) => r.status).concat(extra.status));
    fake.mode = 'ok';
  }

  console.log('积分：扣款顺序、过期清零');
  {
    const u = await newUser(S, 'liam_1');
    const uid = u.user.id;
    await admin.post(`/api/admin/users/${uid}/plan`, { plan: 'lite' });
    await admin.post(`/api/admin/users/${uid}/credits`, { delta: 50, wallet: 'pack', note: '测试加油包' });
    db.prepare("UPDATE wallets SET balance = 5 WHERE user_id = ? AND kind = 'plan'").run(uid);   // 直接改库（不记流水）
    const c0 = await credits(u);
    const tamperedAt = db.prepare('SELECT MAX(id) AS m FROM ledger WHERE user_id = ?').get(uid).m;
    check(c0.plan === 5 && c0.pack === 50 && c0.gift === 100 && c0.total === 155, '三个钱包：plan 5 / pack 50 / gift 100', c0);
    await u.post('/api/generate', genBody());
    const c1 = await credits(u);
    check(c1.plan === 0 && c1.pack === 45 && c1.gift === 100, '扣 10：先扣套餐 5，再扣加油包 5，赠送不动', c1);
    // 两个赠送钱包：到期早的先扣；加油包过期后跳过
    await admin.post(`/api/admin/users/${uid}/credits`, { delta: 30, wallet: 'gift' });
    const gifts = db.prepare("SELECT id, balance FROM wallets WHERE user_id = ? AND kind = 'gift' ORDER BY id").all(uid);
    db.prepare('UPDATE wallets SET expires_at = ? WHERE id = ?').run(Date.now() + 5 * DAY, gifts[1].id);   // 新加的 30 更早到期
    const before = (await u.get('/api/me/ledger')).json.items[0].id;
    db.prepare("UPDATE wallets SET expires_at = ? WHERE user_id = ? AND kind = 'pack'").run(Date.now() - 1000, uid);
    await u.post('/api/generate', genBody());
    const after = db.prepare("SELECT id, balance FROM wallets WHERE user_id = ? AND kind = 'gift' ORDER BY id").all(uid);
    const c2 = await credits(u);
    check(after[1].balance === 20 && after[0].balance === 100 && c2.pack === 0 && c2.total === 120, '跳过过期的加油包；两个赠送钱包先扣到期早的', after.map((w) => w.balance));
    const led = (await u.get('/api/me/ledger')).json.items.filter((l) => l.id > before);
    const exp = led.find((l) => l.kind === 'expire');
    check(exp && exp.delta === -45 && /加油包积分到期清零/.test(exp.note), '过期的加油包记一条 expire -45', exp);
    check(c2.nextExpire && c2.nextExpire.amount === 20 && Math.abs(c2.nextExpire.at - (Date.now() + 5 * DAY)) < 60000, 'nextExpire 是最早到期的那一笔', c2.nextExpire);
    // 流水的 balanceAfter 前后接得上
    // 从改库那一刻的余额（155）往后接
    const all = db.prepare('SELECT delta, balance_after FROM ledger WHERE user_id = ? AND id > ? ORDER BY id').all(uid, tamperedAt);
    let runBal = c0.total, chain = all.length > 3;
    for (const l of all) { runBal += l.delta; if (runBal !== l.balance_after) chain = false; }
    check(chain && runBal === 120, '流水逐条累加等于 balanceAfter，最后等于余额', runBal);
  }

  console.log('套餐：周期到期、升级、降级');
  {
    const u = await newUser(S, 'mona_1');
    const uid = u.user.id;
    const o1 = await u.post('/api/orders', { item: 'plan:lite' });
    await admin.post(`/api/admin/orders/${o1.json.order.no}/paid`, { note: '微信转账' });
    let me = (await u.get('/api/me')).json.user;
    check(me.plan.id === 'lite' && me.credits.plan === 600 && Math.abs(me.plan.periodEnd - (Date.now() + 30 * DAY)) < 60000 && JSON.stringify(me.limits) === '{"concurrency":4,"batchMax":20}',
      '订单收款后：轻享立即开通，30 天周期，套餐钱包 600，限制随档位', me.plan);
    await u.post('/api/generate', genBody());
    const o2 = await u.post('/api/orders', { item: 'plan:pro' });
    await admin.post(`/api/admin/orders/${o2.json.order.no}/paid`, {});
    me = (await u.get('/api/me')).json.user;
    check(me.plan.id === 'pro' && me.credits.plan === 2000 && me.credits.gift === 100 && me.plan.next === null, '升级立即生效：专业 2000，旧周期剩余 590 作废，赠送不动', me.credits);
    const voided = db.prepare("SELECT delta, note FROM ledger WHERE user_id = ? AND kind = 'expire' ORDER BY id DESC").get(uid);
    check(voided && voided.delta === -590 && /作废/.test(voided.note), '升级时旧套餐积分作废记一条 expire -590', voided);
    const endPro = me.plan.periodEnd;
    const o3 = await u.post('/api/orders', { item: 'plan:lite' });
    await admin.post(`/api/admin/orders/${o3.json.order.no}/paid`, {});
    me = (await u.get('/api/me')).json.user;
    check(me.plan.id === 'pro' && me.plan.next === 'lite' && me.credits.plan === 2000 && me.plan.periodEnd === endPro, '降级：当前周期不动，plan.next = lite');
    db.prepare('UPDATE users SET plan_period_end = ? WHERE id = ?').run(Date.now() - 1000, uid);
    const oldEnd = db.prepare('SELECT plan_period_end AS e FROM users WHERE id = ?').get(uid).e;
    me = (await u.get('/api/me')).json.user;
    check(me.plan.id === 'lite' && me.plan.next === null && me.credits.plan === 600 && me.plan.periodEnd === oldEnd + 30 * DAY, '周期到期：降级生效，新周期接着旧周期末，套餐钱包重置 600', me.plan);
    db.prepare('UPDATE users SET plan_period_end = ? WHERE id = ?').run(Date.now() - 1000, uid);
    me = (await u.get('/api/me')).json.user;
    const led = (await u.get('/api/me/ledger')).json.items;
    check(me.plan.id === 'free' && me.plan.periodEnd === null && me.credits.plan === 0 && me.credits.gift === 100 && led.some((l) => l.kind === 'expire' && l.delta === -600) && led.some((l) => l.kind === 'plan_reset'),
      '到期没续：回到免费，套餐积分清零记流水，赠送积分不动', me.credits);
    // 每小时的清扫同样能结（这里不等一小时：直接看下一次请求）
    const stillFree = db.prepare('SELECT plan FROM users WHERE id = ?').get(uid).plan;
    check(stillFree === 'free', '库里档位已回到 free');
  }

  console.log('订单');
  {
    const u = await newUser(S, 'nina_1', { currency: 'JPY' });
    const a = await u.post('/api/orders', { item: 'plan:pro' });
    const b = await u.post('/api/orders', { item: 'pack:m', currency: 'CNY' });
    check(a.status === 200 && /^XH\d{14}$/.test(a.json.order.no) && a.json.order.currency === 'JPY' && a.json.order.amount === 2480 && a.json.order.status === 'pending'
      && a.json.order.itemName === '专业 Pro 月度套餐' && a.json.payment.enabled === false && /联系管理员/.test(a.json.payment.message),
      '下单：订单号 XH+日期+6 位，默认账户币种（JPY 2480），pending，payment.enabled=false', a.json.order);
    check(b.json.order.currency === 'CNY' && b.json.order.amount === 8900 && JSON.stringify(Object.keys(b.json.order)) === JSON.stringify(['no', 'item', 'itemName', 'currency', 'amount', 'status', 'createdAt', 'paidAt']),
      '指定币种 CNY：加油包·中 8900 分；字段与 Order 一致', b.json.order);
    const bad = await u.post('/api/orders', { item: 'plan:free' });
    const bad2 = await u.post('/api/orders', { item: 'pack:xl' });
    const bad3 = await u.post('/api/orders', { item: 'pack:s', currency: 'USD' });
    check(bad.status === 400 && bad2.status === 400 && bad3.status === 400, '免费档、不存在的东西、不支持的币种都 400');
    const mine = await u.get('/api/me/orders');
    check(mine.json.items.length === 2 && mine.json.items[0].no === b.json.order.no, '我的订单：新的在前');
    const other = await newUser(S, 'nina_2');
    const steal = await other.post('/api/orders/cancel', { no: a.json.order.no });
    const cancel = await u.post('/api/orders/cancel', { no: a.json.order.no });
    const again = await u.post('/api/orders/cancel', { no: a.json.order.no });
    check(steal.status === 404 && cancel.json.order.status === 'cancelled' && again.status === 409, '只能取消自己的 pending 订单', [steal.status, cancel.status, again.status]);
    const paidCancelled = await admin.post(`/api/admin/orders/${a.json.order.no}/paid`, {});
    check(paidCancelled.status === 409 && paidCancelled.json.error.code === 'order_not_pending', '已取消的订单不能标已收款');
    const p1 = await admin.post(`/api/admin/orders/${b.json.order.no}/paid`, { note: '支付宝' });
    const c1 = await credits(u);
    const p2 = await admin.post(`/api/admin/orders/${b.json.order.no}/paid`, { note: '又点了一次' });
    const c2 = await credits(u);
    check(p1.status === 200 && p1.json.granted === true && p1.json.order.status === 'paid' && p1.json.order.payNote === '支付宝' && c1.pack === 1000 && c1.total === 1100,
      '加油包订单收款：pack 钱包 +1000', c1);
    check(p2.status === 200 && p2.json.granted === false && c2.total === 1100, '重复标记已收款：幂等，不再发放', p2.json.granted);
    const w = db.prepare("SELECT expires_at FROM wallets WHERE user_id = ? AND kind = 'pack'").get(u.user.id);
    check(Math.abs(w.expires_at - (Date.now() + 365 * DAY)) < 60000, '加油包 365 天有效');
    const led = (await u.get('/api/me/ledger')).json.items[0];
    check(led.kind === 'pack' && led.delta === 1000 && led.orderNo === b.json.order.no, '流水记 pack，带订单号', led);
    const o = await u.post('/api/orders', { item: 'pack:s' });
    const ac = await admin.post(`/api/admin/orders/${o.json.order.no}/cancel`, {});
    check(ac.json.order.status === 'cancelled', '管理员取消订单');
    const nf = await admin.post('/api/admin/orders/XH00000000000000/paid', {});
    check(nf.status === 404, '没有的订单 404');
    const ol = await admin.get('/api/admin/orders?status=paid');
    const oq = await admin.get(`/api/admin/orders?q=nina_1`);
    check(ol.json.items.every((x) => x.status === 'paid') && ol.json.items.some((x) => x.no === b.json.order.no) && oq.json.items.length === 3 && oq.json.items.every((x) => x.username === 'nina_1'),
      '管理员订单列表：按状态、按用户名筛', [ol.json.items.length, oq.json.items.length]);
  }

  console.log('管理接口');
  {
    const u = await newUser(S, 'oscar_1', { email: 'oscar@example.com' });
    const uid = u.user.id;
    const list = await admin.get('/api/admin/users?q=oscar');
    const row = list.json.items[0];
    check(list.json.items.length === 1 && row.id === uid && row.balance === 100 && row.email === 'oscar@example.com' && row.disabled === false && row.plan === 'free',
      '用户列表：按用户名 / 邮箱搜', row);
    check(['id', 'username', 'nickname', 'email', 'role', 'plan', 'periodEnd', 'balance', 'createdAt', 'lastLoginAt', 'disabled'].every((k) => k in row), '列表行含方案 5.4 列出的字段');
    const roleA = await admin.get('/api/admin/users?role=admin');
    check(roleA.json.items.length === 1 && roleA.json.items[0].username === BOSS, '按角色筛');
    const p1 = await admin.get('/api/admin/users?limit=3');
    const p2 = await admin.get(`/api/admin/users?limit=3&cursor=${p1.json.next}`);
    check(p1.json.items.length === 3 && p2.json.items.length === 3 && p2.json.items[0].id < p1.json.items[2].id, '分页：cursor / next');
    const add = await admin.post(`/api/admin/users/${uid}/credits`, { delta: 500, wallet: 'gift', note: '活动赠送' });
    check(add.status === 200 && add.json.user.credits.total === 600 && add.json.user.credits.gift === 600, '加 500 积分（gift）');
    const sub = await admin.post(`/api/admin/users/${uid}/credits`, { delta: -650, wallet: 'gift' });
    const sub2 = await admin.post(`/api/admin/users/${uid}/credits`, { delta: -10, wallet: 'pack' });
    const badW = await admin.post(`/api/admin/users/${uid}/credits`, { delta: 10, wallet: 'plan' });
    const badD = await admin.post(`/api/admin/users/${uid}/credits`, { delta: 1.5, wallet: 'gift' });
    check(sub.status === 400 && sub.json.error.code === 'insufficient_wallet' && sub2.status === 400 && badW.status === 400 && badD.status === 400, '扣不能扣成负数；wallet / delta 不合法 400');
    const adj = db.prepare("SELECT kind, delta, note, actor_id FROM ledger WHERE user_id = ? ORDER BY id DESC").get(uid);
    check(adj.kind === 'admin_adjust' && adj.delta === 500 && adj.note === '活动赠送' && adj.actor_id === db.prepare('SELECT id FROM users WHERE username = ?').get(BOSS).id,
      '流水记 admin_adjust，带操作的管理员 id', adj);
    const pl = await admin.post(`/api/admin/users/${uid}/plan`, { plan: 'studio', periodDays: 7, note: '试用' });
    check(pl.json.user.plan === 'studio' && Math.abs(pl.json.user.periodEnd - (Date.now() + 7 * DAY)) < 60000 && pl.json.user.credits.plan === 6000 && pl.json.user.limits.concurrency === 4,
      '直接开影楼 7 天：立即生效，套餐积分 6000', pl.json.user.limits);
    const down = await admin.post(`/api/admin/users/${uid}/plan`, { plan: 'lite' });
    check(down.json.user.plan === 'lite' && down.json.user.credits.plan === 600, '管理员改档立即生效（含降级）');
    const free = await admin.post(`/api/admin/users/${uid}/plan`, { plan: 'free' });
    check(free.json.user.plan === 'free' && free.json.user.credits.plan === 0 && free.json.user.periodEnd === null, '改回免费：套餐积分清零');
    const badP = await admin.post(`/api/admin/users/${uid}/plan`, { plan: 'gold' });
    const badDays = await admin.post(`/api/admin/users/${uid}/plan`, { plan: 'pro', periodDays: 0 });
    check(badP.status === 400 && badDays.status === 400, '不认识的档位、periodDays 不合法 400');
    const det = await admin.get(`/api/admin/users/${uid}`);
    check(det.status === 200 && det.json.user.id === uid && Array.isArray(det.json.ledger) && det.json.ledger.length > 3 && Array.isArray(det.json.orders), '用户详情：用户 + 最近流水 + 订单');
    const nf = await admin.get('/api/admin/users/999999');
    check(nf.status === 404, '没有的用户 404');
    const nick = await admin.post(`/api/admin/users/${uid}/update`, { nickname: '奥斯卡', note: 'VIP 客户' });
    check(nick.json.user.nickname === '奥斯卡' && nick.json.user.note === 'VIP 客户', '改昵称、备注');
    const mkAdmin = await admin.post(`/api/admin/users/${uid}/update`, { role: 'admin' });
    const mkBack = await admin.post(`/api/admin/users/${uid}/update`, { role: 'user' });
    check(mkAdmin.json.user.role === 'admin' && mkBack.json.user.role === 'user', '设为管理员、再改回');
    const mkStaff = await admin.post(`/api/admin/users/${uid}/update`, { role: 'staff' });
    const meStaff = await u.get('/api/me');
    const staffAdmin = await u.get('/api/admin/users');
    const staffFilter = await admin.get('/api/admin/users?role=staff');
    check(mkStaff.json.user.role === 'staff' && meStaff.json.user.role === 'staff', '设为员工：角色写回并出现在自己的会话里');
    check(staffAdmin.status === 403 && staffAdmin.json.error.code === 'admin_required', '员工进不了管理后台');
    check(staffFilter.status === 200 && staffFilter.json.items.some((x) => x.id === uid), '按角色筛员工');
    await admin.post(`/api/admin/users/${uid}/update`, { role: 'user' });
    const bossId = db.prepare('SELECT id FROM users WHERE username = ?').get(BOSS).id;
    const selfDis = await admin.post(`/api/admin/users/${bossId}/update`, { disabled: true });
    const selfDemote = await admin.post(`/api/admin/users/${bossId}/update`, { role: 'user' });
    check(selfDis.status === 409 && selfDemote.status === 409 && selfDis.json.error.code === 'cannot_modify_self', '管理员不能禁用或降级自己');
    // 禁用即登出
    const second = client(S);
    await second.post('/api/auth/login', { username: 'oscar_1', password: 'Passw0rd-x' });
    const dis = await admin.post(`/api/admin/users/${uid}/update`, { disabled: true });
    const me1 = await u.get('/api/me');
    const me2 = await second.get('/api/me');
    const gen = await u.post('/api/generate', genBody());
    const login = await client(S).post('/api/auth/login', { username: 'oscar_1', password: 'Passw0rd-x' });
    check(dis.json.user.disabled === true && me1.json.user === null && me2.json.user === null && gen.status === 401 && login.status === 401 && login.json.error.message === '用户名或密码不对',
      '禁用：已有会话立即失效，不能再登录（提示与密码错一样）', [me1.json.user, gen.status, login.status]);
    check(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(uid).n === 0, '禁用时删掉该用户全部会话');
    const disList = await admin.get('/api/admin/users?disabled=1');
    check(disList.json.items.some((x) => x.id === uid) && disList.json.items.every((x) => x.disabled), '按禁用筛');
    await admin.post(`/api/admin/users/${uid}/update`, { disabled: false });
    // 重置密码
    const v = client(S);
    await v.post('/api/auth/login', { username: 'oscar_1', password: 'Passw0rd-x' });
    const weak = await admin.post(`/api/admin/users/${uid}/password`, { newPassword: 'short' });
    const rp = await admin.post(`/api/admin/users/${uid}/password`, { newPassword: 'Reset-pass-9' });
    const meV = await v.get('/api/me');
    const re = client(S);
    const rl = await re.post('/api/auth/login', { username: 'oscar_1', password: 'Reset-pass-9' });
    const blocked = await re.post('/api/generate', genBody());
    check(weak.status === 400 && rp.status === 200 && meV.json.user === null && rl.json.user.mustChangePassword === true && blocked.status === 403 && blocked.json.error.code === 'password_change_required',
      '重置密码：作废全部会话，下次登录强制改密码', [rp.status, blocked.status]);
    // 单价
    const gp = await admin.get('/api/admin/pricing');
    check(gp.json.pricing.length === 16 && gp.json.pricing.find((r) => r.op === 'region').tier === '-' && gp.json.pricing[0].opName === '文生图', '查单价：16 行，带 opName');
    const sp = await admin.post('/api/admin/pricing', { pricing: [{ op: 'txt2img', tier: '1k', credits: 20 }] });
    const sp0 = await admin.post('/api/admin/pricing', { pricing: [{ op: 'txt2img', tier: '1k', credits: 0 }] });
    const sp1 = await admin.post('/api/admin/pricing', { pricing: [{ op: 'txt2img', tier: '1k', credits: 1001 }] });
    const spx = await admin.post('/api/admin/pricing', { pricing: [{ op: 'nope', tier: '1k', credits: 5 }] });
    const spr = await admin.post('/api/admin/pricing', { pricing: [{ op: 'region', tier: '1k', credits: 5 }] });
    check(sp.status === 200 && sp.json.pricing.find((r) => r.op === 'txt2img' && r.tier === '1k').credits === 20 && [sp0, sp1, spx, spr].every((r) => r.status === 400), '改单价：1–1000 的整数，不存在的组合 400');
    const w = await newUser(S, 'price_1');
    const g = await w.post('/api/generate', genBody());
    const plans = await raw(S, 'GET', '/api/plans');
    check(g.json.billing.charged === 20 && plans.json.pricing.find((r) => r.op === 'txt2img' && r.tier === '1k').credits === 20, '改价后新请求按新价扣；/api/plans 同步');
    await admin.post('/api/admin/pricing', { pricing: [{ op: 'txt2img', tier: '1k', credits: 10 }] });
    // 注册开关
    const s0 = await admin.get('/api/admin/settings');
    const s1 = await admin.post('/api/admin/settings', { registrationOpen: false });
    const closed = await client(S).post('/api/auth/register', { username: 'late_1', password: 'Passw0rd-x' });
    const h = await raw(S, 'GET', '/api/health');
    await admin.post('/api/admin/settings', { registrationOpen: true });
    const reopened = await client(S).post('/api/auth/register', { username: 'late_1', password: 'Passw0rd-x' });
    check(s0.json.settings.registration === true && s1.json.settings.registrationOpen === false && closed.status === 403 && closed.json.error.code === 'registration_closed'
      && h.json.accounts.registration === false && reopened.status === 200, '后台关注册：注册 403 registration_closed，health 里 registration=false；重新打开恢复');
    const badS = await admin.post('/api/admin/settings', { registrationOpen: 'no' });
    check(badS.status === 400, 'registrationOpen 必须是布尔');
  }

  console.log('套餐列表');
  {
    const p = await raw(S, 'GET', '/api/plans');
    const ids = p.json.plans.map((x) => x.id).join(',');
    const lite = p.json.plans.find((x) => x.id === 'lite');
    const studio = p.json.plans.find((x) => x.id === 'studio');
    check(p.status === 200 && ids === 'free,lite,pro,studio' && lite.price.CNY === 4900 && lite.price.JPY === 980 && studio.price.JPY === 5980 && studio.limits.batchMax === 200 && lite.credits === 600,
      '/api/plans 不登录可看：四档，价格 CNY 分 / JPY 元', lite);
    check(p.json.packs.map((x) => `${x.id}:${x.credits}:${x.price.CNY}:${x.price.JPY}:${x.validDays}`).join(' ') === 's:300:2900:600:365 m:1000:8900:1800:365 l:3000:23900:4800:365', '加油包三档', p.json.packs);
    check(p.json.pricing.length === 16 && p.json.payment.enabled === false, '附单价表与 payment');
  }

  console.log('统计');
  {
    const st = await admin.get('/api/admin/stats?days=30');
    const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    const settled = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS s FROM holds WHERE status = 'settled'").get();
    const pending = db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending'").get().n;
    const byOp = db.prepare("SELECT op, COUNT(*) AS n FROM holds WHERE status = 'settled' GROUP BY op").all();
    const today = st.json.daily[st.json.daily.length - 1];
    const live = db.prepare("SELECT plan, COUNT(*) AS n FROM users WHERE plan != 'free' AND plan_period_end > ? GROUP BY plan").all(Date.now());
    check(st.status === 200 && st.json.daily.length === 30 && st.json.totals.users === users && st.json.totals.registrations === users && today.registrations === users,
      '统计：30 天，注册数与库里一致', st.json.totals);
    check(st.json.totals.images === settled.n && st.json.totals.credits === settled.s && today.images === settled.n && today.credits === settled.s,
      '统计：出图数、消耗积分与已结算的冻结一致', [st.json.totals.images, settled.n, st.json.totals.credits, settled.s]);
    check(byOp.every((r) => st.json.imagesByOp[r.op] === r.n) && pending === st.json.pendingOrders, '统计：按操作的出图数、待处理订单数', st.json.imagesByOp);
    const sumPlans = Object.values(st.json.planCounts).reduce((a, b) => a + b, 0);
    check(sumPlans === users && live.every((r) => st.json.planCounts[r.plan] === r.n), '统计：各档位人数加起来等于用户数', st.json.planCounts);
    const bad = await admin.get('/api/admin/stats?days=0');
    check(bad.status === 400, 'days 不合法 400');
  }

  console.log('会话续期与过期');
  {
    const u = await newUser(S, 'sess_1');
    const h = crypto.createHash('sha256').update(u.cookie.split('=')[1]).digest('hex');
    const m0 = await u.get('/api/me');
    check(!m0.headers['set-cookie'], '刚登录：不到 1 天不续期、不重发 Cookie');
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(Date.now() + 28 * DAY, h);
    const m1 = await u.get('/api/me');
    const exp = db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(h).expires_at;
    check(m1.json.user && /Max-Age=2592000/.test(m1.headers['set-cookie']?.[0] || '') && Math.abs(exp - (Date.now() + 30 * DAY)) < 60000, '上次续期超过 1 天：滑动续期 30 天并重发 Cookie');
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(Date.now() - 1, h);
    const m2 = await u.get('/api/me');
    check(m2.json.user === null && !db.prepare('SELECT 1 AS x FROM sessions WHERE token_hash = ?').get(h), '过期的会话当作没登录，并从库里删掉');
  }

  console.log('日志');
  {
    check(!S.out.includes('Passw0rd') && !S.out.includes(BOSS_PW2) && !S.out.includes('Reset-pass-9') && !/xh_session=/.test(S.out) && !S.out.includes(KEY), '日志里没有密码、会话 Cookie、密钥');
    check(/"path":"\/api\/admin\/users\/:id\/credits"/.test(S.out) && !/"path":"\/api\/admin\/users\/\d+/.test(S.out), '带参数的路径在日志里记模板，不记 id');
    check(/"note":"register uid=\d+"/.test(S.out) && /"note":"login_failed"/.test(S.out) && !/"note":"[^"]*bob_1/.test(S.out), '账号日志只记用户 id，不记用户名');
  }

  // ===================================================================
  console.log('重启：残留冻结退回、管理员引导只建一次');
  {
    const u = await newUser(S, 'restart_1');
    fake.mode = 'slow'; fake.delay = 4000;
    const rid = newId();
    u.req('POST', '/api/retouch', rtBody({ requestId: rid }));
    const held = await until(() => db.prepare('SELECT status FROM holds WHERE request_id = ?').get(rid)?.status === 'held', 3000);
    check(held, '上游还在跑：冻结状态 held');
    S.child.kill('SIGKILL'); await waitExit(S, 5000);
    const S2 = await startServer({ XH_DB_FILE: DBF, XH_BOOTSTRAP_ADMIN_USER: BOSS, XH_BOOTSTRAP_ADMIN_PASSWORD: 'Other-pass-77' });
    const h = db.prepare('SELECT status FROM holds WHERE request_id = ?').get(rid);
    const led = db.prepare("SELECT kind, delta, note FROM ledger WHERE request_id = ? ORDER BY id DESC").get(rid);
    check(h.status === 'refunded' && led.kind === 'refund' && led.delta === 10 && led.note === '服务重启，退回未完成的冻结' && /"refundedOnBoot":1/.test(S2.out),
      '重启后残留的 held 一律退回，流水 note「服务重启，退回未完成的冻结」', led);
    check(!S2.out.includes('已创建管理员') && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n === 1, '已有管理员：不再创建');
    const oldPw = await client(S2).post('/api/auth/login', { username: BOSS, password: BOSS_PW2 });
    const newPw = await client(S2).post('/api/auth/login', { username: BOSS, password: 'Other-pass-77' });
    check(oldPw.status === 200 && newPw.status === 401, '不覆盖管理员密码');
    const u2 = client(S2);
    await u2.post('/api/auth/login', { username: 'restart_1', password: 'Passw0rd-x' });
    fake.mode = 'ok';
    const reuse = await u2.post('/api/retouch', rtBody({ requestId: rid }));
    check(reuse.status === 409 && reuse.json.error.code === 'request_conflict' && (await credits(u2)).total === 100, '重启后（内存记录没了）再用同一个 requestId：409，不重复冻结');
    const sess = await raw(S2, 'GET', '/api/me', undefined, { Cookie: alice.cookie });
    check(sess.json.user?.username === 'Alice_01', '会话存在库里，重启后照样有效');
    await stop(S2);
  }

  console.log('管理员引导：用户名被占用、XH_REGISTRATION=closed');
  {
    const f = join(WORK, 'occupied.db');
    const A = await startServer({ XH_DB_FILE: f, XH_REGISTRATION: 'closed' });
    const h = await raw(A, 'GET', '/api/health');
    const r = await client(A).post('/api/auth/register', { username: 'chief_1', password: 'Passw0rd-x' });
    check(h.json.accounts.registration === false && r.status === 403 && r.json.error.code === 'registration_closed', 'XH_REGISTRATION=closed：注册 403，health 里 registration=false');
    await stop(A);
    const d = openDb(f);
    d.prepare("INSERT INTO users(username, username_key, nickname, pass_hash, pass_salt, created_at) VALUES('chief_1','chief_1','c','00','00',?)").run(Date.now());
    d.close();
    const B = await startServer({ XH_DB_FILE: f, XH_BOOTSTRAP_ADMIN_USER: 'Chief_1', XH_BOOTSTRAP_ADMIN_PASSWORD: 'Chief-pass-1' });
    const d2 = openDb(f);
    const admins = d2.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
    d2.close();
    check(admins === 0 && B.out.includes('已被普通账号占用') && !B.out.includes('Chief-pass-1'), '引导的用户名被普通账号占用：不提升它，记一行说明');
    await stop(B);
    const C = await startServer({ XH_DB_FILE: join(WORK, 'weak.db'), XH_BOOTSTRAP_ADMIN_USER: 'weakboss', XH_BOOTSTRAP_ADMIN_PASSWORD: 'short' });
    check(C.out.includes('管理员引导没有执行') && !C.out.includes('"short"'), '引导密码太弱：不建，服务照常启动');
    await stop(C);
  }

  console.log('XH_ACCOUNTS=0');
  {
    const f = join(WORK, 'off.db');
    const O = await startServer({ XH_ACCOUNTS: '0', XH_DB_FILE: f });
    fake.mode = 'ok';
    const h = await raw(O, 'GET', '/api/health');
    const g = await raw(O, 'POST', '/api/generate', genBody());
    const rt = await raw(O, 'POST', '/api/retouch', rtBody({ requestId: newId(), op: 'whatever' }));
    const me = await raw(O, 'GET', '/api/me');
    const reg = await raw(O, 'POST', '/api/auth/register', { username: 'x_user', password: 'Passw0rd-x' });
    const adm = await raw(O, 'GET', '/api/admin/users');
    const evil = await raw(O, 'POST', '/api/generate', genBody(), { Origin: 'https://evil.example' });
    check(JSON.stringify(h.json.accounts) === '{"enabled":false,"registration":false}' && h.json.version === '0.6.2', 'health：accounts { enabled: false, registration: false }');
    check(g.status === 200 && !('billing' in g.json) && rt.status === 200 && !('billing' in rt.json), '生图不需要登录、不计费、不看 op');
    check(me.status === 404 && reg.status === 404 && adm.status === 404, '账号接口都不存在（404）');
    check(evil.status === 200, '不做 Origin 校验（与 0.5.0 一样）');
    check(!existsSync(f) && /"accounts":"off"/.test(O.out), '不建数据库文件；启动日志 accounts off');
    await stop(O);
  }

  db.close();
  upstream.closeAllConnections?.();
  upstream.close();
  await sleep(200);
  rmSync(WORK, { recursive: true, force: true });
  console.log(`\n${pass} 项通过，${fail} 项未通过`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
