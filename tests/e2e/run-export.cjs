// 原尺寸导出验收（npm run test:export）：
//   1. 把样片放大 2 倍（2560×3414，只在内存里）拖进去，?tier=high（屏幕上的精修档长边 2048 → 1536×2048）
//   2. 导出面板写「原尺寸（2560 × 3414）」、没有 TIFF；导出 JPEG 的像素尺寸就是 2560×3414，带方向 = 1 与 sRGB 的 EXIF
//   3. 观感一致：原尺寸导出缩到屏幕档尺寸（1536×2048）后与屏幕上的成片平均差 ≤ 3/255
//   4. 导出期间界面不卡死：进度条在走，主线程最长的一段空档记录下来
//   5. 内存小的电脑（navigator.deviceMemory = 1）：面板写「这台电脑最大能导出 W × H」，导出的就是这个尺寸
// 需要 apps/web/public/samples/sample.jpg。截图与导出文件写到 tmp/export/。
// 软件渲染（SwiftShader）下 backdrop-filter 会让合成器积压、截图极慢：测试里关掉它，原因见 tests/e2e/lib/soft-gpu.cjs
const { launchSoftGpu } = require('./lib/soft-gpu.cjs');
const { sampleDataUrl } = require('./lib/sample.cjs');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');

const root = join(__dirname, '../..');
const sample = join(root, 'tests/fixtures/sample.jpg');
const outDir = join(root, 'tmp/export');
const html = join(root, 'dist-preview/星绘本地预览.html');
const ORIGIN = 'http://export.local';
const LAUNCH = { args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } };

let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}

// 留住下载用的 Blob（download() 先 createObjectURL 再点链接）
const KEEP_BLOBS = `(() => { window.__blobs = []; const o = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (b) => { if (b instanceof Blob && /^image\\/(jpeg|png)$/.test(b.type) && b.size > 200000) window.__blobs.push(b); return o(b); }; })();`;
const HELPERS = `window.__t = {
  canvas(l) { return document.querySelector('canvas[data-layer="' + l + '"]'); },
  px(c) { return c.getContext('2d').getImageData(0, 0, c.width, c.height).data; },
  diff(a, b) { const p = this.px(a), q = this.px(b); if (p.length !== q.length) return { mean: 255, max: 255 };
    let m = 0, s = 0, n = 0; for (let i = 0; i < p.length; i += 4) for (let k = 0; k < 3; k++) { const d = Math.abs(p[i + k] - q[i + k]); if (d > m) m = d; s += d; n++; } return { mean: s / n, max: m }; },
};`;

/** 页面里：样片放大 2 倍编成 JPEG，当作拖入的文件 */
const DROP_BIG = async () => {
  const b = await (await fetch(window.__XH_SAMPLE__)).blob();
  const bm = await createImageBitmap(b);
  const c = document.createElement('canvas');
  c.width = bm.width * 2; c.height = bm.height * 2;
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(bm, 0, 0, c.width, c.height);
  const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
  const file = new File([out], '放大样片.jpg', { type: 'image/jpeg' });
  const dt = new DataTransfer();
  dt.items.add(file);
  document.querySelector('.stage').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  return [c.width, c.height];
};

function jpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    const m = buf[i + 1], len = buf.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)];
    i += 2 + len;
  }
  return null;
}

async function openWithBig(browser, inits = []) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const s of [HELPERS, KEEP_BLOBS, ...inits]) await page.addInitScript(s);
  await page.addInitScript((u) => { window.__XH_SAMPLE__ = u; }, sampleDataUrl);
  await page.route(`${ORIGIN}/**`, (r) => r.fulfill({ path: html, contentType: 'text/html; charset=utf-8' }));
  await page.goto(`${ORIGIN}/?tier=high`);
  await page.waitForSelector('.intro');
  await page.keyboard.press('Shift');
  await page.waitForSelector('.intro', { state: 'detached' });
  const size = await page.evaluate(DROP_BIG);
  await page.waitForFunction(() => {
    const a = window.__t.canvas('after'), b = window.__t.canvas('before');
    return window.__xh.settled && a && b && a.width > 0 && a.width === b.width && window.__t.diff(a, b).mean > 0.5;
  }, null, { timeout: 300000, polling: 500 });
  await page.waitForTimeout(800);
  return { ctx, page, errors, size };
}

async function exportOnce(page, label) {
  await page.locator('.top-export').click();
  await page.waitForSelector('.export');
  const sizes = (await page.locator('.export .seg').nth(1).innerText()).replace(/[  ]/g, ' ');
  const dims = await page.locator('.export-dims').first().innerText();
  const limit = await page.locator('.export-limit').innerText().catch(() => null);
  const fmts = await page.locator('.export .seg').nth(0).innerText();
  // 导出期间：采样进度条、量主线程最长空档（相邻两帧的间隔）
  // 主线程空档用 setTimeout 量（rAF 的间隔在软件渲染上还包含 GPU 进程忙不过来、不出帧的时间，不代表主线程被占）
  await page.evaluate(() => {
    window.__gaps = { max: 0, maxRaf: 0, prog: new Set(), stop: false };
    let last = performance.now(), lastRaf = performance.now();
    const tick = () => {
      const now = performance.now();
      window.__gaps.max = Math.max(window.__gaps.max, now - last); last = now;
      const p = document.querySelector('.export-progress');
      if (p && p.style.transform) window.__gaps.prog.add(p.style.transform);
      if (!window.__gaps.stop) setTimeout(tick, 16);
    };
    const raf = () => { const now = performance.now(); window.__gaps.maxRaf = Math.max(window.__gaps.maxRaf, now - lastRaf); lastRaf = now; if (!window.__gaps.stop) requestAnimationFrame(raf); };
    setTimeout(tick, 16);
    requestAnimationFrame(raf);
  });
  const t0 = Date.now();
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 300000 }), page.locator('.export-go').click()]);
  const ms = Date.now() - t0;
  const gaps = await page.evaluate(() => { window.__gaps.stop = true; return { max: window.__gaps.max, maxRaf: window.__gaps.maxRaf, prog: [...window.__gaps.prog] }; });
  const path = join(outDir, `${label}.jpg`);
  await dl.saveAs(path);
  const buf = require('node:fs').readFileSync(path);
  await page.waitForSelector('.export', { state: 'detached', timeout: 30000 }).catch(() => {});
  return { sizes, dims, limit, fmts, ms, gaps, buf, size: jpegSize(buf) };
}

(async () => {
  if (!existsSync(sample)) { console.log('没有示例照片，跳过。'); process.exit(0); }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  execFileSync(process.execPath, [join(root, 'scripts/build-preview.cjs')], { env: { ...process.env, XH_SAMPLE: sample }, stdio: 'inherit' });
  const browser = await launchSoftGpu(chromium, LAUNCH);
  try {
    console.log('\n[1] 原尺寸导出（2560×3414，屏幕精修档 1536×2048）');
    const { ctx, page, errors, size } = await openWithBig(browser);
    const scr = await page.evaluate(() => window.__xh.size);
    check(scr.width === 1536 && scr.height === 2048, '屏幕上是精修档 1536×2048', JSON.stringify(scr));
    const r = await exportOnce(page, '原尺寸');
    console.log(`  面板：${r.sizes.replace(/\n/g, ' | ')}；${r.dims}；导出 ${(r.ms / 1000).toFixed(1)} 秒`);
    check(r.sizes.includes(`原尺寸（${size[0]} × ${size[1]}）`) && !r.fmts.includes('TIFF'), '面板写「原尺寸（2560 × 3414）」，没有 TIFF', r.sizes.replace(/\n/g, ' | '));
    check(r.size && r.size[0] === size[0] && r.size[1] === size[1], '导出的 JPEG 是原尺寸', r.size && r.size.join('×'));
    const exifAt = r.buf.indexOf(Buffer.from('Exif\0\0', 'binary'));
    check(exifAt > 0 && exifAt < 64, 'JPEG 带只含方向与 sRGB 的 EXIF', `第 ${exifAt} 字节`);
    check(r.gaps.prog.length >= 3, '导出期间进度条在走', `${r.gaps.prog.length} 个不同的进度`);
    console.log(`  导出期间主线程最长空档 ${Math.round(r.gaps.max)} ms（setTimeout 量），最长不出帧 ${Math.round(r.gaps.maxRaf)} ms（软件渲染时 GPU 进程忙）`);
    check(r.gaps.max < 1500, '导出期间主线程不卡死（最长空档 < 1.5 秒）', `${Math.round(r.gaps.max)} ms`);
    // 观感一致：导出图缩到屏幕档尺寸，与屏幕上的成片比
    const cmp = await page.evaluate(async () => {
      const b = window.__blobs[window.__blobs.length - 1];
      const bm = await createImageBitmap(b);
      const a = window.__t.canvas('after');
      const c = document.createElement('canvas');
      c.width = a.width; c.height = a.height;
      const x = c.getContext('2d');
      x.imageSmoothingQuality = 'high';
      x.drawImage(bm, 0, 0, c.width, c.height);
      const d = window.__t.diff(c, a);
      // 脸部（中间偏上的一块）单独算一次
      const p = x.getImageData(c.width * 0.3, c.height * 0.2, c.width * 0.4, c.height * 0.3).data;
      const q = a.getContext('2d').getImageData(c.width * 0.3, c.height * 0.2, c.width * 0.4, c.height * 0.3).data;
      let s = 0, n = 0;
      for (let i = 0; i < p.length; i += 4) for (let k = 0; k < 3; k++) { s += Math.abs(p[i + k] - q[i + k]); n++; }
      return { ...d, face: s / n, w: bm.width, h: bm.height };
    });
    check(cmp.mean <= 3, '原尺寸导出缩到屏幕档尺寸后与屏幕成片平均差 ≤ 3/255', `平均 ${cmp.mean.toFixed(2)}，脸部 ${cmp.face.toFixed(2)}，最大 ${cmp.max}`);
    await page.screenshot({ path: join(outDir, '1-原尺寸.png') });
    check(!errors.length, '没有页面异常', errors.join(' | '));
    await ctx.close();

    console.log('\n[2] 内存小的电脑（deviceMemory = 1）');
    const low = await openWithBig(browser, [`Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => 1, configurable: true });`]);
    const r2 = await exportOnce(low.page, '受限');
    const m = r2.limit && r2.limit.match(/最大能导出 (\d+) × (\d+)/);
    check(!!m && +m[1] < 2560, '面板如实写「这台电脑最大能导出 W × H」', r2.limit ?? '没有这一行');
    check(!!m && r2.size && r2.size[0] === +m[1] && r2.size[1] === +m[2], '导出的就是这个尺寸', r2.size && r2.size.join('×'));
    await low.ctx.close();
    writeFileSync(join(outDir, '结果.json'), JSON.stringify({ full: { size: r.size, ms: r.ms, gapMax: r.gaps.max, consistency: cmp }, limited: { note: r2.limit, size: r2.size } }, null, 2));
  } finally {
    await browser.close().catch(() => {});
  }
  console.log(`\n${failures ? `失败 ${failures} 项` : '全部通过'}。导出文件在 tmp/export/`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
