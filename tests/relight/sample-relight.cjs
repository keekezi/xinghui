// 样片上的补光检查（不是断言测试）：输出对比图与分区测光，供人眼迭代。
// 用法：NODE_PATH=... node tests/relight/sample-relight.cjs   输出到 tmp/补光/
// 对比：原片 | 简化补光 | 球谐补光（透光 0.7，其余滑杆默认）；增益图可视化；
// 分区测光：原色风格、strength=1、只开 light（0 与 1 对比），量各区 log 亮度变化（EV）与光比保留。
//
// 迭代记录（样片：室内顶光自拍，画面左脸亮、右脸暗；数字为「原色、strength=1、只开补光」light 0→1 的 EV 变化）
//   第 1 轮  按 soften_lighting 原样在 log 域补 c[0]：整张脸一起 +0.4 EV（额头 +0.39），等于整体提曝光，不对。
//   第 2 轮  去掉 c[0] 补偿，改成负增益只保留 35%（暗侧抬、亮侧轻压）：左右脸光比 0.50 → 0.09 EV，几乎打平，
//            而眼下、人中基本没动（2 阶球谐 + 椭球解释不了遮挡阴影）。
//   第 3 轮  fill 0.5 → 0.35；c[2]/c[6] 不再缩放（两者在可见半球共线，单独缩一个会造出前后明暗）；
//            加「局部遮挡阴影」项（比模型暗出来的负残差补回 40%，软上限 0.3）：光比 0.50 → 0.29，眼下 +0.11/+0.19，人中 +0.19。
//   第 4 轮  看差值图发现两处问题：① 油光压缩把胡茬区「毛发间的皮肤」当油光压暗（鼻下反而更黑）——改为用 0.05 瞳距模糊后的
//            亮度判定油光、阈值 0.14 → 0.07（简化补光同样受益）；② 羽化太宽（den 0.08..0.5），右脸颊外的木板背景被提亮一圈——
//            外边界收紧到 0.4..0.75，脸内部（近似椭圆 r < 0.85）的眼、鼻孔、人中小洞仍按宽羽化，不留暗洞。
//            顶光分量的负增益单独保留 70%（额头实压一点）。
//   结果：额头 −0.04、眼下 +0.11/+0.19、人中 +0.21、右脸颊 +0.26、下巴 +0.26、下巴下方 +0.33；
//         光比 左右 0.50→0.31、额头/人中 0.93→0.69、下巴/脖子 0.44→0.37（立体感保留约 2/3）；皮肤 ln(R/G) 平均变化 0.002。
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { build } = require('esbuild');
const { chromium } = require('playwright');

const root = join(__dirname, '../..');
const sample = join(root, 'tmp/样片.jpg');
const outDir = join(root, 'tmp/补光');

(async () => {
  if (!existsSync(sample)) { console.log('没有 tmp/样片.jpg，跳过'); return; }
  mkdirSync(outDir, { recursive: true });
  const code = (await build({
    stdin: { contents: `export * from './index';`, resolveDir: join(root, 'packages/engine/src'), loader: 'ts' },
    bundle: true, format: 'iife', globalName: 'XH', write: false, target: 'es2022', logLevel: 'silent',
  })).outputFiles[0].text;
  const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'] });
  let res;
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.error('[页面异常]', e.message));
    await page.route('http://relight.local/**', (route) => {
      const name = new URL(route.request().url()).pathname.slice(1);
      if (name === 'sample.jpg') return route.fulfill({ path: sample, contentType: 'image/jpeg' });
      return route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' });
    });
    await page.goto('http://relight.local/');
    await page.addScriptTag({ content: code });
    page.setDefaultTimeout(0);
    res = await page.evaluate(async () => {
      const img = new Image(); img.src = '/sample.jpg'; await img.decode();
      const session = await XH.createSession(img, { parser: XH.heuristicParser, blemish: { detectSpots: XH.detectSpots, healSpots: XH.healSpots } });
      const W = session.width, H = session.height;
      // 解析一次拿眼睛位置与补光内部量（与管线同样的步骤）
      const c0 = document.createElement('canvas'); c0.width = W; c0.height = H;
      const g0 = c0.getContext('2d', { willReadFrequently: true }); g0.drawImage(img, 0, 0, W, H);
      const rgba = g0.getImageData(0, 0, W, H).data;
      const p = XH.heuristicParser.parse(rgba, W, H);
      const lin = XH.rgbaToLinear(rgba, W, H);
      const f = Math.ceil(Math.max(W, H) / 256);
      const ds = XH.downsampleForRelight(lin, 3, p.skin, W, H, f);
      const r = XH.relightLogGain(ds.L, ds.mask, ds.w, ds.h, {
        eyes: p.eyes.map((e) => ({ x: e.x / f, y: e.y / f })), iod: p.iod / f,
        face: { x: p.face.x / f, y: p.face.y / f, w: p.face.w / f, h: p.face.h / f } });

      const toB64 = async (cv) => {
        const b = await new Promise((ok) => cv.toBlob(ok, 'image/jpeg', 0.92));
        const u = new Uint8Array(await b.arrayBuffer()); let s = '';
        for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
        return btoa(s);
      };
      const files = {};
      const D = { even: 0.7, blemish: 1, light: 0.6, glow: 0.3 };
      const render = (params, orig = false) => { const cv = document.createElement('canvas'); session.render(cv, params, orig); return cv; };
      const orig = render({ look: 'toukou', strength: 0.7, ...D }, true);
      session.stats.relight = false;
      const simple = render({ look: 'toukou', strength: 0.7, ...D });
      const simpleL1 = render({ look: 'genshoku', strength: 1, even: 0, blemish: 0, light: 1, glow: 0 });
      session.stats.relight = true;
      const sh = render({ look: 'toukou', strength: 0.7, ...D });
      const shFull = render({ look: 'toukou', strength: 1, ...D, light: 1 });
      const L0 = render({ look: 'genshoku', strength: 1, even: 0, blemish: 0, light: 0, glow: 0 });
      const L1 = render({ look: 'genshoku', strength: 1, even: 0, blemish: 0, light: 1, glow: 0 });

      // 脸部裁切三联：原片 | 简化 | 球谐
      const [ea, eb] = p.eyes[0].x < p.eyes[1].x ? p.eyes : [p.eyes[1], p.eyes[0]];
      const mx = (ea.x + eb.x) / 2, my = (ea.y + eb.y) / 2, iod = p.iod;
      const cx0 = Math.max(0, Math.round(mx - 1.25 * iod)), cy0 = Math.max(0, Math.round(my - 1.6 * iod));
      const cw = Math.min(W - cx0, Math.round(2.5 * iod)), ch = Math.min(H - cy0, Math.round(3.6 * iod));
      const strip = (cvs) => { const o = document.createElement('canvas'); o.width = cw * cvs.length; o.height = ch;
        cvs.forEach((c, i) => o.getContext('2d').drawImage(c, cx0, cy0, cw, ch, i * cw, 0, cw, ch)); return o; };
      files['01-脸部-原片_简化_球谐.jpg'] = await toB64(strip([orig, simple, sh]));
      files['02-脸部-原片_球谐强度1光1.jpg'] = await toB64(strip([orig, shFull]));
      files['03-只开补光-原色-光0_简化光1_球谐光1.jpg'] = await toB64(strip([L0, simpleL1, L1]));
      // 增益图：灰 = 0，亮 = 提亮，暗 = 压暗（±0.6 EV 满幅），叠在原片上
      const gv = document.createElement('canvas'); gv.width = ds.w; gv.height = ds.h;
      const gd = gv.getContext('2d').createImageData(ds.w, ds.h);
      const lim = 0.6 * Math.LN2;
      for (let i = 0; i < ds.w * ds.h; i++) {
        const t = r.gain[i] / lim;
        gd.data[4 * i] = 128 + 127 * Math.max(t, 0); gd.data[4 * i + 1] = 128 + 127 * t * 0.5; gd.data[4 * i + 2] = 128 - 127 * Math.min(t, 0);
        gd.data[4 * i + 3] = 255;
      }
      gv.getContext('2d').putImageData(gd, 0, 0);
      const gbig = document.createElement('canvas'); gbig.width = W; gbig.height = H;
      const gg = gbig.getContext('2d'); gg.drawImage(orig, 0, 0); gg.globalAlpha = 0.75; gg.imageSmoothingEnabled = true; gg.drawImage(gv, 0, 0, W, H);
      files['04-增益图.jpg'] = await toB64(gbig);

      // 分区测光（在 L0/L1/原片上，log 线性亮度均值，圆形小块）
      const pix = (cv) => cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
      const P0 = pix(L0), P1 = pix(L1), PS = pix(simpleL1);
      const dec = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      const th = Math.atan2(eb.y - ea.y, eb.x - ea.x), ct = Math.cos(th), st = Math.sin(th);
      const at = (u, v) => [mx + (ct * u - st * v) * iod, my + (st * u + ct * v) * iod];
      const meas = (P, u, v, rr = 0.07) => {
        const [x, y] = at(u, v); let s = 0, n = 0; const R = rr * iod;
        for (let yy = Math.round(y - R); yy <= y + R; yy++) for (let xx = Math.round(x - R); xx <= x + R; xx++) {
          if ((xx - x) ** 2 + (yy - y) ** 2 > R * R || xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const i = 4 * (yy * W + xx);
          s += Math.log2(0.2126 * dec(P[i]) + 0.7152 * dec(P[i + 1]) + 0.0722 * dec(P[i + 2]) + 1e-4); n++;
        }
        return s / n;
      };
      const zones = {
        '额头（油光）': [0, -0.85], '左眼窝（眼下）': [-0.5, 0.2], '右眼窝（眼下）': [0.5, 0.2], '眉下内眼角': [-0.25, -0.05],
        '鼻下人中': [0, 0.9], '左脸颊': [-0.6, 0.55], '右脸颊': [0.6, 0.55], '下巴': [0, 1.45], '下巴下方（脖子）': [0, 1.95],
      };
      const zr = {};
      for (const [k, [u, v]] of Object.entries(zones)) zr[k] = { before: meas(P0, u, v), sh: meas(P1, u, v), simple: meas(PS, u, v) };
      // 色度检查：皮肤内 ln(R/G)、ln(B/G) 在 L0→L1 的平均变化（增益只乘亮度，应 ~0；注意原色风格的肤色保护在亮度变化后可能微调）
      let dR = 0, dB = 0, nC = 0;
      for (let i = 0; i < W * H; i += 13) if (p.skin[i] > 0.9) {
        const a = 4 * i;
        const l0 = [dec(P0[a]), dec(P0[a + 1]), dec(P0[a + 2])], l1 = [dec(P1[a]), dec(P1[a + 1]), dec(P1[a + 2])];
        if (l0[1] < 0.01 || l1[0] > 0.95) continue;
        dR += Math.log(l1[0] / l1[1]) - Math.log(l0[0] / l0[1]); dB += Math.log(l1[2] / l1[1]) - Math.log(l0[2] / l0[1]); nC++;
      }
      const out = { files, zr, report: session.report, cSrc: Array.from(r.cSrc), cDst: Array.from(r.cDst), resid: r.resid, cells: r.cells, ok: r.ok,
        liftEv: r.liftEv, f, small: [ds.w, ds.h], chroma: [dR / nC, dB / nC] };
      session.dispose();
      return out;
    });
  } finally { await browser.close(); }
  for (const [n, b] of Object.entries(res.files)) writeFileSync(join(outDir, n), Buffer.from(b, 'base64'));
  const f3 = (v) => (v >= 0 ? '+' : '') + v.toFixed(3);
  console.log(`补光方式 ${res.report.lightMode}  Report.lightLift ${res.report.lightLift?.toFixed(3)} EV  faceFrac ${res.report.faceFrac?.toFixed(3)}`);
  console.log(`缩小图 ${res.small.join('×')}（f=${res.f}）  拟合格数 ${res.cells}  残差 ${res.resid.toFixed(4)}  ok=${res.ok}`);
  console.log(`c_src ${res.cSrc.map((v) => v.toFixed(3)).join(' ')}`);
  console.log(`c_dst ${res.cDst.map((v) => v.toFixed(3)).join(' ')}`);
  console.log('分区（原色、strength=1、只开补光）：光0 的 log2 亮度 → 球谐光1 / 简化光1 的变化（EV）');
  for (const [k, z] of Object.entries(res.zr)) console.log(`  ${k.padEnd(10, '　')} ${z.before.toFixed(2)}  球谐 ${f3(z.sh - z.before)}  简化 ${f3(z.simple - z.before)}`);
  const z = res.zr, ratio = (a, b, key) => (z[a][key] - z[b][key]);
  const pairs = [['额头（油光）', '鼻下人中'], ['左脸颊', '右脸颊'], ['下巴', '下巴下方（脖子）'], ['左脸颊', '左眼窝（眼下）']];
  console.log('光比（两区 EV 差）：原 → 球谐 / 简化');
  for (const [a, b] of pairs) console.log(`  ${a} − ${b}: ${ratio(a, b, 'before').toFixed(2)} → ${ratio(a, b, 'sh').toFixed(2)} / ${ratio(a, b, 'simple').toFixed(2)}`);
  console.log(`皮肤色度平均变化 ln(R/G) ${res.chroma[0].toExponential(1)}  ln(B/G) ${res.chroma[1].toExponential(1)}`);
  console.log(`输出到 ${outDir}`);
})().catch((e) => { console.error(e); process.exit(1); });
