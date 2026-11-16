// 薄服务端测试：本机起假的 OpenAI 兼容上游（成功 / 超时 / 返回垃圾 / 500 / 404 / 401 / 连接被掐断），再起真服务指向它，逐条断言。
// 覆盖：advice / patch / look、文生图与带照片的 AI 生图（尺寸、比例写进提示词、主备自动切换、客户端断开时中断上游）、
// 管理鉴权与配置（保存即生效、密钥不回传、配置文件原子写）、测试连接、日志里没有密钥与提示词；
// 模型修图的幂等（requestId：并发挂接、断线后取回、留存期与条数 / 字节上限、取消、按 IP 绑定、日志只记 id 前 8 位）。
// 静态托管另见 tests/api/run-static.cjs。
// 用法：node tests/api/run-api.cjs（npm run test:api）。不需要网络、不需要第三方依赖。失败退出码 1。
const http = require('node:http');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const SERVER = join(__dirname, '../../apps/api/server.mjs');
const KEY = 'sk-test-SECRET-0123456789abcdef';
const KEY2 = 'sk-backup-SECRET-fedcba9876543210';
const ADMIN_TOKEN = 'adm-TOKEN-SECRET-5566778899';
/** 配置文件放这个临时目录，跑完删除 */
const WORK = join(__dirname, '../../tmp', `api-test-${process.pid}`);
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
let cfgSeq = 0;

let pass = 0, fail = 0;
function check(ok, what, detail) {
  if (ok) pass++; else fail++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail !== undefined ? `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

// ---------- 测试图片：真 PNG（zlib 压缩的灰图）与只有 SOF 头的 JPEG ----------
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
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
  const buf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  return 'data:image/png;base64,' + buf.toString('base64');
}
function jpeg(w, h, pad = 2000) {
  // SOI、APP0、SOF0（只有头，够服务端读尺寸）、一段填充的 COM、EOI
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  const com = Buffer.concat([Buffer.from([0xff, 0xfe, (pad + 2) >> 8, (pad + 2) & 255]), Buffer.alloc(pad, 0x41)]);
  return 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, com, Buffer.from([0xff, 0xd9])]).toString('base64');
}

// ---------- 假上游（可以起多个：主、备各一个）----------
const TINY_PNG_B64 = png(4, 4).split(',')[1];
function makeFake(secret) {
  const state = { mode: 'ok', calls: [], lastAuth: null, closed: 0, image: TINY_PNG_B64, delay: 400, models: ['gpt-image-2.6-sunburst', 'other-model'] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    // 没回应完连接就被对方关掉（服务端中断了上游请求）
    res.on('close', () => { if (!res.writableFinished) state.closed++; });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      state.calls.push({ path: req.url, method: req.method, ct: req.headers['content-type'] || '', size: body.length, body });
      state.lastAuth = req.headers.authorization;
      const send = (status, obj) => { const b = typeof obj === 'string' ? obj : JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(b); };
      if (state.mode === 'timeout') return;   // 不回应，等服务端超时
      if (state.mode === 'http500') return send(500, { error: { message: `upstream exploded, key=${secret}` } });
      if (state.mode === 'http401') return send(401, { error: { message: `invalid api key ${secret}` } });
      if (state.mode === 'http404') return send(404, { error: { message: `model not found; echo Authorization: Bearer ${secret}; img=${TINY_PNG_B64}${'QUJD'.repeat(20)}` } });
      if (state.mode === 'reset') return req.socket.destroy();   // 连接中途被掐断（模拟中转站/防火墙断开长连接）
      if (req.url === '/v1/chat/completions') {
        if (state.mode === 'garbage') return send(200, { choices: [{ message: { content: 'This photo looks great! I would brighten it a bit.' } }] });
        if (state.mode === 'notjson') return send(200, '<html>502 Bad Gateway</html>');
        const content = '```json\n' + JSON.stringify({ light: 0.75, even: 0.6, look: 'film', scene: 'portrait', confidence: 0.8, reason: '眼窝偏暗', evil: 'drop me', fieldConfidence: { look: 0.5, bogus: 3 } }) + '\n```';
        return send(200, { choices: [{ message: { content } }] });
      }
      if (req.url === '/v1/images/edits' || req.url === '/v1/images/generations') {
        const image = state.image;
        // slow：等 state.delay 毫秒再出图（用来测进行中挂接、断开、取消）
        if (state.mode === 'slow') return setTimeout(() => { if (!res.destroyed) send(200, { data: [{ b64_json: image }] }); }, state.delay);
        return send(200, { data: [{ b64_json: image }], size: 'ignored' });
      }
      if (req.url === '/v1/models' && req.method === 'GET') {
        if (state.mode === 'models-html') return send(200, '<html>welcome</html>');
        return send(200, { object: 'list', data: state.models.map((id) => ({ id, object: 'model' })) });
      }
      send(404, { error: 'nope' });
    });
  });
  return { server, state };
}
const { server: upstream, state: fake } = makeFake(KEY);
const { server: upstream2, state: fake2 } = makeFake(KEY2);

// ---------- 起真服务 ----------
/** ipc 为真时带一条 IPC 通道：Windows 收不到 SIGTERM，优雅退出改由父进程发 'shutdown' 触发 */
function startServer(env, ipc = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: { PATH: process.env.PATH, PORT: '0', XH_ACCOUNTS: '0', XH_CONFIG_FILE: join(WORK, `config-${++cfgSeq}.json`), ...env },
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
/** 请它优雅退出 */
function term(st) {
  if (process.platform === 'win32' && st.child.connected) st.child.send('shutdown');
  else st.child.kill('SIGTERM');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logLines = (st) => st.out.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

/** 原样发请求：可以自己写 Host 头，也可以中途断开。返回 { status, json, text }；abortAfterMs 到点后销毁连接，返回 { aborted: true } */
function rawReq(st, method, path, body, headers = {}, abortAfterMs = 0) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port: st.port, method, path, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    r.on('error', () => resolve({ aborted: true }));
    if (data) r.write(data);
    r.end();
    if (abortAfterMs) setTimeout(() => r.destroy(), abortAfterMs);
  });
}

async function req(st, method, path, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    if (!('Content-Type' in init.headers)) init.headers['Content-Type'] = 'application/json';
  }
  const t = Date.now();
  const r = await fetch(`http://127.0.0.1:${st.port}${path}`, init);
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json, text, headers: r.headers, ms: Date.now() - t };
}

const waitExit = (st, ms) => new Promise((resolve) => {
  if (st.exitCode !== undefined) return resolve(st.exitCode);
  const t = setTimeout(() => resolve('timeout'), ms);
  st.child.on('exit', (c) => { clearTimeout(t); resolve(c); });
});

(async () => {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${upstream.address().port}/v1`;
  const preview = jpeg(768, 576);
  const facts = { hasFace: true, skinY: 0.227, blemishes: 3 };
  const recipe = { engine: '0.2', look: 'toukou', strength: 0.7, even: 0.7, blemish: 1, light: 0.6, glow: 0.3, scene: null };
  const region = { x: 0, y: 1200, w: 256, h: 256, imageWidth: 1280, imageHeight: 1707 };
  const patchBody = (extra) => ({ region, image: png(256, 256), mask: png(256, 256, 255), prompt: '把衣服上的褶皱抚平', ...extra });

  // ===== 1. 没有密钥 =====
  console.log('没有密钥');
  const a = await startServer({ XH_API_BASE: base });
  {
    const h = await req(a, 'GET', '/api/health');
    check(h.status === 200 && h.json.keyConfigured === false && h.json.models.vision === 'MiniMax-M3.1-flash' && h.json.models.image === 'gpt-image-2.6-sunburst', 'health：keyConfigured=false、默认模型名（MiniMax-M3.1-flash / gpt-image-2.6-sunburst）', h.json);
    const r = await req(a, 'POST', '/api/advice', { preview, facts, recipe });
    check(r.status === 503 && r.json.error.code === 'no_key', 'advice → 503 no_key 并说明', r.json);
    const p = await req(a, 'POST', '/api/patch', patchBody({ containsFace: false }));
    check(p.status === 503, 'patch → 503', p.status);
    const h2 = await req(a, 'GET', '/api/health');
    check(h2.status === 200 && a.exitCode === undefined, '503 之后服务仍在运行');
    check(fake.calls.length === 0, '没有密钥时不调用上游', fake.calls.length);
  }
  a.child.kill('SIGTERM'); await waitExit(a, 3000);

  // ===== 2. 有密钥 =====
  console.log('有密钥');
  const s = await startServer({
    XH_API_BASE: base, XH_API_KEY: KEY, XH_ALLOW_ORIGIN: 'https://studio.example', XH_ADVICE_TIMEOUT_MS: '800', XH_IMAGE_TIMEOUT_MS: '800',
    XH_BODY_LIMIT_MB: '1', XH_RATE_BURST: '48', XH_RATE_PER_MIN: '1', XH_IMAGE_RESPONSE_FORMAT: 'b64_json',
  });
  {
    const h = await req(s, 'GET', '/api/health');
    check(h.status === 200 && h.json.keyConfigured === true && !h.text.includes(KEY) && !h.text.includes('sk-'), 'health：keyConfigured=true，不回密钥', h.json);

    fake.mode = 'ok'; fake.calls.length = 0;
    const r = await req(s, 'POST', '/api/advice', { preview, facts, recipe });
    check(r.status === 200 && r.json.advice && r.json.advice.light === 0.75 && r.json.advice.look === 'film' && r.json.advice.confidence === 0.8, 'advice 成功：解析代码块里的 JSON', r.json);
    check(r.json.advice && !('evil' in r.json.advice) && JSON.stringify(r.json.advice.fieldConfidence) === '{"look":0.5}', 'advice：未知字段与非法置信度被过滤', r.json.advice);
    const call = fake.calls[0];
    const sent = call ? JSON.parse(call.body.toString()) : {};
    check(fake.lastAuth === `Bearer ${KEY}`, '上游收到 Bearer 密钥（密钥只在服务端）');
    check(sent.model === 'MiniMax-M3.1-flash' && sent.response_format?.type === 'json_object' && sent.messages?.[1]?.content?.[1]?.image_url?.url === preview,
      'chat/completions 请求：视觉模型、要求 JSON、带预览图', { model: sent.model });

    fake.mode = 'garbage';
    const g = await req(s, 'POST', '/api/advice', { preview, facts, recipe });
    check(g.status === 200 && g.json.advice === null && g.json.reason === 'bad_output', '上游返回不是 JSON → 200 + advice:null', g.json);
    fake.mode = 'notjson';
    const g2 = await req(s, 'POST', '/api/advice', { preview, facts, recipe });
    check(g2.status === 200 && g2.json.advice === null && g2.json.reason === 'bad_output', '上游返回 HTML → 200 + advice:null', g2.json);
    fake.mode = 'timeout';
    const t = await req(s, 'POST', '/api/advice', { preview, facts, recipe });
    check(t.status === 200 && t.json.advice === null && t.json.reason === 'upstream_timeout' && t.ms < 3000, `上游超时 → 200 + advice:null（${t.ms} ms，超时设为 800 ms）`, t.json);
    fake.mode = 'http500';
    const e5 = await req(s, 'POST', '/api/advice', { preview, facts, recipe });
    check(e5.status === 200 && e5.json.advice === null && e5.json.reason === 'upstream_error' && !e5.text.includes(KEY) && e5.json.detail === 'upstream_status: 500', '上游 500 → 200 + advice:null + detail，不转发上游正文', e5.json);
    check(sent.messages[0].content.includes('"portrait"(写真') && sent.messages[0].content.includes('只能是这四个之一'), '提示词把 look / scene 的合法取值列给模型');

    // ---- 上游失败的诊断（③）：响应里给不含敏感信息的 detail，日志 note 里记状态码 / 网络错误类别 / 抹掉敏感内容的前 200 字 ----
    fake.mode = 'http404';
    const d404 = await req(s, 'POST', '/api/look', { prompt: '诊断 404' });
    check(d404.status === 502 && d404.json.error.code === 'upstream_error' && d404.json.error.detail === 'upstream_status: 404' && d404.json.error.upstreamStatus === 404 && !d404.text.includes(KEY) && !d404.text.includes('model not found'),
      'look 上游 404 → 502 + detail「upstream_status: 404」，响应不含上游正文', d404.json.error);
    fake.mode = 'reset';
    const dr = await req(s, 'POST', '/api/look', { prompt: '诊断 断开' });
    check(dr.status === 502 && dr.json.error.code === 'upstream_unreachable' && /^network_error: [A-Za-z0-9_/]+$/.test(dr.json.error.detail), 'look 连接被掐断 → 502 + detail 写网络错误类别', dr.json.error);
    fake.mode = 'timeout';
    const dt = await req(s, 'POST', '/api/look', { prompt: '诊断 超时' });
    check(dt.status === 504 && dt.json.error.code === 'upstream_timeout' && dt.json.error.detail === 'timeout_after_ms: 800', 'look 超时 → 504 + detail 写超时时长', dt.json.error);
    fake.mode = 'reset';
    const da = await req(s, 'POST', '/api/advice', { preview, facts, recipe });
    check(da.status === 200 && da.json.advice === null && /^network_error: /.test(da.json.detail), 'advice 连接被掐断 → 200 + advice:null + detail', da.json);
    fake.mode = 'ok';
    await new Promise((r) => setTimeout(r, 50));
    const notes = s.out.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((l) => l && l.note);
    const n404 = notes.find((l) => l.path === '/api/look' && /upstream_status=404/.test(l.note));
    const nNet = notes.find((l) => l.path === '/api/look' && /upstream_unreachable net=[\w/]+ after_ms=\d+/.test(l.note));
    const nTo = notes.find((l) => l.path === '/api/look' && /upstream_timeout after_ms=\d+ limit_ms=800/.test(l.note));
    check(!!n404 && /ct=application\/json/.test(n404.note) && n404.note.includes('model not found') && !n404.note.includes(KEY) && !n404.note.includes('Bearer sk') && !n404.note.includes(TINY_PNG_B64.slice(0, 32)),
      '日志 note：上游状态码、content-type、正文前 200 字（密钥、Bearer、base64 已抹掉）', n404 && n404.note);
    check(!!nNet && !!nTo, '日志 note：网络错误类别与耗时、超时与上限', [nNet && nNet.note, nTo && nTo.note]);

    const big = await req(s, 'POST', '/api/advice', { preview: jpeg(1024, 768), facts, recipe });
    check(big.status === 400 && big.json.error.code === 'image_too_large', '预览长边 > 768 → 400', big.json.error);
    const png1 = await req(s, 'POST', '/api/advice', { preview: png(64, 64), facts, recipe });
    check(png1.status === 400 && png1.json.error.code === 'bad_image', '预览不是 JPEG → 400', png1.json.error);

    // ---- patch：人脸硬闸 ----
    fake.calls.length = 0;
    const f1 = await req(s, 'POST', '/api/patch', patchBody({ containsFace: true }));
    const f2 = await req(s, 'POST', '/api/patch', patchBody({}));
    const f3 = await req(s, 'POST', '/api/patch', patchBody({ containsFace: 'false' }));
    const f4 = await req(s, 'POST', '/api/patch', patchBody({ containsFace: 0 }));
    check([f1, f2, f3, f4].every((x) => x.status === 400 && x.json.error.code === 'face_not_allowed'), 'containsFace 为 true / 缺失 / "false" / 0 → 一律 400 face_not_allowed', [f1, f2, f3, f4].map((x) => x.status));
    check(fake.calls.length === 0, '被拒的裁块没有发到上游', fake.calls.length);
    const ok = await req(s, 'POST', '/api/patch', patchBody({ containsFace: false }));
    check(ok.status === 200 && ok.json.patch.startsWith('data:image/png;base64,') && ok.json.region.y === 1200, 'containsFace:false → 200 返回补丁与位置', { status: ok.status, region: ok.json && ok.json.region });
    const ec = fake.calls.find((c) => c.path === '/v1/images/edits');
    check(!!ec && ec.ct.startsWith('multipart/form-data') && ec.body.includes('gpt-image-2.6-sunburst') && ec.body.includes('name="mask"'), 'images/edits：multipart、图像模型、带遮罩');
    const oob = await req(s, 'POST', '/api/patch', patchBody({ containsFace: false, region: { ...region, y: 1600 } }));
    check(oob.status === 400 && oob.json.error.code === 'bad_region', '裁块位置超出原图 → 400', oob.json.error);
    const mism = await req(s, 'POST', '/api/patch', { ...patchBody({ containsFace: false }), image: png(128, 128) });
    check(mism.status === 400 && mism.json.error.code === 'bad_region', '裁块尺寸与声明不一致 → 400', mism.json.error);
    fake.mode = 'timeout';
    const pt = await req(s, 'POST', '/api/patch', patchBody({ containsFace: false }));
    check(pt.status === 504 && pt.json.error.code === 'upstream_timeout', '生成补丁超时 → 504', pt.json.error);
    fake.mode = 'ok';

    // ---- look ----
    const l1 = await req(s, 'POST', '/api/look', { prompt: '柔和的窗光、奶油色调、低对比' });
    check(l1.status === 200 && l1.json.image.startsWith('data:image/png;base64,'), 'look 文本到图 → 200', l1.status);
    const gen = fake.calls.find((c) => c.path === '/v1/images/generations');
    const genBody = gen ? JSON.parse(gen.body.toString()) : {};
    check(!!gen && genBody.model === 'gpt-image-2.6-sunburst' && genBody.response_format === 'b64_json', 'look 文本到图走 images/generations，默认生图模型；设了 XH_IMAGE_RESPONSE_FORMAT 才带 response_format', genBody);
    const l2 = await req(s, 'POST', '/api/look', { prompt: 'x', reference: png(512, 512), containsFace: false });
    check(l2.status === 400 && l2.json.error.code === 'image_too_large', 'look 参考图长边 > 64 → 400', l2.json.error);
    const l3 = await req(s, 'POST', '/api/look', { prompt: 'x', reference: png(48, 48) });
    check(l3.status === 400 && l3.json.error.code === 'face_not_allowed', 'look 参考图未声明 containsFace:false → 400', l3.json.error);
    const l4 = await req(s, 'POST', '/api/look', { prompt: 'x', reference: png(48, 48), containsFace: false });
    check(l4.status === 200, 'look 带 48px 参考图 → 200', l4.status);

    // ---- 通用健壮性 ----
    const ct = await req(s, 'POST', '/api/advice', 'preview=1', { 'Content-Type': 'application/x-www-form-urlencoded' });
    check(ct.status === 415 && ct.json.error.code === 'unsupported_media_type', '非 JSON 的 Content-Type → 415', ct.json.error);
    const bad = await req(s, 'POST', '/api/advice', '{"preview":', { 'Content-Type': 'application/json' });
    check(bad.status === 400 && bad.json.error.code === 'bad_json', '坏 JSON → 400', bad.json.error);
    const huge = await req(s, 'POST', '/api/advice', { preview: 'data:image/jpeg;base64,' + 'A'.repeat(1.5 * 1024 * 1024) });
    check(huge.status === 413 && huge.json.error.code === 'body_too_large', '请求体超上限（测试设 1 MB）→ 413', huge.json && huge.json.error);
    const nf = await req(s, 'GET', '/api/nope');
    check(nf.status === 404 && nf.json.error.code === 'not_found', '未知路径 → 404 统一错误格式', nf.json);
    const mna = await req(s, 'GET', '/api/advice');
    check(mna.status === 405, '方法不对 → 405', mna.status);

    // ---- CORS ----
    const c1 = await req(s, 'GET', '/api/health', undefined, { Origin: 'https://studio.example' });
    check(c1.headers.get('access-control-allow-origin') === 'https://studio.example', 'CORS：允许的来源回显', c1.headers.get('access-control-allow-origin'));
    const c2 = await req(s, 'GET', '/api/health', undefined, { Origin: 'https://evil.example' });
    check(c2.headers.get('access-control-allow-origin') === null, 'CORS：其他来源不给头', c2.headers.get('access-control-allow-origin'));
    const pre = await req(s, 'OPTIONS', '/api/advice', undefined, { Origin: 'https://studio.example', 'Access-Control-Request-Method': 'POST' });
    check(pre.status === 204 && (pre.headers.get('access-control-allow-methods') || '').includes('POST'), '预检 OPTIONS → 204', pre.status);

    // ---- 限流（放最后：同一 IP 的桶被用光）----
    let limited = null, n = 0;
    for (; n < 60; n++) { const r2 = await req(s, 'GET', '/api/health'); if (r2.status === 429) { limited = r2; break; } }
    check(!!limited && limited.json.error.code === 'rate_limited' && Number(limited.headers.get('retry-after')) > 0, `令牌桶限流：容量 48，第 ${n + 1} 个请求起 429 + Retry-After`, limited && limited.json);

    // ---- 日志 ----
    const lines = s.out.trim().split('\n');
    const parsed = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } });
    check(parsed.every(Boolean), `日志每行都是 JSON（${lines.length} 行）`);
    check(!s.out.includes(KEY) && !s.out.includes('SECRET'), '日志里没有密钥');
    check(!s.out.includes('data:image') && !s.out.includes(preview.slice(40, 120)) && !s.out.includes(TINY_PNG_B64.slice(0, 32)), '日志里没有图片数据');
    check(!s.out.includes('褶皱') && !s.out.includes('窗光'), '日志里没有提示词');
    const reqLines = parsed.filter((p) => p && p.method);
    const allowed = new Set(['t', 'id', 'method', 'path', 'status', 'ms', 'bytesIn', 'bytesOut', 'note']);
    check(reqLines.length > 20 && reqLines.every((p) => Object.keys(p).every((k) => allowed.has(k))), '请求日志只含 方法/路径/状态/耗时/字节数（及错误码）', Object.keys(reqLines[0] || {}));
  }

  // ===== 3. 优雅退出：进行中的请求等它结束（上游超时 800 ms）=====
  console.log('优雅退出');
  fake.mode = 'timeout';
  const s2 = await startServer({ XH_API_BASE: base, XH_API_KEY: KEY, XH_ADVICE_TIMEOUT_MS: '800' }, true);
  const pending = req(s2, 'POST', '/api/advice', { preview, facts, recipe });
  await new Promise((r) => setTimeout(r, 150));
  term(s2);
  const pr = await pending;
  const code = await waitExit(s2, 5000);
  check(pr.status === 200 && pr.json.advice === null && pr.json.reason === 'upstream_timeout', '退出前进行中的请求照常走完（上游超时 → advice:null）', pr.json);
  check(code === 0, 'SIGTERM 后正常退出（退出码 0）', code);
  check(/"msg":"shutdown"/.test(s2.out) && /"msg":"closed"/.test(s2.out), '日志记录退出过程');

  for (const st of [s]) { st.child.kill('SIGTERM'); await waitExit(st, 3000); }

  // ===== 4. 纯函数：比例近似、比例说明、请求尺寸、WebP 尺寸、配置校验 =====
  console.log('纯函数');
  process.env.XH_CONFIG_FILE = join(WORK, 'config-unit.json');
  const mod = await import(pathToFileURL(SERVER).href);
  {
    const ar = (w, h) => { const r = mod.approxRatio(w, h); return r ? `${r.a}:${r.b}` : null; };
    const got = [[1280, 1707], [1086, 1448], [1060, 1484], [941, 1672], [1536, 1024], [1254, 1254], [1920, 1080], [3, 4], [1000, 1414]].map(([w, h]) => ar(w, h));
    check(JSON.stringify(got) === JSON.stringify(['3:4', '3:4', '5:7', '9:16', '3:2', '1:1', '16:9', '3:4', '12:17']), '比例的最简整数近似：1280×1707 → 3:4、941×1672 → 9:16、1920×1080 → 16:9 …', got);
    check(mod.approxRatio(1000, 1001, 32, 0.0001) === null && mod.approxRatio(0, 5) === null && mod.approxRatio(NaN, 5) === null, '找不到足够近的（或输入不合法）返回 null');
    check(mod.ratioSentence(3, 4) === 'Output image aspect ratio 3:4 (portrait, taller than wide).'
      && mod.ratioSentence(1920, 1080) === 'Output image aspect ratio 16:9 (landscape, wider than tall).'
      && mod.ratioSentence(1254, 1254) === 'Output image aspect ratio 1:1 (square).', '比例说明：竖 / 横 / 方三种写法');
    const p = mod.buildPrompt('a cup', 'text', { w: 3, h: 4 });
    check(p === 'a cup\n\nAvoid: text\n\nOutput image aspect ratio 3:4 (portrait, taller than wide).', '提示词组装：提示词 + Avoid + 比例说明', p);
    const sz = (w, h, t) => { const r = mod.requestSize({ w, h }, t); return `${r.width}x${r.height}`; };
    const sizes = [sz(3, 4, '1k'), sz(1, 1, '1k'), sz(16, 9, '1k'), sz(3, 4, '2k'), sz(16, 9, '4k'), sz(9, 16, '4k'), sz(1, 1, '4k')];
    check(JSON.stringify(sizes) === JSON.stringify(['1056x1408', '1264x1264', '1536x864', '1536x2048', '3840x2160', '2160x3840', '2880x2880']), '请求尺寸：各档的典型比例', sizes);
    let bad = null, n = 0;
    for (const t of ['1k', '2k', '4k']) {
      const { edge, pixels } = mod.TIER_BUDGET[t];
      for (let i = 0; i <= 200; i++) {
        const k = 1 + (i / 200) * 2;                       // 长短边之比 1 到 3
        for (const [w, h] of [[k, 1], [1, k]]) {
          const r = mod.requestSize({ w, h }, t); n++;
          const okk = r.width % 16 === 0 && r.height % 16 === 0 && Math.max(r.width, r.height) <= edge && r.width * r.height <= pixels
            && r.width * r.height >= Math.min(pixels, (edge * edge) / k) * 0.75 && Math.abs(r.width / r.height / (w / h) - 1) < 0.02;
          if (!okk && !bad) bad = { t, w, h, r };
        }
      }
    }
    check(!bad, `请求尺寸：${n} 组比例 × 档位都是 16 的倍数、不超长边与像素预算、比例误差 < 2%`, bad || undefined);
    const riff = (kind, payload) => { const b = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP' + kind, 'latin1'), Buffer.alloc(4), payload, Buffer.alloc(16)]); return b; };
    const vp8x = Buffer.alloc(10); vp8x.writeUIntLE(1086 - 1, 4, 3); vp8x.writeUIntLE(1448 - 1, 7, 3);
    const vp8 = Buffer.alloc(10); vp8[3] = 0x9d; vp8[4] = 0x01; vp8[5] = 0x2a; vp8.writeUInt16LE(640, 6); vp8.writeUInt16LE(480, 8);
    const vp8l = Buffer.alloc(5); vp8l[0] = 0x2f; vp8l.writeUInt32LE((800 - 1) | ((600 - 1) << 14), 1);
    const wp = [mod.imageSize(riff('VP8X', vp8x), 'image/webp'), mod.imageSize(riff('VP8 ', vp8), 'image/webp'), mod.imageSize(riff('VP8L', vp8l), 'image/webp')];
    check(JSON.stringify(wp) === JSON.stringify([{ w: 1086, h: 1448 }, { w: 640, h: 480 }, { w: 800, h: 600 }]), 'WebP 尺寸读取（VP8X / VP8 / VP8L）', wp);
    const cur = structuredClone(mod.models);
    const next = mod.applyConfigPatch(cur, { vision: { base: 'https://a.example/v1//', key: '' }, image: { providers: [{ id: 'backup', key: 'k-1234567890' }] } });
    check(next.vision.base === 'https://a.example/v1' && next.vision.key === cur.vision.key && next.image.providers[1].key === 'k-1234567890' && cur.image.providers[1].key === '', '配置修改：去掉地址末尾的斜杠、空串密钥不动、不改原对象');
    check(!mod.scrub('Authorization: Bearer abcdefghijkl').includes('abcdefghijkl'), 'scrub 抹掉 Bearer 令牌与长串');
  }

  // ===== 5. 生图与管理（没设管理令牌，本机直连）=====
  console.log('文生图与带照片的 AI 生图');
  await new Promise((r) => upstream2.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${upstream2.address().port}/v1`;
  const cfgG = join(WORK, 'config-gen.json');
  const genEnv = { XH_API_BASE: base, XH_API_KEY: KEY, XH_IMAGE_TIMEOUT_MS: '1500', XH_RATE_BURST: '300', XH_GEN_RATE_BURST: '300', XH_ADMIN_RATE_BURST: '300', XH_CONFIG_FILE: cfgG };
  const g = await startServer(genEnv);
  const PROMPT = '一只放在木桌上的陶瓷杯，商业产品摄影';
  const genCall = (st) => st.calls.filter((c) => c.path.startsWith('/v1/images/')).pop();
  {
    fake.mode = 'ok'; fake.calls.length = 0; fake.image = png(96, 128).split(',')[1];
    const h = await req(g, 'GET', '/api/health');
    const hi = h.json.image || {};
    check(h.status === 200 && h.json.version === '0.6.0' && h.json.keyConfigured === true && h.json.models.image === 'gpt-image-2.6-sunburst'
      && hi.configured === true && hi.active === 'primary' && hi.fallback === true && JSON.stringify(hi.tiers) === '["1k","2k","4k"]' && hi.idempotent === true,
      'health 新字段：version 0.6.0、image.configured / active / fallback / tiers / idempotent', h.json);
    check(Array.isArray(hi.providers) && hi.providers.length === 2 && hi.providers.every((p) => JSON.stringify(Object.keys(p)) === '["id","label","model","enabled"]')
      && hi.providers[0].enabled === true && hi.providers[1].id === 'backup' && hi.providers[1].enabled === false && !h.text.includes(base) && !h.text.includes(KEY),
      'health 的 providers 只有 id / label / model / enabled，不含地址和密钥；没配密钥的槽位 enabled=false', hi.providers);
    check(h.json.admin && h.json.admin.open === true && h.json.admin.tokenRequired === false, 'health.admin：没设令牌 + 本机直连 → open=true', h.json.admin);

    const ok = await req(g, 'POST', '/api/generate', { prompt: PROMPT, negative: '文字水印', ratio: { w: 3, h: 4 }, tier: '1k' });
    check(ok.status === 200 && ok.json.image.startsWith('data:image/png;base64,') && ok.json.width === 96 && ok.json.height === 128 && ok.json.model === 'gpt-image-2.6-sunburst'
      && ok.json.provider === 'primary' && ok.json.fallback === false && typeof ok.json.ms === 'number',
      'generate 成功：图片、上游实际尺寸（96×128，从文件头读）、model / provider / fallback / ms', ok.json && { ...ok.json, image: '…' });
    const c1 = genCall(fake); const sent1 = c1 ? JSON.parse(c1.body.toString()) : {};
    check(!!c1 && c1.path === '/v1/images/generations' && sent1.model === 'gpt-image-2.6-sunburst' && sent1.size === '1056x1408' && sent1.n === 1, '文生图走 images/generations，照常带 size（3:4 的 1K 档 → 1056x1408）', { path: c1 && c1.path, size: sent1.size });
    check(sent1.prompt === `${PROMPT}\n\nAvoid: 文字水印\n\nOutput image aspect ratio 3:4 (portrait, taller than wide).`, '上游收到的提示词：原提示词 + Avoid + 比例说明', sent1.prompt);
    const t2 = await req(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 1920, h: 1080 }, tier: '4k' });
    const sent2 = JSON.parse(genCall(fake).body.toString());
    check(t2.status === 200 && sent2.size === '3840x2160' && sent2.prompt.endsWith('Output image aspect ratio 16:9 (landscape, wider than tall).') && !sent2.prompt.includes('Avoid'), '4K 档 16:9 → size 3840x2160，提示词写 16:9 横幅；没有 negative 就不写 Avoid', sent2.size);
    const t3 = await req(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 1, h: 1 } });
    check(t3.status === 200 && JSON.parse(genCall(fake).body.toString()).size === '1264x1264', 'tier 缺省 = 1k', t3.status);
    const long = await req(g, 'POST', '/api/generate', { prompt: 'p'.repeat(3000), ratio: { w: 1, h: 1 } });
    check(long.status === 200, '3000 字的提示词可以（新接口单独的上限 4000，patch / look 仍是 1000）', long.status);
    const lookLong = await req(g, 'POST', '/api/look', { prompt: 'p'.repeat(1001) });
    check(lookLong.status === 400 && lookLong.json.error.code === 'bad_prompt', 'look 的提示词上限仍是 1000', lookLong.status);
    const withRef = await req(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 4, h: 3 }, tier: '2k', reference: jpeg(1600, 1200) });
    const c4 = genCall(fake); const b4 = c4 ? c4.body.toString('utf8') : '';
    check(withRef.status === 200 && c4.path === '/v1/images/edits' && c4.ct.startsWith('multipart/form-data') && b4.includes('name="image"') && b4.includes('2048x1536') && b4.includes('Output image aspect ratio 4:3 (landscape, wider than tall).'),
      '带参考图 → images/edits（multipart，带 image、size、比例说明）', { status: withRef.status, path: c4 && c4.path });

    // ---- 参数校验：都不到上游 ----
    fake.calls.length = 0;
    const gen = (b) => req(g, 'POST', '/api/generate', b);
    const v = {
      noRatio: await gen({ prompt: PROMPT }),
      wide: await gen({ prompt: PROMPT, ratio: { w: 3.01, h: 1 } }),
      zero: await gen({ prompt: PROMPT, ratio: { w: 0, h: 4 } }),
      str: await gen({ prompt: PROMPT, ratio: { w: '3', h: 4 } }),
      tier: await gen({ prompt: PROMPT, ratio: { w: 3, h: 4 }, tier: '8k' }),
      noPrompt: await gen({ ratio: { w: 3, h: 4 } }),
      longPrompt: await gen({ prompt: 'p'.repeat(4001), ratio: { w: 3, h: 4 } }),
      longNeg: await gen({ prompt: PROMPT, negative: 'n'.repeat(1001), ratio: { w: 3, h: 4 } }),
      provider: await gen({ prompt: PROMPT, ratio: { w: 3, h: 4 }, provider: 'third' }),
      bigRef: await gen({ prompt: PROMPT, ratio: { w: 3, h: 4 }, reference: png(2064, 16) }),
      webpRef: await gen({ prompt: PROMPT, ratio: { w: 3, h: 4 }, reference: 'data:image/webp;base64,AAAA' }),
    };
    const codes = Object.fromEntries(Object.entries(v).map(([k, r]) => [k, `${r.status} ${r.json && r.json.error && r.json.error.code}`]));
    check(codes.noRatio === '400 bad_ratio' && codes.wide === '400 bad_ratio' && codes.zero === '400 bad_ratio' && codes.str === '400 bad_ratio', 'ratio 缺失 / 长短边之比超过 3 / 0 / 不是数字 → 400 bad_ratio', codes);
    check(codes.tier === '400 bad_tier' && codes.noPrompt === '400 bad_prompt' && codes.longPrompt === '400 bad_prompt' && codes.longNeg === '400 bad_prompt' && codes.provider === '400 bad_provider', 'tier 不认识 / prompt 缺失或超 4000 / negative 超 1000 / provider 不认识 → 400');
    check(codes.bigRef === '400 image_too_large' && codes.webpRef === '400 bad_image', '参考图长边 > 2048 → 400 image_too_large；不是 JPEG/PNG → 400 bad_image');
    check(fake.calls.length === 0, '校验没过的请求都没有发到上游', fake.calls.length);

    // ---- retouch ----
    const rt = (b) => req(g, 'POST', '/api/retouch', b);
    const photo = jpeg(600, 800);
    const n1 = await rt({ image: photo, prompt: '换成暖色调棚拍光', tier: '1k' });
    const n2 = await rt({ image: photo, prompt: '换成暖色调棚拍光', tier: '1k', consent: 'true' });
    const n3 = await rt({ image: photo, prompt: '换成暖色调棚拍光', tier: '1k', consent: 1 });
    check([n1, n2, n3].every((x) => x.status === 400 && x.json.error.code === 'consent_required') && fake.calls.length === 0, 'retouch：consent 缺失 / "true" / 1 → 400 consent_required，不发上游', [n1, n2, n3].map((x) => x.status));
    const r1 = await rt({ image: photo, prompt: '换成暖色调棚拍光', tier: '1k', consent: true });
    const c5 = genCall(fake); const b5 = c5 ? c5.body.toString('utf8') : '';
    check(r1.status === 200 && r1.json.width === 96 && r1.json.height === 128 && r1.json.provider === 'primary' && r1.json.fallback === false, 'retouch 成功：响应形状同 generate', r1.json && { ...r1.json, image: '…' });
    check(!!c5 && c5.path === '/v1/images/edits' && b5.includes('name="image"') && b5.includes('1056x1408') && b5.includes('换成暖色调棚拍光')
      && b5.includes('Output image aspect ratio 3:4 (portrait, taller than wide). Keep the same framing and composition as the input photo.'),
      'retouch 走 images/edits；ratio 缺省用照片自己的宽高（600×800 → 3:4），并追加「保持构图」', c5 && c5.path);
    const r2 = await rt({ image: photo, prompt: 'x', tier: '2k', consent: true, ratio: { w: 1, h: 1 } });
    check(r2.status === 200 && genCall(fake).body.toString('utf8').includes('Output image aspect ratio 1:1 (square).'), 'retouch 显式给 ratio 时按它写', r2.status);
    const big1 = await rt({ image: jpeg(2400, 1800), prompt: 'x', consent: true });
    const padded = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from(photo.split(',')[1], 'base64'), Buffer.alloc(10.2 * 1024 * 1024, 0x41)]).toString('base64');
    const big2 = await rt({ image: padded, prompt: 'x', consent: true });
    check(big1.status === 400 && big1.json.error.code === 'image_too_large' && big2.status === 400 && big2.json.error.code === 'image_too_large', 'retouch：照片长边 > 2048 或超过 10 MB → 400 image_too_large', [big1.status, big2.status, big2.json && big2.json.error]);
    const face = await req(g, 'POST', '/api/patch', patchBody({ containsFace: true }));
    check(face.status === 400 && face.json.error.code === 'face_not_allowed', '/api/patch 的人脸硬闸原样保留', face.status);
  }

  console.log('管理：读配置、保存即生效、密钥不回传');
  {
    const c0 = await req(g, 'GET', '/api/admin/config');
    const pv = c0.json && c0.json.image ? c0.json.image.providers : [];
    check(c0.status === 200 && c0.json.vision.base === base && c0.json.vision.keySet === true && c0.json.vision.keyTail === KEY.slice(-4) && !('key' in c0.json.vision)
      && pv.length === 2 && pv[0].id === 'primary' && pv[0].keySet === true && pv[0].keyTail === KEY.slice(-4) && pv[0].base === base && pv[1].id === 'backup' && pv[1].keySet === false && pv[1].keyTail === '' && pv[1].enabled === false
      && c0.json.timeouts.imageMs === 1500 && c0.json.file === cfgG && !c0.text.includes(KEY),
      'GET /api/admin/config：密钥只回 keySet 与末四位，file 是配置文件的绝对路径', c0.json);
    check(!existsSync(cfgG), '没保存过时不产生配置文件');

    const save = await req(g, 'POST', '/api/admin/config', { image: { providers: [{ id: 'backup', label: '备用线路', base: base2 + '/', key: KEY2, model: 'seedream-test', enabled: true }] } });
    const sb = save.json && save.json.image ? save.json.image.providers[1] : {};
    check(save.status === 200 && sb.label === '备用线路' && sb.base === base2 && sb.model === 'seedream-test' && sb.keySet === true && sb.keyTail === KEY2.slice(-4) && sb.enabled === true && !save.text.includes(KEY2) && !save.text.includes(KEY),
      'POST /api/admin/config：返回保存后的配置（地址去掉末尾斜杠），密钥不回传', sb);
    const h = await req(g, 'GET', '/api/health');
    check(h.json.image.providers[1].enabled === true && h.json.image.providers[1].label === '备用线路' && h.json.image.providers[1].model === 'seedream-test', '保存后立即生效（health 里备用槽位已启用），不用重启', h.json.image.providers[1]);
    const onDisk = JSON.parse(readFileSync(cfgG, 'utf8'));
    check(onDisk.image.providers[0].id === 'backup' && onDisk.image.providers[0].key === KEY2 && !JSON.stringify(onDisk).includes(KEY) && !('vision' in onDisk),
      '配置文件：只存与环境变量不同的字段（备用槽位），环境变量里的密钥不抄进文件', Object.keys(onDisk));
    const leftovers = readdirSync(WORK).filter((f) => f.endsWith('.tmp'));
    const mode = statSync(cfgG).mode & 0o777;
    check(leftovers.length === 0 && (process.platform === 'win32' || mode === 0o600), `原子写：没有残留的临时文件；文件权限 ${process.platform === 'win32' ? '（Windows 不看权限位，跳过）' : '0600'}`, { leftovers, mode: mode.toString(8) });

    // ---- 主用失败自动换备用 ----
    console.log('主备自动切换');
    fake2.image = png(64, 64).split(',')[1];
    fake.mode = 'http500'; fake.calls.length = 0; fake2.calls.length = 0;
    const fb = await req(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 1, h: 1 } });
    check(fb.status === 200 && fb.json.provider === 'backup' && fb.json.fallback === true && fb.json.model === 'seedream-test' && fb.json.width === 64 && fake.calls.length === 1 && fake2.calls.length === 1 && fake2.lastAuth === `Bearer ${KEY2}`,
      '主用 500 → 自动换备用出图：provider=backup、fallback=true，备用上游收到的是备用的密钥', fb.json && { ...fb.json, image: '…' });
    fake.calls.length = 0; fake2.calls.length = 0;
    const ex = await req(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 1, h: 1 }, provider: 'primary' });
    check(ex.status === 502 && ex.json.error.code === 'upstream_error' && ex.json.error.detail === 'upstream_status: 500' && fake2.calls.length === 0, '显式指定 provider 时不回退：502，备用没有被调用', ex.json.error);
    const exb = await req(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 1, h: 1 }, provider: 'backup' });
    check(exb.status === 200 && exb.json.provider === 'backup' && exb.json.fallback === false, '显式指定 backup：直接用它，fallback=false', exb.status);
    fake2.mode = 'http404';
    const both = await req(g, 'POST', '/api/retouch', { image: jpeg(600, 800), prompt: 'x', consent: true });
    check(both.status === 502 && both.json.error.code === 'upstream_error' && /^upstream_status: 500; fallback_also_failed/.test(both.json.error.detail) && !both.text.includes(KEY) && !both.text.includes(KEY2),
      '主备都失败 → 返回主用的错误，detail 附 fallback_also_failed', both.json.error);
    fake2.mode = 'ok'; fake.mode = 'timeout';
    const altCalls = fake2.calls.length;
    const to = await req(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 1, h: 1 } });
    check(to.status === 504 && to.json.error.code === 'upstream_timeout' && fake2.calls.length === altCalls, `主用超时（1.5 秒）→ 504，不再换备用（再等一轮会超过浏览器的等待时间）（${to.ms} ms）`, to.status);
    fake.mode = 'http500';
    const off = await req(g, 'POST', '/api/admin/config', { image: { fallback: false } });
    fake2.calls.length = 0;
    const nofb = await req(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 1, h: 1 } });
    check(off.status === 200 && off.json.image.fallback === false && nofb.status === 502 && !/fallback/.test(nofb.json.error.detail) && fake2.calls.length === 0, '关掉自动换备用后：主用失败直接 502，备用没有被调用', nofb.json.error);
    const sw = await req(g, 'POST', '/api/admin/config', { image: { active: 'backup' } });
    const viaActive = await req(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 1, h: 1 } });
    const hl = await req(g, 'GET', '/api/health');
    check(sw.status === 200 && viaActive.status === 200 && viaActive.json.provider === 'backup' && viaActive.json.fallback === false && hl.json.models.image === 'seedream-test', '把主用换成 backup：立即由它出图，health.models.image 跟着变', viaActive.status);
    await req(g, 'POST', '/api/admin/config', { image: { active: 'primary', fallback: true } });

    // ---- 客户端断开 → 上游被中断 ----
    console.log('客户端断开');
    fake.mode = 'timeout'; fake2.mode = 'timeout'; fake.closed = 0; fake2.closed = 0; fake2.calls.length = 0;
    const t0 = Date.now();
    const gone = await rawReq(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 1, h: 1 } }, {}, 250);
    while (fake.closed === 0 && Date.now() - t0 < 1200) await sleep(20);
    const took = Date.now() - t0;
    await sleep(150);
    const l499 = logLines(g).find((l) => l.path === '/api/generate' && l.status === 499);
    check(gone.aborted === true && fake.closed === 1 && took < 1200 && !!l499 && /^client_closed after_ms=\d+/.test(l499.note) && fake2.closed === 0 && fake2.calls.filter((c) => c.path.startsWith('/v1/images')).length === 0,
      `客户端 250 ms 后断开 → 上游请求随即被中断（${took} ms，没等到 1.5 秒超时），也不去试备用；日志记 499 client_closed`, { closed: fake.closed, took, note: l499 && l499.note });
    fake.mode = 'ok'; fake2.mode = 'ok';

    // ---- 测试连接 ----
    console.log('测试连接');
    const adm = (b) => req(g, 'POST', '/api/admin/test', b);
    const tI = await adm({ target: 'image' });
    check(tI.status === 200 && tI.json.ok === true && tI.json.modelFound === true && tI.json.models.includes('other-model') && tI.json.detail === null && typeof tI.json.ms === 'number', 'test image（主用）：ok、模型列表、配置的模型在列表里', tI.json);
    const tB = await adm({ target: 'image', providerId: 'backup' });
    const tV = await adm({ target: 'vision' });
    check(tB.json.ok === true && tB.json.modelFound === false && tV.json.ok === true && tV.json.modelFound === false, 'test backup / vision：连得上，但配置的模型不在列表里 → modelFound=false', [tB.json.modelFound, tV.json.modelFound]);
    fake.mode = 'http401';
    const t401 = await adm({ target: 'image', providerId: 'primary' });
    fake.mode = 'models-html';
    const tHtml = await adm({ target: 'vision' });
    fake.mode = 'reset';
    const tNet = await adm({ target: 'vision' });
    fake.mode = 'ok';
    check(t401.status === 200 && t401.json.ok === false && t401.json.detail === 'upstream_status: 401' && !t401.text.includes(KEY) && tHtml.json.ok === false && tHtml.json.detail === 'not_json' && tNet.status === 200 && tNet.json.ok === false && /^network_error: /.test(tNet.json.detail),
      'test 失败时仍 200：upstream_status: 401 / not_json / network_error，不带上游正文', [t401.json.detail, tHtml.json.detail, tNet.json.detail]);
    const tBad = await adm({ target: 'audio' });
    const tBadP = await adm({ target: 'image', providerId: 'third' });
    check(tBad.status === 400 && tBad.json.error.code === 'bad_target' && tBadP.status === 400 && tBadP.json.error.code === 'bad_provider', 'test 参数不对 → 400', [tBad.status, tBadP.status]);

    // ---- 密钥规则与校验 ----
    console.log('配置校验');
    const post = (b) => req(g, 'POST', '/api/admin/config', b);
    const keep = await post({ vision: { key: '' }, image: { providers: [{ id: 'backup', key: '' }] } });
    check(keep.status === 200 && keep.json.vision.keySet === true && keep.json.image.providers[1].keySet === true, "key: '' = 不动", keep.status);
    const before = (await req(g, 'GET', '/api/admin/config')).text;
    const diskBefore = readFileSync(cfgG, 'utf8');
    const cases = [
      [{ vision: { base: 'ftp://example.com/v1' } }, 'http://'],
      [{ vision: { base: 'https://user:pw@example.com/v1' } }, '用户名'],
      [{ image: { providers: [{ id: 'primary', base: 'https://exa mple.com' }] } }, '主生图模型'],
      [{ image: { providers: [{ id: 'backup', model: 'has space' }] } }, '模型名'],
      [{ vision: { model: 'm'.repeat(101) } }, '100'],
      [{ image: { providers: [{ id: 'primary', label: '名'.repeat(41) }] } }, '40'],
      [{ image: { active: 'third' } }, 'active'],
      [{ image: { fallback: 'yes' } }, 'fallback'],
      [{ image: { providers: [{ id: 'third', model: 'x' }] } }, 'id'],
      [{ image: { providers: { id: 'primary' } } }, 'providers'],
      [{ timeouts: { imageMs: 9999 } }, 'imageMs'],
      [{ timeouts: { imageMs: 1800001 } }, 'imageMs'],
      [{ timeouts: { adviceMs: 2999 } }, 'adviceMs'],
      [{ timeouts: { adviceMs: 120001 } }, 'adviceMs'],
      [{ vision: { key: 12345 } }, '密钥'],
      [{ vision: 'oops' }, 'vision'],
      // 一处不合法，整份都不生效（前面合法的 model 也不该被改掉）
      [{ vision: { model: 'should-not-apply' }, timeouts: { adviceMs: 1 } }, 'adviceMs'],
    ];
    const results = [];
    for (const [patch, hint] of cases) {
      const r = await post(patch);
      results.push({ hint, status: r.status, code: r.json && r.json.error && r.json.error.code, message: r.json && r.json.error && r.json.error.message });
    }
    const wrong = results.filter((r) => !(r.status === 400 && r.code === 'bad_config' && r.message.includes(r.hint) && /[一-龥]/.test(r.message)));
    check(wrong.length === 0, `校验失败 ${cases.length} 种（地址协议 / 带账号 / 不合法、模型名、名称、active、fallback、id、超时范围、密钥类型…）→ 400 bad_config + 中文说明`, wrong.length ? wrong : results.slice(0, 3).map((r) => r.message));
    const after = (await req(g, 'GET', '/api/admin/config')).text;
    check(after === before && readFileSync(cfgG, 'utf8') === diskBefore, '校验失败的提交不改内存里的配置，也不动配置文件');
    const tm = await post({ timeouts: { imageMs: 20000, adviceMs: 5000 }, vision: { model: 'vision-x' } });
    check(tm.status === 200 && tm.json.timeouts.imageMs === 20000 && tm.json.timeouts.adviceMs === 5000 && tm.json.vision.model === 'vision-x', '超时与视觉模型名可以改', tm.json && tm.json.timeouts);
    const shortKey = await post({ image: { providers: [{ id: 'backup', key: 'abc1234' }] } });
    check(shortKey.json.image.providers[1].keySet === true && shortKey.json.image.providers[1].keyTail === '', '密钥不足 8 位时 keyTail 为空串', shortKey.json.image.providers[1]);

    // ---- 管理鉴权：没设令牌时只认本机直连 ----
    console.log('管理鉴权');
    const xff = await req(g, 'GET', '/api/admin/config', undefined, { 'X-Forwarded-For': '203.0.113.9' });
    const fwd = await req(g, 'POST', '/api/admin/config', { image: { fallback: false } }, { Forwarded: 'for=203.0.113.9' });
    const hx = await req(g, 'GET', '/api/health', undefined, { 'X-Forwarded-For': '203.0.113.9' });
    check(xff.status === 403 && xff.json.error.code === 'admin_disabled' && fwd.status === 403 && hx.json.admin.open === false && hx.json.admin.tokenRequired === false,
      '没设令牌 + 带 X-Forwarded-For / Forwarded（经过了反向代理）→ 403 admin_disabled；health.admin.open=false', [xff.status, fwd.status, hx.json.admin]);
    const evilHost = await rawReq(g, 'GET', '/api/admin/config', undefined, { Host: 'evil.example' });
    const evilOrigin = await req(g, 'GET', '/api/admin/config', undefined, { Origin: 'https://evil.example' });
    const localOrigin = await req(g, 'GET', '/api/admin/config', undefined, { Origin: `http://localhost:${g.port}` });
    check(evilHost.status === 403 && evilOrigin.status === 403 && localOrigin.status === 200, '没设令牌时：Host 不是本机名（DNS 重绑定）或 Origin 是别的网站（跨站）→ 403；本机页面照常', [evilHost.status, evilOrigin.status, localOrigin.status]);

    // ---- 清空密钥 → 没有可用的生图密钥 ----
    const clr = await post({ image: { providers: [{ id: 'primary', key: null }, { id: 'backup', enabled: false }] } });
    const none = await req(g, 'POST', '/api/generate', { prompt: PROMPT, ratio: { w: 1, h: 1 } });
    const h3 = await req(g, 'GET', '/api/health');
    const tNoKey = await adm({ target: 'image', providerId: 'primary' });
    check(clr.status === 200 && clr.json.image.providers[0].keySet === false && none.status === 503 && none.json.error.code === 'no_image_key' && h3.json.image.configured === false && h3.json.image.providers[0].enabled === false && h3.json.keyConfigured === true && tNoKey.json.detail === 'no_key',
      'key: null 清空主用密钥、停用备用 → generate 503 no_image_key，health.image.configured=false（视觉密钥不受影响），test 回 no_key', [none.status, h3.json.image]);
    const disk3 = JSON.parse(readFileSync(cfgG, 'utf8'));
    check(disk3.image.providers.find((p) => p.id === 'primary').key === '', '清空的密钥在配置文件里记成空串（盖掉环境变量里的那把）');
  }

  // ---- 日志（生图与管理）----
  {
    await sleep(100);
    const lines = logLines(g);
    const okLine = lines.find((l) => l.path === '/api/generate' && l.status === 200 && /^ok ms=\d+ provider=primary native=96x128 tier=1k$/.test(l.note || ''));
    const fbLine = lines.find((l) => l.path === '/api/generate' && / provider=backup native=64x64 tier=1k fallback=1/.test(l.note || ''));
    check(!!okLine && !!fbLine, '生图日志的 note：ok ms=… provider=… native=WxH tier=…（回退时加 fallback=1）', [okLine && okLine.note, fbLine && fbLine.note]);
    check(!g.out.includes(KEY) && !g.out.includes(KEY2) && !g.out.includes('SECRET') && !g.out.includes('abc1234'), '日志里没有任何密钥（视觉、主、备，含提交过的新密钥）');
    check(!g.out.includes('陶瓷杯') && !g.out.includes('棚拍光') && !g.out.includes('文字水印') && !g.out.includes('data:image'), '日志里没有提示词和图片');
    const allowed = new Set(['t', 'id', 'method', 'path', 'status', 'ms', 'bytesIn', 'bytesOut', 'note']);
    const reqLines = lines.filter((l) => l.method);
    check(reqLines.length > 60 && reqLines.every((l) => Object.keys(l).every((k) => allowed.has(k))) && reqLines.filter((l) => l.path.startsWith('/api/admin/')).length > 20, '管理接口的日志同样只有 方法/路径/状态/耗时/字节数/note，不记请求体');
  }
  g.child.kill('SIGTERM'); await waitExit(g, 3000);

  // ---- 重启后配置还在 ----
  {
    const g2 = await startServer(genEnv);
    const c = await req(g2, 'GET', '/api/admin/config');
    check(c.status === 200 && c.json.vision.model === 'vision-x' && c.json.timeouts.imageMs === 20000 && c.json.image.providers[0].keySet === false && c.json.image.providers[1].label === '备用线路' && c.json.image.providers[1].keySet === true && /"configFile":"loaded"/.test(g2.out),
      '重启后从配置文件恢复（视觉模型名、超时、清空的密钥、备用槽位）', c.json && c.json.image);
    g2.child.kill('SIGTERM'); await waitExit(g2, 3000);
    writeFileSync(cfgG, '{ "vision": { "base": "ftp://bad" } ');
    const g3 = await startServer(genEnv);
    const c3 = await req(g3, 'GET', '/api/admin/config');
    check(c3.status === 200 && c3.json.vision.base === base && c3.json.image.providers[0].keySet === true && /"configFile":"invalid"/.test(g3.out), '配置文件损坏时照常启动：整份忽略，按环境变量运行，启动日志里说明', c3.status);
    g3.child.kill('SIGTERM'); await waitExit(g3, 3000);
  }

  // ===== 6. 设了管理令牌 =====
  console.log('设了管理令牌');
  {
    fake.mode = 'ok';
    const t = await startServer({ XH_API_BASE: base, XH_API_KEY: KEY, XH_ADMIN_TOKEN: ADMIN_TOKEN, XH_ALLOW_ORIGIN: 'https://studio.example' });
    const h = await req(t, 'GET', '/api/health');
    check(h.json.admin.open === false && h.json.admin.tokenRequired === true && !h.text.includes(ADMIN_TOKEN), 'health.admin：tokenRequired=true、open=false', h.json.admin);
    const a1 = await req(t, 'GET', '/api/admin/config');
    const a2 = await req(t, 'GET', '/api/admin/config', undefined, { 'X-Admin-Token': ADMIN_TOKEN.slice(0, -1) + 'x' });
    const a3 = await req(t, 'POST', '/api/admin/config', { image: { fallback: false } }, { 'X-Admin-Token': 'short' });
    check(a1.status === 401 && a1.json.error.code === 'admin_token_required' && a2.status === 401 && a2.json.error.code === 'admin_token_invalid' && a3.status === 401 && a3.json.error.code === 'admin_token_invalid',
      '没带令牌 → 401 admin_token_required；令牌不对（含长度不同）→ 401 admin_token_invalid', [a1.status, a2.status, a3.status]);
    const a4 = await req(t, 'GET', '/api/admin/config', undefined, { 'X-Admin-Token': ADMIN_TOKEN });
    const a5 = await req(t, 'GET', '/api/admin/config', undefined, { Authorization: `Bearer ${ADMIN_TOKEN}` });
    const a6 = await req(t, 'GET', '/api/admin/config', undefined, { 'X-Admin-Token': ADMIN_TOKEN, 'X-Forwarded-For': '203.0.113.9' });
    check(a4.status === 200 && a4.json.image.fallback === true && a5.status === 200 && a6.status === 200, '令牌正确（X-Admin-Token 或 Authorization: Bearer）→ 200；有令牌时经过反向代理也可以；之前令牌不对的那次保存没有生效', [a4.status, a5.status, a6.status]);
    const pre = await req(t, 'OPTIONS', '/api/admin/config', undefined, { Origin: 'https://studio.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-admin-token' });
    check(pre.status === 204 && /x-admin-token/i.test(pre.headers.get('access-control-allow-headers') || ''), 'CORS 预检放行 X-Admin-Token 请求头', pre.headers.get('access-control-allow-headers'));
    // 管理桶默认容量 10：上面用了 6 次，再错 4 次用完，第 11 次起 429（令牌对了也一样）
    let n = 6, limited = null;
    for (; n < 16; n++) { const r = await req(t, 'GET', '/api/admin/config', undefined, { 'X-Admin-Token': `guess-${n}` }); if (r.status === 429) { limited = r; break; } }
    const right = await req(t, 'GET', '/api/admin/config', undefined, { 'X-Admin-Token': ADMIN_TOKEN });
    const h2 = await req(t, 'GET', '/api/health');
    check(!!limited && n === 10 && right.status === 429 && h2.status === 200, `管理接口单独限流（默认容量 10）：猜错的令牌也消耗额度，第 ${n + 1} 次起 429；不影响其他接口`, { n, right: right.status });
    // 生图桶默认容量 8
    let m = 0, glim = null;
    for (; m < 12; m++) { const r = await req(t, 'POST', '/api/generate', { prompt: 'x' }); if (r.status === 429) { glim = r; break; } }
    check(!!glim && m === 8 && Number(glim.headers.get('retry-after')) > 0, `生图接口单独限流（默认容量 8）：第 ${m + 1} 次起 429 + Retry-After`, m);
    await sleep(50);
    check(!t.out.includes(ADMIN_TOKEN) && !t.out.includes('guess-') && !t.out.includes(KEY), '日志里没有管理令牌（对的、错的都不记）与密钥');
    t.child.kill('SIGTERM'); await waitExit(t, 3000);
  }

  // ===== 7. 模型修图的幂等（requestId）=====
  console.log('模型修图幂等：requestId / resume / 取消');
  {
    const { randomBytes } = require('node:crypto');
    const newId = () => randomBytes(16).toString('base64url');          // 22 个字符、128 位随机
    const imgCalls = (st) => st.calls.filter((c) => c.path.startsWith('/v1/images/')).length;
    const IP_A = '198.51.100.7', IP_B = '203.0.113.50';
    const usedIds = [];
    const id = () => { const v = newId(); usedIds.push(v); return v; };
    // 信任代理，按 X-Forwarded-For 区分「本人」与「别人」
    const i1 = await startServer({
      XH_API_BASE: base, XH_API_KEY: KEY, XH_IMAGE2_API_BASE: base2, XH_IMAGE2_API_KEY: KEY2, XH_IMAGE2_MODEL: 'seedream-test',
      XH_IMAGE_TIMEOUT_MS: '3000', XH_RATE_BURST: '500', XH_GEN_RATE_BURST: '500', XH_TRUST_PROXY: '1',
      XH_RESULT_MAX: '3', XH_RESULT_MAX_MB: '0.05', XH_RESULT_TTL_MS: '60000',
    });
    const photo = jpeg(600, 800);
    const RT_PROMPT = '修图幂等用的提示词：柔和窗光';
    const asA = { 'X-Forwarded-For': IP_A }, asB = { 'X-Forwarded-For': IP_B };
    const rt = (b, h = asA) => req(i1, 'POST', '/api/retouch', { image: photo, prompt: RT_PROMPT, consent: true, ...b }, h);
    const resume = (rid, h = asA) => req(i1, 'POST', '/api/retouch', { requestId: rid, resume: true, consent: true }, h);
    const cancel = (rid, h = asA) => req(i1, 'POST', '/api/retouch/cancel', { requestId: rid }, h);
    fake.mode = 'ok'; fake2.mode = 'ok'; fake.image = png(96, 128).split(',')[1]; fake2.image = png(64, 64).split(',')[1];
    fake.calls.length = 0; fake2.calls.length = 0;

    // ---- 格式校验：都不到上游 ----
    const bad = {
      short: await rt({ requestId: 'abcd1234' }),
      tooLong: await rt({ requestId: 'a'.repeat(65) }),
      chars: await rt({ requestId: 'abc def ghi jkl mno pqr st' }),
      dot: await rt({ requestId: 'abcdefghij.klmnopqrstuv' }),
      num: await rt({ requestId: 12345678901234567890123 }),
      resumeStr: await rt({ requestId: newId(), resume: 'true' }),
      resumeFalse: await rt({ requestId: newId(), resume: false }),
      resumeNoId: await req(i1, 'POST', '/api/retouch', { resume: true, consent: true }, asA),
      noConsent: await req(i1, 'POST', '/api/retouch', { requestId: newId(), resume: true }, asA),
      cancelBad: await cancel('short'),
      cancelMissing: await req(i1, 'POST', '/api/retouch/cancel', {}, asA),
    };
    const bc = Object.fromEntries(Object.entries(bad).map(([k, r]) => [k, `${r.status} ${r.json && r.json.error && r.json.error.code}`]));
    check(['short', 'tooLong', 'chars', 'dot', 'num'].every((k) => bc[k] === '400 bad_request_id'), 'requestId 太短（8 位）/ 超过 64 位 / 含空格或点 / 不是字符串 → 400 bad_request_id', bc);
    check(bc.resumeStr === '400 bad_resume' && bc.resumeFalse === '400 bad_resume' && bc.resumeNoId === '400 bad_resume' && bc.noConsent === '400 consent_required', 'resume 不是字面量 true、带 resume 没有 requestId → 400 bad_resume；resume 也要 consent', bc);
    check(bc.cancelBad === '400 bad_request_id' && bc.cancelMissing === '400 bad_request_id', '取消接口 requestId 不合法或缺失 → 400 bad_request_id', bc);
    check(imgCalls(fake) === 0 && imgCalls(fake2) === 0, '格式不对的请求都没有发到上游', imgCalls(fake));

    // ---- 不带 requestId：与原来一样，每次都调上游，没有 replayed ----
    const p1 = await rt({});
    const p2 = await rt({});
    check(p1.status === 200 && p2.status === 200 && !('replayed' in p1.json) && !('replayed' in p2.json) && imgCalls(fake) === 2, '不带 requestId：两次请求两次上游调用，响应里没有 replayed', imgCalls(fake));

    // ---- 同一 requestId 并发两次：只调一次上游，两边同一张图 ----
    fake.mode = 'slow'; fake.delay = 400; fake.calls.length = 0;
    const r1 = id();
    const [c1, c2] = await Promise.all([rt({ requestId: r1 }), (async () => { await sleep(80); return rt({ requestId: r1 }); })()]);
    check(c1.status === 200 && c2.status === 200 && imgCalls(fake) === 1 && c1.json.image === c2.json.image && c1.json.image.startsWith('data:image/png;base64,'),
      '同一 requestId 并发两次：假上游只被调用 1 次，两边拿到同一张图', { calls: imgCalls(fake), s: [c1.status, c2.status] });
    check(c1.json.replayed === undefined && c2.json.replayed === true && c2.json.width === 96 && c2.json.provider === 'primary', '发起的那次原样返回；挂接上来的那次带 replayed: true', [c1.json.replayed, c2.json.replayed]);
    fake.mode = 'ok';
    const c3 = await rt({ requestId: r1, prompt: '换了提示词也不再生成' });
    check(c3.status === 200 && c3.json.replayed === true && c3.json.image === c1.json.image && imgCalls(fake) === 1, '同一 requestId 完成后再发：直接返回留存的结果（replayed: true），不调上游', imgCalls(fake));
    const rs1 = await resume(r1);
    check(rs1.status === 200 && rs1.json.replayed === true && rs1.json.image === c1.json.image && rs1.json.width === 96 && imgCalls(fake) === 1, 'resume：只带 requestId、resume、consent（不带照片和提示词）就能取回', rs1.status);

    // ---- resume 没见过的 id ----
    fake.calls.length = 0;
    const unk = await resume(newId());
    check(unk.status === 404 && unk.json.error.code === 'request_unknown' && unk.json.error.message === '没有这次请求的记录' && imgCalls(fake) === 0, 'resume 没见过的 id → 404 request_unknown，假上游调用数 0', unk.json);

    // ---- 带 requestId 的请求中途断开：上游不中断，跑完后 resume 取回 ----
    fake.mode = 'slow'; fake.delay = 600; fake.calls.length = 0; fake.closed = 0;
    const r2 = id();
    const gone = await rawReq(i1, 'POST', '/api/retouch', { image: photo, prompt: RT_PROMPT, consent: true, requestId: r2 }, asA, 150);
    const early = await resume(r2);    // 还在跑：resume 挂接上去等结果
    check(gone.aborted === true && early.status === 200 && early.json.replayed === true && early.json.width === 96 && fake.closed === 0 && imgCalls(fake) === 1,
      '带 requestId 的请求 150 ms 后断开：上游没有被中断，随后的 resume 等到了结果（上游只调了 1 次）', { closed: fake.closed, calls: imgCalls(fake), status: early.status });
    fake.mode = 'ok';
    const late = await resume(r2);
    check(late.status === 200 && late.json.image === early.json.image && imgCalls(fake) === 1, '跑完以后再 resume：同一张图', late.status);
    await sleep(50);
    const l499 = logLines(i1).find((l) => l.path === '/api/retouch' && l.status === 499 && /^client_closed detached rid=[A-Za-z0-9_-]{8}$/.test(l.note || ''));
    const lbg = logLines(i1).find((l) => l.msg === 'retouch_background' && l.status === 200 && (l.note || '').endsWith(`rid=${r2.slice(0, 8)}`));
    check(!!l499 && !!lbg, '日志：断开记 499 client_closed detached，后台跑完另记一行 retouch_background（都只带 id 前 8 位）', [l499 && l499.note, lbg && lbg.note]);

    // ---- 不带 requestId 的请求断开：照旧中断上游 ----
    fake.mode = 'slow'; fake.delay = 1500; fake.closed = 0;
    const t0 = Date.now();
    const gone2 = await rawReq(i1, 'POST', '/api/retouch', { image: photo, prompt: RT_PROMPT, consent: true }, asA, 150);
    while (fake.closed === 0 && Date.now() - t0 < 1200) await sleep(20);
    check(gone2.aborted === true && fake.closed === 1 && Date.now() - t0 < 1200, `不带 requestId 的请求断开：上游随即被中断（${Date.now() - t0} ms）`, fake.closed);

    // ---- 取消进行中的请求 ----
    fake.delay = 1500; fake.closed = 0; fake.calls.length = 0;
    const r3 = id();
    const running = rt({ requestId: r3 });
    await sleep(150);
    const cx = await cancel(r3);
    const ran = await running;
    await sleep(50);
    check(cx.status === 200 && cx.json.cancelled === true && ran.status === 499 && ran.json.error.code === 'cancelled' && fake.closed === 1 && imgCalls(fake) === 1,
      '取消进行中的请求：{ cancelled: true }，上游被中断，原请求收到 499 cancelled', { cx: cx.json, ran: ran.json && ran.json.error, closed: fake.closed });
    const afterCancel = await resume(r3);
    const again = await rt({ requestId: r3 });
    check(afterCancel.status === 404 && afterCancel.json.error.code === 'request_unknown' && again.status === 409 && again.json.error.code === 'request_cancelled' && imgCalls(fake) === 1,
      '取消后：resume → 404 request_unknown；同一 id 再发生成 → 409 request_cancelled，不调上游', [afterCancel.status, again.status, again.json && again.json.error.code]);
    const cxAgain = await cancel(r3);
    check(cxAgain.status === 200 && cxAgain.json.cancelled === false, '再取消一次 → { cancelled: false }', cxAgain.json);

    // ---- 取消已完成的 ----
    fake.mode = 'ok'; fake.calls.length = 0;
    const r4 = id();
    const d4 = await rt({ requestId: r4 });
    const cx4 = await cancel(r4);
    const rs4 = await resume(r4);
    check(d4.status === 200 && cx4.json.cancelled === true && rs4.status === 404 && rs4.json.error.code === 'request_unknown', '取消已完成的：{ cancelled: true }，留存的结果删掉，resume → 404', [cx4.json, rs4.status]);

    // ---- 还没开始就取消（取消先于生成请求到达）----
    const r5 = id();
    const cx5 = await cancel(r5);
    fake.calls.length = 0;
    const late5 = await rt({ requestId: r5 });
    check(cx5.json.cancelled === false && late5.status === 409 && late5.json.error.code === 'request_cancelled' && imgCalls(fake) === 0, '先取消、后到的生成请求：取消回 { cancelled: false }，随后的生成 → 409 request_cancelled，不调上游', [cx5.json, late5.status]);

    // ---- 别人（别的 IP）拿不到、取消不了、也占不了 ----
    fake.calls.length = 0;
    const r6 = id();
    const own = await rt({ requestId: r6 });
    const bRes = await resume(r6, asB);
    const bCx = await cancel(r6, asB);
    const bNew = await rt({ requestId: r6 }, asB);
    const aRes = await resume(r6);
    check(own.status === 200 && bRes.status === 404 && bRes.json.error.code === 'request_unknown' && bCx.status === 200 && bCx.json.cancelled === false,
      '别的 IP 拿同一个 requestId：resume → 404 request_unknown（与没有记录一样），取消 → { cancelled: false }', [bRes.status, bCx.json]);
    check(bNew.status === 409 && bNew.json.error.code === 'request_conflict' && !bNew.text.includes('data:image') && aRes.status === 200 && aRes.json.image === own.json.image && imgCalls(fake) === 1,
      '别的 IP 用同一个 id 发生成 → 409 request_conflict（不调上游、不给图）；本人照样取回', [bNew.status, aRes.status, imgCalls(fake)]);

    // ---- 失败结果同样留存：主备都失败，同一 id 再来原样返回，不重调 ----
    fake.mode = 'http500'; fake2.mode = 'http404'; fake.calls.length = 0; fake2.calls.length = 0;
    const r7 = id();
    const f7 = await rt({ requestId: r7 });
    const f7b = await rt({ requestId: r7 });
    const f7r = await resume(r7);
    check(f7.status === 502 && /fallback_also_failed/.test(f7.json.error.detail) && imgCalls(fake) === 1 && imgCalls(fake2) === 1 && f7b.status === 502 && f7r.status === 502
      && JSON.stringify(f7b.json) === JSON.stringify(f7.json) && JSON.stringify(f7r.json) === JSON.stringify(f7.json) && !f7.text.includes(KEY),
      '主用 500 → 备用 404：502 结果留存；同一 id 再发、resume 都原样回 502，主备都只调了 1 次', [f7.status, imgCalls(fake), imgCalls(fake2)]);
    fake.mode = 'http500'; fake2.mode = 'ok'; fake.calls.length = 0; fake2.calls.length = 0;
    const r8 = id();
    const f8 = await rt({ requestId: r8 });
    const f8r = await resume(r8);
    check(f8.status === 200 && f8.json.provider === 'backup' && f8.json.fallback === true && f8r.json.provider === 'backup' && f8r.json.replayed === true && imgCalls(fake) === 1 && imgCalls(fake2) === 1,
      '主用失败换备用出的图同样留存，resume 取回的是备用那张', [f8.json.provider, f8r.json.provider]);
    fake.mode = 'ok'; fake2.mode = 'ok';
    // 参数不对、没有可用密钥都不留记录
    const r9 = id();
    const v9 = await rt({ requestId: r9, tier: '8k' });
    const v9r = await resume(r9);
    check(v9.status === 400 && v9.json.error.code === 'bad_tier' && v9r.status === 404, '参数校验没过的请求不留记录（resume → 404）', [v9.status, v9r.status]);

    // ---- 条数上限（测试设 3）：超出时先丢最早完成的 ----
    const ids = [id(), id(), id(), id()];
    for (const k of ids) await rt({ requestId: k });
    const got = [];
    for (const k of ids) got.push((await resume(k)).status);
    check(JSON.stringify(got) === '[404,200,200,200]', '条数上限 3：连做 4 张，最早的那条被淘汰，后 3 条可取回', got);

    // ---- 字节上限（测试设 0.05 MB）：大图挤掉最早的；单个超过上限的不留存 ----
    const bigPng = (n) => Buffer.concat([Buffer.from(png(8, 8).split(',')[1], 'base64'), randomBytes(n)]).toString('base64');
    fake.image = bigPng(15000);        // 正文约 20 KB，3 条约 60 KB > 52 KB
    const bigIds = [id(), id(), id()];
    for (const k of bigIds) await rt({ requestId: k });
    const gotBig = [];
    for (const k of bigIds) gotBig.push((await resume(k)).status);
    const prevSmall = (await resume(ids[3])).status;
    check(JSON.stringify(gotBig) === '[404,200,200]' && prevSmall === 404, '字节上限 0.05 MB：3 张约 20 KB 的图放不下，最早的被淘汰（条数上限一并生效）', { gotBig, prevSmall });
    fake.image = bigPng(45000);        // 单个约 60 KB，超过上限
    const r10 = id();
    const huge = await rt({ requestId: r10 });
    const hugeR = await resume(r10);
    const keep = (await resume(bigIds[2])).status;
    check(huge.status === 200 && huge.json.image.length > 60000 && hugeR.status === 404 && keep === 200, '单个结果超过字节上限：本次照常返回，但不留存（resume → 404），也不挤掉别的', [huge.status, hugeR.status, keep]);
    fake.image = png(96, 128).split(',')[1];

    // ---- 其他接口不受影响 ----
    const face = await req(i1, 'POST', '/api/patch', patchBody({ containsFace: true }), asA);
    const gen = await req(i1, 'POST', '/api/generate', { prompt: 'x', ratio: { w: 1, h: 1 }, requestId: newId() }, asA);
    check(face.status === 400 && face.json.error.code === 'face_not_allowed' && gen.status === 200 && !('replayed' in gen.json), '/api/patch 人脸硬闸不变；/api/generate 不认 requestId（照常生成）', [face.status, gen.status]);

    // ---- 日志 ----
    await sleep(100);
    const out = i1.out;
    const lines = logLines(i1);
    check(usedIds.every((k) => !out.includes(k)), `日志里没有完整的 requestId（${usedIds.length} 个都查过）`);
    check([r1, r2, r3, r6].every((k) => out.includes(`rid=${k.slice(0, 8)}`)), '日志 note 里记的是 rid=<前 8 位>');
    check(!out.includes(KEY) && !out.includes(KEY2) && !out.includes('SECRET') && !out.includes('data:image') && !out.includes(TINY_PNG_B64.slice(0, 32)) && !out.includes(fake.image.slice(0, 32)) && !out.includes('柔和窗光'),
      '日志里没有密钥、图片和提示词');
    const notes = lines.filter((l) => l.path === '/api/retouch').map((l) => (l.note || '').split(' ')[0]);
    check(['replayed', 'attached', 'resume', 'resume_unknown', 'request_cancelled', 'request_conflict'].every((k) => notes.includes(k)) && lines.some((l) => l.path === '/api/retouch/cancel' && /^cancel rid=\S{8} found=1 running$/.test(l.note || '')),
      '日志 note：replayed / attached / resume / resume_unknown / request_cancelled / request_conflict / cancel … found=1 running', [...new Set(notes)]);
    const allowed = new Set(['t', 'id', 'method', 'path', 'status', 'ms', 'bytesIn', 'bytesOut', 'note']);
    check(lines.filter((l) => l.method).every((l) => Object.keys(l).every((k) => allowed.has(k))) && lines.filter((l) => l.msg === 'retouch_background').every((l) => JSON.stringify(Object.keys(l)) === '["t","msg","status","ms","note"]'),
      '请求日志字段不变；后台完成的那行只有 t / msg / status / ms / note');
    i1.child.kill('SIGTERM'); await waitExit(i1, 3000);

    // ---- 留存期 + 限流桶：resume 走一般桶，不占生图桶；不信任代理时按对端地址绑定 ----
    const i2 = await startServer({ XH_API_BASE: base, XH_API_KEY: KEY, XH_IMAGE_TIMEOUT_MS: '3000', XH_RATE_BURST: '50', XH_GEN_RATE_BURST: '2', XH_RESULT_TTL_MS: '600' });
    fake.mode = 'ok'; fake.calls.length = 0;
    const rt2 = (b) => req(i2, 'POST', '/api/retouch', { image: photo, prompt: RT_PROMPT, consent: true, ...b });
    const res2 = (rid, h) => req(i2, 'POST', '/api/retouch', { requestId: rid, resume: true, consent: true }, h);
    const x = newId(), y = newId();
    const gx = await rt2({ requestId: x });
    const gy = await rt2({ requestId: y });
    const gz = await rt2({ requestId: newId() });
    const rx = await res2(x), ry = await res2(y);
    const spoof = await res2(x, { 'X-Forwarded-For': '127.0.0.1' });
    check(gx.status === 200 && gy.status === 200 && gz.status === 429 && gz.json.error.code === 'rate_limited' && Number(gz.headers.get('retry-after')) > 0 && rx.status === 200 && ry.status === 200,
      '生图桶（测试设 2）用完后生成 429；resume 走一般桶，照常取回', [gx.status, gy.status, gz.status, rx.status, ry.status]);
    check(spoof.status === 200, '没开 XH_TRUST_PROXY 时按对端地址绑定，X-Forwarded-For 不起作用', spoof.status);
    await sleep(900);
    const ex = await res2(x);
    check(ex.status === 404 && ex.json.error.code === 'request_unknown' && imgCalls(fake) === 2, '留存期（测试设 600 ms）过了：resume → 404 request_unknown', ex.status);
    i2.child.kill('SIGTERM'); await waitExit(i2, 3000);
  }

  upstream.closeAllConnections?.();
  upstream.close();
  upstream2.closeAllConnections?.();
  upstream2.close();
  rmSync(WORK, { recursive: true, force: true });
  console.log(`\n${pass} 项通过，${fail} 项未通过`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
