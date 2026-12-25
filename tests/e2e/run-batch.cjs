// 批量处理的端到端验收：一次拖进几张照片 → 胶片条 → 切换与配方 → 应用到全部 → 快速连点 → 移除 →
// 批量导出（含取消）→ 窄屏 → 只剩一张时胶片条消失。在无头 Chromium（SwiftShader 软件 WebGL）里实测。
// 用法：NODE_PATH=/opt/npm-tools/node_modules npm run test:batch
// 需要测试样片 tmp/样片.jpg（不进版本库；没有时跳过）。四张变体（缩小、翻转、裁切、调亮）只在浏览器内存里生成，
// 不写盘；截图和导出的文件写到 tmp/e2e/（批量开头的文件名）。任何断言失败退出码为 1。
// 软件渲染（SwiftShader）下 backdrop-filter 会让合成器积压、截图极慢：测试里关掉它，原因见 tests/e2e/lib/soft-gpu.cjs
const { launchSoftGpu } = require('./lib/soft-gpu.cjs');
const { sampleDataUrl } = require('./lib/sample.cjs');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');

const root = join(__dirname, '../..');
const sample = join(root, 'tests/fixtures/sample.jpg');
const outDir = join(root, 'tmp/e2e');
const dlDir = join(outDir, '批量导出');
const localHtml = join(root, 'dist-preview/星绘本地预览.html');

let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}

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

const ORIGIN = 'http://xinghui.local';
async function open(page, file) {
  await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ path: file, contentType: 'text/html; charset=utf-8' }));
  await page.goto(`${ORIGIN}/`);
}
const LAUNCH = {
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'],
  env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
};

// 页面里的小工具：生成变体、取签名、拖入
const PAGE_HELPERS = `
window.__t = {
  canvas(layer) { return document.querySelector('canvas[data-layer="' + layer + '"]'); },
  sig(src) {
    const s = document.createElement('canvas'); s.width = s.height = 64;
    const x = s.getContext('2d'); x.drawImage(src, 0, 0, 64, 64);
    return Array.from(x.getImageData(0, 0, 64, 64).data);
  },
  meanDiff(a, b) {
    let s = 0, n = 0;
    for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { s += Math.abs(a[i + k] - b[i + k]); n++; }
    return s / n;
  },
  /** 由样片在内存里做四张变体（不写盘），外加一个不是图片的文件 */
  async makeFiles() {
    const bm = await createImageBitmap(await (await fetch(window.__XH_SAMPLE__)).blob());
    const make = async (w, h, draw) => {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      draw(c.getContext('2d'), w, h);
      return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
    };
    const W = 600, H = 800;
    const specs = [
      ['01-原样.jpg', W, H, (x, w, h) => x.drawImage(bm, 0, 0, w, h)],
      ['02-翻转.jpg', W, H, (x, w, h) => { x.translate(w, 0); x.scale(-1, 1); x.drawImage(bm, 0, 0, w, h); }],
      ['03-裁切.jpg', 540, 630, (x, w, h) => x.drawImage(bm, 190, 260, 900, 1050, 0, 0, w, h)],
      ['04-调亮.jpg', W, H, (x, w, h) => { x.filter = 'brightness(1.3) contrast(0.9)'; x.drawImage(bm, 0, 0, w, h); }],
    ];
    const files = [], meta = [];
    for (const [name, w, h, draw] of specs) {
      files.push(new File([await make(w, h, draw)], name, { type: 'image/jpeg' }));
      meta.push({ name, w, h });
    }
    bm.close();
    window.__files = files;
    window.__sigs = [];
    for (const f of files) { const b = await createImageBitmap(f); window.__sigs.push(this.sig(b)); b.close(); }
    return meta;
  },
  drop(files) {
    const dt = new DataTransfer();
    files.forEach((f) => dt.items.add(f));
    document.querySelector('.stage').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  },
  /** 原片画布最像哪一张变体（下标）以及各自的差 */
  whichPhoto() {
    const s = this.sig(this.canvas('before'));
    const d = window.__sigs.map((q) => this.meanDiff(s, q));
    return { index: d.indexOf(Math.min(...d)), diffs: d.map((v) => +v.toFixed(2)) };
  },
  ui() {
    const on = document.querySelector('.look.is-on .look-name');
    return {
      name: document.querySelector('.file span')?.textContent ?? null,
      count: document.querySelector('.file-count')?.textContent ?? null,
      look: on ? on.textContent : null,
      strength: document.querySelector('.bar-value')?.textContent ?? null,
      cells: document.querySelectorAll('.strip-cell').length,
      selected: [...document.querySelectorAll('.strip-cell')].findIndex((c) => c.getAttribute('aria-selected') === 'true'),
      hl: document.querySelector('.strip-list')?.style.getPropertyValue('--i') ?? null,
      status: [...document.querySelectorAll('.strip-cell')].map((c) => c.dataset.status),
      sessions: window.__xh.sessions,
    };
  },
};`;

async function waitReady(page, name) {
  await page.waitForFunction(
    (n) => document.querySelector('.app.is-ready') && document.querySelector('.file span')?.textContent === n && window.__xh.report && window.__xh.settled && document.querySelector('canvas[data-layer="after"]'),
    name,
    { timeout: 180000, polling: 200 },
  );
  await page.waitForFunction(() => {
    const a = __t.canvas('after'), b = __t.canvas('before');
    return a && b && a.width > 0 && a.width === b.width && __t.meanDiff(__t.sig(a), __t.sig(b)) > 0.3;
  }, null, { timeout: 60000, polling: 300 });
}
const ui = (page) => page.evaluate(() => __t.ui());
const waitName = (page, name) => page.waitForFunction((n) => document.querySelector('.file span')?.textContent === n, name, { timeout: 30000, polling: 50 });

(async () => {
  if (!existsSync(sample)) {
    console.log('没有找到测试样片 tmp/样片.jpg，跳过批量测试。');
    process.exit(0);
  }
  mkdirSync(outDir, { recursive: true });
  rmSync(dlDir, { recursive: true, force: true });
  mkdirSync(dlDir, { recursive: true });
  const shot = (name) => join(outDir, name);

  console.log('构建本地预览（含示例照片）…');
  execFileSync(process.execPath, [join(root, 'scripts/build-preview.cjs')], { env: { ...process.env, XH_SAMPLE: sample }, stdio: 'inherit' });

  const browser = await launchSoftGpu(chromium, LAUNCH);
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true });
    const page = await ctx.newPage();
    page.on('console', (m) => m.type() === 'error' && errors.push(`[console] ${m.text()}`));
    page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
    const downloads = [];
    page.on('download', (d) => downloads.push({ d, t: Date.now() }));
    await page.addInitScript(PAGE_HELPERS);
    await page.addInitScript((u) => { window.__XH_SAMPLE__ = u; }, sampleDataUrl);
    await open(page, localHtml);
    await page.waitForSelector('.intro');
    await page.keyboard.press('Shift');
    await page.waitForSelector('.intro', { state: 'detached' });

    console.log('\n[1] 一次拖入 4 张照片 + 1 个文本文件');
    const meta = await page.evaluate(() => __t.makeFiles());
    check(true, '内存里生成四张变体', meta.map((m) => `${m.name} ${m.w}×${m.h}`).join('，'));
    await page.evaluate(() => __t.drop([...window.__files, new File(['hello'], '说明.txt', { type: 'text/plain' })]));
    await page.waitForSelector('.toast');
    const skipToast = await page.locator('.toast').innerText();
    check(skipToast === '跳过了 1 个不是图片的文件', '非图片文件被跳过并提示', skipToast);
    await page.waitForFunction(() => document.querySelectorAll('.strip-cell').length === 4, null, { timeout: 10000 });
    await waitReady(page, meta[0].name);
    // 后台生成原片缩略图；当前张就绪后空闲时，Worker 依次预算其它张的预览档：状态点 等待 → 已预处理（还没看过，不算就绪）
    await page.waitForFunction(() => [...document.querySelectorAll('.strip-thumb')].every((t) => t.querySelector('img')?.complete), null, { timeout: 30000 });
    await page.waitForFunction(() => [...document.querySelectorAll('.strip-cell')].slice(1).every((c) => c.dataset.status === 'prepped'), null, { timeout: 120000, polling: 200 });
    await page.waitForTimeout(300);
    let u = await ui(page);
    check(u.cells === 4 && u.selected === 0 && u.count === '· 1 / 4', '胶片条出现 4 格，第 1 张高亮，顶栏写「· 1 / 4」', JSON.stringify({ cells: u.cells, selected: u.selected, count: u.count }));
    check(u.status.join() === 'ready,prepped,prepped,prepped', '其它张在空闲时预处理（状态：就绪/已预处理），会话仍只有当前张一个', u.status.join(' '));
    await page.locator('.strip').screenshot({ path: shot('批量-01c-已预处理.png') });
    check(u.sessions.alive === 1, '存活会话 1 个', JSON.stringify(u.sessions));
    await page.screenshot({ path: shot('批量-01-胶片条.png') });
    await page.locator('.strip').screenshot({ path: shot('批量-01b-胶片条特写.png') });

    console.log('\n[2] 给第 1 张改风格与强度 → 切到第 2 张 → 切回');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.press('3');
    await page.keyboard.press(']');
    await page.keyboard.press(']');
    u = await ui(page);
    check(u.look === '胶片' && u.strength === '80', '第 1 张：胶片、强度 80', `${u.look} ${u.strength}`);
    // 第 2 张已预处理过，切过去很快：点下去后的下一帧就检查（重建会话期间应垫着缩略图，不闪空白）
    const midSwitch = await page.evaluate(async () => {
      document.querySelectorAll('.strip-cell')[1].click();
      await new Promise((r) => requestAnimationFrame(() => r()));
      return { cover: !!document.querySelector('.frame img.cover'), developing: !!document.querySelector('.frame.is-developing') };
    });
    await waitName(page, meta[1].name);
    await page.screenshot({ path: shot('批量-02-切换中.png') });
    check(midSwitch.cover && midSwitch.developing, '重建会话期间垫着缩略图、处于显影态（不闪空白）', JSON.stringify(midSwitch));
    await waitReady(page, meta[1].name);
    const sw = await page.evaluate(() => __xh.metrics.last);
    check(sw.cached && sw.analysisMs === 0, '切到已预处理的第 2 张：不再分析，只做 GPU 上传', `主线程建会话 ${sw.gpuMs.toFixed(0)} ms，首帧 ${sw.firstFrameAt.toFixed(0)} ms`);
    let which = await page.evaluate(() => __t.whichPhoto());
    let size = await page.evaluate(() => __xh.size);
    check(which.index === 1 && size.width === meta[1].w && size.height === meta[1].h, '第 2 张引擎就绪、画面就是第 2 张', `最像第 ${which.index + 1} 张，差 ${which.diffs.join(' / ')}，${size.width}×${size.height}`);
    u = await ui(page);
    check(u.look === '透光' && u.strength === '70' && u.selected === 1 && u.hl === '1', '第 2 张是默认配方（透光 70），高亮在第 2 格', `${u.look} ${u.strength}，高亮 ${u.hl}`);
    await page.keyboard.press('ArrowLeft');
    await waitName(page, meta[0].name);
    u = await ui(page);
    check(u.look === '胶片' && u.strength === '80' && u.selected === 0, '← 切回第 1 张，配方保持（胶片 80）', `${u.look} ${u.strength}`);
    await waitReady(page, meta[0].name);
    // 撤销栈按张保存：第 1 张刚才改了 3 次，⌘Z 能撤回
    await page.keyboard.press('Control+z');
    u = await ui(page);
    check(u.strength === '75', '切回后撤销栈还在（⌘Z 撤回一次强度）', u.strength);
    await page.keyboard.press(']');

    console.log('\n[3] 应用到全部（命令面板）');
    await page.keyboard.press('Control+k');
    await page.waitForSelector('.palette');
    await page.keyboard.type('应用到全部');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent === '已应用到 4 张', null, { timeout: 5000 });
    check(true, '提示「已应用到 4 张」');
    const recipes = [];
    for (let i = 1; i < 4; i++) {
      await page.keyboard.press('ArrowRight');
      await waitName(page, meta[i].name);
      const x = await ui(page);
      recipes.push(`${x.look} ${x.strength}`);
    }
    check(recipes.every((r) => r === '胶片 80'), '→ 逐张看过去，其它张的配方都是胶片 80', recipes.join(' / '));

    console.log('\n[4] 快速连点切换 5 次');
    const clicks = [0, 2, 1, 2, 3];
    for (const n of clicks) {
      await page.locator('.strip-cell').nth(n).click();
      await page.waitForTimeout(70);
    }
    await page.waitForTimeout(200);
    await page.screenshot({ path: shot('批量-03-快速切换中.png') });
    await waitReady(page, meta[3].name);
    await page.waitForTimeout(600);
    which = await page.evaluate(() => __t.whichPhoto());
    size = await page.evaluate(() => __xh.size);
    u = await ui(page);
    check(which.index === 3 && u.selected === 3 && size.width === meta[3].w, '不串台：最终画面就是最终选中的第 4 张', `最像第 ${which.index + 1} 张，差 ${which.diffs.join(' / ')}，选中第 ${u.selected + 1} 格`);
    check(u.sessions.alive === 1 && u.sessions.peak <= 1, '同一时间存活的会话 ≤ 1', JSON.stringify(u.sessions));

    console.log('\n[5] 移除一张（Delete）');
    await page.keyboard.press('Delete');
    await waitName(page, meta[2].name);
    const rmToast = await page.locator('.toast').innerText();
    u = await ui(page);
    check(u.cells === 3 && u.selected === 2 && u.hl === '2' && u.count === '· 3 / 3', '移除后剩 3 格，高亮落到相邻的第 3 张', JSON.stringify({ cells: u.cells, selected: u.selected, hl: u.hl, count: u.count }));
    check(rmToast.includes('已移除「04-调亮.jpg」') && rmToast.includes('撤销'), '提示条带「撤销」', rmToast.replace(/\n/g, ' '));
    await waitReady(page, meta[2].name);

    console.log('\n[6] 批量导出 3 张');
    await page.locator('.top-export').click();
    await page.waitForSelector('.export');
    await page.getByRole('radio', { name: '全部 3 张' }).click();
    const note = await page.locator('.export-batch p').innerText();
    check(note.includes('浏览器可能会问是否允许下载多个文件'), '面板说明浏览器可能询问多文件下载', note);
    await page.screenshot({ path: shot('批量-04-导出面板-全部.png') });
    const n0 = downloads.length;
    await page.locator('.export-go').click();
    const progText = await (await page.waitForFunction(() => document.querySelector('.export-count')?.textContent, null, { timeout: 30000, polling: 100 })).jsonValue();
    check(/^[1-3] \/ 3$/.test(progText), '显示进度「k / 3」', progText);
    await page.waitForFunction(() => document.querySelector('.export-count')?.textContent === '2 / 3', null, { timeout: 120000, polling: 100 }).catch(() => {});
    await page.screenshot({ path: shot('批量-05-导出进度.png') });
    const t0 = Date.now();
    while (downloads.length - n0 < 3 && Date.now() - t0 < 240000) await page.waitForTimeout(300);
    await page.waitForFunction(() => /已导出|失败/.test(document.querySelector('.toast')?.textContent ?? ''), null, { timeout: 30000 });
    const doneToast = await page.locator('.toast').innerText();
    const got = downloads.slice(n0);
    const files = [];
    for (const { d } of got) {
      const p = join(dlDir, d.suggestedFilename());
      await d.saveAs(p);
      const buf = readFileSync(p);
      files.push({ name: d.suggestedFilename(), size: jpegSize(buf), md5: createHash('md5').update(buf).digest('hex') });
    }
    const expect = [meta[0], meta[1], meta[2]].map((m) => ({ name: m.name.replace('.jpg', '_星绘.jpg'), w: m.w, h: m.h }));
    const sizesOk = expect.every((e, i) => files[i] && files[i].name === e.name && files[i].size && files[i].size[0] === e.w && files[i].size[1] === e.h);
    check(got.length === 3 && sizesOk, '收到 3 个下载，文件名与尺寸正确', files.map((f) => `${f.name} ${f.size && f.size.join('×')}`).join('，'));
    check(new Set(files.map((f) => f.md5)).size === files.length, '3 个文件内容各不相同');
    const gaps = got.slice(1).map((g, i) => g.t - got[i].t);
    check(gaps.every((g) => g >= 300), '相邻两次下载间隔 ≥ 300 ms', gaps.map((g) => `${g} ms`).join('，'));
    check(doneToast === '已导出 3 张', '结束时如实报告', doneToast);
    await waitReady(page, meta[2].name);
    which = await page.evaluate(() => __t.whichPhoto());
    u = await ui(page);
    check(which.index === 2 && u.selected === 2 && u.look === '胶片', '导出后回到原来那张，会话可用', `最像第 ${which.index + 1} 张，${u.look} ${u.strength}`);
    check(u.status.join() === 'ready,ready,ready', '导出过的张都标为就绪', u.status.join(' '));
    check(u.sessions.alive === 1 && u.sessions.peak <= 1, '批量导出全程存活会话 ≤ 1', JSON.stringify(u.sessions));

    console.log('\n[7] 取消在途的批量导出');
    await page.locator('.top-export').click();
    await page.waitForSelector('.export');
    await page.getByRole('radio', { name: '全部 3 张' }).click();
    const n1 = downloads.length;
    // 第 1 个文件一触发下载，就在页面里同步点「取消」。原来是 Node 端每 100 ms 查一次下载再用 locator.click() 点，
    // 软件渲染下这一下点击要等一两秒；有缓存的小图第 2 张不到 1 秒就导完，取消晚到一步，测的就成了运气。
    await page.evaluate(() => {
      const click = HTMLAnchorElement.prototype.click;
      window.__cancelAt = 0;
      HTMLAnchorElement.prototype.click = function (...a) {
        const r = click.apply(this, a);
        if (this.download && !window.__cancelAt) {
          HTMLAnchorElement.prototype.click = click;
          const b = document.querySelector('.export-cancel');
          window.__cancelAt = performance.now();
          if (b) b.click();
        }
        return r;
      };
    });
    await page.locator('.export-go').click();
    await page.waitForFunction(() => window.__cancelAt > 0, null, { timeout: 120000, polling: 50 });
    const cancelToast = await (await page.waitForFunction(() => document.querySelector('.toast')?.textContent, null, { timeout: 60000, polling: 20 })).jsonValue();
    const cancelMs = await page.evaluate(() => performance.now() - window.__cancelAt);
    const atCancel = downloads.length - n1;
    check(cancelMs < 1500, '点取消后很快结束并给出提示', `${Math.round(cancelMs)} ms`);
    await page.waitForTimeout(8000);
    const after = downloads.length - n1;
    check(atCancel === 1 && after === 1, '取消后不再有新下载', `取消时已下载 ${atCancel} 个，8 秒后共 ${after} 个`);
    check(cancelToast === '已取消，导出了 1 张', '取消提示如实', cancelToast);
    await waitReady(page, meta[2].name);
    u = await ui(page);
    check(u.sessions.alive === 1 && u.sessions.peak <= 1, '取消后回到原张，存活会话 1 个', JSON.stringify(u.sessions));

    console.log('\n[8] 窄屏');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(1200);
    const narrow = await page.evaluate(() => {
      const s = document.querySelector('.strip').getBoundingClientRect();
      const r = document.querySelector('.rail').getBoundingClientRect();
      const st = document.querySelector('.stage').getBoundingClientRect();
      return { overflow: document.documentElement.scrollWidth - innerWidth, stripH: Math.round(s.height), stripTop: Math.round(s.top), stageBottom: Math.round(st.bottom), railTop: Math.round(r.top), right: Math.round(s.right) };
    });
    check(narrow.overflow <= 0 && narrow.stripH > 40 && narrow.stripTop >= narrow.stageBottom && narrow.railTop >= narrow.stripTop + narrow.stripH - 1 && narrow.right <= 390, '窄屏：胶片条在看片台和风格栏之间、不横向溢出', JSON.stringify(narrow));
    await page.screenshot({ path: shot('批量-06-窄屏.png') });
    // 窄屏下点击切换仍可用
    await page.locator('.strip-cell').nth(0).click();
    await waitName(page, meta[0].name);
    check(true, '窄屏点击胶片条可以切换');
    await page.waitForTimeout(400);
    await page.screenshot({ path: shot('批量-06b-窄屏-切换中.png') });
    await page.setViewportSize({ width: 1440, height: 900 });
    await waitReady(page, meta[0].name);

    console.log('\n[9] 移除到只剩一张');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.keyboard.press('Backspace');
    await waitName(page, meta[1].name);
    u = await ui(page);
    check(u.cells === 2 && u.selected === 0, 'Backspace 移除第 1 张，剩 2 格，高亮第 1 格', JSON.stringify({ cells: u.cells, selected: u.selected }));
    await page.locator('.toast-act').click();
    await waitName(page, meta[0].name);
    u = await ui(page);
    check(u.cells === 3 && u.selected === 0 && u.look === '胶片' && u.strength === '80', '点「撤销」放回原位，配方还在', JSON.stringify({ cells: u.cells, selected: u.selected, look: u.look, strength: u.strength }));
    await page.keyboard.press('Delete');
    await waitName(page, meta[1].name);
    await page.keyboard.press('Delete');
    await waitName(page, meta[2].name);
    await page.waitForTimeout(1000); // 胶片条收起的过渡走完
    const single = await page.evaluate(() => ({
      hasStrip: !!document.querySelector('.app.has-strip'),
      cells: document.querySelectorAll('.strip-cell').length,
      stripH: document.querySelector('.strip').getBoundingClientRect().height,
      count: document.querySelector('.file-count')?.textContent ?? null,
    }));
    check(!single.hasStrip && single.cells === 0 && single.stripH < 1 && single.count === null, '只剩一张时胶片条消失、顶栏不显示张数', JSON.stringify(single));
    await waitReady(page, meta[2].name);
    await page.waitForTimeout(1000);
    await page.screenshot({ path: shot('批量-07-只剩一张.png') });
    u = await ui(page);
    check(u.sessions.alive === 1 && u.sessions.peak <= 1, '全程存活会话峰值 ≤ 1', JSON.stringify(u.sessions));
    await ctx.close();
  } finally {
    await browser.close().catch(() => {});
  }

  check(errors.length === 0, '全程 console 无 error', errors.join('\n    '));
  console.log(`\n${failures ? `失败 ${failures} 项` : '全部通过'}。截图在 tmp/e2e/（批量-*），导出文件在 tmp/e2e/批量导出/`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
