// AI 微调的端到端验收：起真服务（托管 esbuild 备用构建的静态文件）+ 本机假上游，在无头 Chromium 里走：
//   [1] 有服务端：规则配方先出片 → 建议平滑应用、看片台出现「AI 微调」→ 理由可见 → 修图单如实写 → 撤回 → ⌘Z → ⌘Z
//       请求体只有缩小预览（长边 ≤ 768）、事实和规则配方
//   [2] 用户先动了强度：建议到了也不覆盖
//   [3] 上游返回垃圾 / 上游超时：界面无任何报错，维持规则配方
//   [4] 命令面板「AI 微调：开/关」：描述写清会发预览图；关掉后存在本机，刷新后仍关、不再发请求
//   [5] 批量 4 张：只对看过的张发请求，切回看过的不重复请求
//   [6] 服务端没配密钥：功能不出现、不发 advice 请求
//   [7] 直接打开 file:// 单文件：功能静默关闭，不发任何 /api 请求
// 用法：NODE_PATH=/opt/npm-tools/node_modules npm run test:advisor。需要 apps/web/public/samples/sample.jpg。失败退出码 1。
// 截图写到 tmp/e2e/AI-*.png。
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');
const { existsSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');
const { loadSample, sampleDataUrl } = require('./lib/sample.cjs');

const root = join(__dirname, '../..');
const SERVER = join(root, 'apps/api/server.mjs');
const STATIC = join(root, 'apps/web/dist-esbuild');
const SINGLE = join(root, 'dist-preview/星绘设计稿.html');
const outDir = join(root, 'tmp/e2e');
const KEY = 'sk-test-ADVISOR-0123456789abcdef';
const REASON = '面部偏暗且肤色略不均，宜适度提亮并强化匀肤。';

let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
}
const LAUNCH = {
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'],
  env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
};

/** 从 JPEG 头读尺寸 */
function jpegSize(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
    i += 2 + len;
  }
  return null;
}

// ---------- 假上游 ----------
const fake = { mode: 'ok', delay: 0, calls: [] };
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString();
    fake.calls.push({ path: req.url, body });
    if (fake.mode === 'hang') return; // 不回应，等服务端超时
    if (fake.mode === '404') { // 视觉模型在这个密钥下不存在（2026-11-15 验收时真实上游的样子）
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Model "MiniMax-M3.1-flash" is not available for this group' } }));
    }
    const send = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (fake.mode === 'garbage') return res.end(JSON.stringify({ choices: [{ message: { content: '照片很好看！我觉得稍微亮一点就行。' } }] }));
      const content = JSON.stringify({ confidence: 0.9, even: 0.85, light: 0.85, look: 'toukou', scene: 'portrait', reason: REASON });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    };
    if (fake.delay) setTimeout(send, fake.delay); else send();
  });
});
const adviceCalls = () => fake.calls.filter((c) => c.path === '/v1/chat/completions').length;

function startServer(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, PORT: '0', XH_ACCOUNTS: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const st = { child, out: '', port: 0 };
    child.stdout.on('data', (d) => {
      st.out += d;
      const m = /"msg":"listening".*?"port":(\d+)/.exec(st.out);
      if (m && !st.port) { st.port = Number(m[1]); resolve(st); }
    });
    child.stderr.on('data', (d) => { st.out += d; });
    child.on('exit', (code) => { if (!st.port) reject(new Error(`服务没有启动（${code}）：${st.out}`)); });
  });
}

// ---------- 页面工具 ----------
const VALUES = () => {
  const vals = [...document.querySelectorAll('.adj .adj-val')].map((e) => Number(e.textContent));
  return { strength: Number(document.querySelector('.bar-value')?.textContent), even: vals[0], blemish: vals[1], light: vals[2], glow: vals[3], look: document.querySelector('.look.is-on .look-name')?.textContent ?? null };
};
const values = (page) => page.evaluate(VALUES);

async function skipIntro(page) {
  await page.waitForSelector('.intro');
  await page.keyboard.press('Shift');
  await page.waitForSelector('.intro', { state: 'detached' });
}
async function waitReady(page, name = '示例人像') {
  await page.waitForFunction(
    (n) => document.querySelector('.app.is-ready') && document.querySelector('canvas[data-layer="after"]') && window.__xh.report && window.__xh.settled && document.querySelector('.file span')?.textContent === n,
    name, { timeout: 180000, polling: 200 },
  );
}
async function openSample(page, settled = true) {
  await loadSample(page);
  if (settled) await waitReady(page);
  // 只等到「出片」（显影结束、成片画布在），不等精修档：用来检查建议回来之前的样子
  else await page.waitForFunction(() => document.querySelector('.app.is-ready') && document.querySelector('canvas[data-layer="after"]') && document.querySelector('.file span')?.textContent === '示例人像', null, { timeout: 180000, polling: 'raf' });
}
function watch(page, errors, apiRequests) {
  page.on('console', (m) => { if (m.type() === 'error' || /Content.Security.Policy|CSP/i.test(m.text())) errors.push(`[console] ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
  page.on('request', (r) => { if (/\/api\//.test(r.url())) apiRequests.push({ url: r.url(), method: r.method(), body: r.postData() }); });
}

(async () => {
  if (!existsSync(join(root, 'tests/fixtures/sample.jpg'))) {
    console.log('没有内置示例照片 apps/web/public/samples/sample.jpg，跳过。');
    process.exit(0);
  }
  mkdirSync(outDir, { recursive: true });
  const shot = (n) => join(outDir, n);
  console.log('构建：esbuild 备用构建（静态托管用）、单文件设计稿（file:// 用）…');
  execFileSync(process.execPath, [join(root, 'scripts/build-static.cjs')], { stdio: 'inherit' });
  execFileSync(process.execPath, [join(root, 'scripts/build-preview.cjs')], { stdio: 'inherit' });

  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${upstream.address().port}/v1`;
  const srv = await startServer({ XH_API_BASE: base, XH_API_KEY: KEY, XH_STATIC_DIR: STATIC, XH_ADVICE_TIMEOUT_MS: '2500', XH_RATE_BURST: '200', XH_LOG_STATIC: '0' });
  const origin = `http://127.0.0.1:${srv.port}`;
  const browser = await chromium.launch(LAUNCH);
  const errors = [];
  const newPage = async (ctx) => {
    const page = await (ctx || (await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 }))).newPage();
    const api = [];
    watch(page, errors, api);
    return { page, api };
  };

  try {
    // ================= [1] 有服务端：建议被平滑应用 =================
    console.log('\n[1] 有服务端：规则配方先出片 → AI 微调');
    fake.mode = 'ok'; fake.delay = 1800; fake.calls.length = 0;
    {
      const { page, api } = await newPage();
      await page.goto(origin + '/');
      await skipIntro(page);
      const health = api.find((r) => r.url.endsWith('/api/health'));
      check(!!health, '页面加载后请求一次 /api/health（同源相对路径）', health && health.url);
      await openSample(page, false);
      const rule = await values(page);
      const markEarly = !!(await page.$('.ai-mark'));
      // 记录建议应用时滑杆数值的变化过程（应是逐帧过渡，不是一步跳过去）。store 每变一次 React 就重画，用 MutationObserver 逐次记下
      await page.evaluate(() => {
        window.__series = [];
        const el = document.querySelectorAll('.adj .adj-val')[2];
        new MutationObserver(() => window.__series.push(Number(el.textContent))).observe(el, { childList: true, characterData: true, subtree: true });
      });
      check(rule.look === '透光' && rule.strength === 70 && rule.even === 70 && rule.blemish === 100 && rule.light === 60 && rule.glow === 30,
        '出片即规则配方：样片的规则输出就是界面默认值（透光 70 / 匀肤 70 / 祛瑕 100 / 补光 60 / 柔光 30），观感不变', rule);
      check(!markEarly, '建议回来之前没有「AI 微调」标记（规则配方先出片，不等网络）');
      await page.waitForSelector('.ai-mark', { timeout: 30000 });
      await waitReady(page);
      await page.waitForTimeout(700);
      const applied = await values(page);
      const series = await page.evaluate(() => [60, ...new Set(window.__series)]);
      check(applied.light > rule.light && applied.even > rule.even && applied.strength === rule.strength && applied.look === rule.look,
        '建议合并后应用：补光、匀肤在规则附近上调，强度与风格不变', `${JSON.stringify(rule)} → ${JSON.stringify(applied)}`);
      // 软件渲染（SwiftShader）下每帧要画整张图，400 ms 里只有几帧；至少要经过一个中间值
      check(series.some((v) => v > rule.light && v < applied.light) && series[series.length - 1] === applied.light, '数值平滑过渡（约 400 ms，逐帧经过中间值，不是一步跳过去）', `补光依次为 ${series.join(' → ')}`);
      check(adviceCalls() === 1, '这张照片只请求了一次', adviceCalls());
      const adv = api.filter((r) => r.url.endsWith('/api/advice'));
      const body = adv[0] && JSON.parse(adv[0].body);
      const prev = body && Buffer.from(body.preview.split(',')[1], 'base64');
      const size = prev && jpegSize(prev);
      check(!!body && Object.keys(body).sort().join() === 'facts,preview,recipe' && body.preview.startsWith('data:image/jpeg;base64,') && size && Math.max(size.w, size.h) <= 768,
        '请求体只有 preview（JPEG）、facts、recipe；预览长边 ≤ 768', body && { keys: Object.keys(body), size, kb: Math.round(prev.length / 1024) });
      check(!!body && JSON.stringify(body.facts).length < 2000 && !/data:/.test(JSON.stringify(body.facts) + JSON.stringify(body.recipe)) && body.recipe.light === 0.6,
        'facts / recipe 只是数字（recipe 就是规则配方）', body && body.recipe);
      const up = JSON.parse(fake.calls[0].body);
      check(up.model === 'MiniMax-M3.1-flash' && /portrait/.test(up.messages[0].content) && /"id"/.test(up.messages[0].content), '上游收到默认视觉模型 MiniMax-M3.1-flash，提示词列出合法场景取值', up.model);
      await page.screenshot({ path: shot('AI-01-已微调.png') });

      // 理由
      await page.locator('.ai-mark').click();
      await page.waitForSelector('.ai-pop');
      await page.waitForTimeout(400);   // 等卡片的出现动效走完再截图
      const pop = await page.locator('.ai-pop').innerText();
      check(pop.includes(REASON) && pop.includes('撤回') && pop.includes('MiniMax-M3.1-flash'), '点「AI 微调」看得到模型的一句理由、模型名和「撤回」', pop.replace(/\n/g, ' | '));
      await page.screenshot({ path: shot('AI-02-理由.png') });
      // 修图单
      await page.locator('body').click({ position: { x: 5, y: 5 } });
      await page.getByRole('button', { name: '修图单' }).click();
      await page.waitForSelector('.sheet');
      const sheet = await page.locator('.sheet').innerText();
      check(/按照片内容微调了.*匀肤.*补光.*（模型建议）/.test(sheet.replace(/\n/g, '')), '修图单如实写「按照片内容微调了匀肤、补光（模型建议）」', (sheet.match(/AI 微调[^\n]*\n?[^\n]*/) || [''])[0].replace(/\n/g, ' '));
      await page.screenshot({ path: shot('AI-03-修图单.png') });
      await page.keyboard.press('Escape');

      // 撤回
      await page.locator('.ai-mark').click();
      await page.locator('.ai-undo').click();
      await page.waitForTimeout(700);
      const reverted = await values(page);
      check(JSON.stringify(reverted) === JSON.stringify(rule) && !(await page.$('.ai-mark')), '「撤回」回到规则配方，标记消失', reverted);
      // ⌘Z：撤销「撤回」→ 建议重新生效；再 ⌘Z：撤销「应用建议」→ 规则配方
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(200);
      const redo = await values(page);
      check(JSON.stringify(redo) === JSON.stringify(applied) && !!(await page.$('.ai-mark')), '⌘Z 撤销「撤回」：建议重新生效、标记回来', redo);
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(200);
      const undone = await values(page);
      check(JSON.stringify(undone) === JSON.stringify(rule) && !(await page.$('.ai-mark')), '⌘Z 撤销「应用建议」：回到规则配方', undone);
      await page.waitForTimeout(1500);
      check(adviceCalls() === 1 && JSON.stringify(await values(page)) === JSON.stringify(rule), '撤回后不再对这张应用、不再请求', adviceCalls());
      await page.close();
    }

    // ================= [2] 用户先动了强度 =================
    console.log('\n[2] 用户先动了强度：建议不覆盖');
    fake.mode = 'ok'; fake.delay = 1500; fake.calls.length = 0;
    {
      const { page } = await newPage();
      await page.goto(origin + '/');
      await skipIntro(page);
      await openSample(page, false);
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await page.keyboard.press(']');
      const touched = await values(page);
      await waitReady(page);
      await page.waitForTimeout(2500);
      const after = await values(page);
      check(adviceCalls() === 1, '建议照常请求了一次', adviceCalls());
      check(touched.strength === 75 && JSON.stringify(after) === JSON.stringify(touched) && !(await page.$('.ai-mark')), '强度 75 保持不变，其他滑杆也没被改，没有「AI 微调」标记', after);
      await page.getByRole('button', { name: '修图单' }).click();
      const sheet = await page.locator('.sheet').innerText();
      check(sheet.includes('你已经手动调整过，没有应用'), '修图单写「模型建议…但你已经手动调整过，没有应用」', (sheet.match(/模型建议[^\n]*/) || [''])[0]);
      await page.close();
    }

    // ================= [3] 上游垃圾 / 超时 =================
    for (const [mode, label] of [['garbage', '上游返回的不是 JSON'], ['hang', '上游超时（服务端 2.5 秒放弃）']]) {
      console.log(`\n[3] ${label}`);
      fake.mode = mode; fake.delay = 0; fake.calls.length = 0;
      const { page } = await newPage();
      const before = errors.length;
      await page.goto(origin + '/');
      await skipIntro(page);
      await openSample(page);
      const v0 = await values(page);
      await page.waitForTimeout(mode === 'hang' ? 4500 : 2500);
      const v1 = await values(page);
      const toast = await page.$('.toast');
      check(adviceCalls() === 1 && JSON.stringify(v1) === JSON.stringify(v0) && !(await page.$('.ai-mark')) && !toast && errors.length === before,
        `${label}：维持规则配方，没有标记、没有提示条、console 无报错`, v1);
      await page.close();
    }

    // ================= [4] 命令面板开关 =================
    console.log('\n[4] 命令面板「AI 微调：开/关」');
    fake.mode = 'ok'; fake.delay = 0; fake.calls.length = 0;
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
      const { page } = await newPage(ctx);
      await page.goto(origin + '/');
      await skipIntro(page);
      await page.waitForFunction(() => true);
      await page.waitForTimeout(300);
      await page.keyboard.press('Control+k');
      // 按完整命令名找（「AI」两个字也会搜到别的命令）
      await page.locator('.palette input').fill('AI 微调');
      const item = await page.locator('.palette li', { hasText: 'AI 微调' }).first().innerText();
      check(item.includes('AI 微调：开') && item.includes('会把一张缩小的预览图发给服务端，用来判断怎么调'), '命令面板里有「AI 微调：开」，描述写清会发预览图', item.replace(/\n/g, ' | '));
      await page.screenshot({ path: shot('AI-04-命令面板.png') });
      await page.keyboard.press('Enter');
      const stored = await page.evaluate(() => localStorage.getItem('xh.ai'));
      check(stored === '0', '关掉后存在本机（localStorage xh.ai = 0）', stored);
      await page.reload();
      await skipIntro(page);
      await openSample(page);
      await page.waitForTimeout(1500);
      check(adviceCalls() === 0 && !(await page.$('.ai-mark')), '刷新后仍是关，打开照片不发建议请求', adviceCalls());
      await page.keyboard.press('Control+k');
      await page.locator('.palette input').fill('AI 微调');
      const off = await page.locator('.palette li', { hasText: 'AI 微调' }).first().innerText();
      check(off.includes('AI 微调：关'), '命令面板显示「AI 微调：关」', off.split('\n')[0]);
      await page.keyboard.press('Enter');   // 重新打开：对当前张补发一次
      await page.waitForSelector('.ai-mark', { timeout: 15000 }).catch(() => null);
      check(adviceCalls() === 1 && !!(await page.$('.ai-mark')), '重新打开后对当前张请求一次并应用', adviceCalls());
      await ctx.close();
    }

    // ================= [5] 批量 =================
    console.log('\n[5] 批量 4 张：只对看过的张请求');
    fake.mode = 'ok'; fake.delay = 300; fake.calls.length = 0;
    {
      const { page, api } = await newPage();
      await page.goto(origin + '/');
      await skipIntro(page);
      const names = await page.evaluate(async () => {
        const bm = await createImageBitmap(await (await fetch(window.__XH_SAMPLE__)).blob());
        const files = [];
        for (let i = 0; i < 4; i++) {
          const c = document.createElement('canvas'); c.width = 480; c.height = 640;
          const x = c.getContext('2d');
          if (i % 2) { x.translate(480, 0); x.scale(-1, 1); }
          x.filter = `brightness(${1 + i * 0.06})`;
          x.drawImage(bm, 0, 0, 480, 640);
          files.push(new File([await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9))], `批量-${i + 1}.jpg`, { type: 'image/jpeg' }));
        }
        const dt = new DataTransfer();
        files.forEach((f) => dt.items.add(f));
        document.querySelector('.stage').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
        return files.map((f) => f.name);
      });
      await waitReady(page, names[0]);
      await page.waitForSelector('.ai-mark', { timeout: 15000 }).catch(() => null);
      // 其它张在后台预处理（不请求建议）
      await page.waitForFunction(() => [...document.querySelectorAll('.strip-cell')].slice(1).every((c) => c.dataset.status === 'prepped'), null, { timeout: 120000, polling: 300 });
      await page.waitForTimeout(800);
      check(adviceCalls() === 1, '第 1 张就绪后只为它请求了 1 次；其它 3 张预处理完也没有请求', adviceCalls());
      await page.locator('.strip-cell').nth(2).click();
      await waitReady(page, names[2]);
      await page.waitForSelector('.ai-mark', { timeout: 15000 }).catch(() => null);
      await page.waitForTimeout(800);
      check(adviceCalls() === 2, '切到第 3 张：为它请求 1 次（累计 2 次）', adviceCalls());
      await page.locator('.strip-cell').nth(0).click();
      await waitReady(page, names[0]);
      await page.waitForTimeout(1200);
      const markBack = !!(await page.$('.ai-mark'));
      check(adviceCalls() === 2 && markBack, '切回第 1 张：结果已缓存，不再请求，标记仍在', `${adviceCalls()} 次`);
      const bodies = api.filter((r) => r.url.endsWith('/api/advice')).map((r) => JSON.parse(r.body));
      const sizes = bodies.map((b) => jpegSize(Buffer.from(b.preview.split(',')[1], 'base64')));
      check(sizes.every((s) => s && Math.max(s.w, s.h) <= 768), '每次请求的预览长边都 ≤ 768', sizes);
      await page.screenshot({ path: shot('AI-05-批量.png') });
      await page.close();
    }

    // ================= [5b] 视觉模型不存在（上游 404）：这次打开期间只试一次 =================
    console.log('\n[5b] 上游 404（视觉模型对这个密钥不可用）：第一次之后本次会话不再请求');
    fake.mode = '404'; fake.delay = 0; fake.calls.length = 0;
    {
      const { page, api } = await newPage();
      const before = errors.length;
      await page.goto(origin + '/');
      await skipIntro(page);
      const names = await page.evaluate(async () => {
        const bm = await createImageBitmap(await (await fetch(window.__XH_SAMPLE__)).blob());
        const files = [];
        for (let i = 0; i < 3; i++) {
          const c = document.createElement('canvas'); c.width = 480; c.height = 640;
          const x = c.getContext('2d');
          x.filter = `brightness(${1 + i * 0.08})`;
          x.drawImage(bm, 0, 0, 480, 640);
          files.push(new File([await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9))], `四零四-${i + 1}.jpg`, { type: 'image/jpeg' }));
        }
        const dt = new DataTransfer();
        files.forEach((f) => dt.items.add(f));
        document.querySelector('.stage').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
        return files.map((f) => f.name);
      });
      await waitReady(page, names[0]);
      await page.waitForTimeout(2000);
      check(api.filter((r) => r.url.endsWith('/api/advice')).length === 1 && adviceCalls() === 1, '第 1 张：请求了一次，上游回 404', `${adviceCalls()} 次`);
      for (const i of [1, 2]) {
        await page.locator('.strip-cell').nth(i).click();
        await waitReady(page, names[i]);
        await page.waitForTimeout(1500);
      }
      const n = api.filter((r) => r.url.endsWith('/api/advice')).length;
      const toast = await page.$('.toast');
      check(n === 1 && adviceCalls() === 1 && !(await page.$('.ai-mark')) && errors.length === before, '切到第 2、3 张：不再发 advice 请求，界面没有标记、没有报错', `advice 请求 ${n} 次，上游 ${adviceCalls()} 次`);
      check(!toast || !/(微调|建议|404)/.test(await toast.innerText()), '没有因为 404 弹提示条');
      await page.close();
      fake.mode = 'ok';
    }

    // ================= [6] 服务端没配密钥 =================
    console.log('\n[6] 服务端没配密钥');
    {
      const nokey = await startServer({ XH_API_BASE: base, XH_STATIC_DIR: STATIC, XH_LOG_STATIC: '0' });
      fake.calls.length = 0;
      const { page, api } = await newPage();
      await page.goto(`http://127.0.0.1:${nokey.port}/`);
      await skipIntro(page);
      await openSample(page);
      await page.waitForTimeout(1500);
      await page.keyboard.press('Control+k');
      await page.locator('.palette input').fill('AI 微调');
      // 看整张列表：「AI」两个字也会搜到别的命令，按完整命令名判断有没有这一项
      const none = await page.locator('.palette ul').innerText();
      check(!api.some((r) => r.url.endsWith('/api/advice')) && !(await page.$('.ai-mark')) && !none.includes('AI 微调'), 'keyConfigured=false：不发 advice 请求、没有标记、命令面板里没有这一项', none.split('\n')[0]);
      await page.close();
      nokey.child.kill('SIGTERM');
    }

    // ================= [7] file:// 单文件 =================
    console.log('\n[7] 直接打开 file:// 单文件');
    {
      const { page, api } = await newPage();
      const before = errors.length;
      await page.goto(pathToFileURL(SINGLE).href);
      await skipIntro(page);
      await openSample(page);
      await page.waitForTimeout(1500);
      await page.keyboard.press('Control+k');
      await page.locator('.palette input').fill('AI 微调');
      // 看整张列表：「AI」两个字也会搜到别的命令，按完整命令名判断有没有这一项
      const none = await page.locator('.palette ul').innerText();
      check(api.length === 0 && !(await page.$('.ai-mark')) && !none.includes('AI 微调') && errors.length === before,
        'file://：不发任何 /api 请求，功能静默关闭，console 无报错', { api: api.length, first: none.split('\n')[0] });
      await page.close();
    }

    check(errors.length === 0, '全程 console 无 error（含 CSP 报错）', errors.slice(0, 5).join(' / '));
    const logText = srv.out;
    check(!logText.includes(KEY) && !logText.includes('data:image'), '服务端日志里没有密钥和图片数据');
  } catch (e) {
    console.error(e);
    failures++;
  } finally {
    await browser.close();
    srv.child.kill('SIGTERM');
    upstream.closeAllConnections?.();
    upstream.close();
  }
  console.log(failures ? `\n${failures} 项未通过` : '\n全部通过。截图在 tmp/e2e/AI-*.png');
  process.exit(failures ? 1 : 0);
})();
