// 等 GPU（栅栏）的超时、兜底与取消验收（node tests/e2e/run-fence.cjs）。
// 背景：docs/审查与交接-20261114.md 的 P0-1——栅栏永远等不到信号时导出、切照片永久卡死。
// 做法：在页面里把 gl.clientWaitSync 换成「永远返回 TIMEOUT_EXPIRED」来模拟等不到信号的栅栏，然后断言：
//   A. 引擎层（只打包 packages/engine）：
//      1. 正常栅栏：settle 正常返回，不走兜底
//      2. 等不到信号：超时后先 flush、再同步等完，照常返回；诊断里有这一条（哪一步、等了多久、尺寸、走了哪条兜底）
//      3. 确认栅栏靠不住之后，后面的等待不再等满总超时；异步读回的数据与同步读回一致
//      4. 栅栏恢复正常后回到原来的行为
//      5. 取消（回调、AbortSignal）：卡在等待里也在 100 ms 内抛 AbortError
//      6. WAIT_FAILED：直接同步等完
//      7. 同步等完后有 GL 错误：抛 GpuError（gpu-gl-error），不静默
//   B. 整站（dist-preview 的本地预览）：
//      1. 栅栏全程等不到信号：照片照样出片、导出照样写出文件，诊断信息里有兜底记录
//      2. 导出卡在等待里时点取消：1 秒内回到可操作状态，没有下载
// 需要 apps/web/public/samples/sample.jpg。任何断言失败退出码为 1。
// 软件渲染（SwiftShader）下 backdrop-filter 会让合成器积压、截图极慢：测试里关掉它，原因见 tests/e2e/lib/soft-gpu.cjs
const { launchSoftGpu } = require('./lib/soft-gpu.cjs');
const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { build } = require('esbuild');
const { chromium } = require('playwright');
const { loadSample, sampleDataUrl } = require('./lib/sample.cjs');

const root = join(__dirname, '../..');
const sample = join(root, 'tests/fixtures/sample.jpg');
const html = join(root, 'dist-preview/星绘本地预览.html');
const ORIGIN = 'http://fence.local';
const LAUNCH = { args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } };

let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}

/** 页面初始化脚本：window.__stuck 为 true 时 clientWaitSync 永远返回 TIMEOUT_EXPIRED；为 'failed' 时返回 WAIT_FAILED */
const STUCK = `(() => {
  const P = WebGL2RenderingContext.prototype, real = P.clientWaitSync;
  window.__stuck = false; window.__waitCalls = 0;
  P.clientWaitSync = function (...a) {
    window.__waitCalls++;
    if (window.__stuck === true) return this.TIMEOUT_EXPIRED;
    if (window.__stuck === 'failed') return this.WAIT_FAILED;
    return real.apply(this, a);
  };
})();`;

async function engineLevel(browser) {
  console.log('\n[A] 引擎层');
  const r = await build({
    stdin: { contents: `export * from './index';`, resolveDir: join(root, 'packages/engine/src'), loader: 'ts', sourcefile: 'entry.ts' },
    bundle: true, format: 'iife', globalName: 'XH', write: false, target: 'es2022', logLevel: 'silent',
  });
  const page = await browser.newPage();
  await page.addInitScript(STUCK);
  await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }));
  await page.goto(`${ORIGIN}/`);
  await page.addScriptTag({ content: r.outputFiles[0].text });
  const res = await page.evaluate(async () => {
    const d = XH.getDevice();
    const gpu = d.gpu, gl = gpu.gl;
    const P = gpu.prog(XH.SHADER_HEAD + 'uniform float k; void main(){ o = vec4(fract(gl_FragCoord.xy / 64.), k, 1.); }');
    const t = gpu.tex(64, 64, 'rgba8'), f = gpu.tex(32, 32, 'rgba32f');
    const timed = async (fn) => { const t0 = performance.now(); let err = null, val; try { val = await fn(); } catch (e) { err = { name: e.name, code: e.code ?? null, message: e.message }; } return { ms: performance.now() - t0, err, val }; };
    const out = {};
    // 1. 正常
    gpu.run(P, t, {}, { k: 0.5 });
    out.normal = await timed(() => gpu.settle());
    out.normalStats = { ...gpu.waitStats };
    // 2. 等不到信号
    window.__stuck = true;
    gpu.run(P, t, {}, { k: 0.6 });
    out.stuck = await timed(() => gpu.settle({ timeoutMs: 400, step: '测试步骤', size: '64×64 rgba8' }));
    out.stuckNote = gpu.waitNotes[gpu.waitNotes.length - 1];
    out.deadAfter = gpu.waitStats.fenceDead;
    // 3. 之后不再等满总超时；异步读回与同步读回一致
    gpu.run(P, f, {}, { k: 0.25 });
    const want = gpu.read(f);
    out.next = await timed(() => gpu.settle());
    const ra = await timed(() => gpu.readAsync(f));
    let maxDiff = 0;
    if (ra.val) for (let i = 0; i < want.length; i++) maxDiff = Math.max(maxDiff, Math.abs(want[i] - ra.val[i]));
    out.readAsync = { ms: ra.ms, err: ra.err, len: ra.val ? ra.val.length : 0, maxDiff };
    // 读回之后同步读回还能用（像素打包缓冲的绑定已解开）
    out.syncAfter = gpu.readBytes(t).length;
    // 4. 恢复
    window.__stuck = false;
    out.recovered = await timed(() => gpu.settle());
    out.deadRecovered = gpu.waitStats.fenceDead;
    // 5. 取消
    window.__stuck = true;
    let flag = false, flagAt = 0;
    setTimeout(() => { flag = true; flagAt = performance.now(); }, 200);
    const c1 = await timed(() => gpu.settle({ cancelled: () => flag }));
    out.cancel = { ...c1, after: performance.now() - flagAt };
    const ac = new AbortController();
    let abortAt = 0;
    setTimeout(() => { abortAt = performance.now(); ac.abort(); }, 200);
    const c2 = await timed(() => gpu.readAsync(f, { signal: ac.signal }));
    out.abort = { ...c2, val: undefined, after: performance.now() - abortAt };
    out.syncAfterAbort = gpu.readBytes(t).length;
    const c3 = await timed(() => gpu.settle({ cancelled: () => true }));
    out.cancelBefore = c3;
    // 6. WAIT_FAILED
    window.__stuck = 'failed';
    out.failed = await timed(() => gpu.settle());
    out.failedNote = gpu.waitNotes[gpu.waitNotes.length - 1];
    // 7. 同步等完后有 GL 错误
    window.__stuck = true;
    gl.enable(0x1234);
    out.glError = await timed(() => gpu.settle({ timeoutMs: 100 }));
    out.glErrorNote = gpu.waitNotes[gpu.waitNotes.length - 1];
    window.__stuck = false;
    out.diag = XH.gpuDiagnostics().waits;
    out.timeout = XH.FENCE_TIMEOUT_MS;
    return out;
  });
  check(!res.normal.err && res.normal.ms < 1000 && res.normalStats.fallbacks === 0, '正常栅栏：settle 返回，不走兜底', `${res.normal.ms.toFixed(0)} ms，兜底 ${res.normalStats.fallbacks} 次`);
  const n = res.stuckNote;
  check(!res.stuck.err && res.stuck.ms >= 400 && res.stuck.ms < 3000, '等不到信号：超时后兜底，照常返回', `${res.stuck.ms.toFixed(0)} ms（总超时 400 + 再 flush 500）`);
  check(!!n && n.outcome === 'finish' && n.reason === 'timeout' && n.step === '测试步骤' && n.size === '64×64 rgba8' && n.waitedMs >= 400 && n.polls > 10, '诊断记录：哪一步、等了多久、尺寸、兜底方式', JSON.stringify(n));
  check(res.deadAfter === true && !res.next.err && res.next.ms < 800, '确认栅栏靠不住后，下一次等待不再等满总超时', `${res.next.ms.toFixed(0)} ms`);
  check(!res.readAsync.err && res.readAsync.len === 32 * 32 * 4 && res.readAsync.maxDiff < 1e-6 && res.syncAfter === 64 * 64 * 4, '异步读回走兜底后数据与同步读回一致，之后同步读回可用', JSON.stringify(res.readAsync));
  check(!res.recovered.err && res.recovered.ms < 1000 && res.deadRecovered === false, '栅栏恢复后回到正常行为', `${res.recovered.ms.toFixed(0)} ms`);
  check(res.cancel.err && res.cancel.err.name === 'AbortError' && res.cancel.after < 100, '取消回调：卡在等待里也立刻抛 AbortError', `标记后 ${res.cancel.after.toFixed(0)} ms`);
  check(res.abort.err && res.abort.err.name === 'AbortError' && res.abort.after < 100 && res.syncAfterAbort === 64 * 64 * 4, 'AbortSignal：异步读回立刻抛 AbortError，之后同步读回可用', `abort 后 ${res.abort.after.toFixed(0)} ms`);
  check(res.cancelBefore.err && res.cancelBefore.err.name === 'AbortError' && res.cancelBefore.ms < 50, '已取消时不再开始等', `${res.cancelBefore.ms.toFixed(0)} ms`);
  check(!res.failed.err && res.failed.ms < 1000 && res.failedNote && res.failedNote.reason === 'wait-failed' && res.failedNote.outcome === 'finish', 'WAIT_FAILED：直接同步等完', JSON.stringify(res.failedNote));
  check(res.glError.err && res.glError.err.code === 'gpu-gl-error' && /INVALID_ENUM/.test(res.glError.err.message) && res.glErrorNote.outcome === 'error' && res.glErrorNote.glErrors.includes('INVALID_ENUM'), '同步等完后有 GL 错误：抛 GpuError（gpu-gl-error）', res.glError.err ? res.glError.err.message : '没有抛错');
  check(res.diag && res.diag.fallbacks >= 3 && res.diag.notes.length >= 3 && res.diag.timeoutMs === res.timeout && res.timeout >= 4000 && res.timeout <= 8000, 'gpuDiagnostics().waits 里有兜底记录，默认总超时在 4–8 秒', `兜底 ${res.diag.fallbacks} 次，${res.diag.notes.length} 条记录，总超时 ${res.timeout} ms`);
  await page.close();
}

async function openApp(browser, stuckFromStart) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(STUCK);
  if (stuckFromStart) await page.addInitScript('window.__stuck = true;');
  await page.route(`${ORIGIN}/**`, (r) => r.fulfill({ path: html, contentType: 'text/html; charset=utf-8' }));
  await page.goto(`${ORIGIN}/?tier=high`);
  await page.waitForSelector('.intro');
  await page.keyboard.press('Shift');
  await page.waitForSelector('.intro', { state: 'detached' });
  const t0 = Date.now();
  await loadSample(page);
  await page.waitForFunction(() => window.__xh.settled && document.querySelector('canvas[data-layer="after"]') && document.querySelector('canvas[data-layer="after"]').width > 0, null, { timeout: 240000, polling: 200 });
  return { ctx, page, errors, readyMs: Date.now() - t0 };
}

async function appLevel(browser) {
  console.log('\n[B1] 整站：栅栏全程等不到信号');
  const a = await openApp(browser, true);
  const d1 = await a.page.evaluate(() => ({ waits: window.__xh.diagnostics.gpu.waits, report: window.__xh.report, engine: window.__xh.diagnostics.engine }));
  check(true, '照片照样出片并做完（精修档、修图单实测）', `${(a.readyMs / 1000).toFixed(1)} 秒`);
  check(d1.waits.fallbacks >= 1 && d1.waits.notes.some((n) => n.outcome === 'finish' && n.reason === 'timeout'), '诊断信息里有兜底记录', `兜底 ${d1.waits.fallbacks} 次：${d1.waits.notes.map((n) => `${n.step} ${n.waitedMs} ms→${n.outcome}`).join('；')}`);
  await a.page.locator('.top-export').click();
  await a.page.waitForSelector('.export');
  const t0 = Date.now();
  const [dl] = await Promise.all([a.page.waitForEvent('download', { timeout: 120000 }), a.page.locator('.export-go').click()]);
  const ms = Date.now() - t0;
  const file = join(root, 'tmp/fence-导出.jpg');
  await dl.saveAs(file);
  const bytes = require('node:fs').statSync(file).size;
  require('node:fs').rmSync(file, { force: true });
  check(bytes > 100000 && ms < 60000, '导出照样写出文件，不卡死', `${(ms / 1000).toFixed(1)} 秒，${Math.round(bytes / 1024)} KB`);
  const d2 = await a.page.evaluate(() => window.__xh.diagnostics.gpu.waits);
  check(d2.notes.some((n) => /分块合成|导出试画/.test(n.step) && n.outcome === 'finish' && n.size), '导出的兜底记录带步骤与尺寸', d2.notes.filter((n) => /分块合成|导出试画/.test(n.step)).slice(0, 2).map((n) => `${n.step}（${n.size}）${n.waitedMs} ms`).join('；'));
  check(!a.errors.length, '没有页面异常', a.errors.join(' | '));
  await a.ctx.close();

  console.log('\n[B2] 整站：导出卡在等待里时取消');
  const b = await openApp(browser, false);
  await b.page.locator('.top-export').click();
  await b.page.waitForSelector('.export');
  let downloaded = false;
  b.page.on('download', () => { downloaded = true; });
  // 从现在起栅栏等不到信号：导出的第一次等待会一直等到总超时（8 秒），在它中途点取消
  await b.page.evaluate(() => { window.__stuck = true; window.__waitCalls = 0; });
  await b.page.locator('.export-go').click();
  await b.page.waitForFunction(() => window.__waitCalls > 30, null, { timeout: 60000, polling: 50 });
  const stuckAt = await b.page.evaluate(() => { const p = document.querySelector('.export-progress'); return p ? p.style.transform : ''; });
  const took = await b.page.evaluate(() => new Promise((resolve) => {
    const t0 = performance.now();
    document.querySelector('.export-cancel').click();
    const tick = () => { if (!document.querySelector('.export-go.is-busy')) resolve(performance.now() - t0); else setTimeout(tick, 10); };
    tick();
  }));
  check(took < 1000, '卡在等 GPU 时点取消，1 秒内生效', `进度停在 ${stuckAt} 时取消，${took.toFixed(0)} ms 后回到可操作`);
  const calls0 = await b.page.evaluate(() => window.__waitCalls);
  await b.page.waitForTimeout(1500);
  const calls1 = await b.page.evaluate(() => window.__waitCalls);
  check(calls1 === calls0 && !downloaded, '取消后不再等 GPU，也没有下载', `取消后 1.5 秒内查栅栏 ${calls1 - calls0} 次`);
  // 取消之后还能正常导出
  await b.page.evaluate(() => { window.__stuck = false; });
  const [dl2] = await Promise.all([b.page.waitForEvent('download', { timeout: 120000 }), b.page.locator('.export-go').click()]);
  check(!!dl2, '取消之后再导出，正常写出文件');
  check(!b.errors.length, '没有页面异常', b.errors.join(' | '));
  await b.ctx.close();
}

(async () => {
  if (!existsSync(sample)) { console.log('没有示例照片，跳过。'); process.exit(0); }
  const browser = await launchSoftGpu(chromium, LAUNCH);
  try {
    await engineLevel(browser);
    if (process.env.XH_FENCE_ENGINE_ONLY) return;
    execFileSync(process.execPath, [join(root, 'scripts/build-preview.cjs')], { env: { ...process.env, XH_SAMPLE: sample }, stdio: 'ignore' });
    await appLevel(browser);
  } finally {
    await browser.close().catch(() => {});
    console.log(`\n${failures ? `失败 ${failures} 项` : '全部通过'}。`);
    process.exitCode = failures ? 1 : 0;
  }
})().catch((e) => { console.error(e); process.exit(1); });
