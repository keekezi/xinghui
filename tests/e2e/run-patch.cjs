// 贴补丁（去杂物的底层能力）验收（npm run test:patch）。用 ?xhtest=1 打开（只有这时 window.__xhTest 上才有补丁接口）。
//   1. patchSource：背景区域 containsFace = false、返回 PNG 与取整后的区域；人脸区域 containsFace = true
//   2. applyPatch 在人脸区域直接拒绝（code = 'contains-face'）
//   3. 背景贴纯色块、带纹理块：贴合处没有硬边（区域边界两侧的梯度与周围背景相当），区域里确实变了
//   4. 「按住看原片」画的是没有补丁的真原片
//   5. undoPatch 后成片逐像素恢复
//   6. 切到别的照片再切回来，补丁还在；导出（原尺寸）包含补丁
// 需要 apps/web/public/samples/sample.jpg。截图写到 tmp/patch/。
// 软件渲染（SwiftShader）下 backdrop-filter 会让合成器积压、截图极慢：测试里关掉它，原因见 tests/e2e/lib/soft-gpu.cjs
const { launchSoftGpu } = require('./lib/soft-gpu.cjs');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { loadSample, sampleDataUrl } = require('./lib/sample.cjs');

const root = join(__dirname, '../..');
const sample = join(root, 'tests/fixtures/sample.jpg');
const outDir = join(root, 'tmp/patch');
const html = join(root, 'dist-preview/星绘本地预览.html');
const ORIGIN = 'http://patch.local';
const LAUNCH = { args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } };
let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}

const HELPERS = `window.__t = {
  canvas(l) { return document.querySelector('canvas[data-layer="' + l + '"]'); },
  px(c) { return c.getContext('2d').getImageData(0, 0, c.width, c.height).data; },
  snap(l) { const c = this.canvas(l); return { w: c.width, h: c.height, d: Array.from(this.px(c)) }; },
  /** 生成补丁：纯色或带纹理（条纹 + 噪点），w×h 的 PNG */
  async makePatch(w, h, kind) {
    const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d');
    if (kind === 'solid') { x.fillStyle = '#2f5fc4'; x.fillRect(0, 0, w, h); }
    else { for (let y = 0; y < h; y++) { x.fillStyle = y % 12 < 6 ? '#c9b48a' : '#7e6a4a'; x.fillRect(0, y, w, 1); }
      for (let i = 0; i < 3000; i++) { x.fillStyle = 'rgba(0,0,0,' + Math.random() * 0.3 + ')'; x.fillRect(Math.random() * w, Math.random() * h, 2, 2); } }
    return new Promise((r) => c.toBlob(r, 'image/png'));
  },
};
window.__blobs = []; { const o = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { if (b instanceof Blob && b.type === 'image/jpeg' && b.size > 200000) window.__blobs.push(b); return o(b); }; }`;

/** 两张快照在区域 r 上的平均差 */
function regionDiff(a, b, r) {
  let s = 0, n = 0;
  for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) for (let k = 0; k < 3; k++) { s += Math.abs(a.d[(y * a.w + x) * 4 + k] - b.d[(y * b.w + x) * 4 + k]); n++; }
  return s / n;
}
/**
 * 接缝检查：沿区域的左右两条竖边（补丁的纹理是横条纹，横向梯度只来自接缝和噪点），
 * 从边界往里每隔一列量「这一列与相邻一列的平均亮度差」，取整个羽化带（0..24 列）里最大的一列，
 * 与补丁深处（36 列以后）同样量法的平均值比。硬边会在某一列出现远大于深处的尖峰；羽化过渡只有平缓的坡。
 */
function seam(s, r) {
  const L = (x, y) => { const i = (y * s.w + x) * 4; return 0.299 * s.d[i] + 0.587 * s.d[i + 1] + 0.114 * s.d[i + 2]; };
  const colGrad = (x, dir) => { let g = 0, n = 0; for (let y = r.y + 4; y < r.y + r.h - 4; y++) { g += Math.abs(L(x, y) - L(x + dir, y)); n++; } return g / n; };
  let band = 0, deep = 0, nd = 0;
  for (const [x0, dir] of [[r.x, 1], [r.x + r.w - 1, -1]]) {
    for (let k = -2; k <= 24; k++) { const x = x0 + dir * k; if (x >= 1 && x < s.w - 2) band = Math.max(band, colGrad(x, dir)); }
    for (let k = 36; k < Math.min(56, r.w / 2); k++) { deep += colGrad(x0 + dir * k, dir); nd++; }
  }
  return { band, deep: deep / Math.max(1, nd) };
}

(async () => {
  if (!existsSync(sample)) { console.log('没有示例照片，跳过。'); process.exit(0); }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  execFileSync(process.execPath, [join(root, 'scripts/build-preview.cjs')], { env: { ...process.env, XH_SAMPLE: sample }, stdio: 'ignore' });
  const browser = await launchSoftGpu(chromium, LAUNCH);
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(HELPERS);
    await page.route(`${ORIGIN}/**`, (r) => r.fulfill({ path: html, contentType: 'text/html; charset=utf-8' }));
    await page.goto(`${ORIGIN}/?tier=high&xhtest=1`);
    await page.waitForSelector('.intro');
    await page.keyboard.press('Shift');
    await page.waitForSelector('.intro', { state: 'detached' });
    await loadSample(page);
    const ready = () => page.waitForFunction(() => window.__xh.settled && window.__t.canvas('after') && window.__t.canvas('after').width > 0, null, { timeout: 240000, polling: 400 });
    await ready();
    await page.waitForTimeout(1500);
    const size = await page.evaluate(() => window.__xh.size);
    console.log(`  会话 ${size.width}×${size.height}`);
    const REG = { x: 10, y: 150, w: 130, h: 300 };          // 左边的白墙（人脸框各向外扩 25% 以外）
    const FACE = { x: Math.round(size.width * 0.4), y: Math.round(size.height * 0.3), w: 120, h: 120 };

    console.log('\n[1] patchSource');
    const src = await page.evaluate(async ([r, f]) => {
      const T = window.__xhTest, id = T.engineId();
      const a = await T.patchSource(id, { ...r, x: r.x + 0.4 });
      const b = await T.patchSource(id, f);
      const big = await T.patchSource(id, { x: 0, y: 0, w: 1280, h: 1100 });
      return { a: { ...a, image: a.image.type, bytes: a.image.size }, b: { containsFace: b.containsFace }, big: { width: big.width, height: big.height } };
    }, [REG, FACE]);
    check(!src.a.containsFace && src.a.image === 'image/png' && src.a.region.x === REG.x && src.a.width === REG.w, '背景区域：containsFace = false，PNG，区域取整', JSON.stringify(src.a));
    check(src.b.containsFace, '人脸区域：containsFace = true');
    check(Math.max(src.big.width, src.big.height) === 1024, '超过 1024 的区域按比例缩小', JSON.stringify(src.big));

    console.log('\n[2] 人脸区域拒绝');
    const rej = await page.evaluate(async (f) => {
      try { await window.__xhTest.applyPatch(window.__xhTest.engineId(), f, await window.__t.makePatch(64, 64, 'solid')); return 'applied'; }
      catch (e) { return e.code || e.message; }
    }, FACE);
    check(rej === 'contains-face', 'applyPatch 在人脸区域抛 contains-face', rej);

    console.log('\n[3] 贴纯色块、带纹理块');
    const before0 = await page.evaluate(() => window.__t.snap('before'));
    const after0 = await page.evaluate(() => window.__t.snap('after'));
    for (const kind of ['solid', 'texture']) {
      const prevAfter = await page.evaluate(() => window.__t.snap('after'));
      const rev0 = await page.evaluate(() => window.__xh.metrics && document.querySelector('canvas[data-layer="after"]') ? 1 : 0);
      void rev0;
      await page.evaluate(async ([r, k]) => window.__xhTest.applyPatch(window.__xhTest.engineId(), r, await window.__t.makePatch(r.w, r.h, k)), [REG, kind]);
      await page.waitForTimeout(1500);
      const s = await page.evaluate(() => window.__t.snap('after'));
      const changed = regionDiff(s, prevAfter, { x: REG.x + 20, y: REG.y + 20, w: REG.w - 40, h: REG.h - 40 });
      const sm = seam(s, REG);
      const step = regionDiff(s, prevAfter, { x: REG.x + 20, y: REG.y + 20, w: REG.w - 40, h: REG.h - 40 });
      console.log(`  ${kind}：区域中间变化 ${changed.toFixed(1)}/255；羽化带里最陡的一列 ${sm.band.toFixed(2)}/255·像素，补丁深处 ${sm.deep.toFixed(2)}`);
      check(changed > 2, `${kind}：补丁确实贴上了`, `区域中间平均变化 ${changed.toFixed(1)}/255`);
      // 硬边时这一列的梯度约等于整个变化量（几十）；羽化后摊到十来列上
      check(sm.band <= sm.deep + Math.max(4, 0.25 * step), `${kind}：贴合处没有硬边（羽化带里最陡的一列 ≤ 深处 + max(4, 变化量的 1/4)）`, `${sm.band.toFixed(2)} vs 深处 ${sm.deep.toFixed(2)}，变化量 ${step.toFixed(1)}`);
      await page.screenshot({ path: join(outDir, `3-${kind}.png`) });
    }
    check(await page.evaluate(() => window.__xhTest.patchCount(window.__xhTest.currentKey())) === 2, '这张照片记着 2 块补丁');

    console.log('\n[4] 按住看原片 = 真原片');
    await page.waitForTimeout(500);
    const before1 = await page.evaluate(() => window.__t.snap('before'));
    check(regionDiff(before1, before0, REG) === 0, '原片画布（按住看原片）不含补丁');

    console.log('\n[5] 切到别的照片再切回来');
    await page.evaluate(async () => {
      const b = await (await fetch(window.__XH_SAMPLE__)).blob();
      const dt = new DataTransfer();
      dt.items.add(new File([b], '第二张.jpg', { type: 'image/jpeg' }));
      document.querySelector('.stage').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await page.waitForFunction(() => document.querySelector('.file span')?.textContent === '第二张.jpg' && window.__xh.settled, null, { timeout: 240000, polling: 400 });
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.querySelector('.file span')?.textContent === '示例人像' && window.__xh.settled, null, { timeout: 240000, polling: 400 });
    await page.waitForTimeout(1500);
    const back = await page.evaluate(() => window.__t.snap('after'));
    const kept = regionDiff(back, after0, { x: REG.x + 20, y: REG.y + 20, w: REG.w - 40, h: REG.h - 40 });
    check(kept > 2 && (await page.evaluate(() => window.__xhTest.patchCount(window.__xhTest.currentKey()))) === 2, '切回来补丁还在', `区域与贴之前差 ${kept.toFixed(1)}/255`);

    console.log('\n[6] 导出包含补丁');
    await page.locator('.top-export').click();
    await page.waitForSelector('.export');
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 300000 }), page.locator('.export-go').click()]);
    await dl.saveAs(join(outDir, '导出-带补丁.jpg'));
    await page.waitForSelector('.export', { state: 'detached', timeout: 30000 }).catch(() => {});
    const ex = await page.evaluate(async (r) => {
      const bm = await createImageBitmap(window.__blobs[window.__blobs.length - 1]);
      const a = window.__t.canvas('after');
      const c = document.createElement('canvas'); c.width = a.width; c.height = a.height;
      const x = c.getContext('2d'); x.drawImage(bm, 0, 0, c.width, c.height);
      const p = x.getImageData(r.x, r.y, r.w, r.h).data, q = a.getContext('2d').getImageData(r.x, r.y, r.w, r.h).data;
      let s = 0, n = 0; for (let i = 0; i < p.length; i += 4) for (let k = 0; k < 3; k++) { s += Math.abs(p[i + k] - q[i + k]); n++; }
      return { diff: s / n, w: bm.width, h: bm.height };
    }, REG);
    check(ex.diff <= 3, '导出图的补丁区域与屏幕成片一致（导出包含补丁）', `${ex.w}×${ex.h}，区域平均差 ${ex.diff.toFixed(2)}/255`);

    console.log('\n[7] 撤回');
    await page.evaluate(async () => { const T = window.__xhTest; await T.undoPatch(T.engineId()); await T.undoPatch(T.engineId()); });
    await page.waitForTimeout(1500);
    const after2 = await page.evaluate(() => window.__t.snap('after'));
    let mx = 0;
    for (let i = 0; i < after2.d.length; i++) mx = Math.max(mx, Math.abs(after2.d[i] - after0.d[i]));
    check(after2.w === after0.w && mx === 0, '撤回两次后成片逐像素恢复', `最大差 ${mx}`);
    check((await page.evaluate(async () => window.__xhTest.undoPatch(window.__xhTest.engineId()))) === false, '没有补丁时 undoPatch 返回 false');
    check(!errors.length, '没有页面异常', errors.join(' | '));
    await ctx.close();
  } finally {
    await browser.close();
  }
  console.log(`\n${failures ? `失败 ${failures} 项` : '全部通过'}。截图在 tmp/patch/`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
