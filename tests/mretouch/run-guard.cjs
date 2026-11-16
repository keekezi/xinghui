// B 包像素运算的单元测试（不依赖浏览器）：配准、比对分档、保脸合成、局部闸门、成片比例。
// 图全部由 tests/mretouch/fixtures/synth.cjs 现场生成（人脸状图案，不含真实人像），已知平移、缩放、亮度、色偏、五官改动。
// 用法：node tests/mretouch/run-guard.cjs
// 日志：docs/验收/20261115-模型修图/测试日志/guard.log
const { buildSync } = require('esbuild');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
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

const out = buildSync({
  entryPoints: [join(__dirname, 'fixtures/core-entry.ts')], bundle: true, platform: 'node', format: 'cjs', write: false, target: 'node22', logLevel: 'warning',
  alias: { '@xinghui/engine': join(root, 'packages/engine/src/index.ts'), '@xinghui/recipe': join(root, 'packages/recipe/src/index.ts') },
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
const L = mod.exports;
const { pixels: P, align: A, region: RG } = L;

const img = (W, H, o) => { const f = S.synthFace(W, H, o); return { im: P.makeImage(W, H, f.data), face: f.face }; };
const t = () => performance.now();
const fx = (v, n = 2) => Number(v).toFixed(n);
const grayBox = (im, b) => { const o = []; for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) { const i = 4 * (y * im.width + x); o.push(0.2126 * im.data[i] + 0.7152 * im.data[i + 1] + 0.0722 * im.data[i + 2]); } return Float32Array.from(o); };
const shiftBox = (b, dx, dy) => ({ ...b, x: b.x + dx, y: b.y + dy });
const toGrayImage = (im) => { const o = P.cloneImage(im); for (let i = 0; i < o.data.length; i += 4) { const l = 0.2126 * o.data[i] + 0.7152 * o.data[i + 1] + 0.0722 * o.data[i + 2]; o.data[i] = o.data[i + 1] = o.data[i + 2] = l; } return o; };

log(`B 包像素运算单元测试 · ${new Date().toISOString()}`);
log(`Node ${process.version}`);

// ———————————————— 一、配准 ————————————————
log('\n[一] 配准（alignFace）：已知平移 / 缩放 / 亮度变化的合成脸，600×800');
{
  const W = 600, H = 800;
  const O = img(W, H, {});
  const cases = [
    { name: '同一张图', o: {}, dx: 0, dy: 0, s: 1 },
    { name: '整体变亮 0.3 EV', o: { ev: 0.3 }, dx: 0, dy: 0, s: 1 },
    { name: '脸平移 (+8, −5) 像素', o: { faceDx: 8, faceDy: -5 }, dx: 8, dy: -5, s: 1 },
    { name: '脸放大 1.03 倍', o: { faceScale: 1.03 }, dx: 0, dy: 0, s: 1.03 },
    { name: '平移 (−6, +4) 且缩小到 0.97、亮度 +0.2 EV、偏暖', o: { faceDx: -6, faceDy: 4, faceScale: 0.97, ev: 0.2, tint: [10, 0, -8] }, dx: -6, dy: 4, s: 0.97 },
  ];
  for (const c of cases) {
    const M = img(W, H, c.o);
    const t0 = t();
    const al = A.alignFace(O.im, M.im, O.face);
    const ms = t() - t0;
    const err = Math.hypot(al.dx - c.dx, al.dy - c.dy);
    check(err <= 0.6 && Math.abs(al.scale - c.s) <= 0.006 && al.ok, `${c.name}：平移误差 ≤ 0.6 像素、缩放误差 ≤ 0.006、判为可合成`,
      `估计 (${fx(al.dx)}, ${fx(al.dy)})，缩放 ${fx(al.scale, 4)}，相关 ${fx(al.score, 3)}，平移误差 ${fx(err)} 像素，${fx(ms, 0)} ms`);
  }
  const far = A.alignFace(O.im, img(W, H, { faceScale: 1.1 }).im, O.face);
  check(!far.ok, '脸放大 1.10 倍（超出 0.94–1.06）：判为不可合成', `缩放 ${fx(far.scale, 3)}，相关 ${fx(far.score, 3)}`);
  const other = A.alignFace(O.im, img(W, H, { variant: 'b' }).im, O.face);
  check(!other.ok, '换成结构不同的另一张脸：判为不可合成', `相关 ${fx(other.score, 3)}（门槛 0.62）`);
}

// ———————————————— 二、比对分档 ————————————————
log('\n[二] 比对分档（checkIdentity），600×800，人像品类修图');
{
  const W = 600, H = 800;
  const O = img(W, H, {});
  const skin = S.synthSkin(W, H, {});
  const base = { original: O.im, face: O.face, skin, portrait: true, checkFrame: true, multiFace: false, monochrome: false };
  const run = (name, M, extra, expect) => {
    const t0 = t();
    const r = L.checkIdentity({ ...base, result: M, ...extra });
    const ms = t() - t0;
    const okLevel = Array.isArray(expect) ? expect.includes(r.level) : r.level === expect;
    check(okLevel, `${name} → ${Array.isArray(expect) ? expect.join(' 或 ') : expect}`, `实得 ${r.level}；${L.metricsLine(r.metrics)}${r.reasons.length ? '；' + r.reasons.join('；') : ''}；${fx(ms, 0)} ms`);
    return r;
  };
  run('同一张图自比', O.im, {}, 'consistent');
  run('整体变亮 0.3 EV', img(W, H, { ev: 0.3 }).im, {}, 'consistent');
  const fw = O.face.w;
  run(`脸部区域平移脸宽的 5%（${fx(fw * 0.05, 1)} 像素）`, img(W, H, { faceDx: fw * 0.05 }).im, {}, 'review');
  run('脸部区域换成结构不同的另一张合成脸', img(W, H, { variant: 'b' }).im, {}, 'mismatch');
  run('肤色色相大幅偏移（偏绿偏青）', img(W, H, { skinRgb: [150, 190, 150] }).im, {}, 'mismatch');
  const mono = toGrayImage(img(W, H, { ev: 0.1 }).im);
  run('黑白风格：成片是黑白的，不算肤色变化', mono, { monochrome: true }, 'consistent');
  run('同上但不当黑白风格算（肤色饱和度掉光）', mono, { monochrome: false }, ['review', 'mismatch']);
  run('非人像品类', img(W, H, { variant: 'b' }).im, { portrait: false }, 'na');
  run('人像品类但原片没检出人脸', O.im, { face: null }, 'unknown');
  const r = run('多人品类：结论后带「只比对了主要人物」', O.im, { multiFace: true }, 'consistent');
  check(r.reasons.includes(L.GUARD_REASON.multi) && r.multiFace, '多人品类的理由里有「只比对了主要人物，其他人请逐个看」');
  // 构图：背景里的两块色块挪走（一键改造不比构图）
  const moved = img(W, H, {}).im;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { if (x < W * 0.3 || y > H * 0.7) { const i = 4 * (y * W + x); moved.data[i] = 230; moved.data[i + 1] = 40; moved.data[i + 2] = 200; } }
  run('品类修图：背景大块被改（换背景）', moved, {}, ['review', 'mismatch']);
  const tr = L.checkIdentity({ ...base, result: moved, checkFrame: false });
  check(tr.metrics.frame === null && tr.level === 'consistent', '一键改造（checkFrame 为假）：不比整体构图，换背景不扣分', `实得 ${tr.level}`);
  // 五官位移的单位（2026-11-15 验收：界面上「五官位移 18.4%」配「与原片一致」）：shiftPct 是「占脸宽的百分数」，界面不能再乘 100
  const same = L.checkIdentity({ ...base, result: O.im });
  check(same.metrics.shiftPct !== null && same.metrics.shiftPct < 0.5, '同一张图：五官位移（占脸宽的百分数）接近 0', `${fx(same.metrics.shiftPct, 3)}`);
  const s2 = L.checkIdentity({ ...base, result: img(W, H, { faceDx: fw * 0.02 }).im });
  check(Math.abs(s2.metrics.shiftPct - 2) <= 0.5 && s2.level === 'consistent', '脸平移脸宽的 2%：shiftPct ≈ 2（单位是百分数，不是 0..1 的比例），结论一致', `shiftPct ${fx(s2.metrics.shiftPct)}，${s2.level}`);
  const s5 = L.checkIdentity({ ...base, result: img(W, H, { faceDx: fw * 0.05 }).im });
  check(Math.abs(s5.metrics.shiftPct - 5) <= 0.7 && s5.level === 'review', '脸平移脸宽的 5%：shiftPct ≈ 5，超过 3% 进复核', `shiftPct ${fx(s5.metrics.shiftPct)}，${s5.level}`);
  check(L.shiftText(0.184) === '0.2%' && L.shiftText(18.4) === '18.4%' && L.shiftText(2) === '2.0%' && L.shiftText(0.01) === '不到 0.1%', '五官位移的展示：按百分数原样写，0.184 写成 0.2%（不是 18.4%）', `${L.shiftText(0.184)} / ${L.shiftText(18.4)} / ${L.shiftText(0.01)}`);
  check(L.metricsLine(s2.metrics).includes('五官位移 2.') && L.metricsLine(s2.metrics).includes('占脸宽'), '数值行写「五官位移 x%（占脸宽）」', L.metricsLine(s2.metrics));
}

// ———————————————— 三、保脸合成 ————————————————
log('\n[三] 保脸合成（keepFace），1086×1448（模型原生 3:4 的尺寸）');
{
  const W = 1086, H = 1448;
  const Oo = { };
  const O = img(W, H, Oo);
  const skin = S.synthSkin(W, H, Oo);
  // 模型成片：整体亮 0.35 EV、偏暖、皮肤磨平（grain 0）、脸挪了 (5, 3)、眼睛和嘴被画大（a2）
  const Mo = { ev: 0.35, tint: [8, 0, -6], grain: 0, faceDx: 5, faceDy: 3, variant: 'a2', seed: 3 };
  const M = img(W, H, Mo);
  const dbg = {};
  const t0 = t();
  const kr = L.keepFace({ model: M.im, detail: O.im, skin, face: O.face, monochrome: false }, undefined, dbg);
  const ms = t() - t0;
  check(!!kr, '模型成片改了亮度、色调、磨了皮、挪了 5 像素、放大了眼和嘴：配准过关，做了合成', kr ? `配准 (${fx(kr.alignment.dx)}, ${fx(kr.alignment.dy)})，缩放 ${fx(kr.alignment.scale, 4)}，相关 ${fx(kr.alignment.score, 3)}` : '返回了 null');
  log(`  · 单张保脸合成耗时（含配准）：${fx(ms, 0)} ms（Node ${process.version}，方案目标 200–500 ms）`);
  check(ms < 1500, '单张保脸合成（含配准）在 1.5 秒内', `${fx(ms, 0)} ms`);
  if (kr) {
    const out = kr.image;
    // 重新打光前的原片（细节来源）按 keepFace 估出的配准对到成片格子上：O'
    const fb = S.featureBoxes(W, H, Oo);
    const inv = A.inverse(O.face, kr.alignment);
    const Oshift = P.makeImage(W, H);
    const chans = [0, 1, 2].map((c) => P.channel(O.im, c));
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const [xa, ya] = inv(x, y); const i = 4 * (y * W + x); for (let c = 0; c < 3; c++) Oshift.data[i + c] = P.sample(chans[c], W, H, xa, ya); Oshift.data[i + 3] = 255; }
    for (const k of ['eyeL', 'eyeR', 'mouth']) {
      const mapped = A.mapBox(fb[k], kr.alignment);
      const b = { x: Math.round(mapped.x), y: Math.round(mapped.y), w: Math.round(mapped.w), h: Math.round(mapped.h) };
      const cOut = P.ncc(grayBox(out, b), grayBox(Oshift, b));
      const cRaw = P.ncc(grayBox(M.im, b), grayBox(Oshift, b));
      check(cOut >= 0.95, `${{ eyeL: '左眼', eyeR: '右眼', mouth: '嘴' }[k]}：保脸成片与重新打光前的原片结构相关 ≥ 0.95`, `保脸成片 ${fx(cOut, 4)}，模型原样 ${fx(cRaw, 4)}`);
    }
    // 遮罩外与模型逐像素相同
    let outside = 0, diff = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const rx = x - dbg.roi.x, ry = y - dbg.roi.y;
      const f = rx >= 0 && ry >= 0 && rx < dbg.roi.w && ry < dbg.roi.h ? dbg.mask[ry * dbg.roi.w + rx] : 0;
      if (f > 0) continue;
      outside++;
      const i = 4 * (y * W + x);
      for (let c = 0; c < 4; c++) if (out.data[i + c] !== M.im.data[i + c]) diff++;
    }
    check(diff === 0, '脸部遮罩外与模型成片逐像素相同', `遮罩外 ${outside} 像素，不同的字节 ${diff}`);
    // 频段：脸颊一块，高频来自原片、低频来自模型
    const fwid = O.face.w;
    const cheek = { x: Math.round(O.face.x + O.face.w * 0.18 + kr.alignment.dx), y: Math.round(O.face.y + O.face.h * 0.55 + kr.alignment.dy), w: Math.round(fwid * 0.16), h: Math.round(fwid * 0.12) };
    const sig = Math.max(2, 0.035 * fwid);
    const band = (im) => { const g = P.toGray(im); const lo = P.gaussBlur(g, W, H, sig); return { g, lo }; };
    const bo = band(out), bO = band(Oshift), bM = band(M.im);
    const pick = (arr) => { const o = []; for (let y = cheek.y; y < cheek.y + cheek.h; y++) for (let x = cheek.x; x < cheek.x + cheek.w; x++) o.push(arr[y * W + x]); return Float32Array.from(o); };
    const hp = (b) => { const g = pick(b.g), lo = pick(b.lo); return g.map((v, i) => v - lo[i]); };
    const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
    const hpOut = hp(bo), hpO = hp(bO), hpM = hp(bM);
    const cHO = P.ncc(hpOut, hpO), cHM = P.ncc(hpOut, hpM);
    check(cHO >= 0.9, '脸颊：保脸成片的高频（毛孔、纹理）来自原片', `与原片高频相关 ${fx(cHO, 3)}，与模型高频相关 ${fx(cHM, 3)}`);
    const lOut = mean(pick(bo.lo)), lM = mean(pick(bM.lo)), lO = mean(pick(bO.lo));
    check(Math.abs(lOut - lM) <= 3 && Math.abs(lO - lM) > 10, '脸颊：保脸成片的低频（肤色、光影）来自模型', `低频均值：保脸 ${fx(lOut, 1)}，模型 ${fx(lM, 1)}，原片 ${fx(lO, 1)}`);
    // 痣：原片有、模型磨皮后也在（a2 保留了痣）——换一个模型把痣去掉的情况
  }
  // 痣来自原片：模型把痣磨掉，保脸成片里痣回来
  {
    const noMole = S.synthFace(W, H, { ev: 0.3, grain: 0 });
    const v = S.VARIANTS.a; const g = { fw: W * 0.34 }; g.fh = g.fw * 1.3; const cx = W * 0.5, top = H * 0.42 - g.fh / 2;
    // 用皮肤色把痣盖掉（模拟模型磨掉了痣）
    const Mi = P.makeImage(W, H, noMole.data);
    const [mu, mt] = v.moles[0];
    const mx = Math.round(cx + mu * g.fw), my = Math.round(top + mt * g.fh);
    const r = Math.round(0.03 * g.fw);
    const ref = 4 * ((my - 3 * r) * W + mx);
    for (let y = my - r; y <= my + r; y++) for (let x = mx - r; x <= mx + r; x++) { const i = 4 * (y * W + x); for (let c = 0; c < 3; c++) Mi.data[i + c] = Mi.data[ref + c]; }
    const kr2 = L.keepFace({ model: Mi, detail: O.im, skin, face: O.face, monochrome: false });
    const dark = (im) => { let m = 255; for (let y = my - 3; y <= my + 3; y++) for (let x = mx - 3; x <= mx + 3; x++) { const i = 4 * (y * W + x); m = Math.min(m, 0.2126 * im.data[i] + 0.7152 * im.data[i + 1] + 0.0722 * im.data[i + 2]); } return m; };
    const around = (im) => { const i = ref; return 0.2126 * im.data[i] + 0.7152 * im.data[i + 1] + 0.0722 * im.data[i + 2]; };
    check(!!kr2 && around(kr2.image) - dark(kr2.image) > 40 && around(Mi) - dark(Mi) < 10, '模型磨掉了痣：保脸成片里的痣来自原片，回来了', kr2 ? `痣与周围皮肤的亮度差：保脸 ${fx(around(kr2.image) - dark(kr2.image), 0)}，模型原样 ${fx(around(Mi) - dark(Mi), 0)}` : '没合成');
  }
  // 配准不过关
  const bad = L.keepFace({ model: img(W, H, { variant: 'b' }).im, detail: O.im, skin, face: O.face, monochrome: false });
  check(bad === null, '模型把脸画成另一张脸：配准不过关，keepFace 返回 null（不合成）');
  const big = L.keepFace({ model: img(W, H, { faceScale: 1.1 }).im, detail: O.im, skin, face: O.face, monochrome: false });
  check(big === null, '模型把脸放大 10%：配准不过关，keepFace 返回 null');
  // 黑白
  const monoM = toGrayImage(img(W, H, { ev: 0.2, grain: 0 }).im);
  const dm = {};
  const km = L.keepFace({ model: monoM, detail: O.im, skin, face: O.face, monochrome: true }, undefined, dm);
  let unequal = 0, faceCount = 0;
  if (km) {
    const fb = O.face;
    for (let y = Math.round(fb.y); y < fb.y + fb.h; y++) for (let x = Math.round(fb.x); x < fb.x + fb.w; x++) {
      const i = 4 * (y * W + x); faceCount++;
      if (km.image.data[i] !== km.image.data[i + 1] || km.image.data[i + 1] !== km.image.data[i + 2]) unequal++;
    }
  }
  check(!!km && unequal === 0, '黑白风格：保脸成片的脸部三个通道相等（没有一块彩色的脸）', km ? `脸框内 ${faceCount} 像素，通道不等的 ${unequal}` : '没合成');
  if (km) {
    let colourInMask = 0;
    for (let y = 0; y < dm.roi.h; y++) for (let x = 0; x < dm.roi.w; x++) { if (dm.mask[y * dm.roi.w + x] <= 0) continue; const i = 4 * ((dm.roi.y + y) * W + dm.roi.x + x); if (km.image.data[i] !== km.image.data[i + 1] || km.image.data[i + 1] !== km.image.data[i + 2]) colourInMask++; }
    check(colourInMask === 0, '黑白风格：整个保脸遮罩内三个通道都相等', `通道不等的 ${colourInMask}`);
  }
  // 对保脸成片重跑比对：应当一致
  if (kr) {
    const g2 = L.checkIdentity({ original: O.im, result: kr.image, face: O.face, skin, portrait: true, checkFrame: true, multiFace: false, monochrome: false }, kr.alignment);
    const g1 = L.checkIdentity({ original: O.im, result: M.im, face: O.face, skin, portrait: true, checkFrame: true, multiFace: false, monochrome: false });
    check(['consistent', 'review'].includes(g2.level) && (g2.metrics.structure ?? 0) > (g1.metrics.structure ?? 0), '保脸成片重跑比对：脸部结构比模型原样更接近原片',
      `模型原样 ${g1.level}（${L.metricsLine(g1.metrics)}）→ 保脸成片 ${g2.level}（${L.metricsLine(g2.metrics)}）`);
  }
}

// ———————————————— 四、局部闸门 ————————————————
log('\n[四] 局部重做的闸门与贴回（compositeRegion）');
{
  const W = 800, H = 1000;
  const base = img(W, H, {}).im;
  // 选区放在背景里有纹理的一块（右上角）
  const box = { x: 575, y: 30, w: 200, h: 280 };
  const crop = (im, b) => { const o = P.makeImage(b.w, b.h); for (let y = 0; y < b.h; y++) o.data.set(im.data.subarray(4 * ((b.y + y) * im.width + b.x), 4 * ((b.y + y) * im.width + b.x + b.w)), 4 * y * b.w); return o; };
  const blk = crop(base, box);
  const edit = (fn, b = blk) => { const o = P.cloneImage(b); for (let y = 0; y < o.height; y++) for (let x = 0; x < o.width; x++) fn(o.data, 4 * (y * o.width + x), x, y, o); return o; };
  // 合格：中间一块轻微提亮去皱（边缘不动）
  // 合格：整块轻微柔化（σ = 1.2）再提亮 4 级（模拟去皱、补光这类小改动）
  const good = (() => { const o = P.makeImage(blk.width, blk.height); for (const c of [0, 1, 2]) { const g = P.gaussBlur(P.channel(blk, c), blk.width, blk.height, 1.2); for (let i = 0; i < g.length; i++) o.data[4 * i + c] = Math.min(255, g[i] + 4); } for (let i = 3; i < o.data.length; i += 4) o.data[i] = 255; return o; })();
  const ok = RG.compositeRegion(base, box, good);
  check(ok.ok, '轻微修改的一块（柔化 + 提亮 4 级）：过闸门', JSON.stringify(Object.fromEntries(Object.entries(ok.metrics).map(([k, v]) => [k, +Number(v).toFixed(3)]))));
  if (ok.ok) {
    let changedOutside = 0, changedInside = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const inside = x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
      const i = 4 * (y * W + x);
      const same = ok.image.data[i] === base.data[i] && ok.image.data[i + 1] === base.data[i + 1] && ok.image.data[i + 2] === base.data[i + 2] && ok.image.data[i + 3] === base.data[i + 3];
      if (!same) { if (inside) changedInside++; else changedOutside++; }
    }
    check(changedOutside === 0 && changedInside > 0, '贴回后选区外逐像素不变、选区内有变化', `选区外变了 ${changedOutside} 像素，选区内变了 ${changedInside} 像素，羽化 ${ok.metrics.feather} 像素`);
  }
  // 画幅差 3%
  const wide = P.resizeImage(good, Math.round(good.width * 1.03), good.height);
  const ra = RG.compositeRegion(base, box, wide);
  check(!ra.ok && ra.reject === 'aspect', '画幅差 3%：拒绝（aspect）', `画幅比 ${fx(ra.metrics.aspect, 3)}`);
  // 整块换成纯色
  const flat = edit((d, i) => { d[i] = 128; d[i + 1] = 120; d[i + 2] = 110; });
  const rf = RG.compositeRegion(base, box, flat);
  check(!rf.ok && rf.reject === 'structure', '整块换成纯色：拒绝（structure）', `结构相关 ${fx(rf.metrics.structure, 3)}`);
  // 整体偏色 50
  const tint = edit((d, i) => { d[i] = Math.min(255, d[i] + 50); });
  const rc = RG.compositeRegion(base, box, tint);
  check(!rc.ok && rc.reject === 'colour', '红通道整体偏 50：拒绝（colour）', `偏移 ${fx(rc.metrics.colourShift, 1)}，通道差 ${fx(rc.metrics.colourSpread, 1)}`);
  // 原样返回
  const ru = RG.compositeRegion(base, box, blk);
  check(!ru.ok && ru.reject === 'unchanged', '原样返回：判「没变化」（unchanged）', `最大误差 ${ru.metrics.maxError}`);
  // 接缝：只有边缘一圈变了很多
  // 最外圈 3 像素逐像素 ±60 交替（缩小后互相抵消，结构与平均色几乎不变，只有接缝处误差大）
  const seam = edit((d, i, x, y, o) => { const ring = x < 3 || y < 3 || x >= o.width - 3 || y >= o.height - 3; if (ring) for (let c = 0; c < 3; c++) d[i + c] = Math.max(0, Math.min(255, d[i + c] + ((x + y) % 2 ? 60 : -60))); });
  const re = RG.compositeRegion(base, box, seam);
  check(!re.ok && re.reject === 'edge', '只有最外圈 3 像素变化很大：拒绝（edge）', `实得 ${re.ok ? '通过' : re.reject}；边缘 90 分位 ${fx(re.metrics.edgeP90, 1)}，均值 ${fx(re.metrics.edgeMean, 1)}`);
  // 去背景杂物：内容大改但边缘衔接，放宽结构门槛后通过
  // 去背景杂物：底图这一块里有个杂物（深色竖条，占选区宽 10%、高 40%），模型把它去掉、按周围背景补全
  const base2 = P.cloneImage(base);
  const obj = { x0: Math.round(box.w * 0.45), x1: Math.round(box.w * 0.55), y0: Math.round(box.h * 0.3), y1: Math.round(box.h * 0.7) };
  for (let y = obj.y0; y < obj.y1; y++) for (let x = obj.x0; x < obj.x1; x++) { const i = 4 * ((box.y + y) * W + box.x + x); base2.data[i] = 80; base2.data[i + 1] = 78; base2.data[i + 2] = 86; }
  const declutter = good;
  const strict = RG.compositeRegion(base2, box, declutter);
  const relaxed = RG.compositeRegion(base2, box, declutter, { relaxStructure: true });
  check(!strict.ok && strict.reject === 'structure' && relaxed.ok, '去掉了一个杂物的一块：默认门槛拒绝，「去背景杂物」放宽到 0.5 后通过', `结构相关 ${fx(strict.metrics.structure, 3)}，默认门槛实得 ${strict.ok ? '通过' : strict.reject}，放宽后 ${relaxed.ok ? '通过' : relaxed.reject}`);
  // 选区校验
  check(RG.regionProblem({ x: 0.1, y: 0.1, w: 0.04, h: 0.3 }, W, H) === '选区太小，请重新框选。', '选区宽不到 5%：提示「选区太小，请重新框选」');
  check(RG.regionProblem({ x: 0.1, y: 0.1, w: 0.07, h: 0.3 }, 600, 4000) === '选区太小，请重新框选。', '选区宽不到 64 像素：提示「选区太小」');
  check(RG.regionProblem({ x: 0.1, y: 0.1, w: 0.3, h: 0.3 }, W, H) === null, '合规的选区：没有问题');
  const f = img(W, H, {}).face;
  check(RG.regionTouchesFace({ x: f.x / W, y: f.y / H, w: 0.1, h: 0.1 }, f, null, W, H) && !RG.regionTouchesFace({ x: 0.82, y: 0.02, w: 0.15, h: 0.1 }, f, null, W, H), '选区碰到脸框（外扩 25%）判为碰到脸，远处的不算');
  const sk = S.synthSkin(W, H, {});
  check(RG.regionTouchesFace({ x: 0.42, y: 0.72, w: 0.16, h: 0.1 }, null, sk, W, H), '没有脸框时按皮肤掩膜占比（> 3%）判断（脖子）');
}

// ———————————————— 五、成片比例 ————————————————
log('\n[五] 成片比例：模型原图居中裁到原片比例（1K 档），宽高与原片比例之差不超过 1 像素');
{
  const natives = { portrait: { width: 1086, height: 1448 }, tall: { width: 1024, height: 1536 }, wide: { width: 1536, height: 1024 }, square: { width: 1254, height: 1254 } };
  const cases = [
    { name: '3:4', src: [3000, 4000], native: natives.portrait },
    { name: '2:3', src: [4000, 6000], native: natives.tall },
    { name: '16:9', src: [3840, 2160], native: natives.wide },
    { name: '5:7', src: [2500, 3500], native: natives.portrait },
    { name: '不规则 4000×2671', src: [4000, 2671], native: natives.wide },
    { name: '不规则 2671×4000，模型给了方图', src: [2671, 4000], native: natives.square },
  ];
  for (const c of cases) {
    const [ow, oh] = c.src;
    const s = L.targetSize({ w: ow, h: oh }, '1k', c.native);
    const err = Math.abs(s.width - Math.round(s.height * ow / oh));
    check(err <= 1 && s.width <= c.native.width && s.height <= c.native.height, `${c.name}（模型原生 ${c.native.width}×${c.native.height}）`, `成片 ${s.width}×${s.height}，|宽 − round(高 × 原宽 ÷ 原高)| = ${err}`);
  }
}

log(`\n结果：通过 ${passes} 项，失败 ${failures} 项`);
mkdirSync(logDir, { recursive: true });
writeFileSync(join(logDir, 'guard.log'), lines.join('\n') + '\n');
process.exit(failures ? 1 : 0);
