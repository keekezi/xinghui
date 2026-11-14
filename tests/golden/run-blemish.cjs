// 祛瑕对照测试：TypeScript 版 detectSpots / healSpots 对 Python 参考实现（retouch_core.detect_blemishes / heal）。
// 用法：npm run test:blemish（参考数据不存在时自动运行 make_ref_blemish.py 生成）。
//
// 断言（任一不满足退出码为 1）：
//   1. 检测：与参考实现的斑点集合一致——一一对应、位置误差 ≤ 2 px、三分类一致（检测默认开启的真实照片保护规则在合成场景上不应触发）。
//   2. 修补 'reference' 模式：与参考实现在皮肤区域（skin > 0）的 PSNR ≥ 45 dB（sRGB 编码后比较）。
//      能逐像素对照，是因为 make_ref_blemish.py 把参考实现里的 numpy 随机数换成了与 blemish.ts 相同的 mulberry32。
//   3. 修补 'photo' 模式（产品默认，取样位置相同但补的是完整原片细节 + 校正场，不可能与参考逐像素一致），改为对真值断言：
//      瑕疵召回 ≥ 95%、痣误修 0（没有痣被判为瑕疵，痣中心区域像素不变）、
//      修复区残差的鲁棒 z 分数 < 2（每个瑕疵「中心 − 外环」的 log 亮度差，相对自然皮肤同一统计量的中位数与 1.4826·MAD）。
//   另外打印 2048 长边图上检测 + 修补的耗时（与机器有关，只报告，超过 1.5 s 时给出警告）。
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { build } = require('esbuild');
const { chromium } = require('playwright');

const here = __dirname;
const NEED = ['blemish_O.bin', 'blemish_skin.bin', 'blemish_ref.bin', 'blemish_clean.bin', 'blemish_reg.bin', 'blemish_meta.bin'];

(async () => {
  if (NEED.some((f) => !existsSync(join(here, f)))) {
    console.log('生成参考数据：python3 make_ref_blemish.py');
    execFileSync('python3', ['make_ref_blemish.py'], { cwd: here, stdio: 'inherit' });
  }
  const bundle = await build({
    entryPoints: [join(here, '../../packages/engine/src/index.ts')],
    bundle: true, format: 'iife', globalName: 'XH', write: false, target: 'es2022',
  });
  const browser = await chromium.launch();
  let r;
  try {
    const page = await browser.newPage();
    await page.route('http://golden.local/**', (route) => {
      const name = new URL(route.request().url()).pathname.slice(1);
      if (name === '') return route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' });
      return route.fulfill({ path: join(here, name) });
    });
    await page.goto('http://golden.local/');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    r = await page.evaluate(async () => {
      const buf = async (u) => (await fetch(u)).arrayBuffer();
      const [O, skin, ref, clean] = await Promise.all(['O', 'skin', 'ref', 'clean'].map(async (n) => new Float32Array(await buf(`/blemish_${n}.bin`))));
      const reg = new Uint8Array(await buf('/blemish_reg.bin'));
      const meta = new Float64Array(await buf('/blemish_meta.bin'));
      const N = meta[0], iod = meta[1], nPy = meta[2], nTruth = meta[3];
      const KINDS = ['blemish', 'mole', 'uncertain'];
      const py = [], truth = [];
      for (let i = 0; i < nPy; i++) { const b = 4 + 6 * i; py.push({ x: meta[b], y: meta[b + 1], kind: KINDS[meta[b + 3]] }); }
      for (let i = 0; i < nTruth; i++) { const b = 4 + 6 * nPy + 4 * i; truth.push({ x: meta[b], y: meta[b + 1], sg: meta[b + 2], kind: KINDS[meta[b + 3]] }); }

      // ---------- 1. 检测对照 ----------
      let t = performance.now();
      const spots = XH.detectSpots(O, N, N, skin, iod);
      const tDetect = performance.now() - t;
      const used = new Set();
      let maxErr = 0, kindMismatch = 0, unmatchedPy = 0;
      for (const p of py) {
        let best = -1, bd = Infinity;
        spots.forEach((s, i) => { const d = Math.hypot(s.x - p.x, s.y - p.y); if (!used.has(i) && d < bd) { bd = d; best = i; } });
        if (best < 0 || bd > 2) { unmatchedPy++; continue; }
        used.add(best); maxErr = Math.max(maxErr, bd);
        if (spots[best].kind !== p.kind) kindMismatch++;
      }
      const unmatchedTs = spots.length - used.size;

      // ---------- 2. reference 模式逐像素对照 ----------
      t = performance.now();
      const healedRef = XH.healSpots(O, N, N, skin, spots, iod, 0, 'reference');
      const tHealRef = performance.now() - t;
      const enc = (v) => { v = Math.max(v, 0); return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055; };
      let se = 0, cnt = 0, maxAbs = 0;
      for (let i = 0; i < N * N; i++) {
        if (!(skin[i] > 0)) continue;
        for (let c = 0; c < 3; c++) {
          const d = enc(healedRef[3 * i + c]) - enc(ref[3 * i + c]);
          se += d * d; cnt++; maxAbs = Math.max(maxAbs, Math.abs(d));
        }
      }
      const psnr = se > 0 ? 10 * Math.log10(cnt / se) : Infinity;

      // ---------- 3. photo 模式对真值 ----------
      t = performance.now();
      const healed = XH.healSpots(O, N, N, skin, spots, iod);
      const tHeal = performance.now() - t;
      const lg = (img, i) => Math.log(0.2126 * img[3 * i] + 0.7152 * img[3 * i + 1] + 0.0722 * img[3 * i + 2] + 1e-6);
      const ringStat = (img, cx, cy, rCore, r0, r1) => {
        let a = 0, na = 0, b = 0, nb = 0;
        const R = Math.ceil(r1);
        for (let y = Math.max(0, Math.round(cy) - R); y <= Math.min(N - 1, Math.round(cy) + R); y++)
          for (let x = Math.max(0, Math.round(cx) - R); x <= Math.min(N - 1, Math.round(cx) + R); x++) {
            const d2 = (x - cx) ** 2 + (y - cy) ** 2, i = y * N + x;
            if (d2 < rCore * rCore) { a += lg(img, i); na++; } else if (d2 > r0 * r0 && d2 < r1 * r1) { b += lg(img, i); nb++; }
          }
        return a / na - b / nb;
      };
      const matchOf = (tt) => spots.find((s) => Math.hypot(s.x - tt.x, s.y - tt.y) < 3 * tt.sg + 6);
      const tb = truth.filter((tt) => tt.kind === 'blemish'), tm = truth.filter((tt) => tt.kind === 'mole');
      const recall = tb.filter((tt) => matchOf(tt)?.kind === 'blemish').length / tb.length;
      const moleAsBlemish = tm.filter((tt) => matchOf(tt)?.kind === 'blemish').length;
      let moleChange = 0;
      for (const tt of tm) {
        const R = Math.ceil(tt.sg);
        for (let y = Math.round(tt.y) - R; y <= Math.round(tt.y) + R; y++) for (let x = Math.round(tt.x) - R; x <= Math.round(tt.x) + R; x++) {
          if ((x - tt.x) ** 2 + (y - tt.y) ** 2 >= tt.sg ** 2) continue;
          const i = y * N + x;
          moleChange = Math.max(moleChange, Math.abs(lg(healed, i) - lg(O, i)));
        }
      }
      // 自然皮肤的同一统计量：在远离五官与斑点的区域随机取 300 处（固定种子）
      let seed = 3;
      const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
      const regIdx = [];
      for (let i = 0; i < N * N; i++) if (reg[i]) regIdx.push(i);
      const zStats = (img) => {
        const zs = [];
        for (const tt of tb) {
          const c = ringStat(img, tt.x, tt.y, tt.sg, 3 * tt.sg, 4.5 * tt.sg);
          // 自然分布用同样大小的核心与外环
          const nat = [];
          for (let k = 0; k < 120; k++) {
            const i = regIdx[Math.floor(rnd() * regIdx.length)];
            nat.push(ringStat(O, i % N, Math.floor(i / N), tt.sg, 3 * tt.sg, 4.5 * tt.sg));
          }
          nat.sort((a, b) => a - b);
          const med = nat[nat.length >> 1];
          const mad = nat.map((v) => Math.abs(v - med)).sort((a, b) => a - b)[nat.length >> 1];
          zs.push(Math.abs(c - med) / (1.4826 * mad + 1e-9));
        }
        zs.sort((a, b) => a - b);
        return { median: zs[zs.length >> 1], p90: zs[Math.floor(0.9 * (zs.length - 1))], max: zs[zs.length - 1] };
      };
      const zPhoto = zStats(healed), zRef = zStats(healedRef), zBefore = zStats(O);
      // 与真值（去掉瑕疵的同一场景）在修补区的 log 亮度残差，供参考
      let resAbs = 0, nRes = 0;
      for (const tt of tb) {
        const R = Math.ceil(tt.sg);
        for (let y = Math.round(tt.y) - R; y <= Math.round(tt.y) + R; y++) for (let x = Math.round(tt.x) - R; x <= Math.round(tt.x) + R; x++) {
          if ((x - tt.x) ** 2 + (y - tt.y) ** 2 >= tt.sg ** 2) continue;
          resAbs += Math.abs(lg(healed, y * N + x) - lg(clean, y * N + x)); nRes++;
        }
      }

      // ---------- 耗时：2048 长边（把合成图放大 2 倍裁成 1536×2048，瞳距 ×2） ----------
      const W = 1536, H = 2048;
      const O2 = new Float32Array(W * H * 3), S2 = new Float32Array(W * H);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const q = (y >> 1) * N + Math.min(N - 1, (x + 256) >> 1), p = y * W + x;
        O2[3 * p] = O[3 * q]; O2[3 * p + 1] = O[3 * q + 1]; O2[3 * p + 2] = O[3 * q + 2]; S2[p] = skin[q];
      }
      t = performance.now();
      const sp2 = XH.detectSpots(O2, W, H, S2, 2 * iod);
      const tD2 = performance.now() - t;
      t = performance.now();
      XH.healSpots(O2, W, H, S2, sp2, 2 * iod);
      const tH2 = performance.now() - t;

      return {
        nPy, nTs: spots.length, unmatchedPy, unmatchedTs, kindMismatch, maxErr,
        kinds: KINDS.map((k) => `${k}:${spots.filter((s) => s.kind === k).length}`).join(' '),
        psnr, maxAbs, recall, nTb: tb.length, moleAsBlemish, moleChange, zPhoto, zRef, zBefore, resMean: resAbs / nRes,
        tDetect, tHealRef, tHeal, tD2, tH2, n2: sp2.length,
      };
    });
  } finally {
    await browser.close();
  }
  const f = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : String(x));
  const okDetect = r.unmatchedPy === 0 && r.unmatchedTs === 0 && r.kindMismatch === 0 && r.maxErr <= 2;
  const okRef = r.psnr >= 45;
  const okPhoto = r.recall >= 0.95 && r.moleAsBlemish === 0 && r.moleChange === 0 && r.zPhoto.max < 2;
  console.log(`检测对照    参考 ${r.nPy} 个 / TS ${r.nTs} 个（${r.kinds}）  未配对 ${r.unmatchedPy}/${r.unmatchedTs}  分类不一致 ${r.kindMismatch}  最大位置误差 ${f(r.maxErr, 3)} px  ${okDetect ? '通过' : '未通过'}`);
  console.log(`修补对照    reference 模式 皮肤区 PSNR ${f(r.psnr, 1)} dB  最大误差 ${r.maxAbs.toExponential(2)}（sRGB）  ${okRef ? '通过' : '未通过'}`);
  console.log(`修补真值    photo 模式 瑕疵召回 ${f(100 * r.recall, 1)}%（${r.nTb} 个）  痣被判为瑕疵 ${r.moleAsBlemish}  痣中心最大变化 ${r.moleChange}  ` +
    `残差 z 中位/p90/最大 ${f(r.zPhoto.median)}/${f(r.zPhoto.p90)}/${f(r.zPhoto.max)}  ${okPhoto ? '通过' : '未通过'}`);
  console.log(`            对比：修补前 z 中位/最大 ${f(r.zBefore.median)}/${f(r.zBefore.max)}；reference 模式 ${f(r.zRef.median)}/${f(r.zRef.max)}；photo 模式与真值的 |Δlog Y| 均值 ${f(r.resMean, 4)}`);
  console.log(`耗时        1024²：检测 ${f(r.tDetect, 0)} ms、修补 reference ${f(r.tHealRef, 0)} ms / photo ${f(r.tHeal, 0)} ms`);
  const t2 = r.tD2 + r.tH2;
  console.log(`            1536×2048（检测在缩小图上）：检测 ${f(r.tD2, 0)} ms + 修补 ${f(r.tH2, 0)} ms = ${f(t2, 0)} ms（${r.n2} 个斑点）${t2 > 1500 ? '  警告：超过 1.5 s' : ''}`);
  process.exit(okDetect && okRef && okPhoto ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
