// 质检验收（npm run test:qc）：在无头 Chromium 里直接调引擎（不经界面），对构造的输入断言质检结果。
//   样片 + 默认参数 → ok；样片 + 强度与滑杆拉满 → 出现与参数有关的提醒；纯色图、无脸风景 → no-face；
//   极暗图 → underexposed；大片过曝 → overexposed；人脸很小 → face-small 或 no-face；
//   再走一遍界面：样片出片后 window.__xh.report.qc 为 ok。
// 需要 apps/web/public/samples/sample.jpg。
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { build } = require('esbuild');
const { chromium } = require('playwright');
const { loadSample, sampleDataUrl } = require('../e2e/lib/sample.cjs');

const root = join(__dirname, '../..');
const sample = join(root, 'tests/fixtures/sample.jpg');
const ORIGIN = 'http://qc.local';
const LAUNCH = { args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'], env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } };
let failures = 0;
function check(ok, what, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}

const ENTRY = `
import * as E from '@xinghui/engine';
window.XH = E;
`;

const PAGE = async () => {
  const E = window.XH;
  const bm0 = await createImageBitmap(await (await fetch('/sample.jpg')).blob());
  /** 画一张 w×h 的图（draw 回调自己画），返回 RGBA */
  const make = (w, h, draw) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true });
    draw(x, w, h);
    return x.getImageData(0, 0, w, h).data;
  };
  const fit = (w, h, e) => { const s = Math.min(1, e / Math.max(w, h)); return [Math.round(w * s), Math.round(h * s)]; };
  const [sw, sh] = fit(bm0.width, bm0.height, 1024);
  const run = async (name, rgba, w, h, params) => {
    const { analysis } = await E.analyzePreview(rgba, w, h);
    const s = E.createSessionFromAnalysis(analysis);
    try {
      s.measure();
      await s.verify();
      const out = [];
      for (const p of params) {
        const qc = s.updateQc(p.params);
        out.push({ name: `${name} · ${p.label}`, qc, report: { hasFace: s.report.hasFace, textureKept: s.report.textureKept, spots: s.report.blemishesRemoved } });
      }
      return out;
    } finally { s.dispose(); }
  };
  const DEF = { label: '默认参数', params: { look: 'toukou', strength: 0.7, even: 0.7, blemish: 1, light: 0.6, glow: 0.3 } };
  const MAX = (look) => ({ label: `拉满（${look}）`, params: { look, strength: 1, even: 1, blemish: 1, light: 1, glow: 1 } });
  const res = [];
  const S = make(sw, sh, (x, w, h) => x.drawImage(bm0, 0, 0, w, h));
  res.push(...await run('样片', S.slice(), sw, sh, [DEF, MAX('toukou'), MAX('film'), MAX('shitsukan'), MAX('genshoku')]));
  res.push(...await run('纯色图', make(800, 600, (x, w, h) => { x.fillStyle = '#8a8580'; x.fillRect(0, 0, w, h); }), 800, 600, [DEF]));
  res.push(...await run('无脸风景', make(1024, 683, (x, w, h) => {
    const g = x.createLinearGradient(0, 0, 0, h * 0.6); g.addColorStop(0, '#5d8fd6'); g.addColorStop(1, '#cfe3f5');
    x.fillStyle = g; x.fillRect(0, 0, w, h * 0.6);
    x.fillStyle = '#3f6e2c'; x.fillRect(0, h * 0.6, w, h * 0.4);
    for (let i = 0; i < 4000; i++) { x.fillStyle = `rgba(${30 + Math.random() * 60},${80 + Math.random() * 60},${20 + Math.random() * 30},.6)`; x.fillRect(Math.random() * w, h * 0.6 + Math.random() * h * 0.4, 3, 3); }
  }), 1024, 683, [DEF]));
  const dark = S.slice(); for (let i = 0; i < dark.length; i += 4) { dark[i] *= 0.06; dark[i + 1] *= 0.06; dark[i + 2] *= 0.06; }
  res.push(...await run('极暗', dark, sw, sh, [DEF]));
  const bright = S.slice(); for (let i = 0; i < bright.length; i += 4) { bright[i] = Math.min(255, bright[i] * 2.4); bright[i + 1] = Math.min(255, bright[i + 1] * 2.4); bright[i + 2] = Math.min(255, bright[i + 2] * 2.4); }
  res.push(...await run('过曝', bright, sw, sh, [DEF]));
  res.push(...await run('人脸很小', make(1600, 1200, (x, w, h) => { x.fillStyle = '#7d8590'; x.fillRect(0, 0, w, h); x.drawImage(bm0, 700, 450, 150, 200); }), 1600, 1200, [DEF]));
  return res;
};

(async () => {
  if (!existsSync(sample)) { console.log('没有示例照片，跳过。'); process.exit(0); }
  const js = (await build({
    stdin: { contents: ENTRY, resolveDir: root, loader: 'ts' }, bundle: true, format: 'iife', write: false, target: 'es2022', logLevel: 'silent',
    alias: { '@xinghui/engine': join(root, 'packages/engine/src/index.ts'), '@xinghui/recipe': join(root, 'packages/recipe/src/index.ts') },
  })).outputFiles[0].text;
  const browser = await chromium.launch(LAUNCH);
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.error('[页面异常]', e.message));
    await page.route(`${ORIGIN}/**`, (r) => {
      const n = new URL(r.request().url()).pathname;
      if (n === '/sample.jpg') return r.fulfill({ path: sample, contentType: 'image/jpeg' });
      return r.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' });
    });
    await page.goto(`${ORIGIN}/`);
    await page.addScriptTag({ content: js });
    const res = await page.evaluate(PAGE);
    for (const r of res) console.log(`  ${r.name}：${r.qc.level} ${r.qc.reasons.map((x) => `${x.code}${x.value !== undefined ? `(${typeof x.value === 'number' ? x.value.toFixed(3) : x.value})` : ''}`).join(' ') || ''}  ${JSON.stringify(r.report)}`);
    const get = (n) => res.find((r) => r.name === n).qc;
    const has = (n, code) => get(n).reasons.some((x) => x.code === code);
    console.log();
    check(get('样片 · 默认参数').level === 'ok', '样片 + 默认参数：ok', JSON.stringify(get('样片 · 默认参数').reasons));
    const maxed = res.filter((r) => r.name.startsWith('样片 · 拉满'));
    check(maxed.some((r) => r.qc.reasons.some((x) => /^skin-/.test(x.code))), '样片 + 强度与滑杆拉满：至少一个风格出现肤色/亮度变化的提醒', maxed.map((r) => `${r.name}：${r.qc.reasons.map((x) => x.code).join(',') || 'ok'}`).join('；'));
    check(has('纯色图 · 默认参数', 'no-face'), '纯色图：no-face');
    check(has('无脸风景 · 默认参数', 'no-face'), '无脸风景：no-face');
    check(has('极暗 · 默认参数', 'underexposed'), '极暗：underexposed');
    check(has('过曝 · 默认参数', 'overexposed'), '过曝：overexposed');
    check(has('人脸很小 · 默认参数', 'face-small') || has('人脸很小 · 默认参数', 'no-face'), '人脸很小：face-small 或 no-face', JSON.stringify(get('人脸很小 · 默认参数').reasons.map((x) => x.code)));

    // 界面：样片出片后 report.qc 为 ok（规则配方的参数）
    execFileSync(process.execPath, [join(root, 'scripts/build-preview.cjs')], { env: { ...process.env, XH_SAMPLE: sample }, stdio: 'ignore' });
    const ui = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await ui.route('http://qcui.local/**', (r) => r.fulfill({ path: join(root, 'dist-preview/星绘本地预览.html'), contentType: 'text/html; charset=utf-8' }));
    await ui.goto('http://qcui.local/?tier=low');
    await ui.waitForSelector('.intro');
    await ui.keyboard.press('Shift');
    await ui.waitForSelector('.intro', { state: 'detached' });
    await loadSample(ui);
    const qc = await (await ui.waitForFunction(() => window.__xh.settled && window.__xh.report && window.__xh.report.qc ? window.__xh.report.qc : null, null, { timeout: 240000, polling: 500 })).jsonValue();
    await ui.waitForTimeout(1500);
    const qc2 = await ui.evaluate(() => window.__xh.report.qc);
    check(qc2.level === 'ok', '界面：样片出片后 window.__xh.report.qc 为 ok', JSON.stringify(qc2));
    void qc;
  } finally {
    await browser.close();
  }
  console.log(`\n${failures ? `失败 ${failures} 项` : '全部通过'}`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
