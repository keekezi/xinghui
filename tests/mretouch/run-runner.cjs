// 模型修图队列的验收（方案 8 节 B 包第 1、4、5、6 条，定稿第 2 条）：假服务端（Node http）+ 禁用 GPU 的 Chromium。
// 页面只加载修图台状态与模型修图的 store / runner / versions（tests/mretouch/fixtures/runner-entry.ts），不调真实上游。
// 假服务端照 apps/api/说明.md「模型修图的幂等」实现 /api/retouch（requestId、resume、留存、重放）、/api/retouch/cancel、/api/health，
// 每次调用的行为由测试按顺序指定（成功、限流、上游报错、上游超时、断线后上游照常跑完、断线后查无记录、没配密钥）。
// 用法：node tests/mretouch/run-runner.cjs
// 日志：docs/验收/20261115-模型修图/测试日志/runner.log
const http = require('node:http');
const { build } = require('esbuild');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const playwright = require('playwright');
const S = require('./fixtures/synth.cjs');

const root = join(__dirname, '../..');
const logDir = join(root, 'docs/验收/20261115-模型修图/测试日志');
const lines = [];
const log = (s = '') => { console.log(s); lines.push(s); };
let failures = 0, passes = 0;
function check(ok, what, detail = '') {
  log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (ok) passes++; else failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ———————————————— 假服务端 ————————————————
const srv = {
  html: '',
  idempotent: true,
  /** 接下来每次「新生成」的行为，按顺序取；空了就是 { mode: 'ok' } */
  plan: [],
  delay: 400,
  upstreamCalls: 0,
  upstreamByRid: new Map(),
  inFlight: 0,
  maxInFlight: 0,
  requests: [],
  cancels: [],
  store: new Map(),
};
const imageCache = new Map();
function nativeFor(ratio) {
  const r = ratio.w / ratio.h;
  if (Math.abs(r - 0.75) < 0.01) return [1086, 1448];
  if (r < 0.9) return [1024, 1536];
  if (r <= 1.1) return [1254, 1254];
  return [1536, 1024];
}
function modelImage(ratio, variant) {
  const [w, h] = nativeFor(ratio);
  const key = `${w}x${h}:${variant}`;
  if (!imageCache.has(key)) {
    const o = { ev: 0.3, tint: [6, 0, -4], grain: 0.3, faceDx: w * 0.004, faceDy: h * 0.002 };
    if (variant === 'b') o.variant = 'b';
    if (variant === 'a2') o.variant = 'a2';
    imageCache.set(key, { w, h, url: `data:image/png;base64,${S.synthFacePng(w, h, o).toString('base64')}` });
  }
  return imageCache.get(key);
}
// 每个响应都关连接：浏览器对「复用的连接上被重置」的请求会自动重发一次，关掉复用才能真实模拟断线
const sendJson = (res, status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close', ...headers }); res.end(JSON.stringify(body)); };
const errBody = (code, message, detail) => ({ error: { code, message, ...(detail ? { detail } : {}) } });

function upstream(rid, step, ratio) {
  srv.upstreamCalls++;
  if (rid) srv.upstreamByRid.set(rid, (srv.upstreamByRid.get(rid) ?? 0) + 1);
  srv.inFlight++;
  srv.maxInFlight = Math.max(srv.maxInFlight, srv.inFlight);
  const entry = { state: 'running', status: 0, body: null, waiters: [], timer: null };
  entry.timer = setTimeout(() => {
    srv.inFlight--;
    if (step.mode === 'upstream_error') { entry.status = 502; entry.body = errBody('upstream_error', '生图服务没有返回图片', 'HTTP 502'); }
    else if (step.mode === 'upstream_timeout') { entry.status = 504; entry.body = errBody('upstream_timeout', '模型这次太慢，超时了'); }
    else if (step.mode === 'echo') {
      // 原样把收到的图还回去（局部重做：裁块经过一次 JPEG 转码，像素会有细小差别）
      entry.status = 200; entry.body = { image: step.image, width: ratio.w, height: ratio.h, model: 'fake-image-1', provider: 'primary', fallback: false, ms: step.delay ?? srv.delay };
    } else {
      const img = modelImage(ratio, step.variant ?? 'a');
      entry.status = 200; entry.body = { image: img.url, width: img.w, height: img.h, model: 'fake-image-1', provider: 'primary', fallback: false, ms: step.delay ?? srv.delay };
    }
    entry.state = 'done';
    entry.waiters.splice(0).forEach((f) => f());
  }, step.delay ?? srv.delay);
  entry.cancel = () => { if (entry.state === 'running') { clearTimeout(entry.timer); srv.inFlight--; entry.state = 'done'; entry.status = 499; entry.body = errBody('cancelled', '已取消'); entry.waiters.splice(0).forEach((f) => f()); } };
  return entry;
}
const replay = (res, e) => sendJson(res, e.status, e.status === 200 ? { ...e.body, replayed: true } : e.body);

async function onRetouch(req, res, body) {
  const rid = body.requestId ?? null;
  srv.requests.push({ rid, resume: body.resume === true, at: Date.now(), hasImage: !!body.image });
  if (body.consent !== true) return sendJson(res, 400, errBody('consent_required', '需要同意'));
  if (body.resume === true) {
    const e = rid ? srv.store.get(rid) : null;
    if (!e) return sendJson(res, 404, errBody('request_unknown', '没有这次请求的记录'));
    if (e.state === 'running') await new Promise((r) => e.waiters.push(r));
    return replay(res, e);
  }
  if (rid && srv.store.has(rid)) {
    const e = srv.store.get(rid);
    if (e.state === 'running') await new Promise((r) => e.waiters.push(r));
    return replay(res, e);
  }
  const step = srv.plan.length ? srv.plan.shift() : { mode: 'ok' };
  if (step.mode === 'rate_limited') return sendJson(res, 429, errBody('rate_limited', `请求太频繁，${step.wait ?? 1} 秒后再试`), { 'Retry-After': String(step.wait ?? 1) });
  if (step.mode === 'no_image_key') return sendJson(res, 503, errBody('no_image_key', '还没有配置生图密钥'));
  const ratio = body.ratio ?? { w: 3, h: 4 };
  if (step.mode === 'echo') step.image = body.image;
  const entry = upstream(rid, step, ratio);
  if (rid && step.mode !== 'drop_forget') srv.store.set(rid, entry);
  if (step.mode === 'drop' || step.mode === 'drop_forget') {
    // 断线：浏览器这边连接断了；上游照常跑完（drop 把结果留下，drop_forget 什么都不留，模拟服务端重启）
    req.socket.destroy();
    return;
  }
  req.on('close', () => { if (!rid && entry.state === 'running') entry.cancel(); });
  if (entry.state === 'running') await new Promise((r) => entry.waiters.push(r));
  if (!res.writableEnded && !res.destroyed) sendJson(res, entry.status, entry.body);
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const url = req.url.split('?')[0];
    try {
      if (req.method === 'GET' && url === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' }); return res.end(srv.html); }
      if (req.method === 'GET' && url === '/api/health') {
        return sendJson(res, 200, { ok: true, version: 'fake', keyConfigured: false, models: { vision: '', image: 'fake-image-1' }, image: { configured: true, active: 'primary', fallback: false, providers: [{ id: 'primary', label: '主用', model: 'fake-image-1', enabled: true }], tiers: ['1k', '2k', '4k'], idempotent: srv.idempotent }, admin: { open: false, tokenRequired: true } });
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.method === 'POST' && url === '/api/retouch') return await onRetouch(req, res, body);
      if (req.method === 'POST' && url === '/api/retouch/cancel') {
        srv.cancels.push(body.requestId);
        const e = srv.store.get(body.requestId);
        if (e) { e.cancel(); srv.store.delete(body.requestId); }
        return sendJson(res, 200, { cancelled: !!e });
      }
      res.writeHead(404); res.end();
    } catch (e) {
      if (!res.headersSent) sendJson(res, 500, errBody('server', String(e)));
    }
  });
});

// ———————————————— 页面 ————————————————
async function bundle() {
  const alias = { '@xinghui/recipe': join(root, 'packages/recipe/src/index.ts'), '@xinghui/engine': join(root, 'packages/engine/src/index.ts') };
  const common = { bundle: true, target: 'es2022', write: false, alias, logLevel: 'warning', jsx: 'automatic', loader: { '.css': 'empty' } };
  const w = await build({ ...common, entryPoints: [join(root, 'apps/web/src/analyze.worker.ts')], format: 'iife' });
  const m = await build({ ...common, entryPoints: [join(__dirname, 'fixtures/runner-entry.ts')], format: 'iife', define: { 'process.env.NODE_ENV': '"production"', __XH_WORKER_SRC__: JSON.stringify(w.outputFiles[0].text), 'import.meta.url': '"about:blank"' } });
  const js = m.outputFiles[0].text.replace(/<\/script/g, '<\\/script');
  return `<!doctype html><meta charset="utf-8"><title>模型修图队列测试</title><body><script>${js}</script></body>`;
}

const PHOTOS = [
  { name: '人像_3x4.png', w: 600, h: 800, o: {} },
  { name: '人像_2x3.png', w: 600, h: 900, o: { seed: 11 } },
  { name: '横幅_16x9.png', w: 960, h: 540, o: { seed: 12, fw: 0.2 } },
  { name: '人像_5x7.png', w: 500, h: 700, o: { seed: 13 } },
  { name: '不规则_1200x801.png', w: 1200, h: 801, o: { seed: 14, fw: 0.22 } },
  { name: '人像_3x4_二.png', w: 600, h: 800, o: { seed: 15 } },
];

(async () => {
  log(`模型修图队列测试 · ${new Date().toISOString()} · Node ${process.version}`);
  srv.html = await bundle();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await playwright.chromium.launch({ args: ['--disable-gpu', '--disable-webgl', '--disable-webgl2', '--disable-software-rasterizer'] });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // 没有显卡：WebGL / WebGL2 一律拿不到（和无显卡验证同一种注入）
  await page.addInitScript(`(() => { const g = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (t, ...r) { return /^(webgl2?|experimental-webgl)$/.test(t) ? null : g.call(this, t, ...r); };
    try { window.WebGL2RenderingContext = undefined; } catch {} })();`);
  await page.goto(origin + '/');
  await page.waitForFunction(() => !!window.__t);
  const ev = (fn, arg) => page.evaluate(fn, arg);

  try {
    // ———— 准备：6 张合成照片（不同比例），GPU 全关 ————
    const files = PHOTOS.map((p) => ({ name: p.name, b64: S.synthFacePng(p.w, p.h, p.o).toString('base64') }));
    await ev((fs) => window.__t.addFiles(fs.map((f) => window.__t.file(f.b64, f.name))), files);
    await page.waitForFunction((n) => window.__t.studio.get().photos.length === n && window.__t.studio.get().engine === 'failed', PHOTOS.length, { timeout: 60000 });
    const env = await ev(() => { const c = document.createElement('canvas'); return { gl2: !!c.getContext('webgl2'), engine: window.__t.studio.get().engine, engineCode: window.__t.studio.get().engineCode, local: window.__t.base.localAvailable(), ids: window.__t.studio.get().photos.map((p) => p.id) }; });
    check(!env.gl2 && env.engine === 'failed' && !env.local, '没有显卡：页面拿不到 WebGL2，本机引擎不可用，本机成片不可用', `engine=${env.engine}（${env.engineCode}）`);
    const ids = env.ids;
    await ev((ids) => {
      const t = window.__t;
      t.mstore.storeEnv.photoOrder = () => t.studio.get().photos.map((p) => p.id);
      t.mstore.storeEnv.localAvailable = t.base.localAvailable;
      t.runner.runnerTuning.retryDelays = [300, 700, 1500, 3000];
      t.runner.runnerTuning.rateLimitWaitMs = 300;
      t.runner.runnerTuning.trace = true;
      t.mstore.setService({ configured: true, idempotent: true, providers: [] });
      t.mstore.setConcurrency(2);
    }, ids);
    const spec = await ev(() => window.__t.mstore.DEFAULT_SPEC);
    const jobsOf = (batch) => ev((b) => window.__t.mstore.mr.get().jobs.filter((j) => j.batchId === b), batch);
    const waitBatch = (batch, timeout = 90000) => page.waitForFunction((b) => { const js = window.__t.mstore.mr.get().jobs.filter((j) => j.batchId === b); return js.length > 0 && js.every((j) => ['done', 'failed', 'cancelled'].includes(j.status)); }, batch, { timeout, polling: 100 });
    const ledgerFor = async (jobIds) => (await ev(() => window.__t.ledger())).filter((e) => e.source === 'mretouch' && jobIds.includes(e.jobId));
    const reset = () => { srv.plan = []; srv.delay = 400; srv.upstreamCalls = 0; srv.upstreamByRid.clear(); srv.maxInFlight = 0; srv.requests = []; srv.cancels = []; };

    // ———— 一、提交前的检查 ————
    log('\n[一] 提交前的检查');
    const noConsent = await ev((a) => { try { window.__t.runner.submit([a.id], a.spec); return 'ok'; } catch (e) { return e.message; } }, { id: ids[0], spec });
    check(noConsent.includes('同意'), '没勾同意：submit 抛错，不发请求', noConsent);
    await ev(() => window.__t.mstore.setConsent(true));
    const over = await ev((spec) => { try { window.__t.runner.submit(Array.from({ length: 51 }, (_, i) => 1000 + i), spec); return 'ok'; } catch (e) { return e.message; } }, spec);
    check(over.includes('50'), '一次 51 张：超过上限 50，submit 抛错', over);
    check(srv.requests.length === 0, '以上都没有发出任何请求', `请求 ${srv.requests.length} 次`);

    // ———— 二、并发、比例、全流程（没有显卡，底图为原片） ————
    log('\n[二] 6 张一批：同时最多 2 张；底图原片；比对、保脸、入库全流程；成片比例');
    reset(); srv.delay = 700;
    if (process.env.XH_CONC) await ev((n) => window.__t.mstore.setConcurrency(n), Number(process.env.XH_CONC));
    if (process.env.XH_NOSAVE) await ev(() => window.__t.mstore.setSaveToAssets(false));
    const t0 = Date.now();
    const b1 = await ev((a) => window.__t.runner.submit(a.ids, a.spec), { ids, spec });
    await waitBatch(b1, 120000);
    const j1 = await jobsOf(b1);
    check(j1.length === 6 && j1.every((j) => j.status === 'done'), '6 张全部出了版本', `${j1.map((j) => j.status).join(' ')}，用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
    check(srv.maxInFlight <= 2 && srv.maxInFlight >= 2, '假上游同时在跑的请求最多 2 个（并发设定 2）', `峰值 ${srv.maxInFlight}`);
    const rids1 = srv.requests.map((r) => r.rid);
    check(new Set(rids1).size === rids1.length && rids1.every((r) => /^[0-9a-f]{32}$/.test(r)), '每次新请求的 requestId 都不同，格式是 32 位十六进制（16 个随机字节）', `${rids1.length} 个`);
    const vers = await ev((jobs) => jobs.map((j) => { const v = window.__t.mstore.versionById(j.versionId); return v && { photoId: v.photoId, w: v.width, h: v.height, src: v.sourceRatio, base: v.base, fellBack: v.baseFellBack, keptKey: v.keptKey, show: v.show, raw: v.guard.raw.level, kept: v.guard.kept && v.guard.kept.level, reasons: v.guard.raw.reasons, keptMetrics: v.guard.kept && v.guard.kept.metrics, rawMetrics: v.guard.raw.metrics, reshape: v.reshape, assetId: v.assetId }; }), j1);
    for (const v of vers) {
      const p = PHOTOS[ids.indexOf(v.photoId)];
      const err = Math.abs(v.w - Math.round(v.h * v.src.w / v.src.h));
      check(err <= 1 && v.src.w === p.w && v.src.h === p.h, `${p.name}：版本宽高与原片比例一致`, `原片 ${v.src.w}×${v.src.h}，成片 ${v.w}×${v.h}，|宽 − round(高 × 原宽 ÷ 原高)| = ${err}`);
    }
    check(vers.every((v) => v.base === 'original' && !v.fellBack), '没有显卡：底图都是原片（不是改发的）');
    const main = vers[0];
    check(!!main.keptKey && main.show === 'kept' && main.kept === 'consistent', '3:4 人像：做了保脸合成，默认展示保脸成片，保脸成片比对为一致', `模型原样 ${main.raw}，保脸成片 ${main.kept}；结构 ${main.rawMetrics.structure?.toFixed(3)} → ${main.keptMetrics?.structure?.toFixed(3)}`);
    // 用时：结果回来 → 出版本（裁切 + 比对 + 保脸 + 缩略图）
    const info = await ev(() => window.__t.runner.runnerInfo());
    const checkMs = j1.map((j) => { const r = info.jobs.find((x) => x.id === j.id); return r ? { total: j.endedAt - r.checkAt, own: j.endedAt - r.checkStart, wait: r.checkStart - r.checkAt } : null; });
    log(`  · 结果回来到出版本（浏览器里，无显卡）：${checkMs.map((m, i) => `${PHOTOS[i].name} ${m.total} ms（排队 ${m.wait}，整理 ${m.own}）`).join('，')}`);
    for (const j of j1) { const tr = info.trace.find((x) => x.jobId === j.id); if (tr) log(`    ${j.photoName}：${tr.marks.map(([n, ms]) => `${n} ${ms}`).join(' → ')} ms`); }
    log(`  · 这一批里整理最长 ${Math.max(...checkMs.map((m) => m.own))} ms、排队最长 ${Math.max(...checkMs.map((m) => m.wait))} ms（批量时与入库、缩略图同时进行，受本机负载影响，下面单独量）`);
    // 单独量：3:4 人像（模型原生 1086×1448）一张一张做 3 次，取中位数
    {
      await ev(() => window.__t.mstore.setConcurrency(1));
      const own = [];
      for (let k = 0; k < 3; k++) {
        reset(); srv.delay = 300;
        const b = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[0], spec });
        await waitBatch(b);
        const j = (await jobsOf(b))[0];
        const r = (await ev(() => window.__t.runner.runnerInfo())).jobs.find((x) => x.id === j.id);
        own.push(j.endedAt - r.checkStart);
      }
      own.sort((a, b) => a - b);
      check(own[1] <= 2000, '3:4 人像（模型原生 1086×1448）一张从结果返回到出版本（裁切 + 比对 + 保脸 + 缩略图）不超过 2 秒', `3 次：${own.join('、')} ms，中位数 ${own[1]} ms`);
      await ev(() => window.__t.mstore.setConcurrency(2));
    }
    await page.waitForFunction((n) => window.__t.mstore.mr.get().jobs.length >= n, 6);
    await sleep(1200);
    const assets = (await ev(() => window.__t.assets())).filter((a) => a.tags.includes('模型修图'));
    check(assets.length >= 7 && assets.some((a) => a.tags.includes('保脸')), '成片写进「我的资产」：每版一条模型原图，有保脸成片的另存一条（标签「模型修图」「保脸」）', `${assets.length} 条，其中保脸 ${assets.filter((a) => a.tags.includes('保脸')).length} 条`);
    const l1 = await ledgerFor(j1.map((j) => j.id));
    check(l1.length === 6 && l1.every((e) => e.status === 'ok' && e.units === 1 && e.source === 'mretouch'), '用量流水：每张一条 ok，来源 mretouch', `${l1.length} 条`);
    check(!(await ev(() => window.__t.runner.hasActive())), '全部做完后没有进行中的任务（离开提醒不再弹）');

    // 只量第二节的性能（调试用）：XH_ONLY2=1
    if (process.env.XH_ONLY2) throw new Error('XH_ONLY2：只跑到第二节');
    // ———— 三、暂停 ————
    log('\n[三] 暂停与继续');
    reset();
    await ev(() => window.__t.runner.setPaused(true));
    const b2 = await ev((a) => window.__t.runner.submit(a.ids, a.spec), { ids: ids.slice(0, 2), spec });
    await sleep(800);
    check(srv.requests.length === 0, '暂停后提交：不发新请求', `请求 ${srv.requests.length} 次`);
    const pq = await ev((b) => window.__t.runner.progressOf(window.__t.mstore.mr.get().jobs.find((j) => j.batchId === b).id), b2);
    check(pq.stage === 'queue' && pq.fraction === 0, '暂停时进度停在「排队」', JSON.stringify(pq));
    await ev(() => window.__t.runner.setPaused(false));
    await waitBatch(b2);
    check((await jobsOf(b2)).every((j) => j.status === 'done') && srv.requests.length === 2, '继续后两张都做完', `请求 ${srv.requests.length} 次`);

    // ———— 四、取消 ————
    log('\n[四] 取消：排队中 / 进行中');
    reset(); srv.delay = 2500;
    await ev(() => window.__t.mstore.setConcurrency(1));
    const b3 = await ev((a) => window.__t.runner.submit(a.ids, a.spec), { ids: ids.slice(0, 3), spec });
    await page.waitForFunction((b) => window.__t.mstore.mr.get().jobs.some((j) => j.batchId === b && j.status === 'running'), b3);
    await sleep(300);
    const j3 = await jobsOf(b3);
    const runningJob = j3.find((j) => j.status === 'running'), queuedJob = j3.find((j) => j.status === 'queued' && j.photoId === ids[2]);
    await ev((id) => window.__t.runner.cancelJob(id), queuedJob.id);
    const qAfter = (await jobsOf(b3)).find((j) => j.id === queuedJob.id);
    check(qAfter.status === 'cancelled', '排队中的那张取消：立刻变「已取消」');
    await ev((id) => window.__t.runner.cancelJob(id), runningJob.id);
    await sleep(400);
    check(srv.cancels.includes(runningJob.requestId), '进行中的那张取消：调了取消接口（同一个 requestId）', `取消接口收到 ${srv.cancels.length} 次`);
    await waitBatch(b3);
    const j3b = await jobsOf(b3);
    const l3 = await ledgerFor(j3b.map((j) => j.id));
    check(!srv.requests.some((r) => r.rid === queuedJob.requestId), '排队中取消的那张从来没发过请求');
    check(!l3.some((e) => e.jobId === queuedJob.id), '排队中取消的那张不记流水');
    check(l3.filter((e) => e.jobId === runningJob.id).length === 1 && l3.find((e) => e.jobId === runningJob.id).status === 'cancelled', '进行中取消的那张记一条 cancelled', JSON.stringify(l3.filter((e) => e.jobId === runningJob.id).map((e) => e.status)));
    const rc = j3b.find((j) => j.id === runningJob.id);
    check(rc.status === 'cancelled' && rc.error && rc.error.maybeBilled && /可能仍会计费/.test(rc.error.message), '进行中取消的提示写明「可能仍会计费」', rc.error && rc.error.message);
    await ev(() => window.__t.mstore.setConcurrency(2));

    // ———— 五、限流自动重试一次 ————
    log('\n[五] 限流（rate_limited）：自动重试一次且只一次');
    reset(); srv.plan = [{ mode: 'rate_limited', wait: 1 }, { mode: 'ok' }];
    const b4 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[0], spec });
    await waitBatch(b4);
    const j4 = (await jobsOf(b4))[0];
    check(j4.status === 'done' && srv.requests.length === 2 && srv.requests[0].rid !== srv.requests[1].rid, '第一次限流，等服务端说的 1 秒后自动重试，第二次成功；两次 requestId 不同', `请求 ${srv.requests.length} 次，间隔 ${srv.requests.length === 2 ? srv.requests[1].at - srv.requests[0].at : '-'} ms`);
    check(srv.requests.length === 2 && srv.requests[1].at - srv.requests[0].at >= 900, '重试前等了服务端给的秒数');
    reset(); srv.plan = [{ mode: 'rate_limited', wait: 1 }, { mode: 'rate_limited', wait: 1 }, { mode: 'ok' }];
    const b5 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[0], spec });
    await waitBatch(b5);
    await sleep(1500);
    const j5 = (await jobsOf(b5))[0];
    check(j5.status === 'failed' && j5.error.code === 'rate_limited' && srv.requests.length === 2, '连续两次限流：只重试一次，第二次就失败', `请求 ${srv.requests.length} 次，状态 ${j5.status}`);

    // ———— 六、上游报错与超时：不自动重试 ————
    log('\n[六] 上游报错、上游超时：失败，不自动重试');
    reset(); srv.plan = [{ mode: 'upstream_error' }];
    const b6 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[1], spec });
    await waitBatch(b6); await sleep(800);
    const j6 = (await jobsOf(b6))[0];
    check(j6.status === 'failed' && srv.requests.length === 1 && j6.error.maybeBilled && /可能已经计费/.test(j6.error.message), 'upstream_error（502）：失败卡，不重试，写「有可能已经计费」', j6.error.message);
    reset(); srv.plan = [{ mode: 'upstream_timeout' }];
    const b7 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[1], spec });
    await waitBatch(b7); await sleep(800);
    const j7 = (await jobsOf(b7))[0];
    check(j7.status === 'failed' && srv.requests.length === 1 && j7.error.message === '模型这次太慢，超时了。这一次有可能已经计费。', 'upstream_timeout（服务端 504）：失败，不重试', j7.error.message);
    const l67 = await ledgerFor([j6.id, j7.id]);
    check(l67.length === 2 && l67.every((e) => e.status === 'failed'), '两次失败各记一条 failed', l67.map((e) => `${e.status}/${e.errorCode}`).join('，'));
    // 重做：换新的 requestId
    reset();
    await ev((id) => window.__t.runner.retryJob(id), j7.id);
    await page.waitForFunction((id) => ['done', 'failed'].includes(window.__t.mstore.mr.get().jobs.find((j) => j.id === id)?.status), j7.id, { timeout: 60000 });
    const j7b = await ev((id) => window.__t.mstore.mr.get().jobs.find((j) => j.id === id), j7.id);
    check(j7b.status === 'done' && j7b.requestId !== j7.requestId && srv.requests.length === 1, '失败后「重做」：重新排队、换了新的 requestId、做成', `${j7.requestId.slice(0, 8)}… → ${j7b.requestId.slice(0, 8)}…`);

    // ———— 七、结果待确认：只核对、不重发 ————
    log('\n[七] 断线 → 结果待确认 → 用同一个 requestId 核对（resume），上游只调用一次');
    reset(); srv.plan = [{ mode: 'drop', delay: 1200 }];
    const b8 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[0], spec });
    await page.waitForFunction((b) => window.__t.mstore.mr.get().jobs.some((j) => j.batchId === b && j.status === 'unconfirmed'), b8, { timeout: 20000 }).catch(async (e) => { log(`  · 调试：${JSON.stringify(await jobsOf(b8))} 请求 ${JSON.stringify(srv.requests)}`); throw e; });
    const j8u = (await jobsOf(b8))[0];
    check(j8u.status === 'unconfirmed' && /不会重复生成/.test(j8u.error.message), '连接断了：进入「结果待确认」，写着「正在核对，不会重复生成」', j8u.error.message);
    await waitBatch(b8, 30000);
    const j8 = (await jobsOf(b8))[0];
    const resumes = srv.requests.filter((r) => r.resume);
    check(j8.status === 'done', '自动核对拿回了成片，出了版本');
    check(resumes.length >= 1 && resumes.every((r) => r.rid === j8.requestId && !r.hasImage), '核对请求带 resume、用的是同一个 requestId、不带图片', `核对 ${resumes.length} 次`);
    check(srv.upstreamByRid.get(j8.requestId) === 1 && srv.upstreamCalls === 1, '假上游对这个 requestId 的调用始终是 1 次', `上游调用 ${srv.upstreamCalls} 次`);
    const l8 = await ledgerFor([j8.id]);
    check(l8.length === 1 && l8[0].status === 'ok', '用量流水只多一条（ok），核对不记', l8.map((e) => e.status).join('，'));
    // 服务端不认识这个请求（重启过）
    reset(); srv.plan = [{ mode: 'drop_forget', delay: 300 }];
    const b9 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[1], spec });
    await waitBatch(b9, 30000);
    const j9 = (await jobsOf(b9))[0];
    check(j9.status === 'failed' && j9.error.code === 'request_unknown' && j9.error.maybeBilled === true, '核对时服务端回 request_unknown：变「失败」，maybeBilled 为真', j9.error.message);
    const l9 = await ledgerFor([j9.id]);
    check(l9.length === 1 && l9[0].status === 'failed' && l9[0].errorCode === 'unconfirmed', '这一张记一条 failed（errorCode unconfirmed）', l9.map((e) => `${e.status}/${e.errorCode}`).join('，'));
    // 服务端不支持 requestId
    reset(); srv.idempotent = false; srv.plan = [{ mode: 'drop', delay: 300 }];
    await ev(() => window.__t.mstore.setService({ configured: true, idempotent: false, providers: [] }));
    const b10 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[2], spec });
    await page.waitForFunction((b) => window.__t.mstore.mr.get().jobs.some((j) => j.batchId === b && j.status === 'unconfirmed'), b10, { timeout: 20000 });
    await sleep(3500);
    const j10 = (await jobsOf(b10))[0];
    check(j10.status === 'unconfirmed' && srv.requests.filter((r) => r.resume).length === 0, 'health.image.idempotent 为假：停在「结果待确认」，不发核对请求', `${j10.status}；${j10.error.message}`);
    check(srv.requests[0].rid === null, '服务端不支持时不带 requestId（行为与旧版一致）');
    await ev((id) => window.__t.runner.giveUp(id), j10.id);
    const l10 = await ledgerFor([j10.id]);
    const j10b = (await jobsOf(b10))[0];
    check(j10b.status === 'failed' && l10.length === 1 && l10[0].errorCode === 'unconfirmed', '「放弃这一张」：变失败，记一条 failed（unconfirmed）');
    srv.idempotent = true;
    await ev(() => window.__t.mstore.setService({ configured: true, idempotent: true, providers: [] }));

    // ———— 八、定稿第 2 条：改脸型的版本 ————
    log('\n[八] 定稿第 2 条：补充要求改脸型 → 默认不做保脸合成，比对照常，mismatch 用中性文案');
    reset(); srv.plan = [{ mode: 'ok', variant: 'b' }];
    const rspec = { ...spec, custom: '帮我瘦脸，下巴收一点' };
    const comp = await ev((s) => window.__t.compile(s), rspec);
    check(comp.reshape === true && comp.blockers.length === 0, 'compile 识别出改脸型，不拦提交', `命中：${comp.reshapeTerms.join('、')}`);
    const b11 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[0], spec: rspec });
    await waitBatch(b11);
    const j11 = (await jobsOf(b11))[0];
    const v11 = await ev((id) => window.__t.mstore.versionById(id), j11.versionId);
    check(v11.reshape === true && v11.keptKey === null && v11.show === 'raw' && v11.guard.kept === null, '这一版 reshape 为真：没有保脸成片，展示模型原样', `keptKey=${v11.keptKey}，show=${v11.show}`);
    const neutral = await ev(() => window.__t.GUARD_REASON.reshape);
    check(v11.guard.raw.level === 'mismatch' && v11.guard.raw.reasons[0] === neutral, '比对照常运行；结论为 mismatch 时第一条理由是中性的「按你的要求改了脸型 / 身材，请在特写里确认效果」', `${v11.guard.raw.level}：${v11.guard.raw.reasons.join('；')}`);
    check(!v11.guard.raw.reasons.includes(await ev(() => window.__t.GUARD_REASON.keepFailed)), '改脸型的版本不报「保脸做不了」（本来就没做）');
    // 手动打开保脸：模型把眼睛和嘴画大（a2）的一版，打开后脸回到原片
    reset(); srv.plan = [{ mode: 'ok', variant: 'a2' }];
    const b12 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[5], spec: rspec });
    await waitBatch(b12);
    const v12 = await ev(async (b) => { const j = window.__t.mstore.mr.get().jobs.find((x) => x.batchId === b); return window.__t.mstore.versionById(j.versionId); }, b12);
    const k12 = await ev((id) => window.__t.runner.keepFaceFor(id), v12.id);
    const v12b = await ev((id) => window.__t.mstore.versionById(id), v12.id);
    check(v12.keptKey === null && k12 === 'ok' && !!v12b.keptKey && v12b.show === 'kept', '用户手动打开保脸（keepFaceFor）：现做保脸合成并切到保脸成片', `结果 ${k12}，保脸成片比对 ${v12b.guard.kept && v12b.guard.kept.level}（结构 ${v12b.guard.kept && v12b.guard.kept.metrics.structure?.toFixed(3)}，模型原样 ${v12b.guard.raw.metrics.structure?.toFixed(3)}）`);
    // 不改脸型的同一种成片：默认做保脸
    reset(); srv.plan = [{ mode: 'ok', variant: 'a2' }];
    const b13 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[5], spec });
    await waitBatch(b13);
    const v13 = await ev((b) => { const j = window.__t.mstore.mr.get().jobs.find((x) => x.batchId === b); return window.__t.mstore.versionById(j.versionId); }, b13);
    check(v13.reshape === false && !!v13.keptKey && v13.show === 'kept', '同样的成片、没有改脸型的要求：默认做保脸合成');
    // 非人像
    reset();
    const pspec = { ...spec, category: 'product', style: 'catalog', keepFace: true };
    const b14 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[3], spec: pspec });
    await waitBatch(b14);
    const v14 = await ev((b) => { const j = window.__t.mstore.mr.get().jobs.find((x) => x.batchId === b); return window.__t.mstore.versionById(j.versionId); }, b14);
    check(v14.guard.raw.level === 'na' && v14.keptKey === null, '非人像品类：把关结论写 na，不做保脸', `${v14.guard.raw.level}；${v14.guard.raw.reasons.join('；')}`);

    // ———— 十、局部重做 ————
    log('\n[十] 局部重做：裁块发出、闸门、贴回（选区外一个像素不动）');
    reset(); srv.plan = [{ mode: 'echo' }];
    const region = { x: 0.62, y: 0.05, w: 0.3, h: 0.3 };
    const b17 = await ev((a) => window.__t.runner.submit([a.id], a.spec, { region: a.region, regionPresetId: 'declutter' }), { id: ids[0], spec, region });
    await waitBatch(b17);
    const j17 = (await jobsOf(b17))[0];
    const r17 = await ev(async (vid) => {
      const t = window.__t;
      const v = t.mstore.versionById(vid);
      if (!v) return null;
      const px = async (key) => { const b = await t.versions.getImage(key); const bm = await createImageBitmap(b); const c = document.createElement('canvas'); c.width = bm.width; c.height = bm.height; const g = c.getContext('2d'); g.drawImage(bm, 0, 0); return g.getImageData(0, 0, c.width, c.height); };
      const raw = await px(v.rawKey), base = await px(v.baseKey);
      const bx = { x: Math.round(v.region.x * raw.width), y: Math.round(v.region.y * raw.height), x1: Math.round((v.region.x + v.region.w) * raw.width), y1: Math.round((v.region.y + v.region.h) * raw.height) };
      let outside = 0, inside = 0;
      for (let y = 0; y < raw.height; y++) for (let x = 0; x < raw.width; x++) {
        const i = 4 * (y * raw.width + x);
        const same = raw.data[i] === base.data[i] && raw.data[i + 1] === base.data[i + 1] && raw.data[i + 2] === base.data[i + 2];
        const inBox = x >= bx.x && x < bx.x1 && y >= bx.y && y < bx.y1;
        if (!same) { if (inBox) inside++; else outside++; }
      }
      return { w: raw.width, h: raw.height, bw: base.width, bh: base.height, outside, inside, region: v.region, keptKey: v.keptKey };
    }, j17.versionId);
    check(j17.status === 'done' && !!r17 && r17.w === r17.bw && r17.h === r17.bh && r17.outside === 0, '局部重做做成一版：尺寸与底图相同，选区外逐像素不变', r17 ? `${r17.w}×${r17.h}，选区外变了 ${r17.outside} 像素，选区内变了 ${r17.inside} 像素` : `${j17.status} ${j17.error && j17.error.message}`);
    check(!!srv.requests[0] && srv.requests[0].hasImage, '发出去的是裁块（带图）');
    reset(); srv.plan = [{ mode: 'ok' }];
    const b18 = await ev((a) => window.__t.runner.submit([a.id], a.spec, { region: a.region }), { id: ids[0], spec, region });
    await waitBatch(b18);
    const j18 = (await jobsOf(b18))[0];
    const l18 = await ledgerFor([j18.id]);
    check(j18.status === 'failed' && /^region_/.test(j18.error.code) && !j18.versionId && l18.length === 1 && l18[0].status === 'ok', '模型返回的东西和选区对不上：不贴回、不出新版本，提示具体原因，这次调用照常记一条用量', `${j18.error.code}：${j18.error.message}`);

    // ———— 九、没配密钥、全部取消、错误归类 ————
    log('\n[九] 没配密钥暂停队列；全部取消；错误归类');
    reset(); srv.plan = [{ mode: 'no_image_key' }];
    const b15 = await ev((a) => window.__t.runner.submit([a.id], a.spec), { id: ids[4], spec });
    await waitBatch(b15);
    const paused = await ev(() => window.__t.mstore.mr.get().paused);
    check(paused && (await jobsOf(b15))[0].error.code === 'no_image_key', 'no_image_key：这一张失败，整个队列暂停', `paused=${paused}`);
    await ev(() => window.__t.runner.setPaused(false));
    reset(); srv.delay = 3000;
    const before = await ev(() => Object.values(window.__t.mstore.mr.get().photos).reduce((n, p) => n + p.versions.length, 0));
    const b16 = await ev((a) => window.__t.runner.submit(a.ids, a.spec), { ids: ids.slice(1, 5), spec });
    await page.waitForFunction((b) => window.__t.mstore.mr.get().jobs.some((j) => j.batchId === b && j.status === 'running'), b16);
    await ev(() => window.__t.runner.cancelAll());
    await sleep(500);
    const j16 = await jobsOf(b16);
    const after = await ev(() => Object.values(window.__t.mstore.mr.get().photos).reduce((n, p) => n + p.versions.length, 0));
    check(j16.every((j) => j.status === 'cancelled') && after === before && !(await ev(() => window.__t.runner.hasActive())), '「全部取消」：这一批全部取消，已经出来的版本都还在', `版本 ${before} → ${after}`);
    const cls = await ev(() => {
      const { ApiError, runner } = window.__t;
      const k = (e) => runner.classify(e).kind;
      return {
        browserTimeout: k(new ApiError(0, 'upstream_timeout', 'x')),
        serverTimeout: k(new ApiError(504, 'upstream_timeout', 'x')),
        offlineSent: k(new ApiError(0, 'offline', 'x')),
        offlineNotSent: k(new ApiError(0, 'offline', 'x', null, false)),
        unreachable: k(new ApiError(502, 'upstream_unreachable', 'x')),
        badRid: k(new ApiError(400, 'bad_request_id', 'x')),
        conflict: k(new ApiError(409, 'request_conflict', 'x')),
        unknown: k(new ApiError(404, 'request_unknown', 'x')),
        serverCancelled: k(new ApiError(499, 'cancelled', 'x')),
        ridCancelled: k(new ApiError(409, 'request_cancelled', 'x')),
        rate: k(new ApiError(429, 'rate_limited', 'x')),
      };
    });
    check(cls.browserTimeout === 'unconfirmed' && cls.serverTimeout === 'failed' && cls.offlineSent === 'unconfirmed' && cls.offlineNotSent === 'failed' && cls.unreachable === 'failed' && cls.badRid === 'failed' && cls.conflict === 'failed' && cls.unknown === 'failed' && cls.serverCancelled === 'cancelled' && cls.ridCancelled === 'cancelled' && cls.rate === 'retry',
      '错误归类：浏览器等满超时与已发出后断线 → 待确认；服务端 504、没有服务端、连不上上游、参数错、查无记录 → 失败；服务端那头被取消 → 已取消；限流 → 重试', JSON.stringify(cls));
    const est = await ev(() => ({ ms: window.__t.runner.estimateMs(12), recent: window.__t.runner.runnerInfo().recentMs, conc: window.__t.mstore.mr.get().concurrency }));
    const avg = est.recent.reduce((a, b) => a + b, 0) / est.recent.length;
    check(Math.abs(est.ms - Math.ceil(12 / est.conc) * (avg + 4000)) < 1, '估时：12 张、并发 2，按最近 5 次的平均耗时估（每轮另加 4 秒准备与比对）', `${(est.ms / 1000).toFixed(1)} 秒（最近平均 ${(avg / 1000).toFixed(1)} 秒）`);
    check(!errors.length, '整个过程没有页面异常', errors.join(' | '));
  } catch (e) {
    check(false, '测试脚本异常', e && e.stack || String(e));
  } finally {
    await browser.close();
    server.close();
  }
  log(`\n结果：通过 ${passes} 项，失败 ${failures} 项`);
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, 'runner.log'), lines.join('\n') + '\n');
  process.exit(failures ? 1 : 0);
})();
