// 模型修图（C 包：界面整合与交付）的端到端验收：node tests/e2e/run-mretouch.cjs
//   起一个本地假服务端：托管前端构建产物；/api/health 生图已配置、支持断线取回（idempotent）；
//   /api/retouch 延迟约 1 秒返回与输入同比例的图（默认原样返回发来的 JPEG，能测比对与保脸；也可切到「上游多给 3 像素的 PNG」）；
//   支持 requestId 约定（同一 id 只调一次上游、resume 只取回、cancel 中断）。不调用任何真实上游。
// 覆盖方案第 9 节里能自动化的条目：
//   一、没有显卡：空状态提示 → 自动进模型修图、引导卡、本机侧置灰、底图只有原片 → 修一张 → 特写确认 → 导出 1K/2K/4K 读像素核对比例
//       → data-gpu=soft、遮罩没有毛玻璃 → 用量流水与我的资产 → 「帮我瘦脸」可提交、该版保脸为关并写原因 → 取消 → 失败卡 → 结果待确认与核对
//       → 追加三种比例的照片、同样要求做其余 N 张（并发不超过 3）→ 全部通过 → 全部导出 → 版本切换、不采用与撤回、局部重做框选与预设
//   二、有显卡（软件渲染）：本机修图默认 → 很慢提示 → 顶栏「模型精修」一步转精修（档次精修、底图本机成片）→ 修一张，对比左侧默认本机成片
//       → 切回本机修图配方还在、再切回模型成片还在 → 批量确认框（还没有样片时的提醒）
//   三、两套外观、宽屏与 390 宽窄屏截图。
//   四、模拟用户验收（docs/验收/20261115-模拟用户验收/模型修图-验收报告.md）的问题修复与补测：局部重做面板不压照片、四角与底边可框（两套外观 × 三种尺寸）、
//       引导卡不露原因码不压照片、按钮不截断、通过后的提示、状态文字、五官位移的写法、清空配置的引导、暂停 / 继续、刷新离开提醒、1:1、
//       普通重做、失败卡 502 / 504、结果待确认、局部重做框外逐像素不变、证件照蓝底、窄屏审片栏、我的资产标签、用量页模型列。XH_ONLY=fix 只跑这一节。
// 截图：docs/验收/20261115-模型修图/截图/；日志另行 tee 到 docs/验收/20261115-模型修图/测试日志/mretouch.log。
// 构建：默认 vite 构建到 tmp/mretouch-e2e/dist；XH_DIST=apps/web/dist 直接用已有产物。
const { execSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, statSync } = require('node:fs');
const http = require('node:http');
const { extname, join, normalize } = require('node:path');
const zlib = require('node:zlib');
const { chromium } = require('playwright');
const { launchSoftGpu } = require('./lib/soft-gpu.cjs');
const { sampleDataUrl } = require('./lib/sample.cjs');

const root = join(__dirname, '../..');
const shots = join(root, 'docs/验收/20261115-模型修图/截图');
const dist = process.env.XH_DIST ? join(root, process.env.XH_DIST) : join(root, 'tmp/mretouch-e2e/dist');
const LAUNCH_ENV = { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };

let failures = 0;
let passes = 0;
function check(ok, what, detail = '') {
  const d = typeof detail === 'string' ? detail : JSON.stringify(detail);
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${d ? `：${d}` : ''}`);
  if (ok) passes++;
  else failures++;
}

// ———— 图片工具（Node 端：生成 PNG、读 PNG / JPEG 尺寸） ————
function png(w, h, seed = 0) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      const i = row + 1 + x * 3;
      raw[i] = Math.round(60 + 180 * (x / w)) ^ seed;
      raw[i + 1] = Math.round(80 + 120 * (y / h));
      raw[i + 2] = Math.round(220 - 140 * ((x + y) / (w + h)));
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function imageSize(buf) {
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString('ascii') === 'PNG') return { type: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { type: 'jpeg', height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}
const ratioOk = (w, h, W, H) => Math.abs(w - Math.round((h * W) / H)) <= 1;

// ———— 假服务端 ————
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.wasm': 'application/wasm' };
const FIX = {
  'p23.png': png(1000, 1500, 7),
  'p169.png': png(1600, 900, 13),
  'podd.png': png(1600, 1068, 21),
  'p34.png': png(900, 1200, 3),
  'p11.png': png(1000, 1000, 5),
};
const S = {
  delay: 1000, mode: 'echo', configured: true, idempotent: true,
  calls: [], upstream: 0, upstreamById: new Map(), results: new Map(), inflight: new Map(), cancels: [], dropNext: false, inflightNow: 0, inflightMax: 0,
};
const send = (res, status, obj) => { if (res.writableEnded || res.destroyed) return; res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const readBody = (req) => new Promise((resolve) => { const parts = []; req.on('data', (c) => parts.push(c)); req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { resolve({}); } }); });

/** 假上游：等一会儿，返回与输入同比例的图 */
async function upstream(body, signal) {
  S.upstream++;
  S.inflightNow++;
  S.inflightMax = Math.max(S.inflightMax, S.inflightNow);
  try {
    await new Promise((r, j) => {
      const t = setTimeout(r, S.delay);
      signal?.addEventListener('abort', () => { clearTimeout(t); j(new Error('aborted')); });
    });
  } finally {
    S.inflightNow--;
  }
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(body.image || '');
  const input = m ? Buffer.from(m[2], 'base64') : null;
  const dim = input && imageSize(input);
  if (S.mode === 'echo' && input && dim) {
    return { status: 200, body: { image: body.image, width: dim.width, height: dim.height, model: 'gpt-image-2.6-sunburst', provider: 'primary', fallback: false, ms: S.delay } };
  }
  const r = body.ratio && body.ratio.w > 0 ? body.ratio.w / body.ratio.h : 0.75;
  const w = r >= 1 ? 320 : Math.round(320 * r) + 3, h = r >= 1 ? Math.round(320 / r) + 3 : 320;
  return { status: 200, body: { image: `data:image/png;base64,${png(w, h).toString('base64')}`, width: w, height: h, model: 'gpt-image-2.6-sunburst', provider: 'primary', fallback: false, ms: S.delay } };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  if (path === '/api/health') {
    return send(res, 200, {
      ok: true, version: '0.5.0-e2e', keyConfigured: false, models: { vision: '', image: 'gpt-image-2.6-sunburst' },
      image: { configured: S.configured, active: 'primary', fallback: false, providers: [{ id: 'primary', label: '主用模型', model: 'gpt-image-2.6-sunburst', enabled: true }], tiers: ['1k', '2k', '4k'], idempotent: S.idempotent },
      admin: { open: true, tokenRequired: false },
    });
  }
  if (path === '/api/retouch/cancel') {
    const body = await readBody(req);
    S.cancels.push(body.requestId);
    const f = S.inflight.get(body.requestId);
    if (f) { f.ctl.abort(); S.inflight.delete(body.requestId); }
    S.results.delete(body.requestId);
    return send(res, 200, { cancelled: !!f });
  }
  if (path === '/api/retouch') {
    const body = await readBody(req);
    S.calls.push({ requestId: body.requestId, resume: body.resume === true, consent: body.consent, tier: body.tier, ratio: body.ratio, prompt: body.prompt, hasImage: !!body.image, image: body.image ? body.image.slice(0, 40) : null, imageFull: body.image });
    if (body.consent !== true) return send(res, 400, { error: { code: 'consent_required', message: '需要同意' } });
    const id = body.requestId;
    if (body.resume === true) {
      if (S.results.has(id)) { const r = S.results.get(id); return send(res, r.status, { ...r.body, replayed: true }); }
      if (S.inflight.has(id)) { const r = await S.inflight.get(id).p; return send(res, r.status, { ...r.body, replayed: true }); }
      return send(res, 404, { error: { code: 'request_unknown', message: '没有这次请求的记录' } });
    }
    if (id && S.results.has(id)) { const r = S.results.get(id); return send(res, r.status, { ...r.body, replayed: true }); }
    if (id && S.inflight.has(id)) { const r = await S.inflight.get(id).p; return send(res, r.status, r.body); }
    const ctl = new AbortController();
    const p = upstream(body, ctl.signal).then((r) => { if (id) { S.results.set(id, r); S.upstreamById.set(id, (S.upstreamById.get(id) || 0) + 1); } return r; }, () => ({ status: 499, body: { error: { code: 'cancelled', message: '已取消' } } }));
    if (id) S.inflight.set(id, { p, ctl });
    // 模拟断线：请求到了服务端，连接随即断开；上游照常跑完、结果留在内存里
    if (S.dropNext) { S.dropNext = false; setTimeout(() => req.socket.destroy(), 150); }
    const r = await p;
    if (id) S.inflight.delete(id);
    return send(res, r.status, r.body);
  }
  if (path.startsWith('/fixtures/')) {
    const b = FIX[path.slice('/fixtures/'.length)];
    if (!b) return send(res, 404, {});
    res.writeHead(200, { 'Content-Type': 'image/png' });
    return res.end(b);
  }
  if (path.startsWith('/api/')) return send(res, 404, { error: { code: 'not_found', message: '没有这个接口' } });
  let file = normalize(join(dist, decodeURIComponent(path)));
  if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, 'index.html');
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(readFileSync(file));
});

// ———— 页面里的小动作 ————
const NO_WEBGL = `(() => { const g = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, ...r) { return t === 'webgl2' || t === 'webgl' || t === 'experimental-webgl' ? null : g.call(this, t, ...r); };
  if (typeof OffscreenCanvas !== 'undefined') { const o = OffscreenCanvas.prototype.getContext; OffscreenCanvas.prototype.getContext = function (t, ...r) { return t === 'webgl2' || t === 'webgl' ? null : o.call(this, t, ...r); }; }
})();`;
async function skipIntro(page) {
  try { await page.waitForSelector('.intro', { timeout: 4000 }); } catch { return; }
  await page.keyboard.press('Shift');
  await page.waitForSelector('.intro', { state: 'detached', timeout: 15000 }).catch(() => {});
}
/** 往看片台丢文件：[[url, 文件名, 类型]] */
async function drop(page, files) {
  return page.evaluate(async (list) => {
    const dt = new DataTransfer();
    const sizes = [];
    for (const [u, name, type] of list) {
      const b = await (await fetch(u)).blob();
      const bm = await createImageBitmap(b);
      sizes.push([bm.width, bm.height]);
      dt.items.add(new File([b], name, { type }));
    }
    document.querySelector('.stage').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return sizes;
  }, files);
}
const mrState = (page) => page.evaluate(() => {
  const s = window.__xhMr.state;
  const photos = {};
  for (const [id, p] of Object.entries(s.photos)) photos[id] = { approved: p.approvedVersionId, current: p.currentVersionId, versions: p.versions.map((v) => ({ id: v.id, seq: v.seq, review: v.review, width: v.width, height: v.height, ratio: v.sourceRatio, reshape: v.reshape, keptKey: v.keptKey, show: v.show, level: v.guard.raw.level, keptLevel: v.guard.kept?.level ?? null, faceChecked: v.faceChecked, region: v.region, base: v.base, assetId: v.assetId, spec: { tier: v.spec.tier, base: v.spec.base, kind: v.spec.kind } })) };
  return { mode: s.mode, forced: s.modeForced, consent: s.consent, spec: s.spec, compare: s.compare, jobs: s.jobs.map((j) => ({ id: j.id, photoId: j.photoId, status: j.status, requestId: j.requestId, error: j.error })), photos };
});
const curVersions = async (page) => {
  const s = await mrState(page);
  const id = await page.evaluate(() => window.__xh?.currentId ?? null);
  return { s, id };
};
const idb = (page, storeName) => page.evaluate((name) => new Promise((resolve) => {
  const open = indexedDB.open('xinghui-txt2img');
  open.onerror = () => resolve([]);
  open.onsuccess = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains(name)) { db.close(); resolve([]); return; }
    const r = db.transaction(name).objectStore(name).getAll();
    r.onsuccess = () => { db.close(); resolve(r.result.map((e) => (name === 'ledger' ? { status: e.status, source: e.source, tier: e.tier, units: e.units, errorCode: e.errorCode, jobId: e.jobId } : { id: e.id, tags: e.tags, title: e.title, batchId: e.batchId, template: e.params?.source?.templateTitle ?? null }))); };
    r.onerror = () => { db.close(); resolve([]); };
  };
}), storeName);
const shot = (page, name) => page.screenshot({ path: join(shots, name), timeout: 120000 }).catch((e) => console.log(`    （截图 ${name} 没截成：${e.message.split('\n')[0]}）`));
const settle = (page, ms = 700) => page.waitForTimeout(ms);
/** 勾知情同意（点整行，勾选框本身被样式盖住） */
async function agree(page) {
  if (!(await page.locator('.mr-foot .mr-check input').isChecked())) await page.locator('.mr-foot .mr-check').click();
}
/** 等某张照片（按 id 顺序的第 photoIndex 张）出到第 n 版。在 Node 这边轮询：软件渲染时页面里的定时器可能被压住 */
async function waitVersions(page, photoIndex, n, timeout = 60000) {
  const end = Date.now() + timeout;
  for (;;) {
    const ok = await page.evaluate(([i, k]) => {
      const s = window.__xhMr.state;
      const ids = Object.keys(s.photos).map(Number).sort((a, b) => a - b);
      const p = s.photos[ids[i]];
      return !!p && p.versions.length >= k;
    }, [photoIndex, n]);
    if (ok) return;
    if (Date.now() > end) throw new Error(`等第 ${photoIndex + 1} 张出到 v${n} 超时`);
    await new Promise((r) => setTimeout(r, 300));
  }
}
const currentPhoto = (page) => page.evaluate(() => {
  const s = window.__xhMr.state;
  const name = document.querySelector('.top-file .file span')?.textContent ?? '';
  return { name, ids: Object.keys(s.photos).map(Number) };
});
async function exportOnce(page, tierLabel, expectName, W, H, longEdge) {
  await page.locator('.top-export').click();
  await page.waitForSelector('.export');
  if (await page.locator('.export .seg button', { hasText: '模型成片' }).count()) await page.locator('.export .seg button', { hasText: '模型成片' }).first().click();
  await page.locator('.export .seg button', { hasText: tierLabel }).first().click();
  const label = (await page.locator('.export .seg button', { hasText: tierLabel }).first().innerText()).replace(/[  ]/g, ' ');
  const note = await page.locator('.export').innerText();
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.locator('.export-go').click()]);
  const file = await dl.path();
  const buf = readFileSync(file);
  const size = imageSize(buf);
  const okName = dl.suggestedFilename() === expectName;
  const okRatio = !!size && ratioOk(size.width, size.height, W, H);
  const okLong = longEdge ? Math.max(size.width, size.height) === longEdge : true;
  const shown = label.match(/(\d+) × (\d+)/);
  const okLabel = shown ? Number(shown[1]) === size.width && Number(shown[2]) === size.height : true;
  check(okName && okRatio && okLong && okLabel, `导出 ${tierLabel}：文件名、比例与原片一致${longEdge ? `、长边 ${longEdge}` : ''}、面板写的尺寸与文件一致`, `${dl.suggestedFilename()} ${size?.width}×${size?.height}（原片 ${W}×${H}；面板「${label}」）`);
  check(buf.includes(Buffer.from('AIGC')) && !buf.includes(Buffer.from('Exif')), `导出 ${tierLabel}：写了 AI 生成标识，没有 Exif（相机、GPS）`);
  if (tierLabel !== '1K') check(/已在本机放大|不增加细节/.test(note), `导出 ${tierLabel}：面板如实写「模型原生…已在本机放大」`, note.replace(/\s+/g, ' ').match(/模型原生[^。；]*/)?.[0] ?? '');
  await page.waitForSelector('.export', { state: 'detached', timeout: 10000 }).catch(() => page.keyboard.press('Escape'));
  return size;
}

// ———————————————————————————————— 一、没有显卡 ————————————————————————————————
async function noGpuFlow(browser, base) {
  console.log('\n一、没有显卡的电脑（禁用 WebGL）');
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, locale: 'zh-CN' });
  await ctx.addInitScript(NO_WEBGL);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR/.test(m.text())) errors.push(`[console] ${m.text()}`); });
  await page.goto(`${base}/?theme=darkroom`);
  await skipIntro(page);
  await page.waitForFunction(() => document.documentElement.dataset.gpu, null, { polling: 250, timeout: 10000 }).catch(() => {});
  check(await page.evaluate(() => document.documentElement.dataset.gpu) === 'soft', '禁用 WebGL 启动：<html data-gpu="soft">');
  await page.waitForSelector('.empty-gpu', { timeout: 10000 }).catch(() => {});
  const emptyLine = await page.locator('.empty-gpu').innerText().catch(() => '');
  check(emptyLine.includes('这台电脑不支持图形加速，放进来的照片将用模型修图'), '一.1 空状态页提前说明会用模型修图', emptyLine);
  await shot(page, '01-无显卡-空状态-暗房.png');

  const [orig] = await drop(page, [[sampleDataUrl, '客片01.jpg', 'image/jpeg']]);
  const [W, H] = orig;
  await page.waitForSelector('.mr-stage', { timeout: 60000 });
  await page.waitForSelector('.mr-guide', { timeout: 30000 });
  const body = await page.evaluate(() => document.body.innerText);
  check(!body.includes('示意'), '一.2 看片台没有「示意效果」字样', body.includes('示意') ? body.slice(body.indexOf('示意') - 20, body.indexOf('示意') + 20) : '');
  const img = await page.evaluate(() => { const i = document.querySelector('.mr-frame img.mr-img'); return i ? { src: i.getAttribute('src')?.slice(0, 5), filter: getComputedStyle(i).filter } : null; });
  check(!!img && img.filter === 'none', '一.2 看片台显示原片本身，没有假调色', JSON.stringify(img));
  const guide = await page.locator('.mr-guide').innerText();
  const codeTip = await page.locator('.mr-guide-why span[title]').getAttribute('title').catch(() => '');
  check(guide.includes('这台电脑跑不了本机修图') && guide.includes('原因：浏览器不支持图形加速') && !guide.includes('gpu-no-webgl2') && (codeTip || '').includes('gpu-no-webgl2') && guide.includes('用模型修图') && guide.includes('按张计费'), '一.2 引导卡正文写人话的原因和「用模型修图」，原因码只在悬停提示里', `${guide.replace(/\s+/g, ' ')} ｜ 悬停：${codeTip}`);
  const st = await mrState(page);
  check(st.mode === 'model' && st.forced, '一.3 自动切到模型修图（系统切换，不写本机记忆）', `${st.mode} forced=${st.forced}`);
  check(await page.evaluate(() => localStorage.getItem('xh.mretouch.mode')) !== 'model', '一.3 系统切换没有写进 xh.mretouch.mode');
  const localBtn = page.locator('.mr-rail-switch .seg button', { hasText: '本机修图' });
  check(await localBtn.isDisabled(), '一.3 开关里「本机修图」是灰的');
  const why = await page.locator('.mr-rail-switch .mr-mode-seg').getAttribute('title');
  check(!!why && why.includes('本机修图用不了'), '一.3 悬停能看到原因', why);
  check(await page.locator('.mr-step-out .seg button', { hasText: '本机成片' }).isDisabled(), '一.4 底图只有「原片」可选');
  check(await page.locator('.top-refine').count() === 1 && !(await page.locator('header.top').innerText()).includes('AI 生图'), '顶栏是「模型精修」，没有「AI 生图」');

  // 导出：没有成片时如实说；遮罩没有毛玻璃
  await page.locator('.top-export').click();
  await page.waitForSelector('.export');
  const nothing = await page.locator('.export-nothing').innerText().catch(() => '');
  check(nothing.includes('还没有可以导出的成片') && await page.locator('.export-go').isDisabled(), '没有通过的模型成片时导出面板如实说，按钮不可用', nothing);
  const bf = await page.evaluate(() => getComputedStyle(document.querySelector('.scrim')).backdropFilter);
  check(bf === 'none', '禁用 WebGL 时导出面板遮罩的 backdrop-filter 是 none', bf);
  await page.keyboard.press('Escape');
  await settle(page, 400);
  await shot(page, '02-无显卡-引导卡-暗房.png');

  await page.locator('.mr-guide-go').click();
  await settle(page, 300);
  check(await page.locator('.mr-guide').count() === 0, '点「用模型修图」后引导卡收起');
  const focusIn = await page.evaluate(() => ({ inRail: !!document.activeElement?.closest('.mr-railbox'), el: `${document.activeElement?.tagName}.${document.activeElement?.className}` }));
  check(focusIn.inRail, '焦点移到模型修图栏', focusIn.el);

  // 一.5 不改选项，勾同意，修这一张
  check(await page.locator('.mr-go-one').isDisabled(), '没勾同意时「修这一张」不可用');
  await agree(page);
  await page.locator('.mr-go-one').click();
  await page.waitForSelector('.mr-wait', { timeout: 10000 });
  await page.waitForFunction(() => document.querySelector('.mr-wait-text b')?.textContent.includes('模型'), null, { polling: 250, timeout: 20000 }).catch(() => {});
  await settle(page, 400);
  await shot(page, '03-无显卡-等待-暗房.png');
  await waitVersions(page, 0, 1);
  await page.waitForSelector('.mr-ver', { timeout: 30000 });
  const req = S.calls.find((c) => !c.resume);
  check(!!req && req.consent === true && /^[A-Za-z0-9_-]{22,64}$/.test(req.requestId || '') && req.ratio.w === W && req.ratio.h === H && /^data:image\/jpeg/.test(req.image || ''), '一.5 请求带同意、requestId、原片宽高、JPEG', JSON.stringify({ id: req?.requestId, ratio: req?.ratio }));
  let s1 = await mrState(page);
  const pid = Object.keys(s1.photos)[0];
  const v1 = s1.photos[pid].versions[0];
  check(ratioOk(v1.width, v1.height, W, H), '一.5 成片比例与原片一致', `${v1.width}×${v1.height} vs ${W}×${H}`);
  check(errors.filter((e) => /webgl|显卡|GPU/i.test(e)).length === 0, '一.5 整个过程没有报显卡相关的错', errors.slice(0, 2).join(' | '));
  const badge = await page.locator('.mr-guard').first().innerText();
  check(badge.length > 0, '每一版左上角有把关徽标', badge.replace(/\s+/g, ' '));
  await page.locator('.mr-guard-btn').click();
  const pop = await page.locator('.mr-guard-pop').innerText().catch(() => '');
  check(pop.includes('结构比对') || pop.includes('数值'), '点徽标展开看到比对说明与数值', pop.replace(/\s+/g, ' ').slice(0, 80));
  await page.locator('.mr-guard-btn').click();
  await settle(page, 600);
  await shot(page, '04-无显卡-成片-分屏-暗房.png');

  // 对比方式
  await page.locator('.mr-toolbar .seg button', { hasText: '并排' }).click();
  check(await page.locator('.mr-viewer.is-side .mr-frame').count() === 2, '可以切到并排');
  await settle(page, 500);
  await shot(page, '05-并排-暗房.png');
  await page.locator('.mr-toolbar .seg button', { hasText: '只看成片' }).click();
  check(await page.locator('.mr-viewer.is-after').count() === 1, '可以切到只看成片');
  await page.locator('.mr-toolbar .seg button', { hasText: '分屏' }).click();
  // 分屏线可拖
  const fb = await page.locator('.mr-frame').boundingBox();
  await page.mouse.move(fb.x + fb.width / 2, fb.y + fb.height / 2);
  await page.mouse.down();
  await page.mouse.move(fb.x + fb.width * 0.3, fb.y + fb.height / 2, { steps: 4 });
  await page.mouse.up();
  const sx = (await mrState(page)).compare.splitX;
  check(Math.abs(sx - 0.3) < 0.03, '分屏线可以拖动', sx.toFixed(2));
  // 按住空格看左侧
  await page.locator('.mr-frame').hover();
  await page.keyboard.down('Space');
  await settle(page, 250);
  const peekOp = await page.evaluate(() => getComputedStyle(document.querySelector('.mr-layer-after')).opacity);
  await page.keyboard.up('Space');
  check(Number(peekOp) < 0.5, '按住空格临时只看左侧', peekOp);
  // 滚轮缩放、双击回到适应
  await page.mouse.move(fb.x + fb.width / 2, fb.y + fb.height / 3);
  await page.mouse.wheel(0, -400);
  await settle(page, 300);
  const zoomed = await page.locator('.mr-zoom-readout').count();
  await page.locator('.mr-frame').dblclick();
  await settle(page, 300);
  check(zoomed === 1 && await page.locator('.mr-zoom-readout').count() === 0, '滚轮放大、双击回到适应窗口');

  // 一.6 通过：人像第一次进特写确认
  await page.locator('.mr-approve').click();
  await page.waitForSelector('.mr-face-ok', { timeout: 10000 });
  const fz = await mrState(page);
  check(fz.compare.faceZoom && fz.compare.view === 'split', '八.48 人像第一次点「通过」：自动进脸部特写分屏，按钮变「脸对得上，通过」');
  await settle(page, 600);
  await shot(page, '06-脸部特写确认-暗房.png');
  await page.locator('.mr-face-ok').click();
  await settle(page, 400);
  s1 = await mrState(page);
  check(s1.photos[pid].approved === v1.id && s1.photos[pid].versions[0].faceChecked, '特写确认后这一版已通过');

  // 一.6 导出 1K / 2K / 4K
  await exportOnce(page, '1K', '客片01-模型修图-1K.jpg', W, H, null);
  await exportOnce(page, '2K', '客片01-模型修图-2K.jpg', W, H, 2048);
  await exportOnce(page, '4K', '客片01-模型修图-4K.jpg', W, H, 3840);

  // 九.56 / 九.58 资产与用量
  await settle(page, 800);
  const led = (await idb(page, 'ledger')).filter((e) => e.source === 'mretouch');
  check(led.length === 1 && led[0].status === 'ok' && led[0].units === 1, '九.58 用量流水：发出一次记一条，来源 mretouch', JSON.stringify(led));
  const assets = await idb(page, 'assets');
  const mine = assets.filter((a) => (a.tags || []).includes('模型修图'));
  check(mine.length >= 1 && mine.some((a) => a.tags.includes('已通过')) && mine.every((a) => a.batchId?.startsWith('mretouch-')), '九.56 成片进了「我的资产」，标签有「模型修图」，通过的有「已通过」', JSON.stringify(mine.map((a) => a.tags)));

  // 三.18 帮我瘦脸
  await page.locator('#mr-custom').fill('帮我瘦脸');
  await settle(page, 200);
  const rs = await page.locator('.mr-notice.is-neutral').innerText().catch(() => '');
  check(rs.includes('保脸合成自动关闭'), '三.18 补充要求写「帮我瘦脸」：中性提示「…保脸合成自动关闭」', rs);
  check(await page.locator('.mr-go-one').isEnabled(), '三.18 提交按钮可用');
  await page.locator('.mr-go-one').click();
  await waitVersions(page, 0, 2);
  await page.waitForFunction(() => document.querySelectorAll('.mr-ver').length >= 2, null, { polling: 250, timeout: 30000 });
  await settle(page, 300);
  const s2 = await mrState(page);
  const v2 = s2.photos[pid].versions[1];
  check(v2.reshape && !v2.keptKey && v2.show === 'raw', '三.18 这一版 reshape，没有做保脸合成', JSON.stringify({ reshape: v2.reshape, kept: v2.keptKey, show: v2.show }));
  const keepLine = await page.locator('.mr-keep').innerText().catch(() => '');
  check(keepLine.includes('保脸：关') && keepLine.includes('改动脸型或身材'), '三.18 保脸开关为关并写明原因', keepLine.replace(/\s+/g, ' '));
  const gText = await page.locator('.mr-guard').first().innerText();
  const gRed = await page.evaluate(() => !!document.querySelector('.mr-guard.is-mismatch'));
  check(!gRed, '三.18 比对结论用中性文案、不标红', gText.replace(/\s+/g, ' '));
  await shot(page, '07-帮我瘦脸-保脸关-暗房.png');
  await page.locator('#mr-custom').fill('');
  await page.evaluate(() => document.activeElement?.blur());

  // 版本切换、不采用与撤回
  await page.keyboard.press('[');
  await settle(page, 200);
  check((await mrState(page)).photos[pid].current === v1.id, '七.42 [ 切到上一版');
  await page.keyboard.press(']');
  await settle(page, 200);
  check((await mrState(page)).photos[pid].current === v2.id, '七.42 ] 切到下一版');
  await page.locator('.mr-reject.mr-wide-only').click();
  check((await mrState(page)).photos[pid].versions[1].review === 'rejected' && await page.locator('.mr-ver.is-rejected').count() === 1, '七.44 「不采用」后这一版变灰');
  await page.locator('.mr-reject.mr-wide-only').click();
  check((await mrState(page)).photos[pid].versions[1].review === 'pending', '七.44 可以撤回');
  // 「这一版的要求」
  await page.locator('.mr-vtools .mr-info-btn').click();
  await page.waitForSelector('.mr-info');
  const info = await page.locator('.mr-info').innerText();
  check(info.includes('整段提示词') && info.includes('gpt-image-2.6-sunburst') && info.includes('原生尺寸') && info.includes('把关') && info.includes('瘦脸'), '三.20 「这一版的要求」能看到模板名、整段提示词、模型名、耗时、原生尺寸、把关数值', info.replace(/\s+/g, ' ').slice(0, 160));
  await shot(page, '08-这一版的要求-暗房.png');
  await page.keyboard.press('Escape');

  // 六.35 取消进行中的：先问会计费
  S.delay = 8000;
  const ledBefore = (await idb(page, 'ledger')).filter((e) => e.source === 'mretouch').length;
  await page.locator('.mr-redo').click();
  await page.waitForFunction(() => document.querySelector('.mr-wait-text b')?.textContent.includes('模型'), null, { polling: 250, timeout: 20000 });
  await page.locator('.mr-cancel-one').click();
  await page.waitForSelector('.mr-confirm', { timeout: 5000 });
  const ask = await page.locator('.mr-confirm').innerText();
  check(ask.includes('可能仍会计费'), '六.35 取消进行中的先问「可能仍会计费」', ask.replace(/\s+/g, ' '));
  await page.locator('.mr-confirm-ok').click();
  await page.waitForFunction(() => window.__xhMr.state.jobs.some((j) => j.status === 'cancelled'), null, { polling: 250, timeout: 10000 });
  await settle(page, 800);
  const ledC = (await idb(page, 'ledger')).filter((e) => e.source === 'mretouch');
  check(ledC.length === ledBefore + 1 && ledC.some((e) => e.status === 'cancelled'), '六.35 用量页多一条「取消」', JSON.stringify(ledC.map((e) => e.status)));
  check(S.cancels.length >= 1, '六.35 通知了服务端取消接口', String(S.cancels.length));
  S.delay = 1000;

  // 六.36 失败卡
  await page.route('**/api/retouch', (route) => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: { code: 'upstream_error', message: '上游出错', detail: '余额不足' } }) }), { times: 1 });
  await page.locator('.mr-redo').click();
  await page.waitForSelector('.mr-fail', { timeout: 20000 });
  const failText = await page.locator('.mr-fail').innerText();
  check(failText.includes('余额不足') && failText.includes('重做'), '六.36 失败卡写人能看懂的原因，有「重做」', failText.replace(/\s+/g, ' '));
  await settle(page, 400);
  await shot(page, '09-失败卡-暗房.png');
  const callsBefore = S.calls.length;
  await settle(page, 1500);
  check(S.calls.length === callsBefore, '六.36 没有自动反复重试');
  await page.locator('.mr-fail-retry').click();
  await waitVersions(page, 0, 3);
  check(true, '失败后点「重做」能出新版本');

  await settle(page, 600);
  const ledR = (await idb(page, 'ledger')).filter((e) => e.source === 'mretouch');
  // 六.37 结果待确认 → 自动核对，不重复生成
  await page.evaluate(() => { window.__xhMr.runnerTuning.retryDelays = [1500, 3000, 6000, 9000]; });
  S.delay = 4000;
  // 模拟断线：请求照常到服务端（上游跑完、结果留在内存），浏览器这边的连接随即被重置
  await page.route('**/api/retouch', async (route) => {
    const body = route.request().postDataJSON();
    if (body?.resume) return route.continue();
    void route.fetch().catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    await route.abort('connectionreset');
  }, { times: 1 });
  // 页面里记下任务经过的每个状态（核对可能很快，界面上的待确认卡一闪而过）
  await page.evaluate(() => { window.__seen = new Set(); window.__seenT = setInterval(() => { for (const j of window.__xhMr.state.jobs) window.__seen.add(j.status); }, 50); });
  const upBefore = S.upstream;
  const sentBefore = S.calls.length;
  await page.locator('.mr-redo').click();
  const sawCard = await page.waitForSelector('.mr-unconfirmed', { timeout: 20000 }).then(() => true, () => false);
  if (sawCard) {
    const unc = await page.locator('.mr-unconfirmed').innerText().catch(() => '');
    check(unc.includes('正在核对，不会重复生成'), '六.37 断线后变「结果待确认」，写着「正在核对，不会重复生成」', unc.replace(/\s+/g, ' '));
    await shot(page, '10-结果待确认-暗房.png');
  }
  S.delay = 1000;
  await waitVersions(page, 0, 4, 30000);
  const seen = await page.evaluate(() => { clearInterval(window.__seenT); return [...window.__seen]; });
  check(seen.includes('unconfirmed'), '六.37 断线后任务进入「结果待确认」', seen.join(','));
  const lastReq = S.calls.filter((c) => !c.resume).pop();
  const resumes = S.calls.filter((c) => c.resume && c.requestId === lastReq.requestId);
  check(S.upstream - upBefore === 1 && resumes.length >= 1, '六.37 用同一个 requestId 核对取回成片，上游只调了一次', `上游 +${S.upstream - upBefore}，核对 ${resumes.length} 次`);
  await settle(page, 800);
  const ledU = (await idb(page, 'ledger')).filter((e) => e.source === 'mretouch');
  check(ledU.length === ledR.length + 1, '六.37 用量页只多一条', `${ledR.length} → ${ledU.length}`);

  // 局部重做：框得太小有提示；框好、选预设、提交
  await page.locator('.mr-vtools .mr-region-btn').click();
  await page.waitForSelector('.mr-region');
  const rb = await page.locator('.mr-region').boundingBox();
  await page.mouse.move(rb.x + rb.width * 0.4, rb.y + rb.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(rb.x + rb.width * 0.42, rb.y + rb.height * 0.21, { steps: 2 });
  await page.mouse.up();
  await page.locator('.mr-region-presets .mr-chip', { hasText: '服装去皱' }).click();
  await page.locator('.mr-region-go').click();
  const small = await page.locator('.mr-region-problem').innerText().catch(() => '');
  check(small.includes('太小') || small.length > 0, '七.46 框得太小时有提示', small);
  await page.mouse.move(rb.x + rb.width * 0.05, rb.y + rb.height * 0.04);
  await page.mouse.down();
  await page.mouse.move(rb.x + rb.width * 0.55, rb.y + rb.height * 0.3, { steps: 4 });
  await page.mouse.up();
  await settle(page, 300);
  await shot(page, '11-局部重做-框选-暗房.png');
  const vBefore = (await mrState(page)).photos[pid].versions.length;
  await page.locator('.mr-region-go').click();
  if (await page.locator('.mr-confirm').count()) await page.locator('.mr-confirm-ok').click();
  await page.waitForFunction(() => !document.querySelector('.mr-region-panel'), null, { polling: 250, timeout: 10000 }).catch(() => {});
  const regionSent = await page.waitForFunction((n) => {
    const s = window.__xhMr.state; const p = Object.values(s.photos)[0];
    return p.versions.length > n || s.jobs.some((j) => j.region && (j.status === 'failed' || j.status === 'done'));
  }, vBefore, { timeout: 30000 }).then(() => true, () => false);
  const sR = await mrState(page);
  const regionV = sR.photos[pid].versions.find((v) => v.region);
  const regionJob = sR.jobs.filter((j) => true).pop();
  check(regionSent, '七.46 局部重做提交后有结果（过闸门出新版本，或如实报不过闸门）', regionV ? `新版本 v${regionV.seq}` : JSON.stringify(regionJob?.error ?? null));

  // 五、追加三种比例的照片，同样要求做其余 N 张
  const extra = await drop(page, [['/fixtures/p23.png', '客片02.png', 'image/png'], ['/fixtures/p169.png', '客片03.png', 'image/png'], ['/fixtures/podd.png', '客片04.png', 'image/png']]);
  await page.waitForFunction(() => document.querySelectorAll('.strip-cell').length === 4, null, { polling: 250, timeout: 30000 });
  await page.locator('.strip-cell').first().click();
  await page.waitForSelector('.mr-rest', { timeout: 15000 });
  const restText = await page.locator('.mr-rest').innerText();
  check(restText.includes('同样要求做其余 3 张'), '五.30 先修一张并通过后底栏出现「同样要求做其余 3 张」', restText);
  S.inflightMax = 0;
  S.delay = 1500;
  await page.locator('.mr-rest').click();
  await page.waitForSelector('.mr-confirm', { timeout: 5000 });
  const restAsk = await page.locator('.mr-confirm').innerText();
  check(restAsk.includes('每张按一张计费') && restAsk.includes('同时做 3 张'), '五.27 多张提交前弹确认框：计费与并发、时长', restAsk.replace(/\s+/g, ' '));
  await page.locator('.mr-confirm-ok').click();
  await page.waitForFunction(() => document.querySelectorAll('.strip-cell [class*="mr-badge"]').length >= 3, null, { polling: 250, timeout: 10000 }).catch(() => {});
  await settle(page, 600);
  const badges = await page.evaluate(() => [...document.querySelectorAll('.strip-cell')].map((c) => c.getAttribute('data-model')));
  check(badges.filter(Boolean).length >= 3, '五.28 胶片条各张出现模型角标', badges.join(','));
  await shot(page, '12-批量进行中-暗房.png');
  // 批量中切到别的照片看片不影响队列
  await page.keyboard.press('ArrowRight');
  await settle(page, 300);
  await page.waitForFunction(() => window.__xhMr.state.jobs.filter((j) => ['queued', 'preparing', 'running', 'checking'].includes(j.status)).length === 0, null, { polling: 250, timeout: 90000 });
  check(S.inflightMax <= 3, '五.28 同一时间进行中的不超过 3 张', `最多 ${S.inflightMax}`);
  const sB = await mrState(page);
  const ids = Object.keys(sB.photos).map(Number).sort((a, b) => a - b);
  const sizes = [orig, ...extra];
  let allRatio = true;
  const ratioRows = [];
  for (let i = 0; i < ids.length; i++) {
    const v = sB.photos[ids[i]]?.versions.slice(-1)[0];
    const [w, h] = sizes[i];
    const ok = !!v && ratioOk(v.width, v.height, w, h);
    allRatio = allRatio && ok;
    ratioRows.push(`${w}×${h}→${v?.width}×${v?.height}`);
  }
  check(allRatio, '四.22 3:4、2:3、16:9、不规则比例四张：成片比例都与原片一致', ratioRows.join('；'));
  // 全部通过
  await page.locator('.mr-approve-all').click();
  await page.waitForSelector('.mr-approve-all.mr-confirm, .mr-confirm.mr-approve-all', { timeout: 5000 }).catch(() => {});
  const allAsk = await page.locator('.t2i-dialog').innerText().catch(() => '');
  check(/已自动比对 \d+ 张，其中 \d+ 张需要你自己看/.test(allAsk), '五.33 「全部通过」确认框写明自动比对与需要自己看的张数', allAsk.replace(/\s+/g, ' ').slice(0, 80));
  await shot(page, '13-全部通过确认-暗房.png');
  const goAll = page.locator('.mr-approve-all-go');
  if (await goAll.isEnabled()) await goAll.click(); else await page.keyboard.press('Escape');
  await settle(page, 400);
  // 把剩下没被带过的逐张通过（特写确认）
  for (let k = 0; k < 4; k++) {
    for (let i = 0; i < ids.length; i++) {
      const s = await mrState(page);
      if (!s.photos[ids[i]] || s.photos[ids[i]].approved) continue;
      await page.locator('.strip-cell').nth(i).click();
      await settle(page, 300);
      if (await page.locator('.mr-approve:not(:disabled)').count()) {
        await page.locator('.mr-approve').click();
        if (await page.locator('.mr-face-ok').count() || await page.waitForSelector('.mr-face-ok', { timeout: 2000 }).then(() => true, () => false)) await page.locator('.mr-face-ok').click();
        await settle(page, 300);
      }
    }
  }
  const sA = await mrState(page);
  check(ids.every((id) => !!sA.photos[id]?.approved), '四张都已通过', ids.map((id) => !!sA.photos[id]?.approved).join(','));
  // 全部导出模型成片
  await page.locator('.top-export').click();
  await page.waitForSelector('.export');
  await page.locator('.export .seg button', { hasText: /全部/ }).click();
  if (await page.locator('.export .seg button', { hasText: '模型成片' }).count()) await page.locator('.export .seg button', { hasText: '模型成片' }).first().click();
  await page.locator('.export .seg button', { hasText: '1K' }).first().click();
  const downloads = [];
  page.on('download', (d) => downloads.push(d.suggestedFilename()));
  await page.locator('.export-go').click();
  await page.waitForFunction(() => /导出/.test(document.querySelector('.toast')?.textContent ?? ''), null, { polling: 250, timeout: 60000 });
  const allToast = await page.locator('.toast').innerText();
  check(downloads.length === 4 && /导出 4 张模型成片/.test(allToast), '九.55 全部导出模型成片：数字对得上', `${downloads.join('、')} / ${allToast}`);

  check(errors.length === 0, '一、全程没有页面报错', errors.slice(0, 3).join(' | '));
  await ctx.close();
}

// ———————————————————————————————— 二、有显卡（软件渲染） ————————————————————————————————
async function gpuFlow(base) {
  console.log('\n二、有显卡（SwiftShader 软件渲染）');
  S.dropNext = false;
  S.delay = 1000;
  const browser = await launchSoftGpu(chromium, { env: LAUNCH_ENV });
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, locale: 'zh-CN' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR/.test(m.text())) errors.push(`[console] ${m.text()}`); });
    await page.goto(`${base}/?theme=darkroom`);
    await skipIntro(page);
    const [orig] = await drop(page, [[sampleDataUrl, '客片11.jpg', 'image/jpeg']]);
    await page.waitForSelector('canvas[data-layer="after"]', { timeout: 120000 });
    await page.waitForSelector('.app.is-ready', { timeout: 120000 });
    const s0 = await mrState(page);
    check(s0.mode === 'local' && await page.locator('.rail .mr-mode').count() === 1, '二.8 有显卡时默认本机修图，风格栏顶部有修图方式开关', s0.mode);
    check(await page.evaluate(() => document.documentElement.dataset.gpu) === 'soft', '软件渲染（SwiftShader）也判为 data-gpu=soft');
    await page.waitForSelector('.mr-slow', { timeout: 15000 }).catch(() => {});
    const slow = await page.locator('.mr-slow').innerText().catch(() => '');
    check(slow.includes('本机修图会比较慢') && slow.includes('改用模型修图'), '二.12 软件渲染时出现「本机修图会比较慢」的提示', slow.replace(/\s+/g, ' '));
    await shot(page, '20-有显卡-本机修图-很慢提示-暗房.png');
    if (slow) {
      await page.locator('.mr-slow-off').click();
      check(await page.evaluate(() => localStorage.getItem('xh.mretouch.slowHintOff')) === '1' && await page.locator('.mr-slow').count() === 0, '二.12 「不再提示」记在本机');
    }
    // 调一下风格和强度，点顶栏「模型精修」
    await page.keyboard.press('2');
    await page.keyboard.press(']');
    await settle(page, 400);
    const localRecipe = await page.evaluate(() => ({ look: document.querySelector('.look.is-on .look-name')?.textContent, strength: document.querySelector('.bar-value')?.textContent }));
    await page.locator('.top-refine').click();
    await settle(page, 400);
    const s1 = await mrState(page);
    check(s1.mode === 'model' && s1.spec.tier === 'refined' && s1.spec.base === 'local', '二.9 顶栏「模型精修」：切到模型修图、档次精修、底图本机成片', JSON.stringify({ mode: s1.mode, tier: s1.spec.tier, base: s1.spec.base }));
    // 模拟用户验收 P2-3：底图是本机成片时，还没出成片的看片台显示的就是要发出去的本机成片
    await page.waitForSelector('.mr-frame canvas[data-layer="local"]', { timeout: 15000 }).catch(() => {});
    const idleBase = await page.evaluate(() => ({ canvas: !!document.querySelector('.mr-frame canvas[data-layer="local"]'), tag: document.querySelector('.mr-frame .mr-tag-l')?.textContent ?? '', status: document.querySelector('.mr-toolbar-l .mr-guard-text')?.textContent ?? '' }));
    check(idleBase.canvas && idleBase.tag.includes('本机成片') && idleBase.status.includes('本机成片'), 'P2-3 底图选本机成片：出图前看片台显示本机成片，并标明是底图', JSON.stringify(idleBase));
    await shot(page, '20b-模型精修-出图前看片台是本机成片-暗房.png');
    await page.screenshot({ path: join(fixShots, 'P2-3-模型精修-出图前显示本机成片-暗房.png') }).catch(() => {});
    await agree(page);
    const callsBefore = S.calls.length;
    await page.locator('.mr-go-one').click();
    await waitVersions(page, 0, 1, 300000).catch(async (e) => {
      console.log('    调试：', JSON.stringify({ sent: S.calls.length - callsBefore, toast: await page.locator('.toast').innerText().catch(() => ''), jobs: (await mrState(page)).jobs, photos: (await mrState(page)).photos, raw: await page.evaluate(() => JSON.stringify(window.__xhMr.state.jobs.map((j) => [j.versionId, j.status]))), wait: await page.locator('.mr-wait').innerText().catch(() => '') }));
      throw e;
    });
    await page.waitForSelector('.mr-ver', { timeout: 30000 });
    await settle(page, 500);
    const s2 = await mrState(page);
    const v = Object.values(s2.photos)[0].versions[0];
    const leftLabel = await page.locator('.mr-tag-l').innerText().catch(() => '');
    check(v.base === 'local' && s2.compare.left === 'base' && leftLabel.includes('本机成片'), '二.10 成片出来后，对比左侧默认是本机成片（发出去的那张）', `${v.base} / ${leftLabel}`);
    check(ratioOk(v.width, v.height, orig[0], orig[1]), '有显卡时成片比例同样与原片一致');
    await shot(page, '21-模型精修-本机成片为底-暗房.png');
    // 二.11 切回本机修图：配方和成片都还在；再切回模型修图：模型成片还在
    await page.locator('.mr-rail-switch .seg button', { hasText: '本机修图' }).click();
    await page.waitForSelector('canvas[data-layer="after"]', { timeout: 30000 });
    const back = await page.evaluate(() => ({ look: document.querySelector('.look.is-on .look-name')?.textContent, strength: document.querySelector('.bar-value')?.textContent }));
    check(back.look === localRecipe.look && back.strength === localRecipe.strength, '二.11 切回本机修图：本机配方还在', JSON.stringify({ before: localRecipe, after: back }));
    await page.locator('.rail .mr-mode .seg button', { hasText: '模型修图' }).click();
    await page.waitForSelector('.mr-ver', { timeout: 10000 });
    check(await page.locator('.mr-ver').count() === 1, '二.11 再切回模型修图：模型成片还在');
    // 左侧选择：原片 / 本机成片
    const opts = await page.locator('.mr-left-pick select option').allInnerTexts();
    check(opts.some((o) => o.includes('原片')) && opts.some((o) => o.includes('本机成片')), '七.40 对比的左侧能选原片、本机成片', opts.join('、'));
    // 批量确认框：还没有样片时的提醒
    await drop(page, [['/fixtures/p34.png', '客片12.png', 'image/png'], ['/fixtures/p23.png', '客片13.png', 'image/png']]);
    await page.waitForFunction(() => document.querySelectorAll('.strip-cell').length === 3, null, { polling: 250, timeout: 30000 });
    await settle(page, 600);
    await page.locator('.mr-go-all').click();
    await page.waitForSelector('.mr-batch', { timeout: 5000 });
    const bt = await page.locator('.mr-batch').innerText();
    check(/把 \d+ 张照片交给模型修图/.test(bt) && bt.includes('要求') && bt.includes('计费') && bt.includes('大约') && bt.includes('建议先修一张'), '五.27 批量确认框写明张数、要求、按张计费、时长，没有样片时提醒先修一张', bt.replace(/\s+/g, ' '));
    await shot(page, '22-批量确认框-暗房.png');
    await page.keyboard.press('Escape');
    await settle(page, 300);
    check(await page.locator('.mr-batch').count() === 0 && (await mrState(page)).jobs.filter((j) => j.status === 'queued').length === 0, '关掉确认框不提交');
    check(errors.length === 0, '二、全程没有页面报错', errors.slice(0, 3).join(' | '));
    await ctx.close();
  } finally {
    await browser.close();
  }
}

// ———————————————————————————————— 三、两套外观与窄屏 ————————————————————————————————
async function lookFlow(browser, base) {
  console.log('\n三、两套外观与窄屏（禁用 WebGL，走完一张）');
  for (const theme of ['darkroom', 'studio']) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, locale: 'zh-CN' });
    await ctx.addInitScript(NO_WEBGL);
    const page = await ctx.newPage();
    await page.goto(`${base}/?theme=${theme}`);
    await skipIntro(page);
    await drop(page, [[sampleDataUrl, '客片21.jpg', 'image/jpeg'], ['/fixtures/p23.png', '客片22.png', 'image/png']]);
    await page.waitForSelector('.mr-guide', { timeout: 60000 });
    await settle(page, 600);
    await shot(page, `30-引导卡-${theme === 'studio' ? '影楼' : '暗房'}.png`);
    await page.locator('.mr-guide-go').click();
    await agree(page);
    await page.locator('.mr-go-one').click();
    await waitVersions(page, 0, 1);
    await page.waitForSelector('.mr-ver', { timeout: 30000 });
    await settle(page, 900);
    const railLeft = await page.evaluate(() => { const r = document.querySelector('.mr-railbox').getBoundingClientRect(); const s = document.querySelector('.mr-stage').getBoundingClientRect(); return r.left < s.left; });
    check(theme === 'studio' ? railLeft : !railLeft, `十.61 ${theme === 'studio' ? '影楼：栏在左侧' : '暗房：栏在右侧'}`);
    if (theme === 'studio') {
      const nums = await page.locator('.mr-step-no').allInnerTexts();
      await page.mouse.move(2, 2);
      await settle(page, 300);
      const orange = await page.evaluate(() => getComputedStyle(document.querySelector('.mr-go-one')).backgroundColor);
      check(nums.slice(0, 5).join(',') === '01,02,03,04,05', '十.61 影楼：步骤带编号 01–05', nums.join(','));
      check(/255, 90, 44/.test(orange), '十.61 影楼：主按钮是橙色', orange);
    }
    const tn = theme === 'studio' ? '影楼' : '暗房';
    await shot(page, `31-审片-宽屏-${tn}.png`);
    await page.locator('.mr-approve').click();
    await page.waitForSelector('.mr-face-ok', { timeout: 5000 }).catch(() => {});
    await settle(page, 600);
    await shot(page, `32-特写确认-宽屏-${tn}.png`);
    if (await page.locator('.mr-face-ok').count()) await page.locator('.mr-face-ok').click();
    await settle(page, 500);
    // 导出面板
    await page.locator('.strip-cell').first().click();
    await settle(page, 300);
    await page.locator('.top-export').click();
    await page.waitForSelector('.export');
    await settle(page, 500);
    await shot(page, `33-导出模型成片-${tn}.png`);
    await page.keyboard.press('Escape');
    // 窄屏 390
    await page.setViewportSize({ width: 390, height: 844 });
    await settle(page, 900);
    await shot(page, `34-窄屏-审片-${tn}.png`);
    const narrow = await page.evaluate(() => {
      const bar = document.querySelector('.mr-bar').getBoundingClientRect();
      const approve = document.querySelector('.mr-bar-l .btn');
      const toggle = document.querySelector('.mr-rail-toggle');
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      return { barBottom: Math.round(bar.bottom), vh: window.innerHeight, approve: !!approve && approve.getBoundingClientRect().width > 0, toggle: !!toggle && toggle.getBoundingClientRect().width > 0, overflow };
    });
    check(narrow.approve && narrow.toggle && !narrow.overflow && narrow.barBottom <= narrow.vh, `十.62 ${tn} 390 宽：审片按钮吸底、能打开修图要求、没有横向溢出`, JSON.stringify(narrow));
    await page.locator('.mr-rail-toggle').click();
    await settle(page, 700);
    const sheet = await page.evaluate(() => { const b = document.querySelector('.mr-rail-body').getBoundingClientRect(); const c = document.querySelector('.mr-foot'); return { top: Math.round(b.top), consent: c ? c.innerText.includes('发出去') : false }; });
    check(sheet.top < 844 && sheet.consent, `十.62 ${tn} 窄屏：栏变成底部抽屉，知情同意的文字能读到`, JSON.stringify(sheet));
    await shot(page, `35-窄屏-修图要求抽屉-${tn}.png`);
    await page.keyboard.press('Escape');
    await settle(page, 400);
    await page.locator('.mr-more-btn').click();
    await settle(page, 400);
    await shot(page, `36-窄屏-更多菜单-${tn}.png`);
    await ctx.close();
  }
}

// ———————————————————————————————— 四、模拟用户验收的问题修复与补测 ————————————————————————————————
// 对应 docs/验收/20261115-模拟用户验收/模型修图-验收报告.md 第 6 节（P1-1、P2）与第 7 节（未验证项）。
// 截图：docs/验收/20261115-模拟用户验收/模型修图-修复后截图/
const fixShots = join(root, 'docs/验收/20261115-模拟用户验收/模型修图-修复后截图');
const SIZES = [[1440, 900, '1440x900'], [1280, 720, '1280x720'], [390, 844, '390x844']];
const ONBOARDED = `(() => { try { if (!localStorage.getItem('xh.t2i.prefs')) localStorage.setItem('xh.t2i.prefs', JSON.stringify({ complianceAck: true, onboarded: true })); } catch (e) {} })();`;
const rectOf = (page, sel) => page.evaluate((s) => {
  const e = document.querySelector(s);
  if (!e) return null;
  const r = e.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height, r: r.right, b: r.bottom };
}, sel);
const overlaps = (a, b) => !!a && !!b && a.x < b.r - 0.5 && b.x < a.r - 0.5 && a.y < b.b - 0.5 && b.y < a.b - 0.5;
const inView = (a, vw, vh) => !!a && a.x >= -0.5 && a.y >= -0.5 && a.r <= vw + 0.5 && a.b <= vh + 0.5;
const fixShot = (page, name) => page.screenshot({ path: join(fixShots, name), timeout: 120000 }).catch((e) => console.log(`    （截图 ${name} 没截成：${e.message.split('\n')[0]}）`));
/** 文字有没有被截断（按钮、提示）：scrollWidth 不超过 clientWidth */
const clipped = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)].filter((e) => e.getClientRects().length).map((e) => ({ text: e.textContent.trim(), cut: e.scrollWidth > e.clientWidth + 1, w: Math.round(e.clientWidth), need: e.scrollWidth })), sel);
const statusText = (page) => page.locator('.mr-toolbar-l .mr-guard-text').first().innerText().catch(() => '');
const lastToast = (page) => page.locator('.toast').last().innerText().catch(() => '');
async function openRegion(page, narrow) {
  if (narrow) {
    await page.locator('.mr-more-btn').click();
    await settle(page, 350);
    await page.locator('.mr-bar-more .mr-region-btn').click();
  } else {
    await page.locator('.mr-vtools .mr-region-btn').click();
  }
  await page.waitForSelector('.mr-region-panel', { timeout: 5000 });
  await settle(page, 700);
}
/** 在框选层上拖一个框。from / to 是相对照片框的比例，可以超出 0..1（从照片外面拖进来） */
async function dragRegion(page, from, to) {
  const f = await rectOf(page, '.mr-region');
  const w = await rectOf(page, '.mr-region-catch');
  const pt = ([fx, fy]) => [Math.min(w.r - 1, Math.max(w.x + 1, f.x + f.w * fx)), Math.min(w.b - 1, Math.max(w.y + 1, f.y + f.h * fy))];
  const a = pt(from), b = pt(to);
  await page.mouse.move(a[0], a[1]);
  await page.mouse.down();
  await page.mouse.move(b[0], b[1], { steps: 6 });
  await page.mouse.up();
  await settle(page, 120);
  const r = await page.evaluate(() => window.__xhMr.state.regionDraft?.region ?? null);
  return { r, tol: 2 / Math.min(f.w, f.h) };
}

/** 引导卡与照片的关系、文字（P2-1、P2-2），三种尺寸 */
async function guideChecks(page, tn) {
  for (const [w, h, sz] of SIZES) {
    await page.setViewportSize({ width: w, height: h });
    await settle(page, 900);
    const g = await rectOf(page, '.mr-guide');
    const f = await rectOf(page, '.mr-frame');
    const text = await page.locator('.mr-guide').innerText().catch(() => '');
    check(!!g && !!f && !overlaps(g, f) && inView(g, w, h), `P2-2 ${tn} ${sz}：引导卡在照片旁边，不压照片`, JSON.stringify({ guide: g && [g.x, g.y, g.w, g.h].map(Math.round), photo: f && [f.x, f.y, f.w, f.h].map(Math.round) }));
    check(!text.includes('gpu-no-webgl2') && text.includes('浏览器不支持图形加速'), `P2-1 ${tn} ${sz}：引导卡正文没有原因码`, text.replace(/\s+/g, ' ').slice(0, 60));
    await fixShot(page, `P2-1-引导卡-${tn}-${sz}.png`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await settle(page, 600);
}

/** 局部重做面板与照片的关系、照片任意位置可框（P1-1），三种尺寸 */
async function regionChecks(page, tn) {
  for (const [w, h, sz] of SIZES) {
    const narrow = w <= 760;
    await page.setViewportSize({ width: w, height: h });
    await settle(page, 900);
    await openRegion(page, narrow);
    const panel = await rectOf(page, '.mr-region-panel');
    const frame = await rectOf(page, '.mr-region');
    check(!!panel && !!frame && !overlaps(panel, frame) && inView(frame, w, h) && inView(panel, w, h), `P1-1 ${tn} ${sz}：局部重做面板不压照片，照片和面板都在屏幕里`, JSON.stringify({ panel: panel && [panel.x, panel.y, panel.w, panel.h].map(Math.round), photo: frame && [frame.x, frame.y, frame.w, frame.h].map(Math.round) }));
    // 照片底边上按下去，落在框选层上（不是面板）
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.className ?? '', [frame.x + frame.w / 2, frame.b - 2]);
    check(String(hit).includes('mr-region-catch'), `P1-1 ${tn} ${sz}：照片底边按下去是框选层`, String(hit));
    const corners = [
      ['右下角', [1.04, 1.04], [0.6, 0.62], (r, t) => r.x + r.w >= 1 - t && r.y + r.h >= 1 - t],
      ['左下角', [-0.04, 1.04], [0.4, 0.62], (r, t) => r.x <= t && r.y + r.h >= 1 - t],
      ['左上角', [-0.04, -0.04], [0.4, 0.38], (r, t) => r.x <= t && r.y <= t],
      ['右上角', [1.04, -0.04], [0.6, 0.38], (r, t) => r.x + r.w >= 1 - t && r.y <= t],
      ['整条底边', [-0.04, 0.8], [1.04, 1.04], (r, t) => r.x <= t && r.x + r.w >= 1 - t && r.y + r.h >= 1 - t],
    ];
    const got = [];
    for (const [name, a, b, ok] of corners) {
      const { r, tol } = await dragRegion(page, a, b);
      const good = !!r && r.w > 0.05 && r.h > 0.05 && ok(r, tol);
      got.push(`${name}${good ? '✓' : '✗'}`);
      if (!good) console.log(`    ${name}：${JSON.stringify(r)}`);
      if (name === '整条底边') {
        const prob = await page.locator('.mr-region-problem').count();
        check(prob === 0, `P2-10 ${tn} ${sz}：框好以后没有残留的红字`);
      }
    }
    check(got.every((x) => x.endsWith('✓')), `P1-1 ${tn} ${sz}：四角和底边都能框到（从照片外面拖进来也行）`, got.join(' '));
    await dragRegion(page, [1.04, 1.04], [0.55, 0.6]);
    await fixShot(page, `P1-1-局部重做-框右下角-${tn}-${sz}.png`);
    await page.locator('.mr-region-cancel').click();
    await settle(page, 400);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await settle(page, 600);
}

async function fixFlow(browser, base) {
  console.log('\n四、模拟用户验收的问题修复与补测（禁用 WebGL）');
  mkdirSync(fixShots, { recursive: true });
  S.delay = 1000; S.mode = 'echo'; S.dropNext = false;

  // ———— 4.1 清空生图配置后的引导（/api/health 报生图未配置） ————
  S.configured = false;
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    await ctx.addInitScript(NO_WEBGL);
    const page = await ctx.newPage();
    await page.goto(`${base}/?theme=darkroom`);
    await skipIntro(page);
    await drop(page, [[sampleDataUrl, '客片41.jpg', 'image/jpeg']]);
    await page.waitForSelector('.mr-guide', { timeout: 60000 });
    await settle(page, 800);
    const g = await page.locator('.mr-guide').innerText();
    check(g.includes('去配置生图模型') && !g.includes('用模型修图\n'), '七 清空生图配置：引导卡变成「去配置生图模型」', g.replace(/\s+/g, ' '));
    check(await page.locator('.mr-go-one').isDisabled(), '七 清空生图配置：「修这一张」不可用');
    await page.locator('.mr-guide-config').click();
    const settingsOpen = await page.waitForSelector('.settings, [aria-label*="设置"]', { timeout: 5000 }).then(() => true, () => false);
    check(settingsOpen, '七 点「去配置生图模型」打开设置');
    await page.keyboard.press('Escape');
    await fixShot(page, '七-清空配置-去配置生图模型-暗房.png');
    await ctx.close();
  }
  S.configured = true;

  // ———— 4.2 视觉修复：两套外观 × 三种尺寸 ————
  for (const theme of ['darkroom', 'studio']) {
    const tn = theme === 'studio' ? '影楼' : '暗房';
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, locale: 'zh-CN' });
    await ctx.addInitScript(NO_WEBGL);
    await ctx.addInitScript(ONBOARDED);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR/.test(m.text())) errors.push(`[console] ${m.text()}`); });
    await page.goto(`${base}/?theme=${theme}`);
    await skipIntro(page);
    await drop(page, [[sampleDataUrl, `客片5${theme === 'studio' ? 1 : 0}.jpg`, 'image/jpeg'], ['/fixtures/p11.png', '方图.png', 'image/png'], ['/fixtures/p23.png', '竖图.png', 'image/png'], ['/fixtures/p169.png', '横图.png', 'image/png']]);
    await page.waitForSelector('.mr-guide', { timeout: 60000 });
    await settle(page, 800);
    const dupToast = await page.locator('.toast').allInnerTexts();
    check(!dupToast.some((t) => t.includes('不支持图形加速')), `P2-2 ${tn}：拖入后没有再弹一条重复的「不支持图形加速」提示条`, dupToast.join(' | '));
    const modeLine = await page.locator('.mr-rail-switch .mr-mode-line').innerText().catch(() => '');
    const localTip = await page.locator('.mr-rail-switch .seg button', { hasText: '本机修图' }).getAttribute('title');
    check(!modeLine.includes('gpu-') && (localTip || '').includes('gpu-no-webgl2') && (localTip || '').includes('本机修图用不了'), `P2-1 ${tn}：修图方式下的说明不露原因码；灰掉的「本机修图」自己有悬停提示`, `${modeLine} ｜ 悬停：${localTip}`);
    await guideChecks(page, tn);
    await page.locator('.mr-guide-go').click();
    await agree(page);
    await page.locator('.mr-go-one').click();
    await waitVersions(page, 0, 1);
    await page.waitForSelector('.mr-ver', { timeout: 30000 });
    await settle(page, 800);

    // P2-6 把关弹层：五官位移按「占脸宽」的百分数写，和结论不打架
    await page.locator('.mr-guard-btn').click();
    await settle(page, 300);
    const pop = await page.locator('.mr-guard-pop').innerText().catch(() => '');
    const shift = /五官位移（占脸宽）\s*([\d.]+|不到 0\.1)%/.exec(pop);
    const badge = await page.locator('.mr-guard-text').first().innerText();
    const shiftNum = shift ? (shift[1] === '不到 0.1' ? 0 : Number(shift[1])) : NaN;
    check(!!shift && (badge !== '与原片一致' || shiftNum <= 3), `P2-6 ${tn}：弹层写「五官位移（占脸宽）x%」，「与原片一致」时位移在 3% 以内`, `${badge}；${(shift?.[0] ?? pop.slice(0, 80)).replace(/\s+/g, ' ')}`);
    check(pop.includes('3% 以内算一致'), `P2-6 ${tn}：弹层解释了位移的含义和阈值`);
    await fixShot(page, `P2-6-把关弹层-${tn}.png`);
    await page.locator('.mr-guard-btn').click();

    // P2-4 强制脸部特写：「脸对得上，通过」不截断（1440、1280）
    await page.locator('.mr-approve').click();
    await page.waitForSelector('.mr-face-ok', { timeout: 10000 });
    for (const [w, h, sz] of SIZES.slice(0, 2)) {
      await page.setViewportSize({ width: w, height: h });
      await settle(page, 700);
      const c = await clipped(page, '.mr-bar .btn');
      const ask = await rectOf(page, '.mr-bar-face .mr-bar-ask');
      check(c.every((x) => !x.cut) && !!ask && ask.w > 60, `P2-4 ${tn} ${sz}：特写确认时底栏按钮文字完整，前面的提示露得出来`, c.filter((x) => x.cut).map((x) => `${x.text} ${x.w}/${x.need}`).join('；') || `提示宽 ${Math.round(ask?.w ?? 0)}`);
      await fixShot(page, `P2-4-脸部特写确认-底栏-${tn}-${sz}.png`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await settle(page, 500);
    // P2-5 通过后的提示按真实剩余说（此时其余 3 张都还没修）
    await page.locator('.mr-face-ok').click();
    await settle(page, 300);
    const t1 = await lastToast(page);
    check(t1.includes('还有 3 张没修') && !t1.includes('都审完了'), `P2-5 ${tn}：其余 3 张还没修时，通过后提示「还有 3 张没修」`, t1);

    // P2-8 「同样要求做其余 N 张」按钮不截断
    await page.waitForSelector('.mr-rest', { timeout: 10000 });
    for (const [w, h, sz] of SIZES.slice(0, 2)) {
      await page.setViewportSize({ width: w, height: h });
      await settle(page, 700);
      const c = await clipped(page, '.mr-bar .btn');
      check(c.every((x) => !x.cut) && c.some((x) => x.text.includes('同样要求做其余 3 张')), `P2-8 ${tn} ${sz}：底栏按钮（含「同样要求做其余 3 张」）文字完整`, c.filter((x) => x.cut).map((x) => `${x.text} ${x.w}/${x.need}`).join('；'));
      await fixShot(page, `P2-8-底栏-同样要求做其余-${tn}-${sz}.png`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await settle(page, 500);

    // P1-1、P2-10、P2-11 局部重做
    await regionChecks(page, tn);
    // P2-10：先框太小、点开始出红字，再框合法的，红字消失
    await openRegion(page, false);
    await dragRegion(page, [0.4, 0.2], [0.42, 0.21]);
    await page.locator('.mr-region-presets .mr-chip').first().click();
    await page.locator('.mr-region-go').click();
    const small = await page.locator('.mr-region-problem').innerText().catch(() => '');
    await dragRegion(page, [0.1, 0.6], [0.6, 0.95]);
    const after = await page.locator('.mr-region-problem').count();
    check(small.includes('太小') && after === 0, `P2-10 ${tn}：「选区太小」在重新框好之后消失`, `${small} → ${after ? '还在' : '消失'}`);
    const sub = await page.locator('.mr-region-sub').innerText();
    check(sub.includes('重拖'), `P2-11 ${tn}：框好后提示可以直接重拖`, sub);
    await page.locator('.mr-region-cancel').click();
    check(errors.length === 0, `四 ${tn}：全程没有页面报错`, errors.slice(0, 3).join(' | '));
    if (theme === 'studio') { await ctx.close(); continue; }

    // ———— 4.3 功能补测（暗房这一场接着做） ————
    const cells = page.locator('.strip-cell');
    // 暂停 / 继续：先暂停，再「同样要求做其余 3 张」
    await page.locator('.mr-pause').click();
    const callsPaused = S.calls.filter((c) => !c.resume).length;
    await page.locator('.mr-rest').click();
    await page.waitForSelector('.mr-confirm', { timeout: 5000 });
    await page.locator('.mr-confirm-ok').click();
    await settle(page, 1800);
    const qread = await page.locator('.mr-queue-read').innerText();
    check(S.calls.filter((c) => !c.resume).length === callsPaused && qread.includes('排队 3') && qread.includes('已暂停'), '七 暂停：排进 3 张，暂停期间一张也没有发出', `${qread.replace(/\s+/g, ' ')}；发出 ${S.calls.filter((c) => !c.resume).length - callsPaused} 张`);
    // 刷新离开提醒：有排队的任务时，刷新会先问
    const dialogs = [];
    page.on('dialog', (d) => { dialogs.push(d.type()); void d.dismiss().catch(() => {}); });
    await page.reload({ timeout: 4000 }).catch(() => {});
    await settle(page, 600);
    const still = await page.evaluate(() => window.__xhMr?.state.jobs.filter((j) => j.status === 'queued').length ?? -1);
    check(dialogs.includes('beforeunload') && still === 3, '七 刷新离开提醒：有排队任务时刷新会先弹「离开此页」确认，选留下后队列还在', `对话框 ${dialogs.join(',') || '无'}，排队 ${still}`);
    // P2-9 状态：排队中 → 取消后「已取消」
    await cells.nth(3).click();
    await settle(page, 500);
    const sQueued = await statusText(page);
    await page.locator('.mr-cancel-one').click();
    await settle(page, 500);
    const sCancelled = await statusText(page);
    check(sQueued === '排队中' && sCancelled.startsWith('已取消'), 'P2-9 看片台左上角状态按真实状态写：排队中 → 已取消', `${sQueued} → ${sCancelled}`);
    await fixShot(page, 'P2-9-已取消的状态-暗房.png');
    // 继续：剩下 2 张开始做（同时做 3 张，第 1 张的重做不用排队）；先回第 1 张，等着的时候通过新版本，提示要说「还在做」
    S.delay = 7000;
    await page.locator('.mr-queue-conc select').selectOption('3');
    await cells.nth(0).click();
    await settle(page, 300);
    await page.locator('.mr-pause').click();
    await page.waitForFunction(() => window.__xhMr.state.jobs.some((j) => j.status === 'running'), null, { polling: 200, timeout: 10000 });
    check(true, '七 继续：暂停解除后开始发出');
    // 第 1 张再出一版（普通「重做」），通过它时其余 2 张还在做
    S.delay = 600;
    const sentBeforeRedo = S.calls.filter((c) => !c.resume).length;
    await page.locator('.mr-redo').click();
    await waitVersions(page, 0, 2);
    await page.waitForFunction(() => document.querySelectorAll('.mr-ver').length >= 2, null, { polling: 200, timeout: 10000 });
    const st2 = await mrState(page);
    const p0 = st2.photos[Object.keys(st2.photos).map(Number).sort((a, b) => a - b)[0]];
    check(p0.versions.length === 2 && p0.current === p0.versions[1].id && S.calls.filter((c) => !c.resume).length >= sentBeforeRedo + 1, '七 普通「重做」：同样要求再出一版，成了当前版本', `v${p0.versions.length}`);
    const running = await page.evaluate(() => window.__xhMr.state.jobs.filter((j) => ['queued', 'preparing', 'running', 'checking'].includes(j.status)).length);
    if (running > 0) {
      await page.locator('.mr-approve').click();
      if (await page.waitForSelector('.mr-face-ok', { timeout: 2000 }).then(() => true, () => false)) await page.locator('.mr-face-ok').click();
      await settle(page, 300);
      const t2 = await lastToast(page);
      check(/还有 \d+ 张在做/.test(t2) && !t2.includes('都审完了'), 'P2-5 其余照片还在做时，通过后提示「还有 N 张在做」', t2);
    } else check(false, 'P2-5 其余照片还在做时的提示（没赶上：其余已经做完）');
    S.delay = 1000;
    await waitVersions(page, 1, 1, 60000);
    await waitVersions(page, 2, 1, 60000);
    const sq = await mrState(page);
    const sqIds = Object.keys(sq.photos).map(Number).sort((a, b) => a - b);
    const sqv = sq.photos[sqIds[1]].versions[0];
    check(sqv.width === sqv.height && sqv.ratio.w === 1000 && sqv.ratio.h === 1000, '七 1:1 原片：成片也是 1:1', `${sqv.width}×${sqv.height}`);

    // 结果待确认的状态（P2-9）：第 4 张（取消过的那张）重新修，连接被重置
    await cells.nth(3).click();
    await settle(page, 400);
    await page.evaluate(() => { window.__xhMr.runnerTuning.retryDelays = [2500, 4000, 6000, 9000]; });
    S.delay = 3000;
    await page.route('**/api/retouch', async (route) => {
      const body = route.request().postDataJSON();
      if (body?.resume) return route.continue();
      void route.fetch().catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
      await route.abort('connectionreset');
    }, { times: 1 });
    await page.locator('.mr-go-one').click();
    await page.waitForSelector('.mr-unconfirmed', { timeout: 20000 }).catch(() => {});
    const sUnc = await statusText(page);
    check(sUnc === '结果待确认', 'P2-9 断线后左上角状态写「结果待确认」', sUnc);
    await fixShot(page, 'P2-9-结果待确认的状态-暗房.png');
    S.delay = 1000;
    await waitVersions(page, 3, 1, 40000);
    // 失败卡：502、504
    for (const [status, body, expect, label] of [
      [502, { error: { code: 'upstream_error', message: '上游出错', detail: 'upstream_status: 502' } }, '有可能已经计费', '502'],
      [504, { error: { code: 'upstream_timeout', message: '模型超时' } }, '超时', '504'],
    ]) {
      await page.route('**/api/retouch', (route) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }), { times: 1 });
      const before = S.calls.length;
      await page.locator('.mr-redo').click();
      await page.waitForSelector('.mr-fail', { timeout: 20000 }).catch(() => {});
      const ft = await page.locator('.mr-fail').innerText().catch(() => '');
      const sFail = await statusText(page);
      check(ft.includes('这一张没修成') && ft.includes(expect) && ft.includes('重做') && ft.includes('改要求') && ft.split('有可能已经计费').length <= 2, `七 失败卡（服务端 ${label}）：写明原因、有「重做」「改要求」`, ft.replace(/\s+/g, ' '));
      await settle(page, 1500);
      check(S.calls.length === before, `七 失败（${label}）后没有自动重发`);
      await fixShot(page, `七-失败卡-${label}-暗房.png`);
      void sFail;
      await page.locator('.mr-card-act .btn', { hasText: '收起' }).click().catch(() => {});
    }

    // 局部重做：框外逐像素不变（假服务端把框里提亮 14，过闸门后贴回）
    await cells.nth(0).click();
    await settle(page, 500);
    const sR0 = await mrState(page);
    const rIds = Object.keys(sR0.photos).map(Number).sort((a, b) => a - b);
    const parent = sR0.photos[rIds[0]].versions.find((v) => v.id === sR0.photos[rIds[0]].current);
    await openRegion(page, false);
    await dragRegion(page, [1.04, 1.04], [0.55, 0.62]);
    const region = await page.evaluate(() => window.__xhMr.state.regionDraft.region);
    await page.locator('.mr-region-presets .mr-chip', { hasText: '服装去皱' }).click();
    await page.route('**/api/retouch', async (route) => {
      const body = route.request().postDataJSON();
      if (body?.resume) return route.continue();
      const resp = await route.fetch();
      const j = await resp.json();
      if (j.image) {
        j.image = await page.evaluate(async (u) => {
          const img = new Image(); img.src = u; await img.decode();
          const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
          const g = c.getContext('2d'); g.drawImage(img, 0, 0);
          const d = g.getImageData(0, 0, c.width, c.height);
          for (let i = 0; i < d.data.length; i += 4) for (let k = 0; k < 3; k++) d.data[i + k] = Math.min(255, d.data[i + k] + 14);
          g.putImageData(d, 0, 0);
          return c.toDataURL('image/png');
        }, j.image);
      }
      await route.fulfill({ status: resp.status(), contentType: 'application/json', body: JSON.stringify(j) });
    }, { times: 1 });
    const nBefore = sR0.photos[rIds[0]].versions.length;
    await page.locator('.mr-region-go').click();
    if (await page.waitForSelector('.mr-confirm', { timeout: 1500 }).then(() => true, () => false)) await page.locator('.mr-confirm-ok').click();
    await waitVersions(page, 0, nBefore + 1, 40000).catch(() => {});
    await settle(page, 800);
    const sR1 = await mrState(page);
    const rv = sR1.photos[rIds[0]].versions.find((v) => v.region);
    const rjob = sR1.jobs.filter((j) => j.photoId === rIds[0]).pop();
    check(!!rv, '七 局部重做（提亮框里）过闸门，出了新版本', rv ? `v${rv.seq}` : JSON.stringify(rjob?.error ?? null));
    if (rv) {
      // 左侧选底版本，读两张图的像素比
      await page.locator('.mr-toolbar .seg button', { hasText: '分屏' }).click();
      await page.locator('.mr-left-pick select').selectOption(`v:${parent.id}`);
      await settle(page, 600);
      const diff = await page.evaluate(async ({ reg }) => {
        const load = async (sel) => { const el = document.querySelector(sel); const img = new Image(); img.src = el.getAttribute('src'); await img.decode(); return img; };
        const a = await load('.mr-frame img[data-layer="left"]');
        const b = await load('.mr-frame img[data-layer="right"]');
        const W = b.naturalWidth, H = b.naturalHeight;
        const px = (img) => { const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'); g.drawImage(img, 0, 0, W, H); return g.getImageData(0, 0, W, H).data; };
        const A = px(a), B = px(b);
        const x0 = Math.round(reg.x * W), y0 = Math.round(reg.y * H), x1 = Math.round((reg.x + reg.w) * W), y1 = Math.round((reg.y + reg.h) * H);
        let out = 0, outDiff = 0, inn = 0, inDiff = 0;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const i = 4 * (y * W + x);
          const d = Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2]);
          if (x >= x0 && x < x1 && y >= y0 && y < y1) { inn++; if (d > 0) inDiff++; } else { out++; if (d > 0) outDiff++; }
        }
        return { W, H, aW: a.naturalWidth, aH: a.naturalHeight, out, outDiff, inn, inDiff };
      }, { reg: region });
      check(diff.aW === diff.W && diff.aH === diff.H && diff.out > 0 && diff.outDiff === 0 && diff.inDiff > diff.inn * 0.5, '七 局部重做：框外与底版本逐像素一致，框里确实变了', JSON.stringify(diff));
      await fixShot(page, '七-局部重做-框外逐像素不变-暗房.png');
      await page.locator('.mr-left-pick select').selectOption('base');
    }

    // 一键改造「证件照 + 蓝底」
    await page.locator('.mr-railbox .seg button', { hasText: '一键改造' }).click();
    await page.locator('.mr-tf', { hasText: '证件照' }).click();
    await page.locator('.mr-tf-body .seg button', { hasText: '蓝底' }).click();
    const nId = (await mrState(page)).photos[rIds[0]].versions.length;
    const sentId = S.calls.length;
    await page.locator('.mr-go-one').click();
    await waitVersions(page, 0, nId + 1, 40000);
    await settle(page, 600);
    const idReq = S.calls.slice(sentId).find((c) => !c.resume);
    const sId = await mrState(page);
    const idv = sId.photos[rIds[0]].versions.slice(-1)[0];
    check(!!idReq && idReq.prompt.includes('证件照') && idReq.prompt.includes('蓝色（#438EDB）') && idv.spec.kind === 'transform' && ratioOk(idv.width, idv.height, idv.ratio.w, idv.ratio.h), '七 一键改造「证件照 + 蓝底」：提示词带证件照与蓝底色值，出图比例与原片一致', `${idv.width}×${idv.height}`);
    await fixShot(page, '七-一键改造-证件照蓝底-暗房.png');
    await page.locator('.mr-railbox .seg button', { hasText: '品类修图' }).click();

    // 窄屏有成片后的审片栏：审片按钮吸底可点，版本条能横滑
    await page.setViewportSize({ width: 390, height: 844 });
    await settle(page, 900);
    const narrow = await page.evaluate(() => {
      const ap = document.querySelector('.mr-bar .mr-approve');
      const r = ap?.getBoundingClientRect();
      const top = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      const vs = document.querySelector('.mr-versions');
      const st = vs ? getComputedStyle(vs).overflowX : '';
      return { bottom: r ? Math.round(r.bottom) : -1, vh: innerHeight, reach: !!top && (top === ap || ap.contains(top)), vers: document.querySelectorAll('.mr-ver').length, scroll: vs ? vs.scrollWidth > vs.clientWidth : false, ox: st, overflow: document.documentElement.scrollWidth > innerWidth + 1 };
    });
    await page.evaluate(() => { const vs = document.querySelector('.mr-versions'); if (vs) vs.scrollLeft = vs.scrollWidth; });
    await settle(page, 300);
    const scrolled = await page.evaluate(() => document.querySelector('.mr-versions')?.scrollLeft ?? 0);
    check(narrow.reach && narrow.bottom <= narrow.vh && !narrow.overflow, '七 390 宽有成片：「通过」在屏幕里、没被别的东西盖住，没有横向溢出', JSON.stringify(narrow));
    check(narrow.vers >= 4 && narrow.ox === 'auto' && (!narrow.scroll || scrolled > 0), '七 390 宽：版本条能横滑', `${narrow.vers} 版，overflow-x ${narrow.ox}，可滚 ${narrow.scroll}，滚到 ${scrolled}`);
    await fixShot(page, '七-窄屏-有成片的审片栏-暗房.png');
    await page.setViewportSize({ width: 1440, height: 900 });
    await settle(page, 600);

    // 我的资产页：模型修图成片的标签（打开文生图工作台实际看到）
    // 先把第 2 张（方图）通过，好有「已通过」
    await cells.nth(1).click();
    await settle(page, 400);
    await page.locator('.mr-approve').click();
    if (await page.waitForSelector('.mr-face-ok', { timeout: 2000 }).then(() => true, () => false)) await page.locator('.mr-face-ok').click();
    await settle(page, 1200);
    await page.locator('nav.views button', { hasText: '文生图' }).click();
    await settle(page, 1200);
    await page.locator('.t2i-rail-item:visible', { hasText: '资产' }).first().click();
    await page.waitForSelector('.t2i-asset', { timeout: 15000 }).catch(() => {});
    await settle(page, 1200);
    const chips = await page.locator('.t2i-aside-tags').innerText().catch(() => '');
    check(chips.includes('模型修图') && chips.includes('保脸') && chips.includes('已通过'), '七 我的资产页：标签里有「模型修图」「保脸」「已通过」', chips.replace(/\s+/g, ' '));
    await page.locator('.t2i-aside-tags button', { hasText: '已通过' }).first().click().catch(() => {});
    await settle(page, 800);
    const passed = await page.locator('.t2i-asset').count();
    const assetsDb = (await idb(page, 'assets')).filter((a) => (a.tags || []).includes('已通过'));
    check(passed > 0 && passed === assetsDb.length, '七 我的资产页：按「已通过」筛出来的张数和库里一致', `页面 ${passed} 张，库里 ${assetsDb.length} 张`);
    await fixShot(page, '七-我的资产-模型修图标签-暗房.png');
    // P2-12 用量页：模型名和「模型修图」标签分开
    await page.locator('.t2i-rail-item:visible', { hasText: '用量' }).first().click();
    await page.waitForSelector('.t2i-ledger-model', { timeout: 15000 }).catch(() => {});
    await settle(page, 800);
    const cell = await page.evaluate(() => {
      const td = [...document.querySelectorAll('.t2i-ledger-model')].find((x) => x.textContent.includes('模型修图'));
      if (!td) return null;
      const b = td.querySelector('.t2i-badge').getBoundingClientRect();
      const n = td.querySelector('.t2i-ledger-mname').getBoundingClientRect();
      const r = td.getBoundingClientRect();
      return { text: td.innerText, gap: Math.round(b.left - n.right), badgeIn: b.right <= r.right + 1 && b.width > 10 };
    });
    check(!!cell && /sunburst\s+模型修图/.test(cell.text) && cell.gap >= 3 && cell.badgeIn, 'P2-12 用量页流水：模型名与「模型修图」之间有分隔，标签完整露出', JSON.stringify(cell));
    await page.locator('.t2i-ledger-model').first().scrollIntoViewIfNeeded().catch(() => {});
    await fixShot(page, 'P2-12-用量页-模型列-暗房.png');
    check(errors.length === 0, '四、功能补测全程没有页面报错', errors.slice(0, 3).join(' | '));
    await ctx.close();
  }
}

(async () => {
  mkdirSync(shots, { recursive: true });
  if (!process.env.XH_DIST) {
    console.log('构建前端（vite build → tmp/mretouch-e2e/dist）');
    execSync(`npx vite build --outDir "${dist}" --emptyOutDir --logLevel warn`, { cwd: join(root, 'apps/web'), stdio: 'inherit' });
  }
  if (!existsSync(join(dist, 'index.html'))) throw new Error(`没有构建产物：${dist}`);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  // 一、三用普通 Chromium（不强制软件渲染、不注入去模糊样式），才测得出产品自己对「没有显卡」的处理
  const browser = await chromium.launch({ env: LAUNCH_ENV });
  const only = process.env.XH_ONLY || '';
  try {
    if (!only || only === 'nogpu') await noGpuFlow(browser, base);
    if (!only || only === 'look') await lookFlow(browser, base);
    if (!only || only === 'fix') await fixFlow(browser, base);
  } catch (e) {
    failures++;
    console.error('\n脚本中断：', e);
  } finally {
    await browser.close();
  }
  try {
    if (!only || only === 'gpu') await gpuFlow(base);
  } catch (e) {
    failures++;
    console.error('\n脚本中断（有显卡部分）：', e);
  }
  server.close();
  server.closeAllConnections?.();
  console.log(`\n通过 ${passes} 项，${failures ? `${failures} 项没过` : '全部通过'}`);
  process.exit(failures ? 1 : 0);
})();
