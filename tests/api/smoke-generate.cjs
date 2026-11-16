// 真实上游冒烟（会真的生成一张图，产生一次生图费用）。在项目根运行：node tests/api/smoke-generate.cjs
// 起服务（读项目根 .env，端口 8799）→ health → generate 一次（3:4、1K）→ admin/config → admin/test → 查日志和响应里有没有密钥。
// 只打印摘要：不打印图片、密钥和密钥末四位。生成的图存到 tmp/smoke.png。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const envText = fs.readFileSync('.env', 'utf8');
const secrets = envText.split(/\r?\n/).map((l) => /^\s*XH_[A-Z0-9_]*KEY\s*=\s*(.+)$/.exec(l)).filter(Boolean).map((m) => m[1].trim().replace(/^["']|["']$/g, '')).filter((v) => v.length >= 8);
const child = spawn(process.execPath, ['--env-file=.env', 'apps/api/server.mjs'], { env: { ...process.env, PORT: '8799', XH_ACCOUNTS: '0', XH_CONFIG_FILE: 'tmp/smoke-config.json' }, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { out += d; });
const j = async (method, path, body) => {
  const t = Date.now();
  const r = await fetch('http://127.0.0.1:8799' + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, json: JSON.parse(text), text, ms: Date.now() - t };
};
(async () => {
  for (let i = 0; i < 50 && !out.includes('"listening"'); i++) await new Promise((r) => setTimeout(r, 100));
  const h = await j('GET', '/api/health');
  console.log('health', h.status, JSON.stringify(h.json));
  const reqBody = { prompt: 'A matte white ceramic coffee mug on a light oak table, soft window light from the left, clean studio product photography, shallow depth of field', ratio: { w: 3, h: 4 }, tier: '1k' };
  console.log('generate 请求', JSON.stringify(reqBody));
  const g = await j('POST', '/api/generate', reqBody);
  if (g.status === 200) {
    const b64 = g.json.image.split(',')[1];
    fs.writeFileSync('tmp/smoke.png', Buffer.from(b64, 'base64'));
    console.log('generate 响应', g.status, JSON.stringify({ ...g.json, image: `${g.json.image.slice(0, 22)}…（${Math.round(b64.length * 0.75 / 1024)} KB）` }), `总耗时 ${g.ms} ms`);
  } else console.log('generate 响应', g.status, g.text.slice(0, 400));
  const c = await j('GET', '/api/admin/config');
  console.log('admin/config', c.status, c.text.replace(/"keyTail":"[^"]+"/g, '"keyTail":"（末四位，略）"'));
  const t = await j('POST', '/api/admin/test', { target: 'image' });
  console.log('admin/test image', t.status, JSON.stringify({ ...t.json, models: `${t.json.models.length} 个：${t.json.models.slice(0, 8).join(', ')}` }));
  const tv = await j('POST', '/api/admin/test', { target: 'vision' });
  console.log('admin/test vision', tv.status, JSON.stringify({ ...tv.json, models: `${tv.json.models.length} 个` }));
  await new Promise((r) => setTimeout(r, 200));
  const all = out + h.text + c.text + t.text + tv.text + (g.status === 200 ? JSON.stringify({ ...g.json, image: '' }) : g.text);
  console.log('密钥数', secrets.length, '日志与响应里出现密钥：', secrets.some((s) => all.includes(s)));
  console.log('--- 服务日志 ---\n' + out.trim());
  child.kill();
  process.exit(0);
})().catch((e) => { console.error(String(e)); child.kill(); process.exit(1); });
