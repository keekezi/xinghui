// 无显卡分析验证：在禁用 GPU 与 WebGL 的 Chromium 里只跑分析器（Worker 里的 CPU 分析），
// 看能不能拿到人脸框（faceBox）与皮肤掩膜（heal 的 alpha）。
// 用法：node tests/mretouch/fixtures/nogpu-probe.cjs [图片...]；默认用合成人像 + 本机示例照片（只在本机读，不外发）。
// 输出：控制台 + tmp/mretouch/nogpu.json
const { build } = require('esbuild');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const playwright = require('playwright');
const { synthFacePng } = require('./synth.cjs');

const root = join(__dirname, '../../..');
const out = join(root, 'tmp/mretouch');
const alias = { '@xinghui/recipe': join(root, 'packages/recipe/src/index.ts'), '@xinghui/engine': join(root, 'packages/engine/src/index.ts') };

(async () => {
  mkdirSync(out, { recursive: true });
  const common = { bundle: true, target: 'es2022', write: false, alias, logLevel: 'warning' };
  const w = await build({ ...common, entryPoints: [join(root, 'apps/web/src/analyze.worker.ts')], format: 'iife' });
  const m = await build({ ...common, entryPoints: [join(__dirname, 'nogpu-entry.ts')], format: 'iife', define: { __XH_WORKER_SRC__: JSON.stringify(w.outputFiles[0].text), 'import.meta.url': '"about:blank"' } });
  const js = m.outputFiles[0].text.replace(/<\/script/g, '<\\/script');
  const html = `<!doctype html><meta charset="utf-8"><body><script>${js}</script></body>`;

  const images = [];
  const synth = synthFacePng(768, 1024, {});
  images.push({ name: '合成人像 768×1024', mime: 'image/png', b64: synth.toString('base64') });
  const args = process.argv.slice(2);
  const files = args.length ? args : [join(root, 'apps/web/public/samples/sample.jpg')].filter(existsSync);
  for (const f of files) images.push({ name: f.replace(root, '').replace(/\\/g, '/'), mime: f.endsWith('.png') ? 'image/png' : 'image/jpeg', b64: readFileSync(f).toString('base64') });

  const variants = [
    { label: 'GPU 全关（--disable-gpu --disable-webgl --disable-webgl2 + 页面里 getContext(webgl2/webgl) 返回 null）', args: ['--disable-gpu', '--disable-webgl', '--disable-webgl2', '--disable-software-rasterizer'], kill: true },
    { label: 'GPU 全关 + 强制主线程（?worker=0）', args: ['--disable-gpu', '--disable-webgl', '--disable-webgl2', '--disable-software-rasterizer'], kill: true, query: '?worker=0' },
  ];
  const report = { at: new Date().toISOString(), runs: [] };
  for (const v of variants) {
    const browser = await playwright.chromium.launch({ args: v.args });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (msg) => { if (msg.type() === 'error' || msg.type() === 'warning') errors.push(`console.${msg.type()}: ${msg.text()}`); });
    if (v.kill) await page.addInitScript(`(() => { const g = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (t, ...r) { return /^(webgl2?|experimental-webgl)$/.test(t) ? null : g.call(this, t, ...r); };
      try { delete window.WebGL2RenderingContext; window.WebGL2RenderingContext = undefined; } catch {} })();`);
    await page.route('http://probe.local/**', (r) => r.fulfill({ body: html, contentType: 'text/html; charset=utf-8' }));
    await page.goto(`http://probe.local/${v.query ?? ''}`);
    const gl = await page.evaluate(() => window.__gl());
    const gpuInfo = await page.evaluate(() => (navigator.gpu ? 'navigator.gpu 存在' : '没有 navigator.gpu'));
    const run = { variant: v.label, chromium: browser.version(), gl, gpuInfo, results: [], errors };
    for (const im of images) {
      const r = await page.evaluate(async ({ b64, mime }) => {
        const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        try { return await window.__probe(new Blob([u], { type: mime })); } catch (e) { return { error: String(e && e.message || e) }; }
      }, im);
      run.results.push({ image: im.name, ...r });
    }
    report.runs.push(run);
    await browser.close();
  }
  writeFileSync(join(out, 'nogpu.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
