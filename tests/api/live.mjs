// 对真实上游的联调脚本（会真的调用模型，产生少量费用）。只在本机终端跑：
//   node --env-file=.env tests/api/live.mjs
// 需要 tmp/预览768.jpg（长边 768 的预览图）。结果写到 tmp/本机/，不打印密钥和图片内容。
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const out = 'tmp/本机';
mkdirSync(out, { recursive: true });
const port = 8791;
const srv = spawn(process.execPath, ['apps/api/server.mjs'], { env: { ...process.env, PORT: String(port), XH_ACCOUNTS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
await new Promise((r) => setTimeout(r, 1200));

const post = async (path, body) => {
  const t = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, ms: Date.now() - t, text };
  } catch (e) {
    return { status: 0, ms: Date.now() - t, text: String(e) };
  }
};
// 结果里的图片数据只留前 80 个字符，免得日志巨大
const trim = (s) => s.replace(/(data:image\/[a-z]+;base64,[A-Za-z0-9+/]{80})[A-Za-z0-9+/=]+/g, '$1…');

const preview = 'data:image/jpeg;base64,' + readFileSync('tmp/预览768.jpg').toString('base64');
const facts = { hasFace: true, skinLuma: 0.23, blotch: 0.34, blemishes: 3, moles: 4, wbShift: 0.09, aspect: 0.75 };
const recipe = { engine: '0.2', look: 'toukou', strength: 0.7, even: 0.7, blemish: 1, light: 0.6, glow: 0.3 };

const advice = await post('/api/advice', { preview, facts, recipe });
writeFileSync(`${out}/10-advice.json`, JSON.stringify({ status: advice.status, ms: advice.ms, body: trim(advice.text) }, null, 2));
console.log('advice', advice.status, advice.ms + ' ms');

const look = await post('/api/look', { prompt: 'soft window light portrait color palette, warm skin, clean neutral background, no people, abstract color swatch' });
writeFileSync(`${out}/11-look.json`, JSON.stringify({ status: look.status, ms: look.ms, body: trim(look.text) }, null, 2));
console.log('look', look.status, look.ms + ' ms');

srv.kill('SIGTERM');
await new Promise((r) => setTimeout(r, 500));
writeFileSync(`${out}/12-live-server.log`, log);
console.log('跑完了');
