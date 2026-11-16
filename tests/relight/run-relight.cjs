// 补光对照测试：TS 版（packages/engine/src/relight.ts）与 Python 参考（reference/relight.py）在合成场景上比较，
// 并检查两者对「已知球谐光照」的拟合精度。
// 用法：cd tests/relight && python3 make_ref.py；再 NODE_PATH=... node tests/relight/run-relight.cjs（npm run test:relight）
// 失败时退出码为 1。
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

const here = __dirname;
if (!existsSync(join(here, 'meta.json'))) { console.error('缺少参考数据：先运行 cd tests/relight && python3 make_ref.py'); process.exit(1); }
const code = buildSync({
  entryPoints: [join(here, '../../packages/engine/src/relight.ts')],
  bundle: true, format: 'cjs', platform: 'node', write: false, target: 'node18',
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
const R = mod.exports;

const meta = JSON.parse(readFileSync(join(here, 'meta.json'), 'utf8'));
const f32 = (n) => { const b = readFileSync(join(here, n + '.bin')); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
const { W, H, geom } = meta;
const L = Float64Array.from(f32('L')), mask = Float64Array.from(f32('mask'));
const gainPy = f32('gain'), nPy = f32('normals');

const t0 = performance.now();
const r = R.relightLogGain(L, mask, W, H, geom);
const ms = performance.now() - t0;

let nErr = 0; for (let i = 0; i < nPy.length; i++) nErr = Math.max(nErr, Math.abs(r.normals[i] - nPy[i]));
let gErr = 0, gMax = 0; for (let i = 0; i < gainPy.length; i++) { gErr = Math.max(gErr, Math.abs(r.gain[i] - gainPy[i])); gMax = Math.max(gMax, Math.abs(gainPy[i])); }
let cErrPy = 0, cErrTrue = 0, cDirTrue = 0;
for (let j = 0; j < 9; j++) {
  cErrPy = Math.max(cErrPy, Math.abs(r.cSrc[j] - meta.c_src[j]));
  cErrTrue = Math.max(cErrTrue, Math.abs(r.cSrc[j] - meta.c_true[j]));
}
for (const j of [1, 3]) cDirTrue = Math.max(cDirTrue, Math.abs(r.cSrc[j] - meta.c_true[j]));
// 着色误差：拟合系数与真值在掩膜内的 RMS（c[0] 与 c[2]、c[6] 在可见半球上部分共线，单个系数误差不如着色误差有意义）
let se = 0, cnt = 0; const B = new Float64Array(9);
for (let i = 0; i < W * H; i++) {
  if (mask[i] <= 0.5) continue;
  R.sh9(r.normals[3 * i], r.normals[3 * i + 1], r.normals[3 * i + 2], B);
  let d = 0; for (let j = 0; j < 9; j++) d += B[j] * (r.cSrc[j] - meta.c_true[j]);
  se += d * d; cnt++;
}
const shadeRms = Math.sqrt(se / cnt);

// strength=0 / light=0 的恒等性在管线里由着色器保证；这里再检查增益图的软限幅：|gain| ≤ 0.6 EV
const limit = 0.6 * Math.LN2;
let over = 0; for (let i = 0; i < r.gain.length; i++) if (Math.abs(r.gain[i]) > limit + 1e-9) over++;
// 掩膜外远处（权重 0）增益应为 0
let outside = 0; for (let i = 0; i < W; i++) outside = Math.max(outside, Math.abs(r.gain[i]));   // 第一行在脸外

const f = (v, d = 4) => v.toFixed(d);
console.log(`法线场    TS 与 Python 最大差 ${nErr.toExponential(2)}`);
console.log(`拟合系数  TS 与 Python 最大差 ${cErrPy.toExponential(2)}；与真值：方向项(c1,c3) 最大误差 ${f(cDirTrue)}、全部 9 项最大误差 ${f(cErrTrue)}、着色 RMS ${f(shadeRms)}（log）`);
console.log(`          残差 ${f(r.resid)}  格数 ${r.cells}  ok=${r.ok}`);
console.log(`增益图    TS 与 Python 最大差 ${gErr.toExponential(2)}（增益幅度最大 ${f(gMax, 3)} log）  超限格数 ${over}  脸外增益 ${outside.toExponential(1)}`);
console.log(`阴影侧提亮 TS ${f(r.liftEv, 3)} EV / Python ${f(meta.lift_ev, 3)} EV  耗时 ${ms.toFixed(0)} ms（${W}×${H}）`);

const fails = [];
if (!(nErr < 1e-5)) fails.push('法线场与 Python 不一致');
if (!(cErrPy < 1e-4)) fails.push('拟合系数与 Python 不一致');
if (!(gErr < 1e-4)) fails.push('增益图与 Python 不一致');
if (!(cDirTrue < 0.03)) fails.push('光照方向项拟合误差 ≥ 0.03');
if (!(cErrTrue < 0.12)) fails.push('系数拟合误差 ≥ 0.12');
if (!(shadeRms < 0.01)) fails.push('着色 RMS 误差 ≥ 0.01');
if (!r.ok) fails.push('合成场景上拟合被判为不可信');
if (over) fails.push('增益超出 ±0.6 EV');
if (!(outside < 1e-6)) fails.push('脸外增益不为 0');
if (!(Math.abs(r.liftEv - meta.lift_ev) < 1e-3)) fails.push('阴影侧提亮与 Python 不一致');
if (fails.length) { console.error('未通过：\n  ' + fails.join('\n  ')); process.exit(1); }
console.log('通过');
