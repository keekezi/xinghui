// 解析与祛瑕的样片检查：在 Chromium 里解码 tmp/样片.jpg，跑 heuristicParser + detectSpots + healSpots，
// 把检查图写到 tmp/检查/（tmp/ 不进版本库，样片只在内存里使用）。用法：npm run check:parse
//   掩膜叠加.png        皮肤掩膜用半透明绿色叠在照片上
//   人脸框与瞳距.png    人脸外框、两眼位置、估计瞳距
//   斑点.png            blemish 红圈、mole 蓝圈、uncertain 黄圈
//   祛瑕前后.png        左原片、右祛瑕后（全图）
//   祛瑕前后_局部.png   每个被修掉的斑点放大 3 倍：上原片、下祛瑕后
// 另外在三张「没有人脸」的图上检查：置信度 < 0.3、skin 全 0、face 为 null（样片背景的两块裁切 + 一张肤色渐变图）。
// 样片不存在时打印提示并正常退出；没有人脸的检查不通过、或样片上没找到人脸时退出码为 1。
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { build } = require('esbuild');
const { chromium } = require('playwright');

const root = join(__dirname, '../..');
const sample = join(root, 'tests/fixtures/sample.jpg');
const outDir = join(root, 'tmp/检查');

(async () => {
  if (!existsSync(sample)) {
    console.log('没有找到 tmp/样片.jpg：把测试样片放到这个位置后再运行（样片只作本地测试输入，不进版本库）。');
    process.exit(0);
  }
  mkdirSync(outDir, { recursive: true });
  const bundle = await build({
    entryPoints: [join(root, 'packages/engine/src/index.ts')],
    bundle: true, format: 'iife', globalName: 'XH', write: false, target: 'es2022',
  });
  const browser = await chromium.launch();
  let r;
  try {
    const page = await browser.newPage();
    await page.route('http://check.local/**', (route) => {
      const name = decodeURIComponent(new URL(route.request().url()).pathname.slice(1));
      if (name === 'sample.jpg') return route.fulfill({ path: sample, contentType: 'image/jpeg' });
      return route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' });
    });
    await page.goto('http://check.local/');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    r = await page.evaluate(async () => {
      // ---------- 解码到工作分辨率 ----------
      const bmp = await createImageBitmap(await (await fetch('/sample.jpg')).blob());
      const k = Math.min(1, XH.WORK_LONG_EDGE / Math.max(bmp.width, bmp.height));
      const W = Math.round(bmp.width * k), H = Math.round(bmp.height * k);
      const cv = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
      const src = cv(W, H);
      const sctx = src.getContext('2d');
      sctx.drawImage(bmp, 0, 0, W, H);
      const rgba = sctx.getImageData(0, 0, W, H).data;

      // ---------- 解析 ----------
      let t = performance.now();
      const res = await XH.heuristicParser.parse(rgba, W, H);
      const tParse = performance.now() - t;

      // ---------- 祛瑕 ----------
      const lut = new Float32Array(256).map((_, i) => { const s = i / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
      const lin = new Float32Array(W * H * 3);
      for (let i = 0; i < W * H; i++) for (let c = 0; c < 3; c++) lin[3 * i + c] = lut[rgba[4 * i + c]];
      let spots = [], healed = lin, tDetect = 0, tHeal = 0;
      if (res.confidence >= 0.3) {
        t = performance.now();
        spots = XH.detectSpots(lin, W, H, res.skin, res.iod);
        tDetect = performance.now() - t;
        t = performance.now();
        healed = XH.healSpots(lin, W, H, res.skin, spots, res.iod);
        tHeal = performance.now() - t;
      }
      const enc = (v) => { v = Math.min(Math.max(v, 0), 1); return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055); };
      const healedCanvas = cv(W, H);
      {
        const ctx = healedCanvas.getContext('2d'), im = ctx.createImageData(W, H);
        for (let i = 0; i < W * H; i++) { for (let c = 0; c < 3; c++) im.data[4 * i + c] = enc(healed[3 * i + c]); im.data[4 * i + 3] = 255; }
        ctx.putImageData(im, 0, 0);
      }
      const files = {};
      const save = (name, c) => { files[name] = c.toDataURL('image/png'); };
      const label = (ctx, text, x, y, size = Math.round(W / 40)) => {
        ctx.font = `${size}px sans-serif`; ctx.lineWidth = Math.max(3, size / 6); ctx.strokeStyle = 'rgba(0,0,0,.8)'; ctx.fillStyle = '#fff';
        ctx.strokeText(text, x, y); ctx.fillText(text, x, y);
      };

      // 1. 掩膜叠加
      {
        const c = cv(W, H), ctx = c.getContext('2d'), im = ctx.createImageData(W, H);
        for (let i = 0; i < W * H; i++) {
          const a = 0.5 * res.skin[i];
          im.data[4 * i] = rgba[4 * i] * (1 - a); im.data[4 * i + 1] = rgba[4 * i + 1] * (1 - a) + 255 * a; im.data[4 * i + 2] = rgba[4 * i + 2] * (1 - a); im.data[4 * i + 3] = 255;
        }
        ctx.putImageData(im, 0, 0);
        label(ctx, `皮肤掩膜（绿）  置信度 ${res.confidence.toFixed(2)}`, 16, 48);
        save('掩膜叠加.png', c);
      }
      // 2. 人脸框与瞳距
      {
        const c = cv(W, H), ctx = c.getContext('2d');
        ctx.drawImage(src, 0, 0);
        const lw = Math.max(2, W / 400);
        if (res.face) { ctx.strokeStyle = '#ff3b30'; ctx.lineWidth = lw * 1.5; ctx.strokeRect(res.face.x, res.face.y, res.face.w, res.face.h); }
        if (res.eyes) {
          const [a, b] = res.eyes;
          ctx.strokeStyle = '#ff2dd4'; ctx.lineWidth = lw;
          for (const e of res.eyes) { ctx.beginPath(); ctx.arc(e.x, e.y, res.iod * 0.06, 0, 2 * Math.PI); ctx.stroke(); }
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
          label(ctx, `瞳距 ${res.iod.toFixed(1)} px`, a.x, a.y - res.iod * 0.12);
        }
        // 刻度尺：每 50 px 一格，方便目测量
        ctx.strokeStyle = '#ffd60a'; ctx.lineWidth = 1;
        for (let x = 0; x < W; x += 50) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, x % 100 ? 10 : 22); ctx.stroke(); }
        for (let y = 0; y < H; y += 50) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(y % 100 ? 10 : 22, y); ctx.stroke(); }
        if (res.face) label(ctx, `人脸框 ${Math.round(res.face.w)}×${Math.round(res.face.h)}  瞳距/脸框宽 ${(res.iod / res.face.w).toFixed(3)}`, 16, H - 24);
        save('人脸框与瞳距.png', c);
      }
      // 3. 斑点
      const col = { blemish: '#ff3b30', mole: '#0a84ff', uncertain: '#ffd60a' };
      {
        const c = cv(W, H), ctx = c.getContext('2d');
        ctx.drawImage(src, 0, 0);
        ctx.lineWidth = Math.max(2, W / 600);
        for (const s of spots) { ctx.strokeStyle = col[s.kind]; ctx.beginPath(); ctx.arc(s.x + 0.5, s.y + 0.5, Math.max(8, 2 * s.r), 0, 2 * Math.PI); ctx.stroke(); }
        const n = (k) => spots.filter((s) => s.kind === k).length;
        label(ctx, `瑕疵(红) ${n('blemish')}  痣(蓝) ${n('mole')}  拿不准(黄) ${n('uncertain')}`, 16, 48);
        save('斑点.png', c);
      }
      // 4. 祛瑕前后（全图并排）
      {
        const c = cv(2 * W, H), ctx = c.getContext('2d');
        ctx.drawImage(src, 0, 0); ctx.drawImage(healedCanvas, W, 0);
        label(ctx, '原片', 16, 48); label(ctx, '祛瑕后', W + 16, 48);
        save('祛瑕前后.png', c);
      }
      // 5. 局部放大：每个被修的斑点
      {
        const bl = spots.filter((s) => s.kind === 'blemish');
        const Z = 3, S = Math.max(48, Math.round(res.iod * 0.2)), T = S * Z, cols = Math.min(6, Math.max(1, bl.length));
        const rows = Math.max(1, Math.ceil(bl.length / cols));
        const c = cv(cols * T, rows * 2 * T + 1), ctx = c.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.fillStyle = '#222'; ctx.fillRect(0, 0, c.width, c.height);
        bl.forEach((s, i) => {
          const x = (i % cols) * T, y = Math.floor(i / cols) * 2 * T;
          const sx = Math.round(s.x - S / 2), sy = Math.round(s.y - S / 2);
          ctx.drawImage(src, sx, sy, S, S, x, y, T, T);
          ctx.drawImage(healedCanvas, sx, sy, S, S, x, y + T, T, T);
          label(ctx, `${Math.round(s.x)},${Math.round(s.y)}`, x + 4, y + 18, 14);
        });
        save('祛瑕前后_局部.png', c);
      }

      // ---------- 没有人脸的图 ----------
      const crop = (x, y, w, h) => { const c = cv(w, h), ctx = c.getContext('2d'); ctx.drawImage(src, x, y, w, h, 0, 0, w, h); return ctx.getImageData(0, 0, w, h).data; };
      const grad = (() => {
        const w = 900, h = 1200, d = new Uint8ClampedArray(w * h * 4);
        let s = 7; const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const i = 4 * (y * w + x), g = 0.7 + 0.3 * (x / w) * (1 - y / h), n = (rnd() - 0.5) * 8;
          d[i] = 215 * g + n; d[i + 1] = 160 * g + n; d[i + 2] = 130 * g + n; d[i + 3] = 255;
        }
        return { d, w, h };
      })();
      const negs = [
        { name: '样片左侧背景（白墙、木隔板、椅子）', w: Math.round(W * 0.22), h: Math.round(H * 0.47), d: null, x: 0, y: Math.round(H * 0.17) },
        { name: '样片右侧背景（木隔板、白墙）', w: Math.round(W * 0.18), h: Math.round(H * 0.38), d: null, x: W - Math.round(W * 0.18), y: Math.round(H * 0.29) },
        { name: '肤色渐变图', w: grad.w, h: grad.h, d: grad.d },
      ].map((n) => {
        const d = n.d ?? crop(n.x, n.y, n.w, n.h);
        const p = XH.parseHeuristic(d, n.w, n.h);
        let nz = 0;
        for (let i = 0; i < p.skin.length; i++) if (p.skin[i] !== 0) nz++;
        return { name: n.name, size: `${n.w}×${n.h}`, confidence: p.confidence, face: p.face, nonzero: nz };
      });

      return {
        files, W, H, iod: res.iod, face: res.face, eyes: res.eyes ?? null, confidence: res.confidence,
        spots: spots.map((s) => ({ x: s.x, y: s.y, r: s.r, kind: s.kind, info: XH.spotInfo(s) ?? null })),
        tParse, tDetect, tHeal, negs,
      };
    });
  } finally {
    await browser.close();
  }
  for (const [name, url] of Object.entries(r.files)) writeFileSync(join(outDir, name), Buffer.from(url.split(',')[1], 'base64'));
  const f1 = (x) => x.toFixed(1);
  console.log(`样片 ${r.W}×${r.H}  解析 ${f1(r.tParse)} ms  检测 ${f1(r.tDetect)} ms  修补 ${f1(r.tHeal)} ms`);
  console.log(`置信度 ${r.confidence.toFixed(2)}  瞳距估计 ${f1(r.iod)} px` + (r.face ? `  人脸框 x=${f1(r.face.x)} y=${f1(r.face.y)} w=${f1(r.face.w)} h=${f1(r.face.h)}` : '  没找到人脸'));
  if (r.eyes) console.log(`两眼位置 (${f1(r.eyes[0].x)}, ${f1(r.eyes[0].y)})  (${f1(r.eyes[1].x)}, ${f1(r.eyes[1].y)})`);
  const n = (k) => r.spots.filter((s) => s.kind === k).length;
  console.log(`斑点 ${r.spots.length} 个：瑕疵 ${n('blemish')}、痣 ${n('mole')}、拿不准 ${n('uncertain')}`);
  for (const s of r.spots.filter((s) => s.kind !== 'uncertain'))
    console.log(`  ${s.kind.padEnd(8)} (${Math.round(s.x)}, ${Math.round(s.y)}) r=${f1(s.r)}  暗 ${s.info.darkness.toFixed(3)}  红 ${s.info.redness.toFixed(3)}`);
  let negOk = true;
  for (const g of r.negs) {
    const ok = g.confidence < 0.3 && g.nonzero === 0 && g.face === null;
    negOk &&= ok;
    console.log(`没有人脸：${g.name} ${g.size}  置信度 ${g.confidence.toFixed(2)}  非零掩膜像素 ${g.nonzero}  ${ok ? '通过' : '未通过'}`);
  }
  console.log(`检查图已写到 tmp/检查/：${Object.keys(r.files).join('、')}`);
  process.exit(negOk && r.confidence >= 0.3 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
