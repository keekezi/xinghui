// 管线端到端测试：在无头 Chromium 里对样片创建会话，输出四个风格的成片与对比图，并做断言。
// 用法：npm run check:pipeline（需要 NODE_PATH 指向含 esbuild、playwright 的 node_modules）
// 输出：tmp/成片/。断言失败时退出码为 1。
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { build } = require('esbuild');
const { chromium } = require('playwright');

const root = join(__dirname, '../..');
const engineSrc = join(root, 'packages/engine/src');
const sample = join(root, 'tmp/样片.jpg');
const outDir = join(root, 'tmp/成片');

/** 打包引擎；parse.ts / blemish.ts 已存在且导出齐全时一并打进来，否则用桩。 */
async function bundleEngine() {
  const tryBuild = async (extra) => {
    const contents = [`export * from './index';`, ...extra].join('\n');
    const r = await build({
      stdin: { contents, resolveDir: engineSrc, loader: 'ts', sourcefile: 'entry.ts' },
      bundle: true, format: 'iife', globalName: 'XH', write: false, target: 'es2022', logLevel: 'silent',
    });
    return r.outputFiles[0].text;
  };
  const parseLine = `export { heuristicParser } from './parse';`;
  const blemishLine = `export { detectSpots, healSpots } from './blemish';`;
  const hasParse = existsSync(join(engineSrc, 'parse.ts'));
  const hasBlemish = existsSync(join(engineSrc, 'blemish.ts'));
  const attempts = [
    hasParse && hasBlemish ? [parseLine, blemishLine] : null,
    hasParse ? [parseLine] : null,
    hasBlemish ? [blemishLine] : null,
    [],
  ].filter(Boolean);
  for (const extra of attempts) {
    try {
      return { code: await tryBuild(extra), realParser: extra.includes(parseLine), realBlemish: extra.includes(blemishLine) };
    } catch (e) {
      if (extra.length === 0) throw e;
    }
  }
}

(async () => {
  if (!existsSync(sample)) {
    console.log('没有找到测试样片 tmp/样片.jpg，跳过管线测试。');
    process.exit(0);
  }
  mkdirSync(outDir, { recursive: true });
  const { code, realParser, realBlemish } = await bundleEngine();
  console.log(`解析：${realParser ? '真解析器 heuristicParser（parse.ts）' : '桩（中心椭圆 × 肤色似然，固定瞳距）'}`);
  console.log(`祛瑕：${realBlemish ? '真祛瑕 detectSpots/healSpots（blemish.ts）' : '桩（不祛瑕）'}`);

  const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'] });
  let res;
  try {
    const page = await browser.newPage();
    page.on('console', (m) => { if (m.type() === 'error') console.error('[页面]', m.text()); });
    page.on('pageerror', (e) => console.error('[页面异常]', e.message));
    await page.route('http://pipeline.local/**', (route) => {
      const name = decodeURIComponent(new URL(route.request().url()).pathname.slice(1));
      if (name === '') return route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' });
      if (name === 'sample.jpg') return route.fulfill({ path: sample, contentType: 'image/jpeg' });
      return route.fulfill({ status: 404, body: '' });
    });
    await page.goto('http://pipeline.local/');
    await page.addScriptTag({ content: code });
    page.setDefaultTimeout(0);
    res = await page.evaluate(async ({ realParser, realBlemish }) => {
      const img = new Image();
      img.src = '/sample.jpg';
      await img.decode();

      // ---- 桩解析器：中心椭圆先验 × 肤色似然（log 色度接近椭圆内中位肤色、且不太暗），再平滑 ----
      const stubParser = {
        parse(rgba, w, h) {
          const cx = 0.5 * w, cy = 0.4 * h, ax = 0.27 * w, ay = 0.27 * h;
          const N = w * h, lr = new Float32Array(N), lb = new Float32Array(N), Y = new Float32Array(N), ell = new Float32Array(N);
          const dec = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
          const lut = new Float32Array(256).map((_, i) => dec(i));
          const inner = { lr: [], lb: [], Y: [] };
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const i = y * w + x, r = lut[rgba[4 * i]], g = lut[rgba[4 * i + 1]], b = lut[rgba[4 * i + 2]];
            lr[i] = Math.log((r + 1e-4) / (g + 1e-4)); lb[i] = Math.log((b + 1e-4) / (g + 1e-4));
            Y[i] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            const e = ((x - cx) / ax) ** 2 + ((y - cy) / ay) ** 2;
            const t = Math.min(1, Math.max(0, (e - 0.75) / 0.25));
            ell[i] = 1 - t * t * (3 - 2 * t);
            if (e < 0.35 && (i % 7 === 0)) { inner.lr.push(lr[i]); inner.lb.push(lb[i]); inner.Y.push(Y[i]); }
          }
          const med = (a) => a.sort((p, q) => p - q)[a.length >> 1];
          const mlr = med(inner.lr), mlb = med(inner.lb), mY = med(inner.Y);
          let skin = new Float32Array(N);
          for (let i = 0; i < N; i++) {
            const c = Math.exp(-(((lr[i] - mlr) / 0.3) ** 2) - (((lb[i] - mlb) / 0.24) ** 2));
            const t = Math.min(1, Math.max(0, (Y[i] / mY - 0.3) / 0.3));
            skin[i] = ell[i] * c * t * t * (3 - 2 * t);
          }
          // 两次 3 像素方框模糊，去掉椒盐
          const boxBlur = (src, r) => {
            const tmp = new Float32Array(N), out = new Float32Array(N);
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
              let s = 0, n = 0; for (let k = -r; k <= r; k++) { const xx = x + k; if (xx >= 0 && xx < w) { s += src[y * w + xx]; n++; } }
              tmp[y * w + x] = s / n; }
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
              let s = 0, n = 0; for (let k = -r; k <= r; k++) { const yy = y + k; if (yy >= 0 && yy < h) { s += tmp[yy * w + x]; n++; } }
              out[y * w + x] = s / n; }
            return out;
          };
          skin = boxBlur(boxBlur(skin, 3), 3);
          return { width: w, height: h, skin, iod: 0.25 * w, face: { x: cx - ax, y: cy - ay, w: 2 * ax, h: 2 * ay }, confidence: 0.9 };
        },
      };
      const deps = { parser: realParser ? XH.heuristicParser : stubParser };
      if (realBlemish) deps.blemish = { detectSpots: XH.detectSpots, healSpots: XH.healSpots };

      const tc0 = performance.now();
      const session = await XH.createSession(img, deps);
      const createMs = performance.now() - tc0;
      const W = session.width, H = session.height;

      const canvas = document.createElement('canvas');
      const ctx = () => canvas.getContext('2d', { willReadFrequently: true });
      const pixels = () => ctx().getImageData(0, 0, W, H).data;
      const toJpeg = async (cv, q = 0.95) => {
        const b = await new Promise((r) => cv.toBlob(r, 'image/jpeg', q));
        const buf = new Uint8Array(await b.arrayBuffer());
        let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        return btoa(s);
      };
      const blobB64 = async (b) => {
        const buf = new Uint8Array(await b.arrayBuffer());
        let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        return btoa(s);
      };
      const D = { even: 0.7, blemish: 1, light: 0.6, glow: 0.3 };
      const files = {};

      // 原片
      session.render(canvas, { look: 'toukou', strength: 0.7, ...D }, true);
      const orig = pixels();
      files['00-原片.jpg'] = await toJpeg(canvas);

      // strength=0 必须逐像素等于原片
      session.render(canvas, { look: 'toukou', strength: 0, ...D });
      const zero = pixels();
      let maxDiff0 = 0;
      for (let i = 0; i < orig.length; i++) if ((i & 3) !== 3) maxDiff0 = Math.max(maxDiff0, Math.abs(orig[i] - zero[i]));
      // 每个风格在 strength=0 时都应如此
      let maxDiffAll = maxDiff0;
      for (const look of ['genshoku', 'film', 'shitsukan']) {
        session.render(canvas, { look, strength: 0, ...D });
        const z = pixels();
        for (let i = 0; i < orig.length; i++) if ((i & 3) !== 3) maxDiffAll = Math.max(maxDiffAll, Math.abs(orig[i] - z[i]));
      }

      // 四个风格（经由 exportBlob，顺带测导出）
      const looks = [['toukou', '透光'], ['genshoku', '原色'], ['film', '胶片'], ['shitsukan', '质感']];
      for (const [i, [look, name]] of looks.entries()) {
        files[`0${i + 1}-${name}.jpg`] = await blobB64(await session.exportBlob({ look, strength: 0.7, ...D }, 'image/jpeg', 0.95));
      }
      // 透光不同强度
      for (const s of [0, 0.35, 1]) {
        session.render(canvas, { look: 'toukou', strength: s, ...D });
        files[`1x-透光-强度${s}.jpg`] = await toJpeg(canvas);
      }
      // 导出缩小
      const smallBlob = await session.exportBlob({ look: 'toukou', strength: 0.7, ...D }, 'image/jpeg', 0.9, 800);
      const smallBmp = await createImageBitmap(smallBlob);
      const exportSmall = [smallBmp.width, smallBmp.height];

      // 原片 | 透光 左右拼图
      const toukou = document.createElement('canvas');
      session.render(toukou, { look: 'toukou', strength: 0.7, ...D });
      const origCv = document.createElement('canvas');
      session.render(origCv, { look: 'toukou', strength: 0.7, ...D }, true);
      const pair = document.createElement('canvas');
      pair.width = 2 * W; pair.height = H;
      pair.getContext('2d').drawImage(origCv, 0, 0); pair.getContext('2d').drawImage(toukou, W, 0);
      files['20-原片对透光.jpg'] = await toJpeg(pair, 0.92);

      // 脸部 100% 裁切前后对比（自拍构图：取画面中部，眼睛到下巴）
      const cw = Math.round(Math.min(W, 0.47 * W)), ch = Math.round(Math.min(H, 0.33 * H));
      const cx0 = Math.round(0.5 * W - cw / 2), cy0 = Math.round(0.34 * H);
      const crop = document.createElement('canvas');
      crop.width = 2 * cw; crop.height = ch;
      const cc = crop.getContext('2d');
      cc.drawImage(origCv, cx0, cy0, cw, ch, 0, 0, cw, ch);
      cc.drawImage(toukou, cx0, cy0, cw, ch, cw, 0, cw, ch);
      files['21-脸部100%对比.jpg'] = await toJpeg(crop, 0.95);
      for (const [look, name] of looks.slice(1)) {
        const cv = document.createElement('canvas');
        session.render(cv, { look, strength: 0.7, ...D });
        const c2 = document.createElement('canvas'); c2.width = 2 * cw; c2.height = ch;
        c2.getContext('2d').drawImage(origCv, cx0, cy0, cw, ch, 0, 0, cw, ch);
        c2.getContext('2d').drawImage(cv, cx0, cy0, cw, ch, cw, 0, cw, ch);
        files[`22-脸部100%对比-${name}.jpg`] = await toJpeg(c2, 0.95);
      }

      // 渲染耗时：每次 render 后读 1 个像素强制完成
      const times = [];
      const tgt = document.createElement('canvas');
      const tctx = () => tgt.getContext('2d', { willReadFrequently: true });
      session.render(tgt, { look: 'film', strength: 0.7, ...D });
      for (let i = 0; i < 8; i++) {
        const t = performance.now();
        session.render(tgt, { look: ['toukou', 'film', 'shitsukan', 'genshoku'][i % 4], strength: 0.3 + 0.08 * i, ...D });
        tctx().getImageData(0, 0, 1, 1);
        times.push(performance.now() - t);
      }
      times.sort((a, b) => a - b);

      const out = {
        W, H, createMs, renderMedian: times[times.length >> 1], renderMin: times[0],
        timings: session.timings, stats: session.stats, report: session.report,
        spots: session.spots.length, maxDiff0, maxDiffAll, exportSmall, files,
      };
      session.dispose();
      return out;
    }, { realParser, realBlemish });
  } finally {
    await browser.close();
  }

  for (const [name, b64] of Object.entries(res.files)) writeFileSync(join(outDir, name), Buffer.from(b64, 'base64'));
  const r = res.report;
  const f3 = (v) => v.toFixed(3);
  console.log(`尺寸 ${res.W}×${res.H}`);
  console.log(`创建会话 ${res.createMs.toFixed(0)} ms（解码 ${res.timings.decode.toFixed(0)}、解析 ${res.timings.parse.toFixed(0)}、祛瑕 ${res.timings.blemish.toFixed(0)}、GPU ${res.timings.gpu.toFixed(0)}）`);
  console.log(`单次渲染 中位 ${res.renderMedian.toFixed(1)} ms，最快 ${res.renderMin.toFixed(1)} ms（SwiftShader 软件渲染，仅供参考）`);
  console.log(`修图单 hasFace=${r.hasFace} 祛瑕 ${r.blemishesRemoved} 保留痣 ${r.molesKept} 斑点总数 ${res.spots} 色块下降 ${f3(r.blotchReduction)} 纹理保留 ${f3(r.textureKept)}`);
  console.log(`白平衡增益 ${res.stats.wbGain.map(f3).join(' / ')}  皮肤中位亮度 ${f3(res.stats.skinY)}`);
  console.log(`strength=0 与原片最大差 ${res.maxDiff0}/255（四个风格合计 ${res.maxDiffAll}/255）`);
  console.log(`导出缩小到长边 800：${res.exportSmall.join('×')}`);
  console.log(`输出 ${Object.keys(res.files).length} 张图到 ${outDir}`);

  const fails = [];
  if (res.maxDiffAll > 1) fails.push(`strength=0 与原片最大差 ${res.maxDiffAll}/255 > 1/255`);
  if (Math.max(...res.exportSmall) !== 800) fails.push('exportBlob 的 maxLongEdge 没有生效');
  if (!(r.blotchReduction >= 0 && r.blotchReduction <= 1 && r.textureKept >= 0 && r.textureKept <= 1)) fails.push('Report 数值越界');
  if (r.hasFace && !(r.blotchReduction > 0.05)) fails.push('找到人脸但色块下降不足 5%');
  if (r.hasFace && !(r.textureKept > 0.8)) fails.push('纹理保留低于 80%');
  if (fails.length) { console.error('未通过：\n  ' + fails.join('\n  ')); process.exit(1); }
  console.log('通过');
})().catch((e) => { console.error(e); process.exit(1); });
