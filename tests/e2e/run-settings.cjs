// 设置窗口与「模型精修」入口的冒烟验收（node tests/e2e/run-settings.cjs）：
//   起一个本地假服务端（按 apps/web/src/api.ts 的约定假装 /api/health、/api/admin/config、/api/admin/test、/api/retouch），
//   同时托管前端构建产物，用 Playwright 把两个界面走一遍，两套主题各截图。
//   设置：两张生图卡 → 改模型名保存（补丁只含改动字段、不带没改的密钥）→ 测试连接 → 校验 → 填 / 清除密钥 → 关闭前确认
//         → 切外观 → 关于 → 令牌错误时出现令牌输入框 → 没开放网页配置的说明 → Tab 不跑出窗口
//   模型精修（原「AI 生图」面板已并入模型修图）：顶栏与命令面板改名 → 一步转模型精修 → 一键改造里找得到原方案 → 没配置时跳设置。
//   模型修图的完整流程在 tests/e2e/run-mretouch.cjs。
// 构建：默认用同一份 vite 配置构建到 tmp/settings-e2e/dist（不碰 apps/web/dist，别人同时构建也不打架）；
//       XH_DIST=apps/web/dist 可以直接用已有的构建产物（npm run build 之后）。
// 截图写到 docs/验收/20261115-设置与AI生图/截图/。
const { execSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, statSync } = require('node:fs');
const http = require('node:http');
const { extname, join, normalize } = require('node:path');
const zlib = require('node:zlib');
const { chromium } = require('playwright');
const { sampleDataUrl } = require('./lib/sample.cjs');

const root = join(__dirname, '../..');
const shots = join(root, 'docs/验收/20261115-设置与AI生图/截图');
const dist = process.env.XH_DIST ? join(root, process.env.XH_DIST) : join(root, 'tmp/settings-e2e/dist');
// 渲染方式：Linux（通常没有显卡）和其它验收脚本一样强制软件渲染，修图引擎才跑得起来；Windows / macOS 用浏览器默认的方式。
// 强制软件渲染时带模糊遮罩的截图很慢（每张几秒），在 Windows 上「影楼」主题下的截图还会一直等不到（不开任何窗口的页面也这样），
// 所以那两个平台默认不强制。XH_SOFT_GL=1 强制软件渲染，XH_SOFT_GL=0 强制不用。
const softGl = process.env.XH_SOFT_GL ? process.env.XH_SOFT_GL === '1' : process.platform === 'linux';
const LAUNCH = { args: softGl ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'] : [], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } };
const TOKEN = 'e2e-admin-token';

let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}

// ———— 一张用 Node 生成的小 PNG（斜向渐变，肉眼能和原片分开） ————
function png(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      const i = row + 1 + x * 3;
      raw[i] = Math.round(60 + 180 * (x / w));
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

// ———— 假服务端 ————
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.wasm': 'application/wasm' };
function freshState() {
  return {
    /** open 不要令牌；token 要令牌；disabled 没开放 */
    admin: 'open',
    imageConfigured: true,
    retouchDelay: 1000,
    keys: { primary: 'sk-primary-secret-abcd', backup: '', vision: '' },
    cfg: {
      vision: { base: 'https://vision.example/v1', model: 'vision-mini' },
      image: {
        active: 'primary', fallback: false,
        providers: [
          { id: 'primary', label: '主用模型', base: 'https://sub.fatesage.cn/v1', model: 'gpt-image-2.6-sunburst', enabled: true },
          { id: 'backup', label: 'Seedream（备用）', base: '', model: '', enabled: false },
        ],
      },
      timeouts: { imageMs: 300000, adviceMs: 20000 },
    },
    patches: [], tests: [], retouches: [], aborted: 0,
  };
}
let S = freshState();
const tail = (k) => (k ? k.slice(-4) : '');
function publicConfig() {
  return {
    vision: { ...S.cfg.vision, keySet: !!S.keys.vision, keyTail: tail(S.keys.vision) },
    image: { active: S.cfg.image.active, fallback: S.cfg.image.fallback, providers: S.cfg.image.providers.map((p) => ({ ...p, keySet: !!S.keys[p.id], keyTail: tail(S.keys[p.id]) })) },
    timeouts: S.cfg.timeouts,
    file: '/srv/xinghui/data/config.json',
  };
}
function applyPatch(p) {
  if (p.vision) {
    if ('key' in p.vision) S.keys.vision = p.vision.key || '';
    for (const k of ['base', 'model']) if (k in p.vision) S.cfg.vision[k] = p.vision[k];
  }
  if (p.image) {
    if ('active' in p.image) S.cfg.image.active = p.image.active;
    if ('fallback' in p.image) S.cfg.image.fallback = p.image.fallback;
    for (const it of p.image.providers || []) {
      const cur = S.cfg.image.providers.find((x) => x.id === it.id);
      if (!cur) continue;
      if ('key' in it) S.keys[it.id] = it.key || '';
      for (const k of ['label', 'base', 'model', 'enabled']) if (k in it) cur[k] = it[k];
    }
  }
  if (p.timeouts) Object.assign(S.cfg.timeouts, p.timeouts);
}
const send = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const fail = (res, status, code, message, detail) => send(res, status, { error: { code, message, detail } });
const readBody = (req) => new Promise((resolve) => { const parts = []; req.on('data', (c) => parts.push(c)); req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { resolve({}); } }); });
function adminGate(req, res) {
  if (S.admin === 'disabled') { fail(res, 403, 'admin_disabled', '没有开放网页配置'); return false; }
  if (S.admin === 'token') {
    const t = req.headers['x-admin-token'];
    if (!t) { fail(res, 401, 'admin_token_required', '需要管理令牌'); return false; }
    if (t !== TOKEN) { fail(res, 401, 'admin_token_invalid', '管理令牌不对'); return false; }
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  if (path === '/api/health') {
    const ps = S.cfg.image.providers;
    return send(res, 200, {
      ok: true, version: '9.9.9-e2e', keyConfigured: !!S.keys.vision, models: { vision: S.cfg.vision.model, image: ps[0].model },
      image: { configured: S.imageConfigured, active: S.cfg.image.active, fallback: S.cfg.image.fallback, providers: ps.map((p) => ({ id: p.id, label: p.label, model: p.model, enabled: p.enabled })), tiers: ['1k', '2k', '4k'] },
      admin: { open: S.admin !== 'disabled', tokenRequired: S.admin === 'token' },
    });
  }
  if (path === '/api/admin/config') {
    if (!adminGate(req, res)) return;
    if (req.method === 'POST') {
      const patch = await readBody(req);
      S.patches.push(patch);
      const bad = (patch.image?.providers || []).find((p) => typeof p.model === 'string' && p.model.includes('坏'));
      if (bad) return fail(res, 400, 'bad_config', '备用模型的模型名里有不能用的字符', `image.providers.${bad.id}.model`);
      applyPatch(patch);
    }
    return send(res, 200, publicConfig());
  }
  if (path === '/api/admin/test') {
    if (!adminGate(req, res)) return;
    const body = await readBody(req);
    S.tests.push(body);
    const models = ['gpt-image-2.6-sunburst', 'gpt-image-2', 'doubao-seedream-4-0', 'vision-mini'];
    const model = body.target === 'vision' ? S.cfg.vision.model : S.cfg.image.providers.find((p) => p.id === body.providerId)?.model;
    return send(res, 200, { ok: true, ms: 137, modelFound: models.includes(model), models, detail: null });
  }
  if (path === '/api/retouch') {
    const body = await readBody(req);
    S.retouches.push(body);
    let closed = false;
    res.on('close', () => { if (!res.writableEnded) { closed = true; S.aborted++; } });
    await new Promise((r) => setTimeout(r, S.retouchDelay));
    if (closed) return;
    // 假装是「固定出小图、比例只大致对」的上游：长边 320，短边故意多给 3 像素，前端应当裁到精确比例
    const r = body.ratio && body.ratio.w > 0 && body.ratio.h > 0 ? body.ratio.w / body.ratio.h : 0.75;
    const w = r >= 1 ? 320 : Math.round(320 * r) + 3, h = r >= 1 ? Math.round(320 / r) + 3 : 320;
    return send(res, 200, { image: `data:image/png;base64,${png(w, h).toString('base64')}`, width: w, height: h, model: 'gpt-image-2.6-sunburst', provider: 'primary', fallback: false, ms: S.retouchDelay });
  }
  if (path.startsWith('/api/')) return fail(res, 404, 'not_found', '没有这个接口');
  // 静态文件
  let file = normalize(join(dist, decodeURIComponent(path)));
  if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, 'index.html');
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(readFileSync(file));
});

// ———— 页面里的小动作 ————
async function skipIntro(page) {
  try { await page.waitForSelector('.intro', { timeout: 4000 }); } catch { return; }
  await page.keyboard.press('Shift');
  await page.waitForSelector('.intro', { state: 'detached', timeout: 15000 }).catch(() => {});
}
const openSettings = (page, tab = 'models') => page.evaluate((t) => window.__xhShell.openSettings(t), tab);
const provider = (page, id) => page.locator(`.set-card[data-provider="${id}"]`);
const field = (page, id, label) => provider(page, id).locator('.set-field', { hasText: label }).locator('input');
const lastPatch = () => S.patches[S.patches.length - 1];
/** 界面上的尺寸用窄不换行空格（1280 × 1707 不折行），比较前换成普通空格 */
const plain = (t) => t.replace(/[  ]/g, ' ');
const shot = (page, name) => page.screenshot({ path: join(shots, name), timeout: 120000 });
/** 等动效走完再截图 */
const settle = (page, ms = 700) => page.waitForTimeout(ms);

async function settingsFlow(page, base) {
  console.log('\n设置窗口');
  await page.goto(`${base}/?theme=darkroom`);
  await skipIntro(page);
  check(await page.evaluate(() => typeof window.__xhShell?.openSettings === 'function' && typeof window.__xhShell?.openAiGen === 'function'), 'window.__xhShell 上有 openSettings / openAiGen（模型精修的别名）');

  await openSettings(page);
  await page.waitForSelector('.set-dialog');
  await page.waitForSelector('.set-card[data-provider="primary"]');
  check(await page.locator('.set-cards .set-card').count() === 2, '看到两张生图卡（主用、备用）');
  check((await field(page, 'backup', '名称').inputValue()) === 'Seedream（备用）', '备用卡默认名是「Seedream（备用）」');
  check(await page.evaluate(() => document.querySelector('.set-dialog').contains(document.activeElement)), '打开后焦点在窗口里');
  check((await provider(page, 'primary').locator('.set-field-aside').last().innerText()).includes('abcd'), '已存的密钥只显示末四位', await provider(page, 'primary').locator('.set-field-aside').last().innerText());
  check((await field(page, 'primary', '密钥').inputValue()) === '', '密钥输入框是空的（浏览器拿不到密钥）');
  check(await page.locator('.set-save').isDisabled(), '没有改动时「保存」是灰的');
  // 页脚只写文件名和「保存在服务器上」，完整的服务器路径只放在悬停提示里
  const footNote = page.locator('.set-foot-note p').first();
  const footText = await footNote.innerText();
  check(footText.includes('config.json') && footText.includes('保存在服务器上') && !footText.includes('/srv/xinghui'), '页脚只显示配置文件名，不显示服务器上的完整路径', footText);
  check(((await footNote.getAttribute('title')) || '').includes('/srv/xinghui/data/config.json'), '完整路径在悬停提示（title）里');
  check(await page.locator('.set-switch-row.is-disabled', { hasText: '主用失败时自动换备用' }).count() === 1, '备用没配好时「自动换备用」置灰并说明原因', await page.locator('.set-switch-row', { hasText: '主用失败时自动换备用' }).locator('small').innerText());
  await settle(page);
  await shot(page, '设置-模型与密钥-暗房.png');

  // 改模型名 → 保存：补丁只含改动字段
  await field(page, 'primary', '模型名').fill('gpt-image-2');
  check(await page.locator('.set-bar.is-dirty').count() === 1, '改了以后底栏提示有未保存的改动');
  await page.locator('.set-save').click();
  await page.waitForSelector('.set-bar-status .is-ok');
  check(JSON.stringify(lastPatch()) === JSON.stringify({ image: { providers: [{ id: 'primary', model: 'gpt-image-2' }] } }), '保存的补丁只含改动的字段、不带密钥', JSON.stringify(lastPatch()));
  check(await page.locator('.set-save').isDisabled(), '保存后表单回到「没有改动」');
  check((await page.locator('.set-bar-status').innerText()).includes('已保存，立即生效'), '保存后底栏写「已保存，立即生效」');
  check(await page.locator('.toast', { hasText: '已保存，立即生效' }).count() === 1, '同时弹出提示条 toast');

  // 测试连接
  await provider(page, 'primary').locator('.set-test-btn').click();
  await provider(page, 'primary').locator('.set-test').waitFor();
  const line = await provider(page, 'primary').locator('.set-test').innerText();
  check(line.includes('连通') && line.includes('137') && line.includes('有「gpt-image-2」'), '测试连接显示连通、耗时、模型在列表里', line.replace(/\s+/g, ' '));
  check(await provider(page, 'primary').locator('datalist option').count() === 4, '测试后模型名有候选列表');
  check(S.tests.length === 1 && S.tests[0].target === 'image' && S.tests[0].providerId === 'primary', '测试请求带对了 target / providerId');

  // 有改动时测试 = 先保存再测试
  await field(page, 'primary', '模型名').fill('不存在的模型');
  check((await provider(page, 'primary').locator('.set-test-btn').innerText()).includes('保存并测试'), '有未保存改动时按钮变成「保存并测试」');
  const before = S.patches.length;
  await provider(page, 'primary').locator('.set-test-btn').click();
  await provider(page, 'primary').locator('.set-test.is-warn').waitFor();
  check(S.patches.length === before + 1 && S.tests.length === 2, '先保存了改动，再发的测试');
  check((await provider(page, 'primary').locator('.set-test').innerText()).includes('没有「不存在的模型」'), '模型不在上游列表里时如实说明');
  await field(page, 'primary', '模型名').fill('gpt-image-2.6-sunburst');
  await page.locator('.set-save').click();
  await page.waitForSelector('.set-bar:not(.is-dirty)');

  // 校验
  await field(page, 'primary', '接口地址').fill('ftp://bad');
  check(await provider(page, 'primary').locator('.set-field.is-error', { hasText: 'http' }).count() === 1, '接口地址不是 http(s) 开头时报错');
  await page.locator('.set-field', { hasText: '生图超时' }).locator('input').fill('5');
  check(await page.locator('.set-field.is-error', { hasText: '生图超时' }).count() === 1, '生图超时小于 10 秒时报错');
  const n = S.patches.length;
  await page.locator('.set-save').click();
  await page.waitForTimeout(300);
  check(S.patches.length === n, '有校验错误时不提交');
  await page.locator('.set-bar .btn', { hasText: '放弃改动' }).click();
  check((await field(page, 'primary', '接口地址').inputValue()) === 'https://sub.fatesage.cn/v1' && await page.locator('.set-save').isDisabled(), '「放弃改动」恢复成服务器上的值');

  // 备用：填地址、模型、密钥、启用 → 补丁里有新密钥
  await field(page, 'backup', '接口地址').fill('https://ark.example/api/v3');
  await field(page, 'backup', '模型名').fill('doubao-seedream-4-0');
  await field(page, 'backup', '密钥').fill('sk-seedream-9z8y');
  await provider(page, 'backup').locator('.set-switch').click();
  await page.locator('.set-save').click();
  await page.waitForSelector('.set-bar:not(.is-dirty) .is-ok');
  check(JSON.stringify(lastPatch()) === JSON.stringify({ image: { providers: [{ id: 'backup', key: 'sk-seedream-9z8y', base: 'https://ark.example/api/v3', model: 'doubao-seedream-4-0', enabled: true }] } }), '备用卡的补丁带新密钥和改动字段', JSON.stringify(lastPatch()));
  check((await provider(page, 'backup').locator('.set-field-aside').last().innerText()).includes('9z8y') && (await field(page, 'backup', '密钥').inputValue()) === '', '保存后密钥框清空，只显示末四位');
  check(await page.locator('.set-switch-row.is-disabled', { hasText: '主用失败时自动换备用' }).count() === 0, '备用配好后「自动换备用」可以打开');
  await page.locator('.set-switch-row', { hasText: '主用失败时自动换备用' }).locator('.set-switch').click();
  await page.locator('.set-route .seg button', { hasText: 'Seedream' }).click();
  await page.locator('.set-save').click();
  await page.waitForSelector('.set-bar:not(.is-dirty) .is-ok');
  check(JSON.stringify(lastPatch()) === JSON.stringify({ image: { active: 'backup', fallback: true } }), '主用模型、自动切换的补丁', JSON.stringify(lastPatch()));

  // 服务端 bad_config：中文说明显示在对应卡片
  await field(page, 'backup', '模型名').fill('坏模型');
  await page.locator('.set-save').click();
  await provider(page, 'backup').locator('.set-area-error').waitFor();
  check((await provider(page, 'backup').locator('.set-area-error').innerText()).includes('不能用的字符'), 'bad_config 的中文说明显示在备用卡上');
  await page.locator('.set-bar .btn', { hasText: '放弃改动' }).click();

  // 清除密钥：二次确认
  await provider(page, 'backup').locator('.set-link', { hasText: '清除密钥' }).click();
  check(await provider(page, 'backup').locator('.set-confirm').count() === 1 && await page.locator('.set-save').isDisabled(), '清除密钥先问一次，还没有变成改动');
  await provider(page, 'backup').locator('.set-confirm .set-link', { hasText: /^清除$/ }).click();
  await page.locator('.set-save').click();
  await page.waitForSelector('.set-bar:not(.is-dirty) .is-ok');
  check(JSON.stringify(lastPatch()) === JSON.stringify({ image: { providers: [{ id: 'backup', key: null }] } }), '清除密钥的补丁是 key: null', JSON.stringify(lastPatch()));

  // 视觉模型测试
  await provider(page, 'vision').locator('.set-test-btn').click();
  await provider(page, 'vision').locator('.set-test.is-ok').waitFor();
  check(S.tests[S.tests.length - 1].target === 'vision', '视觉模型的测试连接');

  // 有改动时关闭要确认
  await page.locator('.set-field', { hasText: 'AI 微调超时' }).locator('input').fill('30');
  await page.keyboard.press('Escape');
  check(await page.locator('.set-ask').count() === 1 && await page.locator('.set-dialog').count() === 1, '有未保存改动时按 Esc 先确认');
  await page.keyboard.press('Escape');
  check(await page.locator('.set-ask').count() === 0 && await page.locator('.set-dialog').count() === 1, '再按 Esc 收起确认，窗口还在');
  await page.mouse.click(5, 5);
  check(await page.locator('.set-ask').count() === 1, '点遮罩同样先确认');
  await page.locator('.set-ask-keep').click();

  // Tab 不跑出窗口
  let inside = true;
  for (let i = 0; i < 45; i++) {
    await page.keyboard.press(i % 9 === 8 ? 'Shift+Tab' : 'Tab');
    if (!(await page.evaluate(() => document.querySelector('.set-dialog').contains(document.activeElement)))) inside = false;
  }
  check(inside, '按 45 次 Tab，焦点一直在窗口里');

  // 外观（改动还在：切页签不丢）
  await page.locator('#set-tab-look').click();
  await page.locator('[data-theme-card="studio"]').click();
  check(await page.evaluate(() => document.documentElement.dataset.theme) === 'studio', '选「影楼」后 documentElement.dataset.theme = studio');
  await settle(page);
  await shot(page, '设置-外观-影楼.png');
  await page.locator('#set-tab-models').click();
  check((await page.locator('.set-field', { hasText: 'AI 微调超时' }).locator('input').inputValue()) === '30', '切到外观再回来，没保存的改动还在');
  await page.locator('.set-bar .btn', { hasText: '放弃改动' }).click();
  await settle(page);
  await shot(page, '设置-模型与密钥-影楼.png');
  await page.locator('#set-tab-look').click();
  await page.locator('[data-theme-card="darkroom"]').click();
  check(await page.evaluate(() => document.documentElement.dataset.theme) === 'darkroom', '选「暗房」后切回 darkroom');
  await settle(page);
  await shot(page, '设置-外观-暗房.png');

  // 关于
  await page.locator('#set-tab-about').click();
  await page.waitForSelector('.set-rows:not(.is-loading)');
  const about = await page.locator('.set-rows').innerText();
  check(about.includes('9.9.9-e2e') && about.includes('在线') && about.includes('已配置'), '关于：版本、在线、生图已配置', about.replace(/\s+/g, ' ').slice(0, 120));
  check((await page.locator('.set-privacy').innerText()).includes('本机浏览器'), '关于：隐私说明');
  await settle(page, 400);
  await shot(page, '设置-关于-暗房.png');

  // 没有改动时 Esc 直接关
  await page.keyboard.press('Escape');
  await page.waitForSelector('.set-dialog', { state: 'detached' });
  check(true, '没有改动时 Esc 直接关闭');

  // 令牌
  S.admin = 'token';
  await openSettings(page);
  await page.waitForSelector('.set-token input');
  check(true, '服务端要令牌时出现「管理令牌」输入框');
  check(await page.evaluate(() => document.activeElement === document.querySelector('.set-token input')), '焦点直接落在令牌输入框');
  check((await page.locator('.set-token input').getAttribute('type')) === 'password', '令牌是密码框');
  await page.locator('.set-token .set-eye').click();
  check((await page.locator('.set-token input').getAttribute('type')) === 'text', '点眼睛可以显示');
  await page.locator('.set-token input').fill('wrong');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.set-token .set-field.is-error');
  check((await page.locator('.set-token .set-field-note').innerText()).includes('不对'), '令牌错了：留在输入框并说明不对');
  await settle(page, 400);
  await shot(page, '设置-管理令牌-暗房.png');
  await page.locator('.set-token input').fill(TOKEN);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.set-card[data-provider="primary"]');
  check(true, '令牌对了以后进到表单');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.set-dialog', { state: 'detached' });

  // 没开放
  S.admin = 'disabled';
  await openSettings(page);
  await page.waitForSelector('.set-steps');
  check((await page.locator('.set-state').innerText()).includes('XH_ADMIN_TOKEN'), '没开放网页配置时说明怎么开（XH_ADMIN_TOKEN）');
  S.admin = 'open';
  await page.locator('.set-state .btn', { hasText: '重试' }).click();
  await page.waitForSelector('.set-card[data-provider="primary"]');
  check(true, '「重试」能重新读到配置');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.set-dialog', { state: 'detached' });
}

async function refineFlow(page, base) {
  // 原「AI 生图」面板已并入模型修图（docs/计划/模型修图方案.md 7.4）。这里只测新入口；模型修图的完整流程见 tests/e2e/run-mretouch.cjs
  console.log('\n模型精修入口（原「AI 生图」）');
  S = freshState();
  await page.goto(`${base}/?theme=darkroom`);
  await skipIntro(page);
  check(!(await page.locator('header.top').innerText()).includes('AI 生图'), '顶栏没有「AI 生图」字样');

  // 拖一张照片进去，等出片（引擎能用时是本机成片，用不了时自动进模型修图）
  await page.evaluate(async () => {
    const b = await (await fetch(window.__XH_SAMPLE__)).blob();
    const dt = new DataTransfer();
    dt.items.add(new File([b], '客片01.jpg', { type: 'image/jpeg' }));
    document.querySelector('.stage').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await page.waitForSelector('.app.is-ready', { timeout: 120000 });
  await page.waitForTimeout(800);
  const refine = page.locator('.top-refine');
  check(await refine.count() === 1 && (await refine.innerText()).includes('模型精修') && await refine.isEnabled(), '顶栏「模型精修」按钮在原来的位置、可以点');

  // 命令面板：「AI 生图」改名「模型精修」
  await page.keyboard.press('Control+k');
  await page.locator('.palette input').fill('AI 生图');
  check(!(await page.locator('.palette ul').innerText()).includes('AI 生图'), '命令面板里找不到「AI 生图」');
  await page.locator('.palette input').fill('模型精修');
  const names = await page.locator('.palette li > span').allInnerTexts();
  check(names.includes('模型精修'), '命令面板里有「模型精修」', names.join('、'));
  await page.keyboard.press('Escape');

  // 点一下：切到模型修图、档次精修、底图本机成片（引擎可用时）
  await refine.click();
  await page.waitForSelector('.mr-railbox .mr-rail', { timeout: 10000 });
  const st = await page.evaluate(() => ({ mode: window.__xhMr.state.mode, tier: window.__xhMr.state.spec.tier, base: window.__xhMr.state.spec.base, engine: !!document.querySelector('.mr-step-out .seg button:not(:disabled)') }));
  check(st.mode === 'model' && st.tier === 'refined', '「模型精修」切到模型修图、档次精修', JSON.stringify(st));
  check(await page.locator('.mr-tf, .mr-tfs').count() >= 0 && await page.locator('.mr-template .seg button', { hasText: '一键改造' }).count() === 1, '原来的一键方案在「一键改造」里');
  await page.locator('.mr-template .seg button', { hasText: '一键改造' }).click();
  await page.waitForTimeout(300);
  const tfText = await page.locator('.mr-rail').innerText();
  check(['影楼精修', '证件照', '换纯色背景', '日系清透', '去除路人与杂物', '服装去皱平整'].every((n) => tfText.includes(n)), '一键改造里能找到原来的方案（影楼精修、证件照、换纯色背景…）');
  await page.locator('.mr-template .seg button', { hasText: '品类修图' }).click();
  await settle(page);
  await shot(page, '模型精修-入口-暗房.png');
  // window.__xhShell.openAiGen 保留为「模型精修」的别名
  await page.locator('.mr-rail-switch .seg button', { hasText: '本机修图' }).click().catch(() => {});
  await page.evaluate(() => window.__xhShell.openAiGen());
  check(await page.evaluate(() => window.__xhMr.state.mode) === 'model', 'window.__xhShell.openAiGen() 等同于「模型精修」');

  // 生图没配置 → 栏里给「去配置生图模型」，点了打开设置的「模型与密钥」
  S.imageConfigured = false;
  await openSettings(page);
  await page.waitForSelector('.set-dialog');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.set-dialog', { state: 'detached' });
  await page.waitForSelector('.mr-why-act', { timeout: 10000 });
  check(await page.locator('.mr-go-one').isDisabled(), '生图没配置时不能提交，并提示去配置');
  await page.locator('.mr-why-act').click();
  await page.waitForSelector('.set-dialog');
  check(await page.locator('#set-tab-models[aria-selected="true"]').count() === 1, '「去配置生图模型」打开设置窗口的「模型与密钥」');
  S.imageConfigured = true;
  await page.keyboard.press('Escape');
  await page.waitForSelector('.set-dialog', { state: 'detached' });
  await page.waitForSelector('.mr-why-act', { state: 'detached', timeout: 10000 }).catch(() => {});
  check(await page.locator('.mr-why-act').count() === 0, '从设置回来后重新检查，提示消失');

  // 窄屏的设置窗口
  await page.setViewportSize({ width: 420, height: 860 });
  await openSettings(page);
  await page.waitForSelector('.set-card[data-provider="primary"]');
  await settle(page);
  await shot(page, '设置-窄屏-影楼.png');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 900 });
}

(async () => {
  mkdirSync(shots, { recursive: true });
  if (!process.env.XH_DIST) {
    console.log('构建前端（vite build → tmp/settings-e2e/dist）');
    execSync(`npx vite build --outDir "${dist}" --emptyOutDir --logLevel warn`, { cwd: join(root, 'apps/web'), stdio: 'inherit' });
  }
  if (!existsSync(join(dist, 'index.html'))) throw new Error(`没有构建产物：${dist}`);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch(LAUNCH);
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, locale: 'zh-CN' });
    const page = await ctx.newPage();
    await page.addInitScript((u) => { window.__XH_SAMPLE__ = u; }, sampleDataUrl);
    page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`[console] ${m.text()}`); });
    await settingsFlow(page, base);
    await refineFlow(page, base);
    check(errors.length === 0, '全程没有页面报错', errors.slice(0, 3).join(' | '));
  } catch (e) {
    failures++;
    console.error('\n脚本中断：', e);
    if (errors.length) console.error(errors.join('\n'));
  } finally {
    await browser.close();
    server.close();
    server.closeAllConnections?.();
  }
  console.log(failures ? `\n${failures} 项没过` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})();
