// 稳健性验收：用 Playwright 的 addInitScript 注入故障，模拟真显卡 / 别的浏览器与 SwiftShader 的差异，
// 断言都能出真成片（不是示意效果）；只有完全没有 WebGL2 时本机修图才用不了：看片台显示原片（不叠假调色、不写「示意效果」），
// 由模型修图接手（引导卡），原因码准确。
// 用法：NODE_PATH=/opt/npm-tools/node_modules npm run test:robust
// 需要测试样片 apps/web/public/samples/sample.jpg（构建本地预览时内联）。截图写到 tmp/robust/。
//
// 一、三套显卡方案（?gfx=a|b|c）各跑一遍核心流程（出片 → 强度 0 = 原片 → 换风格 → 导出），
//     比较 B、C 与 A 的成片（同一参数、同一尺寸）的平均差与最大差。
// 二、故障注入（每项一个新页面）：
//   ① getExtension('EXT_color_buffer_half_float') 返回 null
//   ② 对 RGBA16F 帧缓冲用 FLOAT 的 readPixels 报 INVALID_OPERATION（按当前绑定的帧缓冲上挂的纹理的内部格式判断）
//   ③ OES_texture_float_linear 返回 null
//   ④ 构造模块 Worker 抛错 → 经典 Worker
//   ⑤ Worker 构造成功但永不回消息 → 握手超时 → 主线程
//   ⑥ OffscreenCanvas 未定义（页面与 Worker 里都没有）→ 主线程解码、Worker 分析
//   ⑦ createImageBitmap 带选项时抛错（页面与 Worker）→ 主线程用 <img> 解码
//   ⑧ EXT_color_buffer_float 与 half 都没有 → 只能走方案 C
//   ⑨ 完全没有 webgl2 → 不走示意显影，看片台是原片、没有 CSS 调色和「示意效果」字样，切到模型修图并出引导卡，原因码 gpu-no-webgl2
//   ⑩ 出片后上下文丢失（WEBGL_lose_context）→ 自动重建，再次出真成片
// 三、Playwright 自带的 webkit：本环境装了就跑一遍核心流程，没装就跳过并写明。
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const playwright = require('playwright');

const root = join(__dirname, '../..');
const sample = join(root, 'apps/web/public/samples/sample.jpg');
const outDir = join(root, 'tmp/robust');
const html = join(root, 'dist-preview/星绘本地预览.html');
const ORIGIN = 'http://robust.local';
const LAUNCH = { args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } };

let failures = 0;
const results = [];
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  results.push({ ok, what, detail });
  if (!ok) failures++;
}

// Worker 里的故障：包一层 URL.createObjectURL，给 JS 的 Blob 前面拼一段前置脚本（Blob 构造可以直接接 Blob）
const workerPrelude = (code) => `(() => {
  const PRE = ${JSON.stringify(code)};
  const orig = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (b) => (b instanceof Blob && /javascript/.test(b.type) ? orig(new Blob([PRE, ';\\n', b], { type: b.type })) : orig(b));
})();`;

const NO_EXT = (names) => `(() => {
  const NO = ${JSON.stringify(names)};
  const g = WebGL2RenderingContext.prototype.getExtension;
  WebGL2RenderingContext.prototype.getExtension = function (n) { return NO.includes(n) ? null : g.call(this, n); };
  const s = WebGL2RenderingContext.prototype.getSupportedExtensions;
  WebGL2RenderingContext.prototype.getSupportedExtensions = function () { return (s.call(this) || []).filter((n) => !NO.includes(n)); };
})();`;

// ② 跟踪纹理的内部格式与帧缓冲的挂载；对 RGBA16F 帧缓冲的 FLOAT 读回制造 INVALID_OPERATION
const HALF_READ_FAIL = `(() => {
  const P = WebGL2RenderingContext.prototype;
  const fmt = new WeakMap(), units = new WeakMap(), att = new WeakMap(), fbOf = new WeakMap(), pending = new WeakMap();
  window.__halfReadBlocked = 0;
  const curTex = (gl) => { const u = units.get(gl); return u ? u.map.get(u.active) : null; };
  const aT = P.activeTexture; P.activeTexture = function (t) { const u = units.get(this) || { active: this.TEXTURE0, map: new Map() }; u.active = t; units.set(this, u); return aT.call(this, t); };
  const bT = P.bindTexture; P.bindTexture = function (tg, t) { const u = units.get(this) || { active: this.TEXTURE0, map: new Map() }; u.map.set(u.active, t); units.set(this, u); return bT.call(this, tg, t); };
  const tI = P.texImage2D; P.texImage2D = function (...a) { const t = curTex(this); if (t && typeof a[2] === 'number') fmt.set(t, a[2]); return tI.apply(this, a); };
  const bF = P.bindFramebuffer; P.bindFramebuffer = function (tg, f) { fbOf.set(this, f); return bF.call(this, tg, f); };
  const fT = P.framebufferTexture2D; P.framebufferTexture2D = function (tg, a, tt, t, l) { const f = fbOf.get(this); if (f) att.set(f, t); return fT.call(this, tg, a, tt, t, l); };
  const rP = P.readPixels; P.readPixels = function (x, y, w, h, f, type, ...rest) {
    const fb = fbOf.get(this), t = fb ? att.get(fb) : null;
    if (t && fmt.get(t) === this.RGBA16F && type === this.FLOAT) { pending.set(this, this.INVALID_OPERATION); window.__halfReadBlocked++; return; }
    return rP.call(this, x, y, w, h, f, type, ...rest);
  };
  const gE = P.getError; P.getError = function () { const p = pending.get(this); if (p) { pending.delete(this); return p; } return gE.call(this); };
})();`;

const MODULE_WORKER_THROWS = `(() => {
  const W = window.Worker;
  window.__workerTries = [];
  window.Worker = function (url, opts) { window.__workerTries.push(opts && opts.type || 'classic');
    if (opts && opts.type === 'module') throw new TypeError('模拟：不支持模块 Worker');
    return new W(url, opts); };
  window.Worker.prototype = W.prototype;
})();`;

const WORKER_SILENT = `(() => {
  window.__workerTries = [];
  window.Worker = function (url, opts) { window.__workerTries.push(opts && opts.type || 'classic');
    // 构造成功、什么都不做、永远不回消息
    return { postMessage() {}, terminate() {}, addEventListener() {}, removeEventListener() {}, onmessage: null, onerror: null }; };
})();`;

const NO_OFFSCREEN = `try { delete self.OffscreenCanvas; } catch (e) {} self.OffscreenCanvas = undefined;`;
const BITMAP_OPTIONS_THROW = `(() => { const c = self.createImageBitmap; self.createImageBitmap = function (...a) {
  const last = a[a.length - 1];
  if (a.length > 1 && last && typeof last === 'object' && !(last instanceof Blob)) return Promise.reject(new TypeError('模拟：不支持 ImageBitmapOptions'));
  return c.apply(self, a); }; })();`;

const NO_WEBGL2 = `(() => { const g = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, ...r) { return t === 'webgl2' ? null : g.call(this, t, ...r); }; })();`;

const CAPTURE_GL = `(() => { window.__gls = []; const g = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, ...r) { const c = g.call(this, t, ...r); if (t === 'webgl2' && c && !window.__gls.includes(c)) window.__gls.push(c); return c; }; })();`;

const HELPERS = `window.__t = {
  canvas(l) { return document.querySelector('canvas[data-layer="' + l + '"]'); },
  px(c) { return c.getContext('2d').getImageData(0, 0, c.width, c.height).data; },
  diff(a, b) { const p = this.px(a), q = this.px(b); if (p.length !== q.length) return { mean: 255, max: 255 };
    let m = 0, s = 0, n = 0; for (let i = 0; i < p.length; i += 4) for (let k = 0; k < 3; k++) { const d = Math.abs(p[i + k] - q[i + k]); if (d > m) m = d; s += d; n++; } return { mean: s / n, max: m }; },
};`;

async function openPage(browser, query, inits = []) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const s of [HELPERS, ...inits]) await page.addInitScript(s);
  await page.route(`${ORIGIN}/**`, (r) => r.fulfill({ path: html, contentType: 'text/html; charset=utf-8' }));
  await page.goto(`${ORIGIN}/${query}`);
  await page.waitForSelector('.intro');
  await page.keyboard.press('Shift');
  await page.waitForSelector('.intro', { state: 'detached' });
  await page.getByRole('button', { name: '用示例看看' }).click();
  return { ctx, page, errors };
}

/** 等到「真成片」「引擎不可用」「示意效果」三者之一（failed：引擎报了原因码且页面已就绪） */
async function settle(page, timeout = 240000) {
  const h = await page.waitForFunction(() => {
    if (document.querySelector('.app.is-ready') && window.__xh.diagnostics?.engine?.code) return 'failed';
    if (document.querySelector('.demo-note') && document.querySelector('.app.is-ready')) return 'demo';
    const a = window.__t.canvas('after'), b = window.__t.canvas('before');
    if (window.__xh.settled && a && b && a.width > 0 && a.width === b.width && window.__t.diff(a, b).mean > 0.5) return 'real';
    return null;
  }, null, { timeout, polling: 400 });
  return h.jsonValue();
}

async function realChecks(page, label) {
  const info = await page.evaluate(() => {
    const d = window.__xh.diagnostics;
    const a = window.__t.canvas('after'), b = window.__t.canvas('before');
    return { plan: d.gpu.plan, readPaths: d.gpu.readPaths, worker: d.worker, size: window.__xh.size, diff: window.__t.diff(a, b), note: document.querySelector('.demo-note')?.textContent ?? null, report: window.__xh.report };
  });
  check(!info.note && info.diff.mean > 0.5 && info.report && info.report.hasFace, `${label}：出真成片（不是示意效果）`, `方案 ${info.plan}，Worker ${info.worker.mode}/${info.worker.kind ?? '-'}${info.worker.pixelMode ? '（主线程解码）' : ''}，成片与原片平均差 ${info.diff.mean.toFixed(2)}`);
  return info;
}

async function afterPixels(page) {
  return page.evaluate(() => Array.from(window.__t.px(window.__t.canvas('after'))));
}
function pixDiff(a, b) {
  if (a.length !== b.length) return { mean: 255, max: 255 };
  let m = 0, s = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { const d = Math.abs(a[i + k] - b[i + k]); if (d > m) m = d; s += d; n++; }
  return { mean: s / n, max: m };
}

(async () => {
  if (!existsSync(sample)) { console.log('没有示例照片，跳过。'); process.exit(0); }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  execFileSync(process.execPath, [join(root, 'scripts/build-preview.cjs')], { env: { ...process.env, XH_SAMPLE: sample }, stdio: 'inherit' });
  check(readFileSync(html, 'utf8').includes('window.__XH_SAMPLE__="data:image/jpeg'), '本地预览带示例照片');
  const browser = await playwright.chromium.launch(LAUNCH);
  const summary = { plans: {}, faults: {} };
  try {
    // ———————— 一、三套显卡方案 ————————
    console.log('\n[一] 三套显卡方案（?gfx=a|b|c，?tier=high，样片 1280×1707）');
    const pix = {};
    for (const plan of process.env.XH_ROBUST_ONLY ? [] : ['a', 'b', 'c']) {
      const t0 = Date.now();
      const { ctx, page, errors } = await openPage(browser, `?tier=high&gfx=${plan}`);
      const st = await settle(page);
      check(st === 'real', `方案 ${plan.toUpperCase()}：出片`, `${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
      if (st !== 'real') { await page.screenshot({ path: join(outDir, `方案${plan}-失败.png`) }); await ctx.close(); continue; }
      const info = await realChecks(page, `方案 ${plan.toUpperCase()}`);
      check(info.plan === plan, `方案 ${plan.toUpperCase()}：确实用的是这一套`, JSON.stringify(info.plan));
      pix[plan] = await afterPixels(page);
      // 强度 0 = 原片
      await page.locator('.bar .slider').focus();
      await page.keyboard.press('Home');
      await page.waitForTimeout(800);
      const z = await page.evaluate(() => window.__t.diff(window.__t.canvas('after'), window.__t.canvas('before')));
      check(z.max <= 1, `方案 ${plan.toUpperCase()}：强度 0 时成片与原片最大差 ≤ 1`, `${z.max}/255`);
      await page.locator('.bar .slider').dblclick();
      await page.waitForTimeout(500);
      // 换风格
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await page.locator('.look').nth(2).click();
      await page.waitForTimeout(800);
      await page.locator('.look').nth(0).click();
      await page.waitForTimeout(800);
      // 导出
      await page.locator('.top-export').click();
      await page.waitForSelector('.export');
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.locator('.export-go').click()]);
      const buf = readFileSync(await dl.path());
      check(buf[0] === 0xff && buf[1] === 0xd8 && buf.length > 50000, `方案 ${plan.toUpperCase()}：导出 JPEG`, `${(buf.length / 1024).toFixed(0)} KB`);
      await page.screenshot({ path: join(outDir, `方案${plan}.png`) });
      check(!errors.length, `方案 ${plan.toUpperCase()}：没有页面异常`, errors.join(' | '));
      summary.plans[plan] = { seconds: (Date.now() - t0) / 1000, readPaths: info.readPaths };
      await ctx.close();
    }
    for (const plan of ['b', 'c']) {
      if (!pix.a || !pix[plan]) continue;
      const d = pixDiff(pix.a, pix[plan]);
      summary.plans[plan].vsA = d;
      // B 是 32 位浮点（比 A 更准），C 与 A 同为半浮点精度：差异都应在 1/255 量级
      check(d.mean <= 1.0 && d.max <= 12, `方案 ${plan.toUpperCase()} 与方案 A 的成片差异`, `平均差 ${d.mean.toFixed(3)}/255，最大差 ${d.max}/255`);
    }

    // ———————— 二、故障注入 ————————
    console.log('\n[二] 故障注入（?tier=low）');
    const cases = [
      { id: '①', name: 'EXT_color_buffer_half_float 返回 null', inits: [NO_EXT(['EXT_color_buffer_half_float'])], expect: (i) => i.plan === 'a' },
      { id: '②', name: 'RGBA16F 帧缓冲的 FLOAT 读回报 INVALID_OPERATION', inits: [HALF_READ_FAIL], expect: (i) => i.readPaths.rgba16f && i.readPaths.rgba16f !== 'float', extra: async (page) => {
        const n = await page.evaluate(() => window.__halfReadBlocked);
        check(n > 0, '②：注入确实拦下了 RGBA16F 的 FLOAT 读回', `${n} 次`);
      } },
      { id: '③', name: 'OES_texture_float_linear 返回 null', inits: [NO_EXT(['OES_texture_float_linear'])], expect: (i) => i.plan === 'a' },
      { id: '④', name: '构造模块 Worker 抛错', inits: [MODULE_WORKER_THROWS], expect: (i) => i.worker.mode === 'worker' && i.worker.kind === 'classic' },
      { id: '⑤', name: 'Worker 构造成功但永不回消息', inits: [WORKER_SILENT], expect: (i) => i.worker.mode === 'main' },
      { id: '⑥', name: 'OffscreenCanvas 未定义（页面与 Worker）', inits: [NO_OFFSCREEN, workerPrelude(NO_OFFSCREEN)], expect: (i) => i.worker.mode === 'worker' && i.worker.pixelMode },
      { id: '⑦', name: 'createImageBitmap 带选项时抛错（页面与 Worker）', inits: [BITMAP_OPTIONS_THROW, workerPrelude(BITMAP_OPTIONS_THROW)], expect: (i) => i.worker.pixelMode },
      { id: '⑧', name: 'EXT_color_buffer_float 与 half 都没有', inits: [NO_EXT(['EXT_color_buffer_float', 'EXT_color_buffer_half_float'])], expect: (i) => i.plan === 'c' },
    ];
    const only = process.env.XH_ROBUST_ONLY;
    for (const c of cases) {
      if (only && !only.includes(c.id)) continue;
      const t0 = Date.now();
      const { ctx, page, errors } = await openPage(browser, '?tier=low', c.inits);
      let st = 'timeout';
      try { st = await settle(page); } catch { /* 超时 */ }
      if (st !== 'real') {
        const d = await page.evaluate(() => ({ note: document.querySelector('.demo-note')?.textContent, diag: window.__xh.diagnostics })).catch(() => null);
        check(false, `${c.id} ${c.name}：出真成片`, `${st}，${JSON.stringify(d).slice(0, 1500)}`);
        await page.screenshot({ path: join(outDir, `${c.id}-失败.png`) });
        await ctx.close();
        continue;
      }
      const info = await realChecks(page, `${c.id} ${c.name}`);
      check(c.expect(info), `${c.id}：走的是预期的回退路径`, JSON.stringify({ plan: info.plan, readPaths: info.readPaths, worker: { mode: info.worker.mode, kind: info.worker.kind, pixelMode: info.worker.pixelMode, history: info.worker.history.map((h) => `${h.kind}:${h.ok ? 'ok' : 'x'}:${h.reason}`) } }));
      if (c.extra) await c.extra(page);
      check(!errors.length, `${c.id}：没有页面异常`, errors.join(' | '));
      summary.faults[c.id] = { name: c.name, seconds: (Date.now() - t0) / 1000, plan: info.plan, worker: info.worker.mode, kind: info.worker.kind, pixelMode: info.worker.pixelMode, readPaths: info.readPaths };
      await ctx.close();
    }

    // ⑨ 没有 webgl2
    if (!process.env.XH_ROBUST_ONLY || process.env.XH_ROBUST_ONLY.includes('⑨')) {
      const { ctx, page } = await openPage(browser, '?tier=low', [NO_WEBGL2]);
      const st = await settle(page, 60000);
      // 方案 1.3 / 7.3：真实照片不再走示意显影。看片台显示原片，不叠 CSS 调色、不写「示意效果」；自动切到模型修图，中央是引导卡
      await page.waitForTimeout(1500); // 等自动切换与引导卡出来
      const d = await page.evaluate(() => {
        const stage = document.querySelector('.stage');
        const text = (stage?.textContent ?? '') + (document.querySelector('.toast')?.textContent ?? '');
        return {
          code: window.__xh.diagnostics.engine.code,
          developing: !!document.querySelector('.app.is-developing'),
          cssGrade: !!document.querySelector('.frame .graded, .frame .glow, .frame .grain, .frame .orton, .frame [class*="look-"]'),
          demoWord: text.includes('示意效果'),
          guide: /跑不了本机修图/.test(stage?.textContent ?? ''),
          modelOn: !!document.querySelector('.mr-mode[data-mode="model"]'),
        };
      });
      check(st === 'failed' && d.code === 'gpu-no-webgl2' && !d.developing, '⑨ 没有 WebGL2：不走示意显影，原因码 gpu-no-webgl2', JSON.stringify({ st, ...d }));
      check(!d.cssGrade && !d.demoWord, '⑨ 看片台是原片：没有 CSS 示意调色，页面上没有「示意效果」字样', JSON.stringify(d));
      check(d.guide && d.modelOn, '⑨ 自动切到模型修图，看片台出引导卡「这台电脑跑不了本机修图」', JSON.stringify(d));
      summary.faults['⑨'] = { name: '没有 WebGL2', result: st, code: d.code };
      // 命令面板：复制诊断信息（无头环境没有剪贴板权限时弹文本框）
      await page.keyboard.press('Control+k');
      await page.waitForSelector('.palette');
      await page.locator('.palette input').fill('诊断');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(800);
      const diagText = await page.evaluate(async () => {
        const ta = document.querySelector('.diag-box textarea');
        if (ta) return ta.value;
        try { return await navigator.clipboard.readText(); } catch { return null; }
      });
      let parsed = null;
      try { parsed = JSON.parse(diagText); } catch { parsed = null; }
      check(!!parsed && parsed.engine.code === 'gpu-no-webgl2' && Array.isArray(parsed.gpu.planHistory), '命令面板「复制诊断信息」给出完整 JSON', diagText ? `${diagText.length} 字` : '没有拿到');
      await page.screenshot({ path: join(outDir, '⑨-没有WebGL2.png') });
      await ctx.close();
    }

    // ⑩ 上下文丢失后恢复
    if (!process.env.XH_ROBUST_ONLY || process.env.XH_ROBUST_ONLY.includes('⑩')) {
      const { ctx, page, errors } = await openPage(browser, '?tier=low', [CAPTURE_GL]);
      const st = await settle(page);
      check(st === 'real', '⑩ 出片（丢失前）');
      const gen0 = await page.evaluate(() => window.__xh.diagnostics.gpu.generation);
      await page.evaluate(() => window.__gls[window.__gls.length - 1].getExtension('WEBGL_lose_context').loseContext());
      await page.waitForTimeout(300);
      const st2 = await page.waitForFunction((g) => {
        const d = window.__xh.diagnostics;
        const a = window.__t.canvas('after'), b = window.__t.canvas('before');
        return d.gpu.generation > g && document.querySelector('.app.is-ready') && !document.querySelector('.demo-note') && a && b && a.width === b.width && a.width > 0 && window.__t.diff(a, b).mean > 0.5 ? d.gpu.contextLost : null;
      }, gen0, { timeout: 120000, polling: 300 }).then((h) => h.jsonValue()).catch(() => null);
      check(st2 !== null, '⑩ 上下文丢失后自动重建并再次出真成片', `丢失 ${st2} 次，设备代数 ${gen0} → ${await page.evaluate(() => window.__xh.diagnostics.gpu.generation)}`);
      // 恢复后还能正常拖滑杆
      await page.locator('.bar .slider').focus();
      await page.keyboard.press('Home');
      await page.waitForTimeout(800);
      const z = await page.evaluate(() => window.__t.diff(window.__t.canvas('after'), window.__t.canvas('before')));
      check(z.max <= 1, '⑩ 恢复后强度 0 = 原片', `${z.max}/255`);
      check(!errors.length, '⑩ 没有页面异常', errors.join(' | '));
      summary.faults['⑩'] = { name: '上下文丢失后恢复', recovered: st2 !== null };
      await page.screenshot({ path: join(outDir, '⑩-恢复后.png') });
      await ctx.close();
    }
  } finally {
    await browser.close().catch(() => {});
  }

  // ———————— 三、webkit ————————
  console.log('\n[三] WebKit');
  let wk = null;
  try {
    wk = await playwright.webkit.launch();
  } catch (e) {
    console.log(`  - 本环境没有安装 Playwright 的 WebKit，跳过（${String(e.message).split('\n')[0]}）`);
    summary.webkit = '未安装，跳过';
  }
  if (wk) {
    try {
      const { ctx, page } = await openPage(wk, '?tier=low');
      const st = await settle(page);
      if (st === 'real') await realChecks(page, 'WebKit 核心流程');
      else check(false, 'WebKit 核心流程出真成片', st);
      summary.webkit = st;
      await ctx.close();
    } finally {
      await wk.close();
    }
  }

  writeFileSync(join(outDir, '结果.json'), JSON.stringify({ summary, results }, null, 2));
  console.log(`\n三套方案：${Object.entries(summary.plans).map(([k, v]) => `${k.toUpperCase()} ${v.seconds.toFixed(0)} 秒${v.vsA ? `（与 A 平均差 ${v.vsA.mean.toFixed(3)}，最大差 ${v.vsA.max}）` : ''}`).join('；')}`);
  console.log(`${failures ? `失败 ${failures} 项` : '全部通过'}。结果写到 tmp/robust/结果.json`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
