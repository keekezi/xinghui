// 生图接口诊断（只在本机终端跑，会真的调用上游）：
//   node --env-file=.env tests/api/diagnose-image.mjs            全部 5 步
//   node --env-file=.env tests/api/diagnose-image.mjs 0 3        只跑第 0、3 步
//
// 费用：第 0 步（GET /models）不生图、不收费；第 1–4 步每步都可能生成一张 1024×1024 的图，
// 全部跑完最多产生 4 次生图费用（流式那一步如果上游不支持流式，通常直接报错、不收费）。
//
// 背景：/api/look 对真实上游 51 秒后报 upstream_unreachable，看不出原因。这个脚本绕过服务端，直接对上游依次试几种常见形态，
// 把每一步的状态码、到响应头的时间、总耗时、content-type、响应前 300 个字符（base64 和密钥已抹掉）、网络错误类别
// 写到 tmp/本机/13-image-diagnose.json。全程不打印密钥。
//   0. GET  /models                                  看生图模型在不在列表里（不收费）
//   1. POST /images/generations                      model、prompt、size 1024x1024、n=1（不带 response_format）
//   2. POST /images/generations + response_format: b64_json
//   3. POST /chat/completions（非流式）              有些中转站把生图模型挂在 chat 上，回 markdown 图片链接或 base64
//   4. POST /chat/completions（stream: true）         流式：看是不是长时间无数据被中间设备掐断
// 每步超时 180 秒。
import { mkdirSync, writeFileSync } from 'node:fs';

const key = process.env.XH_API_KEY || '';
const base = (process.env.XH_API_BASE || 'https://api.kabuai.cn/v1').replace(/\/+$/, '');
const model = process.env.XH_IMAGE_MODEL || 'gpt-image-2.5';
const TIMEOUT = 180000;
const PROMPT = 'soft window light portrait color palette, warm skin tones, clean neutral background, abstract color swatch, no people';
const out = 'tmp/本机';
const file = `${out}/13-image-diagnose.json`;

if (!key) {
  console.error('没有 XH_API_KEY。请在项目根目录用：node --env-file=.env tests/api/diagnose-image.mjs');
  process.exit(1);
}

/** 抹掉密钥、长串 base64 / 令牌，只留可读的结构 */
function scrub(s) {
  return String(s)
    .split(key).join('[密钥]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [密钥]')
    .replace(/data:([a-z]+\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]*/gi, (_, t) => `[data-url ${t}]`)
    .replace(/[A-Za-z0-9+/_=-]{40,}/g, (m) => `[长串 ${m.length} 字符]`);
}

/** 网络错误沿 cause 链取错误码 */
function netCode(e) {
  const codes = [];
  for (let c = e, i = 0; c && typeof c === 'object' && i < 4; c = c.cause, i++) {
    const v = c.code || c.name;
    if (typeof v === 'string' && !codes.includes(v)) codes.push(v);
  }
  return codes.join('/') || 'unknown';
}

/** 粗看响应里有没有图、是哪种形态 */
function shapeOf(text) {
  const found = [];
  if (/"b64_json"\s*:\s*"[A-Za-z0-9+/=]{100,}/.test(text)) found.push('b64_json');
  if (/"url"\s*:\s*"https?:\/\//.test(text)) found.push('url');
  if (/!\[[^\]]*\]\((https?:|data:)/.test(text)) found.push('markdown 图片');
  if (/data:image\/[a-z]+;base64,/.test(text)) found.push('data URL');
  return found;
}

async function attempt(name, path, init, { stream = false } = {}) {
  const t0 = Date.now();
  const r = { name, path, model, ms: null, msToHeaders: null, status: null, contentType: null, server: null, bytes: 0, head: null, imageShape: [], error: null };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error('timeout')), TIMEOUT);
  try {
    const res = await fetch(base + path, { ...init, signal: ctl.signal, headers: { ...(init.headers || {}), Authorization: `Bearer ${key}` } });
    r.msToHeaders = Date.now() - t0;
    r.status = res.status;
    r.contentType = res.headers.get('content-type');
    r.server = res.headers.get('server');
    let text = '';
    if (stream && res.body) {
      // 流式：逐块读，记首块到达时间和块数（看是否长时间没有数据）
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      r.chunks = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!r.chunks) r.msToFirstChunk = Date.now() - t0;
        r.chunks++;
        r.bytes += value.length;
        if (text.length < 200000) text += dec.decode(value, { stream: true });
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      r.bytes = buf.length;
      text = buf.toString('utf8');
    }
    r.imageShape = shapeOf(text);
    if (path === '/models') {
      // 模型列表：只记生图模型在不在、以及名字里带 image 之类的模型 id（模型名不敏感）
      try {
        const ids = (JSON.parse(text).data || []).map((m) => String(m.id));
        r.modelCount = ids.length;
        r.hasModel = ids.includes(model);
        r.imageLikeModels = ids.filter((id) => /image|img|dall|flux|draw|paint/i.test(id)).slice(0, 40);
      } catch { r.modelsParse = '不是 JSON'; }
    }
    r.head = scrub(text.slice(0, 300));
  } catch (e) {
    r.error = ctl.signal.aborted ? `timeout（${TIMEOUT / 1000} 秒）` : `network_error: ${netCode(e)}`;
  } finally {
    clearTimeout(timer);
    r.ms = Date.now() - t0;
  }
  const shape = r.imageShape.length ? `，有图：${r.imageShape.join('、')}` : '';
  console.log(`${name}：${r.error ?? `HTTP ${r.status}`}，${(r.ms / 1000).toFixed(1)} 秒（响应头 ${r.msToHeaders ?? '-'} ms）${shape}`);
  return r;
}

const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const STEPS = [
  () => attempt('0 GET /models', '/models', { method: 'GET' }),
  () => attempt('1 images/generations', '/images/generations', json({ model, prompt: PROMPT, size: '1024x1024', n: 1 })),
  () => attempt('2 images/generations + b64_json', '/images/generations', json({ model, prompt: PROMPT, size: '1024x1024', n: 1, response_format: 'b64_json' })),
  () => attempt('3 chat/completions', '/chat/completions', json({ model, messages: [{ role: 'user', content: `Generate an image: ${PROMPT}` }] })),
  () => attempt('4 chat/completions stream', '/chat/completions', json({ model, stream: true, messages: [{ role: 'user', content: `Generate an image: ${PROMPT}` }] }), { stream: true }),
];

const pick = process.argv.slice(2).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < STEPS.length);
const order = pick.length ? pick : STEPS.map((_, i) => i);
mkdirSync(out, { recursive: true });
console.log(`上游 ${base}，生图模型 ${model}，依次试第 ${order.join('、')} 步（每步最多等 ${TIMEOUT / 1000} 秒）`);
const results = [];
for (const i of order) {
  const r = await STEPS[i]();
  if (i === 0 && r.hasModel !== undefined) console.log(`  模型列表 ${r.modelCount} 个，${r.hasModel ? '有' : '没有'} ${model}；像生图的：${r.imageLikeModels.join('、') || '（无）'}`);
  results.push(r);
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), base, model, node: process.version, results }, null, 2));
}
console.log(`结果写到 ${file}（不含密钥；base64 已抹掉）`);
