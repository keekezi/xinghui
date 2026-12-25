// 在本机的真显卡上跑一遍，把速度和报错记下来。只在自己的电脑上用：
//   npm run build && node tests/perf/real-gpu.cjs
// 会弹出一个浏览器窗口约 20 秒后自动关掉。结果写到 tmp/本机/17-real-gpu.json。
const { spawn } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const { chromium, webkit } = require('playwright');
const { loadSample, sampleDataUrl } = require('../e2e/lib/sample.cjs');

const PORT = 8793;
async function run(name, launch) {
  const out = { browser: name, console: [], errors: [] };
  let b;
  try {
    b = await launch();
    const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
    p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') out.console.push(`${m.type()}: ${m.text().slice(0, 500)}`); });
    p.on('pageerror', (e) => out.errors.push(String(e.stack || e).slice(0, 1000)));
    p.on('requestfailed', (r) => out.errors.push(`请求失败 ${r.url()} ${r.failure()?.errorText}`));
    await p.goto(`http://127.0.0.1:${PORT}/`);
    out.gl = await p.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2');
      if (!gl) return { webgl2: false };
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        webgl2: true,
        renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE),
        colorFloat: !!gl.getExtension('EXT_color_buffer_float'),
        colorHalfFloat: !!gl.getExtension('EXT_color_buffer_half_float'),
        floatLinear: !!gl.getExtension('OES_texture_float_linear'),
        cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory ?? null, ua: navigator.userAgent,
      };
    });
    await p.keyboard.press('a');
    await p.waitForTimeout(800);
    const t0 = Date.now();
    await loadSample(p);
    await p.waitForFunction(() => document.querySelector('.frame canvas') || window.__xhError || /示意/.test(document.querySelector('.demo-note')?.textContent ?? ''), null, { timeout: 30000 }).catch(() => {});
    out.clickToResultMs = Date.now() - t0;
    await p.waitForTimeout(6000);
    out.state = await p.evaluate(() => ({
      engineError: window.__xhError ?? null,
      note: document.querySelector('.demo-note')?.textContent ?? null,
      hasCanvas: !!document.querySelector('.frame canvas'),
      aiMark: !!document.querySelector('.ai'),
      tier: window.__xh?.tier ?? null,
      metrics: window.__xh?.metrics?.last ?? null,
      render: (() => { try { return window.__xh?.bench?.(8) ?? null; } catch (e) { return String(e); } })(),
    }));
  } catch (e) {
    out.errors.push('脚本出错 ' + String(e).slice(0, 500));
  } finally {
    await b?.close().catch(() => {});
  }
  return out;
}

(async () => {
  mkdirSync('tmp/本机', { recursive: true });
  const srv = spawn(process.execPath, ['--env-file-if-exists=.env', 'apps/api/server.mjs'], { env: { ...process.env, PORT: String(PORT), XH_ACCOUNTS: '0' }, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1200));
  const results = [];
  // 1. 本机装的 Chrome（真显卡）；没装就跳过
  results.push(await run('chrome', () => chromium.launch({ channel: 'chrome', headless: false })));
  // 2. Playwright 自带的 Chromium，有窗口模式（一般也走真显卡）
  results.push(await run('chromium', () => chromium.launch({ headless: false })));
  // 3. Safari 内核（没装 Playwright 的 webkit 就跳过）
  results.push(await run('webkit', () => webkit.launch({ headless: false })));
  srv.kill('SIGTERM');
  writeFileSync('tmp/本机/17-real-gpu.json', JSON.stringify(results, null, 2));
  for (const r of results) console.log(r.browser, r.state?.hasCanvas ? '引擎正常' : '引擎没起来', r.clickToResultMs ?? '-', 'ms', r.state?.engineError ? '报错：' + r.state.engineError.split('\n')[0] : '');
  console.log('跑完了');
})();
