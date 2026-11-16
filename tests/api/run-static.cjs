// 服务端静态托管的测试：用 esbuild 备用构建（scripts/build-static.cjs）的产物，放进一个临时目录（旁边放一个假的 .env），起真服务逐条断言：
//   文件 200 与类型、缓存头、gzip、ETag/304、HEAD、单页应用回退、缺失资源 404、非 GET/HEAD 405、
//   目录穿越（各种编码写法）读不到 .env、安全响应头与 CSP、静态请求不占 API 限流桶、XH_LOG_STATIC=0、没有静态目录时只提供 API；
//   最后在 Playwright 里于 CSP 之下完整跑一遍修图流程（示例照片 → 引擎就绪 → 换风格 → 修图单 → 导出），console 无 CSP 报错。
// 用法：NODE_PATH=/opt/npm-tools/node_modules npm run test:static。失败退出码 1。
const http = require('node:http');
const zlib = require('node:zlib');
const { execFileSync, spawn } = require('node:child_process');
const { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '../..');
const SERVER = join(root, 'apps/api/server.mjs');
const BUILT = join(root, 'apps/web/dist-esbuild');
const work = join(root, 'tmp/static-test');
const www = join(work, 'www');
const SECRET = 'XH_API_KEY=sk-FAKE-SECRET-should-never-be-served';

let pass = 0, fail = 0;
function check(ok, what, detail) {
  if (ok) pass++; else fail++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail !== undefined ? `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}

function startServer(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, PORT: '0', XH_ACCOUNTS: '0', XH_CONFIG_FILE: join(work, 'config.json'), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const st = { child, out: '', port: 0 };
    child.stdout.on('data', (d) => {
      st.out += d;
      const m = /"msg":"listening".*?"port":(\d+)/.exec(st.out);
      if (m && !st.port) { st.port = Number(m[1]); setTimeout(() => resolve(st), 50); }
    });
    child.stderr.on('data', (d) => { st.out += d; });
    child.on('exit', (code) => { if (!st.port) reject(new Error(`服务没有启动（${code}）：${st.out}`)); });
  });
}
const stop = (st) => new Promise((r) => { st.child.once('exit', r); st.child.kill('SIGTERM'); });

/** 原样发请求（路径不经过任何规范化），返回状态、头、原始字节 */
function raw(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  console.log('构建 esbuild 备用产物…');
  execFileSync(process.execPath, [join(root, 'scripts/build-static.cjs')], { stdio: 'inherit' });
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  cpSync(BUILT, www, { recursive: true });
  // 假的机密：静态目录的上一级、上两级各放一个 .env，静态目录里也放一个点文件
  writeFileSync(join(work, '.env'), SECRET + '\n');
  writeFileSync(join(www, '.env'), SECRET + '\n');
  mkdirSync(join(www, '.git'), { recursive: true });
  writeFileSync(join(www, '.git', 'config'), SECRET + '\n');
  writeFileSync(join(root, 'tmp', '.env-static-test'), SECRET + '\n');
  const assets = readdirSync(join(www, 'assets'));
  const jsName = assets.find((f) => f.endsWith('.js'));
  const cssName = assets.find((f) => f.endsWith('.css'));

  const s = await startServer({ XH_STATIC_DIR: www, XH_RATE_BURST: '3', XH_RATE_PER_MIN: '1', XH_STATIC_RATE_BURST: '400' });
  const P = s.port;
  console.log('\n文件、类型、缓存');
  {
    const idx = await raw(P, 'GET', '/');
    const html = idx.body.toString();
    check(idx.status === 200 && idx.headers['content-type'] === 'text/html; charset=utf-8' && html.includes('<div id="root">') && html.includes(jsName), '/ → index.html', idx.headers['content-type']);
    check(idx.headers['cache-control'] === 'no-cache', 'index.html：Cache-Control no-cache', idx.headers['cache-control']);
    const js = await raw(P, 'GET', `/assets/${jsName}`);
    check(js.status === 200 && js.headers['content-type'] === 'text/javascript; charset=utf-8' && js.body.equals(readFileSync(join(www, 'assets', jsName))), '带哈希的 JS：200、类型、内容一致', js.headers['content-type']);
    check(js.headers['cache-control'] === 'public, max-age=31536000, immutable', '/assets/*：一年 + immutable', js.headers['cache-control']);
    const css = await raw(P, 'GET', `/assets/${cssName}`);
    check(css.status === 200 && css.headers['content-type'] === 'text/css; charset=utf-8', 'CSS 类型', css.headers['content-type']);
    const jpg = await raw(P, 'GET', '/samples/sample.jpg');
    check(jpg.status === 200 && jpg.headers['content-type'] === 'image/jpeg' && jpg.headers['cache-control'] === 'public, max-age=3600' && !jpg.headers['content-encoding'], '示例照片：image/jpeg、缓存一小时、不压缩', { ct: jpg.headers['content-type'], cc: jpg.headers['cache-control'] });

    console.log('\ngzip、ETag、HEAD');
    const gz = await raw(P, 'GET', `/assets/${jsName}`, { 'Accept-Encoding': 'gzip, deflate, br' });
    const unz = gz.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(gz.body) : null;
    check(!!unz && unz.equals(js.body) && gz.body.length < js.body.length * 0.5 && /Accept-Encoding/i.test(gz.headers.vary || ''), `JS 按 Accept-Encoding gzip：${(js.body.length / 1024).toFixed(0)} KB → ${(gz.body.length / 1024).toFixed(0)} KB，解压后一致，Vary: Accept-Encoding`);
    check(!js.headers['content-encoding'], '不带 Accept-Encoding 时不压缩');
    const et = js.headers.etag;
    const nm = await raw(P, 'GET', `/assets/${jsName}`, { 'If-None-Match': et });
    check(!!et && nm.status === 304 && nm.body.length === 0, 'ETag 命中 → 304 无正文', { etag: et, status: nm.status });
    const head = await raw(P, 'HEAD', `/assets/${jsName}`);
    check(head.status === 200 && head.body.length === 0 && head.headers['content-length'] === String(js.body.length), 'HEAD：200、无正文、Content-Length 与 GET 一致', head.headers['content-length']);

    console.log('\n单页应用回退、404、405');
    const spa = await raw(P, 'GET', '/batch/42?x=1');
    check(spa.status === 200 && spa.body.toString() === html, '未知的非 /api 路径 → index.html', spa.status);
    const miss = await raw(P, 'GET', '/assets/app-0000000000.js');
    check(miss.status === 404 && !miss.body.toString().includes('<html'), '缺了的 /assets 文件老实 404（不拿 HTML 冒充脚本）', miss.status);
    const missImg = await raw(P, 'GET', '/samples/none.jpg');
    check(missImg.status === 404, '缺了的带扩展名文件 404', missImg.status);
    const post = await raw(P, 'POST', '/');
    check(post.status === 405 && post.headers.allow === 'GET, HEAD', '静态路径只响应 GET/HEAD：POST → 405 + Allow', post.status);
    const api404 = await raw(P, 'GET', '/api/nope');
    check(api404.status === 404 && JSON.parse(api404.body).error.code === 'not_found', '/api 下的未知路径仍是 API 的 404（不回退成页面）', api404.status);

    console.log('\n目录穿越');
    const attacks = [
      '/../.env', '/../../.env', '/%2e%2e/.env', '/%2E%2E/%2E%2E/.env', '/assets/../../.env', '/assets/%2e%2e/%2e%2e/.env',
      '/..%2f.env', '/%2e%2e%2f.env', '/assets/..%2f..%2f.env', '/.env', '/%2eenv', '/%2e/.env', '//../.env', '/..\\.env', '/assets/..%5c..%5c.env',
      '/.git/config', '/%2e%2e/%2e%2e/%2e%2e/.env-static-test', '/../../../tmp/.env-static-test', '/%252e%252e/.env', '/%00.env', '/assets/%c0%ae%c0%ae/.env',
    ];
    const results = [];
    for (const a of attacks) {
      const r = await raw(P, 'GET', a);
      results.push({ a, status: r.status, leaked: r.body.toString().includes('FAKE-SECRET') });
    }
    check(results.every((r) => !r.leaked), `${attacks.length} 种穿越写法都读不到 .env / 点文件`, results.filter((r) => r.leaked));
    const plain = results.filter((r) => /\.env|\.git/.test(decodeURIComponentSafe(r.a)) && !r.a.includes('%25'));
    check(plain.every((r) => r.status === 404), '含 .. 或点文件的路径直接 404', results.map((r) => `${r.a} ${r.status}`).join('  '));

    console.log('\n安全响应头');
    const csp = idx.headers['content-security-policy'] || '';
    check(idx.headers['x-content-type-options'] === 'nosniff' && idx.headers['referrer-policy'] === 'no-referrer' && idx.headers['cross-origin-opener-policy'] === 'same-origin',
      'nosniff、Referrer-Policy no-referrer、COOP same-origin', { xcto: idx.headers['x-content-type-options'], rp: idx.headers['referrer-policy'], coop: idx.headers['cross-origin-opener-policy'] });
    check(/default-src 'self'/.test(csp) && /worker-src 'self' blob:/.test(csp) && /img-src 'self' blob: data:/.test(csp) && /object-src 'none'/.test(csp) && /frame-ancestors 'none'/.test(csp) && !/unsafe-eval/.test(csp),
      'HTML 带 CSP（允许 blob: Worker 与图片，禁止 eval、object、被嵌入）', csp);
    check(js.headers['x-content-type-options'] === 'nosniff', '静态资源也带 nosniff');
    const health = await raw(P, 'GET', '/api/health');
    check(health.status === 200 && health.headers['x-content-type-options'] === 'nosniff' && health.headers['referrer-policy'] === 'no-referrer', 'API 响应同样带安全头', health.status);

    console.log('\n限流与日志');
    for (let i = 0; i < 30; i++) await raw(P, 'GET', `/assets/${jsName}`);
    const h2 = await raw(P, 'GET', '/api/health');
    check(h2.status === 200, '30 个静态请求之后 /api/health 仍 200（静态请求不占 API 的桶，API 桶容量设为 3）', h2.status);
    const lines = s.out.trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } });
    const st = lines.filter((l) => l && l.path === '(static)');
    const allowed = new Set(['t', 'id', 'method', 'path', 'status', 'ms', 'bytesIn', 'bytesOut', 'note']);
    check(lines.every(Boolean) && st.length > 30 && st.every((l) => Object.keys(l).every((k) => allowed.has(k))), `静态请求每个一行 JSON，字段同 API（${st.length} 行，路径一律记成 (static)）`);
    check(!s.out.includes('FAKE-SECRET') && !s.out.includes('.env'), '日志里没有请求的具体路径（穿越尝试也不记原文）');
  }
  await stop(s);

  {
    const q = await startServer({ XH_STATIC_DIR: www, XH_LOG_STATIC: '0' });
    await raw(q.port, 'GET', '/');
    await raw(q.port, 'GET', '/api/health');
    await new Promise((r) => setTimeout(r, 100));
    check(!q.out.includes('"(static)"') && q.out.includes('"/api/health"'), 'XH_LOG_STATIC=0：不记静态请求，API 照记');
    await stop(q);
  }
  {
    const n = await startServer({ XH_STATIC_DIR: join(work, 'no-such-dir') });
    const r = await raw(n.port, 'GET', '/');
    check(r.status === 404 && JSON.parse(r.body).error.code === 'not_found' && /只提供 \/api/.test(n.out) && /"static":"off"/.test(n.out), '静态目录不存在：启动日志说明只提供 API，/ → 404', r.status);
    await stop(n);
  }

  // ===== CSP 之下的完整修图流程 =====
  console.log('\nCSP 之下完整跑一遍（Playwright）');
  let chromium = null;
  try { ({ chromium } = require('playwright')); } catch { /* 没有 playwright 时跳过 */ }
  if (!chromium || !existsSync(join(www, 'samples/sample.jpg'))) {
    console.log('  （没有 playwright 或示例照片，跳过浏览器部分）');
  } else {
    const s2 = await startServer({ XH_STATIC_DIR: www, XH_LOG_STATIC: '0' });
    // 强制软件渲染时毛玻璃模糊会把截图拖到超时（Chromium 自身的行为，见 docs/验收/20261115-导出卡死修复/验收记录.md 第 8 节），启动器给页面注入关掉它的样式
    const { launchSoftGpu } = require('../e2e/lib/soft-gpu.cjs');
    const browser = await launchSoftGpu(chromium, { args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
    const errors = [];
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });
      const page = await ctx.newPage();
      page.on('console', (m) => { if (m.type() === 'error' || /Content.Security.Policy/i.test(m.text())) errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript(() => {
        window.__csp = [];
        document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
      });
      const resp = await page.goto(`http://127.0.0.1:${s2.port}/`);
      check(!!resp && (resp.headers()['content-security-policy'] || '').includes("default-src 'self'"), '页面带着 CSP 打开');
      await page.waitForSelector('.intro');
      await page.keyboard.press('Shift');
      await page.waitForSelector('.intro', { state: 'detached' });
      await page.getByRole('button', { name: '用示例看看' }).click();
      await page.waitForFunction(() => document.querySelector('.app.is-ready') && window.__xh && window.__xh.settled && document.querySelector('canvas[data-layer="after"]'), null, { timeout: 180000, polling: 300 });
      const info = await page.evaluate(() => ({ mode: window.__xh.analyzer.mode, size: window.__xh.size, q: window.__xh.quality }));
      check(info.mode === 'worker', '分析 Worker（Blob URL）在 CSP 下正常建起来，没有退回主线程', info);
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await page.keyboard.press('3');
      await page.keyboard.press(']');
      await page.waitForTimeout(500);
      const look = await page.locator('.look.is-on .look-name').textContent();
      check(look === '胶片', '换风格、调强度正常', look);
      await page.getByRole('button', { name: '修图单' }).click();
      await page.waitForSelector('.sheet');
      await page.keyboard.press('Escape');
      await page.keyboard.press('e');
      await page.waitForSelector('.export-go');
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.locator('.export-go').click()]);
      const file = await dl.path();
      const buf = readFileSync(file);
      check(buf[0] === 0xff && buf[1] === 0xd8 && buf.length > 50000, `导出 JPEG 正常（${(buf.length / 1024).toFixed(0)} KB，${dl.suggestedFilename()}）`);
      await page.screenshot({ path: join(work, 'CSP-成片.png') });
      const csp = await page.evaluate(() => window.__csp);
      check(csp.length === 0 && errors.length === 0, '全程没有 CSP 违规、console 无 error', { csp, errors: errors.slice(0, 5) });
    } catch (e) {
      check(false, '浏览器流程', String(e));
    } finally {
      await browser.close();
      await stop(s2);
    }
  }

  rmSync(join(root, 'tmp', '.env-static-test'), { force: true });
  console.log(`\n${pass} 项通过，${fail} 项未通过`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }
