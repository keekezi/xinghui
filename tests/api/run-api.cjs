// 薄服务端测试：本机起一个假的 OpenAI 兼容上游（成功 / 超时 / 返回垃圾 / 500 / 404 / 连接被掐断），再起真服务指向它，逐条断言。
// 静态托管另见 tests/api/run-static.cjs。
// 用法：node tests/api/run-api.cjs（npm run test:api）。不需要网络、不需要第三方依赖。失败退出码 1。
const http = require('node:http');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { join } = require('node:path');

const SERVER = join(__dirname, '../../apps/api/server.mjs');
const KEY = 'sk-test-SECRET-0123456789abcdef';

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

// ---------- 假上游 ----------
const fake = { mode: 'ok', calls: [], lastAuth: null };
const TINY_PNG_B64 = png(4, 4).split(',')[1];
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    fake.calls.push({ path: req.url, ct: req.headers['content-type'] || '', size: body.length, body });
    fake.lastAuth = req.headers.authorization;
    const send = (status, obj) => { const b = typeof obj === 'string' ? obj : JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(b); };
    if (fake.mode === 'timeout') return;   // 不回应，等服务端超时
    if (fake.mode === 'http500') return send(500, { error: { message: `upstream exploded, key=${KEY}` } });
    if (fake.mode === 'http404') return send(404, { error: { message: `model not found; echo Authorization: Bearer ${KEY}; img=${TINY_PNG_B64}${'QUJD'.repeat(20)}` } });
    if (fake.mode === 'reset') return req.socket.destroy();   // 连接中途被掐断（模拟中转站/防火墙断开长连接）
    if (req.url === '/v1/chat/completions') {
      if (fake.mode === 'garbage') return send(200, { choices: [{ message: { content: 'This photo looks great! I would brighten it a bit.' } }] });
      if (fake.mode === 'notjson') return send(200, '<html>502 Bad Gateway</html>');
      const content = '```json\n' + JSON.stringify({ light: 0.75, even: 0.6, look: 'film', scene: 'portrait', confidence: 0.8, reason: '眼窝偏暗', evil: 'drop me', fieldConfidence: { look: 0.5, bogus: 3 } }) + '\n```';
      return send(200, { choices: [{ message: { content } }] });
    }
    if (req.url === '/v1/images/edits' || req.url === '/v1/images/generations') return send(200, { data: [{ b64_json: TINY_PNG_B64 }] });
    send(404, { error: 'nope' });
  });
});

// ---------- 起真服务 ----------
function startServer(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, PORT: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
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
    check(h.status === 200 && h.json.keyConfigured === false && h.json.models.vision === 'MiniMax-M3.1-flash' && h.json.models.image === 'gpt-image-2.5', 'health：keyConfigured=false、默认模型名（MiniMax-M3.1-flash / gpt-image-2.5）', h.json);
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
    check(!!ec && ec.ct.startsWith('multipart/form-data') && ec.body.includes('gpt-image-2.5') && ec.body.includes('name="mask"'), 'images/edits：multipart、图像模型、带遮罩');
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
    check(!!gen && genBody.model === 'gpt-image-2.5' && genBody.response_format === 'b64_json', 'look 文本到图走 images/generations，默认生图模型；设了 XH_IMAGE_RESPONSE_FORMAT 才带 response_format', genBody);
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
  const s2 = await startServer({ XH_API_BASE: base, XH_API_KEY: KEY, XH_ADVICE_TIMEOUT_MS: '800' });
  const pending = req(s2, 'POST', '/api/advice', { preview, facts, recipe });
  await new Promise((r) => setTimeout(r, 150));
  s2.child.kill('SIGTERM');
  const pr = await pending;
  const code = await waitExit(s2, 5000);
  check(pr.status === 200 && pr.json.advice === null && pr.json.reason === 'upstream_timeout', '退出前进行中的请求照常走完（上游超时 → advice:null）', pr.json);
  check(code === 0, 'SIGTERM 后正常退出（退出码 0）', code);
  check(/"msg":"shutdown"/.test(s2.out) && /"msg":"closed"/.test(s2.out), '日志记录退出过程');

  for (const st of [s]) { st.child.kill('SIGTERM'); await waitExit(st, 3000); }
  upstream.closeAllConnections?.();
  upstream.close();
  console.log(`\n${pass} 项通过，${fail} 项未通过`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
