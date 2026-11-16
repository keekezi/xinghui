// 真图探针：在禁用 GPU 的 Chromium 里对真实照片跑比对与保脸合成，记录耗时与分档。
// 照片只在本机浏览器里读，不发往任何服务。用法：node tests/mretouch/fixtures/real-probe.cjs [照片...]
// 默认用本机示例照片 apps/web/public/samples/sample.jpg。结果打印到控制台并写进 docs/验收/20261115-模型修图/测试日志/real-probe.log（只有数字，不存图）。
const { build } = require('esbuild');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const playwright = require('playwright');

const root = join(__dirname, '../../..');
const out = [];
const say = (s) => { console.log(s); out.push(s); };
(async () => {
  say(`真图探针（无显卡 Chromium，比对 + 保脸合成）· ${new Date().toISOString()}`);
  const alias = { '@xinghui/recipe': join(root, 'packages/recipe/src/index.ts'), '@xinghui/engine': join(root, 'packages/engine/src/index.ts') };
  const common = { bundle: true, target: 'es2022', write: false, alias, logLevel: 'warning' };
  const w = await build({ ...common, entryPoints: [join(root, 'apps/web/src/analyze.worker.ts')], format: 'iife' });
  const m = await build({ ...common, entryPoints: [join(__dirname, 'real-entry.ts')], format: 'iife', define: { __XH_WORKER_SRC__: JSON.stringify(w.outputFiles[0].text), 'import.meta.url': '"about:blank"' } });
  const html = `<!doctype html><meta charset="utf-8"><body><script>${m.outputFiles[0].text.replace(/<\/script/g, '<\\/script')}</script></body>`;
  const files = process.argv.slice(2).length ? process.argv.slice(2) : [join(root, 'apps/web/public/samples/sample.jpg')].filter(existsSync);
  const browser = await playwright.chromium.launch({ args: ['--disable-gpu', '--disable-webgl', '--disable-webgl2'] });
  const page = await browser.newPage();
  await page.route('http://real.local/**', (r) => r.fulfill({ body: html, contentType: 'text/html; charset=utf-8' }));
  await page.goto('http://real.local/');
  const cases = [
    { name: '提亮 + 加饱和 + 柔化 1.2px，平移 (6, −4)', opts: { dx: 6, dy: -4, scale: 1, filter: 'brightness(1.18) saturate(1.15) blur(1.2px)' } },
    { name: '偏暖 + 提亮，放大 1.02 倍', opts: { dx: 0, dy: 0, scale: 1.02, filter: 'brightness(1.1) sepia(0.15) saturate(1.1)' } },
    { name: '黑白风格', opts: { dx: 3, dy: 2, scale: 1, filter: 'grayscale(1) contrast(1.1)', mono: true } },
    { name: '放大 1.10 倍（应当配准不过关）', opts: { dx: 0, dy: 0, scale: 1.1, filter: 'brightness(1.05)' } },
  ];
  for (const f of files) {
    const b64 = readFileSync(f).toString('base64');
    const mime = f.endsWith('.png') ? 'image/png' : 'image/jpeg';
    say(`\n${f.replace(root, '').replace(/\\/g, '/')}（只在本机浏览器里读）`);
    for (const c of cases) {
      const r = await page.evaluate(({ b64, mime, opts }) => window.__real(b64, mime, opts), { b64, mime, opts: c.opts });
      say(`  ${c.name}：${JSON.stringify(r)}`);
    }
  }
  await browser.close();
  const dir = join(root, 'docs/验收/20261115-模型修图/测试日志');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'real-probe.log'), out.join('\n') + '\n');
})().catch((e) => { console.error(e); process.exit(1); });
