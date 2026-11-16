// 修图配方单元测试：范围锁、规则保底、大模型建议合并。
// 用法：NODE_PATH=... node tests/recipe/run-recipe.cjs（npm run test:recipe）。用 esbuild 把 TS 打成 CJS 再执行。失败退出码 1。
const { join } = require('node:path');
const { buildSync } = require('esbuild');

const code = buildSync({
  entryPoints: [join(__dirname, '../../packages/recipe/src/index.ts')],
  bundle: true, format: 'cjs', platform: 'node', write: false, target: 'node18',
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
const R = mod.exports;

let pass = 0, fail = 0;
function check(ok, what, detail) {
  if (ok) pass++; else fail++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail !== undefined ? `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
}
const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e;

console.log('范围锁 clampRecipe');
{
  const r = R.clampRecipe({ look: 'film', strength: 1.7, even: -0.3, blemish: '0.5', light: NaN, glow: 'abc', scene: 'wedding', evil: '<script>', engine: '0.2' });
  check(r.strength === 1 && r.even === 0, '越界夹回', r);
  check(r.blemish === 0.5, '数字字符串接受', r.blemish);
  check(r.light === R.DEFAULT_FULL_RECIPE.light && r.glow === R.DEFAULT_FULL_RECIPE.glow, '非法数值回退默认', [r.light, r.glow]);
  check(!('evil' in r), '未知字段丢弃', Object.keys(r));
  check(r.look === 'film' && r.scene === 'wedding', '合法枚举保留');
  const r2 = R.clampRecipe({ look: 'rainbow', scene: 'party', engine: 42 });
  check(r2.look === 'toukou' && r2.scene === null && r2.engine === R.ENGINE_VERSION, '非法枚举与 engine 回退', r2);
  for (const bad of [null, undefined, 3, 'x', [1, 2]]) {
    const r3 = R.clampRecipe(bad);
    check(JSON.stringify(r3) === JSON.stringify(R.DEFAULT_FULL_RECIPE), `非对象输入 ${JSON.stringify(bad)} → 默认配方`);
  }
  const r4 = R.clampRecipe({ ...R.DEFAULT_FULL_RECIPE, scene: null });
  check(r4.scene === null, 'scene 显式 null 保留');
  // 全部数值都在 RANGES 内（随机模糊测试）
  let ok = true;
  for (let i = 0; i < 2000; i++) {
    const o = {}; for (const k of R.NUMERIC_FIELDS) o[k] = (Math.random() - 0.3) * 10;
    const c = R.clampRecipe(o);
    for (const k of R.NUMERIC_FIELDS) if (!(c[k] >= R.RANGES[k][0] && c[k] <= R.RANGES[k][1])) ok = false;
  }
  check(ok, '2000 组随机输入全部落在范围内');
  check(JSON.stringify(Object.keys(R.DEFAULT_RECIPE)) === JSON.stringify(['engine', 'look', 'strength']) && R.LOOKS.length === 4, '旧导出 DEFAULT_RECIPE / LOOKS 形状未变');
}

console.log('规则保底 ruleRecipe');
const typical = { hasFace: true, skinY: 0.25, blemishes: 3, moles: 4, blotchReduction: 0.34, textureKept: 0.95, wbShift: 0.09, aspect: 0.75, faceFrac: 0.28, lightLift: 0.2, scene: null };
{
  const t = R.ruleTrace(typical);
  check(t.applied.length === 0 && t.recipe.look === 'toukou' && t.recipe.light === 0.6, '典型自拍（样片的实测数）→ 界面默认配方，不触发规则', t);
  const dark = R.ruleTrace({ ...typical, skinY: 0.08 });
  check(dark.applied.includes('very-dark') && dark.recipe.light > t.recipe.light, '很暗的照片多给补光', dark.recipe.light);
  const dim = R.ruleTrace({ ...typical, skinY: 0.15 });
  check(dim.recipe.light > t.recipe.light && dim.recipe.light < dark.recipe.light, '偏暗介于中间', dim.recipe.light);
  const bright = R.ruleTrace({ ...typical, skinY: 0.55 });
  check(bright.recipe.light < t.recipe.light && bright.recipe.glow < t.recipe.glow, '很亮的照片少补光少柔光', bright.recipe);
  const spots = R.ruleTrace({ ...typical, blemishes: 25 });
  check(spots.recipe.blemish === 1 && spots.recipe.even <= 0.6, '斑点多：祛瑕满、匀肤不过 0.6', spots.recipe);
  const blotchy = R.ruleTrace({ ...typical, blotchReduction: 0.55 });
  check(blotchy.recipe.even > t.recipe.even, '色块多：匀肤加一点', blotchy.recipe.even);
  const spotsBlotchy = R.ruleTrace({ ...typical, blemishes: 25, blotchReduction: 0.55 });
  check(spotsBlotchy.recipe.even <= 0.6, '斑点多又色块多：匀肤仍不过 0.6', spotsBlotchy.recipe.even);
  const tex = R.ruleTrace({ ...typical, textureKept: 0.8 });
  check(near(tex.recipe.even, 0.55), '纹理保留低：匀肤减 0.15', tex.recipe.even);
  const flat = R.ruleTrace({ ...typical, lightLift: 0.03 });
  check(flat.recipe.light < t.recipe.light, '光本来就匀：少补光', flat.recipe.light);
  const noFace = R.ruleTrace({ hasFace: false, skinY: 0, wbShift: 0.2, aspect: 1.5 });
  check(noFace.recipe.look !== 'toukou' && noFace.recipe.strength <= 0.5 && noFace.recipe.even === 0 && noFace.recipe.light === 0 && noFace.recipe.blemish === 0,
    '没有人脸：强度降低、不修皮肤、不选透光', noFace.recipe);
  const noFaceFilm = R.ruleRecipe({ hasFace: false, scene: 'portrait' });
  check(noFaceFilm.look === 'film', '没有人脸但场景是写真：保留胶片', noFaceFilm.look);
  const cast = R.ruleTrace({ ...typical, scene: 'id', wbShift: 0.2 });
  check(cast.recipe.look === 'genshoku' && cast.recipe.strength >= 0.7, '证件照偏色：原色、强度不低于 0.7', cast.recipe);
  const small = R.ruleTrace({ ...typical, faceFrac: 0.01 });
  check(near(small.recipe.light, 0.3) && near(small.recipe.glow, 0.15), '脸很小：补光柔光减半', small.recipe);
  const wedding = R.ruleRecipe({ ...typical, scene: 'wedding' });
  check(wedding.look === 'toukou' && wedding.glow === 0.45 && wedding.scene === 'wedding', '婚纱起点', wedding);
  const biz = R.ruleRecipe({ ...typical, scene: 'business' });
  check(biz.look === 'shitsukan', '商务起点：质感', biz.look);
  const veryDarkBright = R.ruleRecipe({ ...typical, skinY: 0.01, lightLift: 0.5, scene: 'wedding' });
  check(veryDarkBright.light <= 1, '叠加后仍在范围内', veryDarkBright.light);
  check(JSON.stringify(R.ruleRecipe(typical)) === JSON.stringify(R.ruleRecipe({ ...typical })), '纯函数：同样输入同样输出');
  check(R.ruleRecipe({ hasFace: true }).look === 'toukou', '事实缺省时不崩');
  // factsFrom：从会话结构取事实
  const f = R.factsFrom({ width: 1280, height: 1707, report: { hasFace: true, blemishesRemoved: 3, molesKept: 4, blotchReduction: 0.342, textureKept: 0.948, faceFrac: 0.283, lightLift: 0.2 },
    stats: { skinY: 0.227, wbGain: [0.948, 1.006, 1.091] } });
  check(near(f.wbShift, Math.log(1.091), 1e-9) && near(f.aspect, 1280 / 1707) && f.skinY === 0.227, 'factsFrom 取值', f);
}

console.log('建议合并 mergeAdvice');
{
  const base = R.ruleRecipe(typical);
  for (const bad of [null, undefined, 'json', 42, [], {}, { light: 0.9 }, { light: 0.9, confidence: 2 }, { light: 0.9, confidence: 'high' }, { light: 0.9, confidence: 0.2 }]) {
    check(JSON.stringify(R.mergeAdvice(base, bad)) === JSON.stringify(base), `非法/低置信建议 ${JSON.stringify(bad)} → 原样`);
  }
  const m1 = R.mergeAdvice(base, { light: 0.8, confidence: 1 });
  check(near(m1.light, 0.8), '置信 1、在微调范围内：照单全收', m1.light);
  const m2 = R.mergeAdvice(base, { light: 1, confidence: 1 });
  check(near(m2.light, 0.6 + R.ADVICE_MAX_DELTA.light), '超出微调幅度：只挪 ±最大幅度', m2.light);
  const m3 = R.mergeAdvice(base, { light: 0.8, confidence: 0.5 });
  check(near(m3.light, 0.7), '置信 0.5：只挪一半', m3.light);
  const m4 = R.mergeAdvice(base, { look: 'film', confidence: 0.6 });
  check(m4.look === base.look, '换风格置信不够：不换', m4.look);
  const m5 = R.mergeAdvice(base, { look: 'film', confidence: 0.9, even: 'lots', hack: 1 });
  check(m5.look === 'film' && m5.even === base.even && !('hack' in m5), '换风格置信够：换；非法字段忽略', m5);
  const m6 = R.mergeAdvice(base, { look: 'disco', strength: -5, confidence: 0.9 });
  check(m6.look === base.look && near(m6.strength, base.strength - 0.2 * 0.9), '非法风格不换、负值也只挪最大幅度', m6);
  const m7 = R.mergeAdvice(base, { light: 0.4, glow: 0.5, confidence: 0.9, fieldConfidence: { light: 0.1, glow: 1 } });
  check(m7.light === base.light && near(m7.glow, 0.5), '按字段置信度：低置信字段不改', m7);
  const nf = R.ruleRecipe({ hasFace: false });
  const m8 = R.mergeAdvice(nf, { look: 'toukou', even: 0.9, light: 0.9, glow: 0.1, confidence: 1 }, { hasFace: false });
  check(m8.look !== 'toukou' && m8.even === 0 && m8.light === 0, '没有人脸：不许换透光、不许加皮肤项', m8);
  const m9 = R.mergeAdvice(base, { scene: 'id', confidence: 0.8 });
  check(m9.scene === 'id' && m9.look === base.look, '场景提示只改 scene，不连带换风格', m9);
  let ok = true;
  for (let i = 0; i < 2000; i++) {
    const adv = { confidence: Math.random() * 1.2 }; for (const k of R.NUMERIC_FIELDS) adv[k] = (Math.random() - 0.5) * 6;
    const m = R.mergeAdvice(base, adv);
    for (const k of R.NUMERIC_FIELDS) if (!(m[k] >= R.RANGES[k][0] && m[k] <= R.RANGES[k][1] && Math.abs(m[k] - base[k]) <= R.ADVICE_MAX_DELTA[k] + 1e-3)) ok = false;
  }
  check(ok, '2000 组随机建议：结果都在范围内且离规则配方不超过最大幅度');
}

console.log(`\n${pass} 项通过，${fail} 项未通过`);
process.exit(fail ? 1 : 0);
