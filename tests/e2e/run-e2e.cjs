// 端到端验收：把修图引擎接进界面后的整条流程，在无头 Chromium（SwiftShader 软件 WebGL）里实测。
// 用法：NODE_PATH=/opt/npm-tools/node_modules npm run test:e2e
// 需要测试样片 tmp/样片.jpg（不进版本库；没有时跳过）。截图和导出的文件写到 tmp/e2e/。任何断言失败退出码为 1。
//
// 流程：
//   1. XH_SAMPLE=tmp/样片.jpg 构建本地预览（dist-preview/星绘本地预览.html，含测试照片，不进版本库）
//   2. 跳过开场 → 用示例看看 → 等引擎就绪
//   3. 成片≠原片；按住空格看原片；人物开关；强度 0 时成片与原片逐像素最大差 ≤ 1/255
//   4. 四个风格各截一张，两两不同；风格栏小样
//   5. 修图单的数字与 window.__xh.report 一致
//   6. 导出 JPEG（原尺寸）和 PNG（小一档），拦截下载，检查文件头、像素尺寸与面板一致、只带方向与 sRGB 的元数据
//   7. 分屏对比、放大；显影中途换成一张带 EXIF 方向的照片（检查不串台、方向正确）；再换回示例
//   8. 模拟不支持 WebGL2：真实照片显示原片和引导卡、自动进模型修图，没有「示意」字样
//   9. 默认构建设计稿：内置示例照片（apps/web/public/samples/sample.jpg）走真引擎；XH_SAMPLE=none 构建时手绘示例流程照常
//
// 真引擎流程用 ?tier=high 打开（精修档长边 2048，样片按原尺寸 1280×1707 出精修档），这样尺寸断言与设备分档无关；
// 自动分档、?tier=low 的流程见 tests/perf/run-perf.cjs。
// 软件渲染（SwiftShader）下 backdrop-filter 会让合成器积压、截图极慢：测试里关掉它，原因见 tests/e2e/lib/soft-gpu.cjs
const { launchSoftGpu } = require('./lib/soft-gpu.cjs');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');

const root = join(__dirname, '../..');
const sample = join(root, 'tmp/样片.jpg');
const outDir = join(root, 'tmp/e2e');
const localHtml = join(root, 'dist-preview/星绘本地预览.html');
const draftHtml = join(root, 'dist-preview/星绘设计稿.html');
const noSampleHtml = join(root, 'dist-preview/星绘设计稿-无示例.html');
const fragmentHtml = join(root, 'dist-preview/fragment.html');

let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}

/** withSample：true 用 XH_SAMPLE=测试样片（本地预览）；'none' 不带示例照片；false 默认（内置示例照片） */
function buildPreview(withSample) {
  const env = { ...process.env };
  if (withSample === true) env.XH_SAMPLE = sample;
  else if (withSample === 'none') env.XH_SAMPLE = 'none';
  else delete env.XH_SAMPLE;
  execFileSync(process.execPath, [join(root, 'scripts/build-preview.cjs')], { env, stdio: 'inherit' });
}

/** JPEG：返回 [宽, 高]（读 SOF 段） */
function jpegSize(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) return null;
    const m = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)];
    i += 2 + len;
  }
  return null;
}
function pngSize(buf) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(sig)) return null;
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

/** 在 JPEG 的 APP0 后插入只含「方向」一项的 EXIF 段 */
function withOrientation(jpeg, orientation) {
  const tiff = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const seg = Buffer.concat([Buffer.from([0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]), payload]);
  let at = 2;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) at = 4 + jpeg.readUInt16BE(4);
  return Buffer.concat([jpeg.subarray(0, at), seg, jpeg.subarray(at)]);
}

const ORIGIN = 'http://xinghui.local';
/** 用一个 http 源打开页面（file:// 的源是 null，下载会丢文件名，和真实部署不一样） */
async function open(page, file, query = '?tier=high') {
  await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ path: file, contentType: 'text/html; charset=utf-8' }));
  await page.goto(`${ORIGIN}/${query}`);
}

// 浏览器用 UTF-8 区域设置启动：否则 Linux 上 Chromium 会把中文下载文件名换成「download」（真实用户的浏览器没有这个问题）
const LAUNCH = {
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'],
  env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
};

function watchErrors(page, bag) {
  page.on('console', (m) => {
    if (m.type() === 'error') bag.push(`[console] ${m.text()}`);
  });
  page.on('pageerror', (e) => bag.push(`[pageerror] ${e.message}`));
}

async function skipIntro(page) {
  await page.waitForSelector('.intro');
  await page.keyboard.press('Shift');
  await page.waitForSelector('.intro', { state: 'detached' });
}

// ---- 页面里用的小工具（字符串注入，免得每次 evaluate 重复写） ----
const PAGE_HELPERS = `
window.__t = {
  canvas(layer) { return document.querySelector('canvas[data-layer="' + layer + '"]'); },
  pixels(c) { return c.getContext('2d').getImageData(0, 0, c.width, c.height).data; },
  /** 两张画布逐像素比较：最大差、平均差（0..255） */
  diff(a, b) {
    const p = this.pixels(a), q = this.pixels(b);
    if (p.length !== q.length) return { max: 255, mean: 255, sameSize: false };
    let max = 0, sum = 0, n = 0;
    for (let i = 0; i < p.length; i += 4) for (let k = 0; k < 3; k++) {
      const d = Math.abs(p[i + k] - q[i + k]); if (d > max) max = d; sum += d; n++;
    }
    return { max, mean: sum / n, sameSize: true };
  },
  /** 缩成 64×64 的签名，用来判断画面换没换 */
  sig(c) {
    const s = document.createElement('canvas'); s.width = s.height = 64;
    const x = s.getContext('2d'); x.drawImage(c, 0, 0, 64, 64);
    return Array.from(x.getImageData(0, 0, 64, 64).data);
  },
};`;

function sigDiff(a, b) {
  let s = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { s += Math.abs(a[i + k] - b[i + k]); n++; }
  return s / n;
}

async function waitEngineReady(page, name) {
  // settled：已换成最终一档（精修档），修图单的实测也有了（先出预览档、后台换精修档）
  await page.waitForFunction(
    (n) => document.querySelector('.app.is-ready') && document.querySelector('canvas[data-layer="after"]') && window.__xh.report && window.__xh.settled && document.querySelector('.file span')?.textContent === n,
    name,
    { timeout: 180000, polling: 200 },
  );
  // 等成片画布第一次合成完（宽度由会话设置）且和原片不同
  await page.waitForFunction(() => {
    const a = __t.canvas('after'), b = __t.canvas('before');
    return a.width > 0 && b.width > 0 && a.width === b.width && __t.diff(a, b).mean > 0.5;
  }, null, { timeout: 60000, polling: 300 });
}

/** 等成片画布的签名变化（参数改了以后，下一帧会重新合成） */
async function waitAfterChange(page, prev) {
  await page.waitForFunction((p) => {
    const s = __t.sig(__t.canvas('after'));
    let d = 0; for (let i = 0; i < s.length; i++) d += Math.abs(s[i] - p[i]);
    return d > 0;
  }, prev, { timeout: 30000, polling: 200 });
  await page.waitForTimeout(150);
  return page.evaluate(() => __t.sig(__t.canvas('after')));
}

(async () => {
  if (!existsSync(sample)) {
    console.log('没有找到测试样片 tmp/样片.jpg，跳过端到端测试。');
    process.exit(0);
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const shot = (name) => join(outDir, name);

  console.log('构建本地预览（含示例照片）…');
  buildPreview(true);
  const localHtmlText = readFileSync(localHtml, 'utf8');
  check(localHtmlText.includes('window.__XH_SAMPLE__="data:image/jpeg;base64,'), '本地预览注入了示例照片');

  const browser = await launchSoftGpu(chromium, LAUNCH);
  const errors = [];
  try {
    // ================= 真引擎流程 =================
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true });
    const page = await ctx.newPage();
    watchErrors(page, errors);
    await page.addInitScript(PAGE_HELPERS);
    await open(page, localHtml);
    await skipIntro(page);

    console.log('\n[1] 用示例看看 → 引擎就绪');
    const t0 = Date.now();
    await page.getByRole('button', { name: '用示例看看' }).click();
    // 显影态：状态行报告真实进度（第一步在会话开始计算前就画出来）
    // （会话创建时主线程被占住，状态停在当时那一步；在显影态里读到任何一步都算）
    const devStatus = await (await page.waitForFunction(() => {
      const t = document.querySelector('.status')?.textContent ?? '';
      return document.querySelector('.frame.is-developing') && /看懂这张照片|匀肤 · 祛瑕|补光|上色/.test(t) ? t : null;
    }, null, { timeout: 20000, polling: 'raf' })).jsonValue();
    check(true, '显影中状态行显示处理步骤', devStatus);
    await page.screenshot({ path: shot('00-显影中.png') });
    // 先出预览档（长边 1024），再无缝换成精修档
    const firstQ = await (await page.waitForFunction(() => window.__xh.quality && document.querySelector('canvas[data-layer="after"]') ? { q: window.__xh.quality, size: window.__xh.size } : null, null, { timeout: 120000, polling: 50 })).jsonValue();
    check(firstQ.q === 'preview' && Math.max(firstQ.size.width, firstQ.size.height) === 1024, '先出预览档（长边 1024）', JSON.stringify(firstQ));
    await waitEngineReady(page, '示例人像');
    const tierInfo = await page.evaluate(() => ({ tier: __xh.tier.tier, forced: __xh.tier.forced, fullEdge: __xh.tier.fullEdge, quality: __xh.quality, mode: __xh.analyzer.mode }));
    check(tierInfo.tier === 'high' && tierInfo.forced && tierInfo.quality === 'full' && tierInfo.mode === 'worker', '?tier=high 生效，换成了精修档，分析在 Worker 里做', JSON.stringify(tierInfo));
    const info = await page.evaluate(() => ({ report: __xh.report, size: __xh.size, timings: __xh.timings }));
    console.log(`  会话：${info.size.width}×${info.size.height}（精修档），分析 ${Math.round(info.timings.total)} ms（解码 ${Math.round(info.timings.decode)}、解析 ${Math.round(info.timings.parse)}、祛瑕 ${Math.round(info.timings.blemish)}、GPU ${Math.round(info.timings.gpu)}），点击到全部做完 ${Date.now() - t0} ms`);
    console.log(`  report：${JSON.stringify(info.report)}`);
    check(info.size.width === 1280 && info.size.height === 1707, '会话尺寸与样片一致（1280×1707，竖图）', `${info.size.width}×${info.size.height}`);
    await page.waitForTimeout(1200); // 显影淡入动画走完
    await page.screenshot({ path: shot('01-成片-透光.png') });
    check(!(await page.locator('.demo-note').count()), '引擎就绪时不显示「示意效果」角标');
    const noCssGrade = await page.evaluate(() => !document.querySelector('.frame .look-toukou, .frame .graded, .frame .glow, .frame .grain, .frame .orton'));
    check(noCssGrade, '引擎画布上没有叠 CSS 示意调色');
    const afterOpacity = await page.evaluate(() => getComputedStyle(document.querySelector('.layer-after')).opacity);
    check(afterOpacity === '1', '成片层不透明度固定为 1', afterOpacity);

    const d0 = await page.evaluate(() => __t.diff(__t.canvas('after'), __t.canvas('before')));
    check(d0.sameSize && d0.mean > 0.5, '成片画布与原片画布不同', `平均差 ${d0.mean.toFixed(2)}，最大差 ${d0.max}`);

    console.log('\n[2] 按住空格看原片、人物开关');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.down('Space');
    await page.waitForTimeout(400);
    const holding = await page.evaluate(() => ({ op: getComputedStyle(document.querySelector('.layer-after')).opacity, status: document.querySelector('.status').textContent }));
    await page.screenshot({ path: shot('02-按住空格-原片.png') });
    await page.keyboard.up('Space');
    check(holding.op === '0' && holding.status.includes('原片'), '按住空格时隐藏成片层、显示原片', `opacity=${holding.op}，状态「${holding.status}」`);
    await page.waitForTimeout(300);
    const released = await page.evaluate(() => getComputedStyle(document.querySelector('.layer-after')).opacity);
    check(released === '1', '松开空格回到成片', released);
    await page.locator('.person').click();
    await page.waitForTimeout(300);
    const personOff = await page.evaluate(() => getComputedStyle(document.querySelector('.layer-after')).opacity);
    check(personOff === '0', '人物开关关掉＝显示原片', personOff);
    await page.locator('.person').click();
    await page.waitForTimeout(300);

    console.log('\n[3] 强度 0 时成片＝原片');
    let sig = await page.evaluate(() => __t.sig(__t.canvas('after')));
    await page.locator('.bar .slider').focus();
    await page.keyboard.press('Home');
    sig = await waitAfterChange(page, sig);
    const strength0 = await page.locator('.bar-value').textContent();
    const dz = await page.evaluate(() => __t.diff(__t.canvas('after'), __t.canvas('before')));
    check(strength0 === '0' && dz.max <= 1, '强度 0：成片与原片逐像素最大差 ≤ 1/255', `强度 ${strength0}，最大差 ${dz.max}/255`);
    await page.screenshot({ path: shot('03-强度0.png') });
    await page.locator('.bar .slider').dblclick(); // 双击回到默认 70
    sig = await waitAfterChange(page, sig);
    check((await page.locator('.bar-value').textContent()) === '70', '双击滑杆回到默认强度 70');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());

    console.log('\n[4] 四个风格');
    const looks = ['透光', '原色', '胶片', '质感'];
    const sigs = [];
    for (let i = 0; i < looks.length; i++) {
      await page.locator('.look').nth(i).click();
      if (i > 0) sig = await waitAfterChange(page, sig);
      else { await page.waitForTimeout(600); sig = await page.evaluate(() => __t.sig(__t.canvas('after'))); }
      sigs.push(sig);
      await page.waitForTimeout(300);
      await page.screenshot({ path: shot(`04-风格-${i + 1}-${looks[i]}.png`) });
    }
    let minPair = Infinity;
    for (let i = 0; i < sigs.length; i++) for (let j = i + 1; j < sigs.length; j++) minPair = Math.min(minPair, sigDiff(sigs[i], sigs[j]));
    check(minPair > 0.3, '四个风格两两不同', `最小平均差 ${minPair.toFixed(2)}/255`);
    // 风格栏小样：引擎渲染的画布，四张两两不同
    await page.waitForTimeout(1500);
    const thumbs = await page.evaluate(() => [...document.querySelectorAll('.look-thumb canvas')].map((c) => ({ w: c.width, h: c.height, sig: __t.sig(c) })));
    let thumbMin = Infinity;
    for (let i = 0; i < thumbs.length; i++) for (let j = i + 1; j < thumbs.length; j++) thumbMin = Math.min(thumbMin, sigDiff(thumbs[i].sig, thumbs[j].sig));
    const thumbNonBlank = thumbs.every((t) => t.sig.some((v, k) => k % 4 !== 3 && v > 20));
    check(thumbs.length === 4 && thumbNonBlank && thumbMin > 0.3, '风格栏四张小样是引擎渲染的、两两不同、不是空白', `${thumbs.map((t) => `${t.w}×${t.h}`).join(' ')}，最小平均差 ${thumbMin.toFixed(2)}`);
    await page.locator('.rail').screenshot({ path: shot('05-风格栏小样.png') });
    await page.locator('.look').nth(0).click();
    sig = await waitAfterChange(page, sig);

    console.log('\n[4b] 更多调整');
    await page.getByRole('button', { name: '更多调整' }).click();
    await page.waitForTimeout(700);
    const drawer = await page.evaluate(() => ({
      shapeDisabled: document.querySelector('.drawer input[aria-label="轮廓"]').disabled,
      soon: document.querySelector('.drawer .soon')?.textContent,
      foot: document.querySelector('.drawer-foot p')?.textContent ?? null,
    }));
    check(drawer.shapeDisabled && drawer.soon === '即将支持' && drawer.foot === null, '「轮廓」禁用并标「即将支持」，示意说明不显示', JSON.stringify(drawer));
    // 拖柔光滑杆：成片应跟着变
    await page.locator('.drawer input[aria-label="柔光"]').focus();
    await page.keyboard.press('End');
    sig = await waitAfterChange(page, sig);
    check(true, '柔光滑杆拉满后成片重新合成');
    await page.screenshot({ path: shot('05b-更多调整.png') });
    await page.locator('.drawer input[aria-label="柔光"]').dblclick();
    sig = await waitAfterChange(page, sig);
    await page.keyboard.press('Escape');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());

    console.log('\n[5] 修图单');
    await page.getByRole('button', { name: '修图单' }).click();
    await page.waitForSelector('.sheet');
    await page.waitForTimeout(800);
    const sheet = await page.locator('.sheet').innerText();
    await page.screenshot({ path: shot('06-修图单.png') });
    const r = info.report;
    const pct = (v) => Math.round(v * 100);
    const expect = [];
    const forbid = [];
    if (!r.hasFace) expect.push('没有找到人脸，只做了整体调色');
    else {
      expect.push(r.blemishesRemoved > 0 ? `去掉 ${r.blemishesRemoved} 处痘印` : '没有找到需要去掉的痘印');
      if (r.blotchReduction > 0) expect.push(`色块匀开约 ${pct(r.blotchReduction)}%`);
      expect.push(`皮肤纹理保留 ${pct(r.textureKept)}%`);
    }
    expect.push('脸型和五官位置');
    if (r.molesKept > 0) expect.push(`保留 ${r.molesKept} 颗痣`);
    else forbid.push('颗痣');
    forbid.push('示例内容');
    const missing = expect.filter((s) => !sheet.includes(s));
    const leaked = forbid.filter((s) => sheet.includes(s));
    check(!missing.length && !leaked.length, '修图单数字与 session.report 一致', missing.length || leaked.length ? `缺「${missing.join('」「')}」，多「${leaked.join('」「')}」` : expect.join(' / '));
    await page.keyboard.press('Escape');

    console.log('\n[6] 导出');
    await page.locator('.top-export').click();
    await page.waitForSelector('.export');
    const dimsText = await page.locator('.export-dims').innerText();
    const sizeLabels = (await page.locator('.export .seg').nth(1).innerText()).replace(/[\u202f\u00a0]/g, ' ');
    const fmtLabels = await page.locator('.export .seg').nth(0).innerText();
    check(!fmtLabels.includes('TIFF') && !fmtLabels.includes('即将支持'), '格式只有 JPEG / PNG（TIFF 已删掉）', fmtLabels.replace(/\n/g, ' | '));
    check(sizeLabels.includes('原尺寸（1280 × 1707）'), '尺寸选项写出原尺寸的真实像素「原尺寸（1280 × 1707）」', sizeLabels.replace(/\n/g, ' | '));
    const metaNote = await page.locator('.export-meta').innerText().catch(() => '');
    check(metaNote.includes('sRGB') && metaNote.includes('不保留'), '面板写明元数据的处理', metaNote);
    await page.screenshot({ path: shot('07-导出面板.png') });
    const m = dimsText.match(/(\d+) × (\d+)/);
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.locator('.export-go').click()]);
    const jpgPath = shot('导出-最大.jpg');
    await dl.saveAs(jpgPath);
    const jpg = readFileSync(jpgPath);
    const js = jpegSize(jpg);
    const validJpeg = jpg[0] === 0xff && jpg[1] === 0xd8 && jpg[jpg.length - 2] === 0xff && jpg[jpg.length - 1] === 0xd9 && js;
    const exif = jpg.indexOf(Buffer.from('Exif\0\0', 'binary'));
    check(exif > 0 && exif < 64 && jpg.includes(Buffer.from([0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01])) && jpg.includes(Buffer.from([0xa0, 0x01, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01])), 'JPEG 带 EXIF：方向 = 1、色彩空间 = sRGB', `EXIF 在第 ${exif} 字节`);
    check(!!validJpeg && m && js[0] === +m[1] && js[1] === +m[2], '导出 JPEG 合法、尺寸与面板一致', `文件名 ${dl.suggestedFilename()}，${(jpg.length / 1024).toFixed(0)} KB，${js && js.join('×')}，面板「${dimsText}」`);
    await page.waitForSelector('.toast');
    const toastText = await page.locator('.toast').innerText();
    check(toastText === `已导出 ${dl.suggestedFilename()}` && dl.suggestedFilename() === '示例人像_星绘.jpg', '导出后提示「已导出 文件名」', toastText);
    await page.waitForSelector('.export', { state: 'detached' });
    // PNG + 小一档
    await page.locator('.top-export').click();
    await page.waitForSelector('.export');
    await page.locator('.export .seg').nth(0).getByRole('radio', { name: 'PNG' }).click();
    await page.locator('.export .seg').nth(1).locator('button').last().click();
    const dims2 = (await page.locator('.export-dims').innerText()).match(/(\d+) × (\d+)/);
    const [dl2] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.locator('.export-go').click()]);
    const pngPath = shot('导出-小一档.png');
    await dl2.saveAs(pngPath);
    const ps = pngSize(readFileSync(pngPath));
    check(!!ps && ps[0] === +dims2[1] && ps[1] === +dims2[2], '导出 PNG（小一档）合法、尺寸与面板一致', `${ps && ps.join('×')}，面板 ${dims2[0]}`);
    check(readFileSync(pngPath).subarray(33, 41).toString('latin1').includes('sRGB'), 'PNG 在 IHDR 之后带 sRGB 块');
    await page.waitForSelector('.export', { state: 'detached' });

    console.log('\n[7] 分屏对比、放大');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.press('c');
    await page.waitForTimeout(600);
    const clip = await page.evaluate(() => document.querySelector('.layer-after').style.clipPath);
    check(clip.includes('inset'), '分屏对比：成片层按分割线裁切', clip);
    await page.screenshot({ path: shot('08-分屏对比.png') });
    await page.keyboard.press('c');
    await page.keyboard.press('z');
    const box = await page.locator('.frame').boundingBox();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.33);
    await page.waitForTimeout(800);
    await page.screenshot({ path: shot('09-放大.png') });
    await page.keyboard.press('z');
    await page.waitForTimeout(400);

    console.log('\n[8] 显影中途换照片（带 EXIF 方向）→ 换回示例');
    // 侧放的样片：像素逆时针转 90°，EXIF 方向 6（显示时顺时针转回来）。只在内存里，不写盘。
    const rotatedB64 = await page.evaluate(async () => {
      const b = await (await fetch(window.__XH_SAMPLE__)).blob();
      const bm = await createImageBitmap(b);
      const c = document.createElement('canvas');
      c.width = bm.height; c.height = bm.width;
      const x = c.getContext('2d');
      x.translate(0, bm.width); x.rotate(-Math.PI / 2); x.drawImage(bm, 0, 0);
      const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
      const u8 = new Uint8Array(await out.arrayBuffer());
      let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
      return btoa(s);
    });
    const rotated = withOrientation(Buffer.from(rotatedB64, 'base64'), 6);
    await page.locator('.file').click(); // 回到空状态
    await page.waitForSelector('.empty');
    check(await page.evaluate(() => __xh.report === null), '回到空状态时释放了会话');
    // 点示例；显影刚开始（第一步刚画出来、会话还在等第一帧）时立刻拖入另一张
    await page.getByRole('button', { name: '用示例看看' }).click();
    const raced = await page.evaluate(async (b64) => {
      const bin = atob(b64), u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const file = new File([u8], '侧放样片.jpg', { type: 'image/jpeg' });
      for (let i = 0; i < 600; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        if (document.querySelector('.file span')?.textContent === '示例人像' && document.querySelector('.frame.is-developing')) break;
      }
      const sawDeveloping = !!document.querySelector('.frame.is-developing');
      const dt = new DataTransfer();
      dt.items.add(file);
      document.querySelector('.stage').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      return sawDeveloping;
    }, rotated.toString('base64'));
    check(raced, '在示例显影过程中拖入了新照片');
    await waitEngineReady(page, '侧放样片.jpg');
    await page.waitForTimeout(1500);
    const rot = await page.evaluate(() => ({ size: __xh.size, name: document.querySelector('.file span').textContent, ar: getComputedStyle(document.querySelector('.frame')).aspectRatio }));
    check(rot.name === '侧放样片.jpg' && rot.size.width === 1280 && rot.size.height === 1707, '没有串台，且按 EXIF 方向摆正（1280×1707 竖图）', `${rot.name} ${rot.size.width}×${rot.size.height}，画框比例 ${rot.ar}`);
    await page.screenshot({ path: shot('10-换照片-EXIF方向.png') });
    await page.locator('.file').click();
    await page.waitForSelector('.empty');
    await page.getByRole('button', { name: '用示例看看' }).click();
    await waitEngineReady(page, '示例人像');
    await page.waitForTimeout(1500);
    const back = await page.evaluate(() => __xh.report);
    check(JSON.stringify(back) === JSON.stringify(info.report), '换回示例后 report 与第一次一致', JSON.stringify(back));
    await page.screenshot({ path: shot('11-换回示例.png') });
    // 窄屏：风格栏横到照片下面，画布和小样不变形
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(1200);
    await page.screenshot({ path: shot('11b-窄屏.png') });
    await ctx.close();

    // ================= 不支持 WebGL2：真实照片显示原片 + 引导卡，自动进模型修图（docs/计划/模型修图方案.md 1.3） =================
    console.log('\n[9] 模拟不支持 WebGL2');
    const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p2 = await ctx2.newPage();
    watchErrors(p2, errors);
    await p2.addInitScript(() => {
      const orig = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
        return type === 'webgl2' ? null : orig.call(this, type, ...rest);
      };
    });
    await open(p2, localHtml);
    await skipIntro(p2);
    await p2.getByRole('button', { name: '用示例看看' }).click();
    // 设备级原因（没有图形加速）只由引导卡和修图方式开关讲，不再另弹一条内容相同的提示条（模拟用户验收 P2-2）
    await p2.waitForSelector('.app.is-ready', { timeout: 60000 });
    const fbToast = await p2.locator('.toast').innerText().catch(() => '');
    await p2.waitForSelector('.mr-guide', { timeout: 30000 });
    await p2.waitForTimeout(400);
    const fb = await p2.evaluate(() => ({
      body: document.body.innerText, guide: document.querySelector('.mr-guide')?.textContent ?? '', codeTip: document.querySelector('.mr-guide-why span[title]')?.getAttribute('title') ?? '', canvas: !!document.querySelector('canvas[data-layer]'),
      model: document.querySelector('.app')?.classList.contains('mode-model'), demoNote: !!document.querySelector('.demo-note'),
    }));
    check(!fb.body.includes('示意') && !fbToast.includes('示意'), '示例照片走真引擎、引擎不可用：页面和提示条都没有「示意」字样', fbToast);
    check(fb.guide.includes('这台电脑跑不了本机修图') && !fb.guide.includes('gpu-no-webgl2') && fb.codeTip.includes('gpu-no-webgl2') && !fb.canvas && !fb.demoNote, '看片台出引导卡：正文写人话，原因码在悬停提示里；没有引擎画布和示意角标', `${fb.guide.replace(/\s+/g, ' ').slice(0, 80)} ｜ 悬停：${fb.codeTip}`);
    check(!fbToast.includes('不支持图形加速'), '没有再弹一条与引导卡重复的提示条', fbToast);
    check(fb.model, '自动切到模型修图');
    await p2.screenshot({ path: shot('12-不支持WebGL2-引导卡.png') });
    // 修图单（命令面板打开）：如实说本机修图没有运行，不拿示例数字冒充
    await p2.keyboard.press('Control+k');
    await p2.locator('.palette input').fill('修图单');
    await p2.keyboard.press('Enter');
    await p2.waitForSelector('.sheet', { timeout: 5000 });
    const fbSheet = await p2.locator('.sheet').innerText();
    check(fbSheet.includes('本机修图没有运行') && fbSheet.includes('模型修图') && !fbSheet.includes('示意') && !fbSheet.includes('去掉 7 处痘印'), '修图单写清「本机修图没有运行，可以用模型修图」，不拿示例数字冒充', fbSheet.replace(/\s+/g, ' ').slice(0, 80));
    await ctx2.close();
  } finally {
    await browser.close().catch(() => {});
  }

  // ================= 设计稿：默认内置示例照片走真引擎；不带示例照片时手绘示例 =================
  console.log('\n[10] 设计稿（默认构建，内置示例照片）');
  buildPreview(false);
  const draftText = readFileSync(draftHtml, 'utf8');
  check(draftText.includes('window.__XH_SAMPLE__="data:image/jpeg;base64,'), '设计稿内置了示例照片（apps/web/public/samples/sample.jpg）');
  check(readFileSync(fragmentHtml, 'utf8').includes('window.__XH_SAMPLE__="data:image/jpeg;base64,'), 'fragment.html 同样带示例照片');
  buildPreview('none');
  check(readFileSync(noSampleHtml, 'utf8').includes('window.__XH_SAMPLE__=null;'), 'XH_SAMPLE=none 时不带示例照片（注入 null）');
  const browser2 = await launchSoftGpu(chromium, LAUNCH);
  try {
    const page = await browser2.newPage({ viewport: { width: 1440, height: 900 } });
    watchErrors(page, errors);
    await page.addInitScript(PAGE_HELPERS);
    await open(page, draftHtml, '');
    await skipIntro(page);
    await page.getByRole('button', { name: '用示例看看' }).click();
    await waitEngineReady(page, '示例人像');
    const real = await page.evaluate(() => ({ note: document.querySelector('.demo-note')?.textContent ?? null, canvas: !!document.querySelector('canvas[data-layer="after"]'), q: __xh.quality, tier: __xh.tier.tier, size: __xh.size }));
    check(!real.note && real.canvas && real.q === 'full', '设计稿「用示例看看」：内置示例照片走真引擎（自动分档）', JSON.stringify(real));
    await page.waitForTimeout(1200);
    await page.screenshot({ path: shot('13-设计稿-内置示例照片.png') });

    console.log('\n[11] 不带示例照片的设计稿：手绘示例');
    const p3 = await browser2.newPage({ viewport: { width: 1440, height: 900 } });
    watchErrors(p3, errors);
    await open(p3, noSampleHtml, '');
    await skipIntro(p3);
    await p3.getByRole('button', { name: '用示例看看' }).click();
    await p3.waitForSelector('.app.is-ready', { timeout: 20000 });
    await p3.waitForTimeout(1200);
    const demo = await p3.evaluate(() => ({ note: document.querySelector('.demo-note')?.textContent, svg: !!document.querySelector('.frame svg'), canvas: !!document.querySelector('canvas[data-layer]') }));
    check(demo.note === '示例为手绘占位图 · 不是真实照片' && demo.svg && !demo.canvas, '手绘示例流程照常', JSON.stringify(demo));
    await p3.screenshot({ path: shot('14-设计稿-手绘示例.png') });
    await p3.getByRole('button', { name: '修图单' }).click();
    check((await p3.locator('.sheet').innerText()).includes('这是示例内容'), '手绘示例的修图单保持示例内容');
  } finally {
    await browser2.close().catch(() => {});
  }
  // 恢复默认的设计稿（上面已经构建过，这里不再重复）

  check(errors.length === 0, '全程 console 无 error', errors.join('\n    '));
  console.log(`\n${failures ? `失败 ${failures} 项` : '全部通过'}。截图在 tmp/e2e/`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
