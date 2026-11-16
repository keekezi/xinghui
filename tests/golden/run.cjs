// 对照测试：WebGL2 匀肤着色器的输出必须与 Python 参考实现逐像素一致。
// 用法：先 npm run golden:ref 生成输入与参考输出（*.bin），再 npm run test:golden。
// 通过条件：PSNR ≥ 80 dB 且最大绝对误差 < 1e-4。不通过时退出码为 1。
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { build } = require('esbuild');
const { chromium } = require('playwright');

const here = __dirname;

(async () => {
  if (!existsSync(join(here, 'ref.bin'))) {
    console.error('缺少参考数据：请先运行 npm run golden:ref');
    process.exit(1);
  }
  const meta = JSON.parse(readFileSync(join(here, 'meta.json'), 'utf8'));
  const bundle = await build({
    entryPoints: [join(here, '../../packages/engine/src/index.ts')],
    bundle: true, format: 'iife', globalName: 'XH', write: false, target: 'es2022',
  });
  const browser = await chromium.launch();
  let result;
  try {
    const page = await browser.newPage();
    await page.route('http://golden.local/**', (route) => {
      const name = new URL(route.request().url()).pathname.slice(1);
      if (name === '') return route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' });
      return route.fulfill({ path: join(here, name) });
    });
    await page.goto('http://golden.local/');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    result = await page.evaluate(async (m) => {
      const f32 = async (u) => new Float32Array(await (await fetch(u)).arrayBuffer());
      const [O, skin, ref] = await Promise.all([f32('/O.bin'), f32('/skin.bin'), f32('/ref.bin')]);
      const N = m.N;
      const rgba = new Float32Array(N * N * 4);
      for (let i = 0; i < N * N; i++) {
        rgba[4 * i] = O[3 * i]; rgba[4 * i + 1] = O[3 * i + 1]; rgba[4 * i + 2] = O[3 * i + 2]; rgba[4 * i + 3] = skin[i];
      }
      const canvas = document.createElement('canvas');
      canvas.width = N; canvas.height = N;
      const out = XH.evenSkin(new XH.GLContext(canvas), rgba, N, N, { iod: m.iod, kLuma: m.k, kChroma: m.kc });
      let se = 0, mx = 0;
      for (let i = 0; i < N * N; i++) for (let c = 0; c < 3; c++) {
        const d = out[4 * i + c] - ref[3 * i + c];
        se += d * d; mx = Math.max(mx, Math.abs(d));
      }
      return { psnr: 10 * Math.log10(1 / (se / (N * N * 3))), maxAbs: mx };
    }, meta);
  } finally {
    await browser.close();
  }
  const ok = result.psnr >= 80 && result.maxAbs < 1e-4;
  console.log(`匀肤对照  PSNR ${result.psnr.toFixed(1)} dB  最大误差 ${result.maxAbs.toExponential(2)}  ${ok ? '通过' : '未通过'}`);
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
