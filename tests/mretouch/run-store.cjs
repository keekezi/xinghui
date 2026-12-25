// 模型修图底座的状态测试（node tests/mretouch/run-store.cjs）。不需要浏览器。
// 做法：用 esbuild 把 apps/web/src/mretouch/{store,prefs} 打成一个 CommonJS 文件放到 tmp/mretouch-store/，在 Node 里 require 后断言。
// 覆盖（方案 8 节底座验收）：同一张照片只有一版已通过、approve 对人像返回 need-face-check、超过 6 版挤掉最早的未通过版本并返回它、
// resetAll 清空同意与任务、forgetPhoto 返回该张全部图片键、bulkApprovable 不含黄点红点的版本；另测改脸型版本、本机记忆、常用配方。
const { mkdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

const root = join(__dirname, '../..');
const src = join(root, 'apps/web/src/mretouch');
const outDir = join(root, 'tmp/mretouch-store');

let failures = 0, total = 0;
function check(ok, what, detail = '') {
  total++;
  console.log(`${ok ? '  ✓' : '  ✗'} ${what}${detail ? `：${detail}` : ''}`);
  if (!ok) failures++;
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function section(name) { console.log(`\n【${name}】`); }

// 假的 localStorage：store 一加载就读偏好，必须先放好。预置一份带坏项的偏好，看校验
const ls = new Map();
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => { ls.set(k, String(v)); }, removeItem: (k) => { ls.delete(k); } },
  configurable: true, writable: true,
});
ls.set('xh.mretouch.mode', 'model');
ls.set('xh.mretouch.prefs', JSON.stringify({
  concurrency: 7, saveToAssets: false, lastStyles: { wedding: 'korean', bad: 3 },
  spec: { kind: 'recipe', category: 'wedding', tier: 'refined', style: 'korean', options: { skin: 45, preserveMoles: true, darkCircles: true, strayHair: false }, custom: '不该留下', base: 'original', out: '2k', keepFace: true, provider: null },
  favorites: [{ id: 'f1', name: '婚纱精修', spec: { kind: 'recipe' } }, null],
}));

mkdirSync(outDir, { recursive: true });
buildSync({
  stdin: { contents: "export * as store from './store';\nexport * as prefs from './prefs';", resolveDir: src, loader: 'ts' },
  bundle: true, format: 'cjs', platform: 'node', target: 'node22', outfile: join(outDir, 'store.cjs'),
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning',
});
const { store: S, prefs: P } = require(join(outDir, 'store.cjs'));
const mr = S.mr;

// ───── 构造假数据 ─────
const report = (level) => ({ level, metrics: { faceIou: null, structure: null, shiftPct: null, scale: null, hueDeg: null, ev: null, satRatio: null, frame: null, weakTiles: null }, reasons: [], multiFace: false });
let vn = 0;
function version(photoId, { level = 'consistent', keptLevel = null, reshape = false, faceChecked = false } = {}) {
  vn++;
  const id = `v${vn}`;
  return {
    id, photoId, seq: vn, createdAt: vn, spec: S.DEFAULT_SPEC, prompt: 'p', title: 't', hash: 'h',
    base: 'original', baseFellBack: false, parentId: null, region: null, sourceRatio: { w: 3, h: 4 },
    width: 1086, height: 1448, native: { width: 1086, height: 1448 }, model: 'm', provider: 'primary', fallback: false, ms: 1,
    rawKey: `${id}-raw`, keptKey: keptLevel ? `${id}-kept` : null, baseKey: `${id}-base`, thumbKey: `${id}-thumb`,
    show: keptLevel ? 'kept' : 'raw', guard: { raw: report(level), kept: keptLevel ? report(keptLevel) : null },
    review: 'pending', faceChecked, assetId: null, consentAt: 1, reshape, reshapeTerms: reshape ? ['瘦脸'] : [],
  };
}
function job(photoId, status = 'queued') {
  return { id: `j${++vn}`, batchId: 'b', photoId, photoName: 'x.jpg', spec: S.DEFAULT_SPEC, prompt: 'p', title: 't', hash: 'h', parentId: null, region: null, status, requestId: `req${vn}abcdefgh`, attempts: 0, queuedAt: 0, startedAt: 0, sentAt: 0, endedAt: 0, error: null, versionId: null, reshape: false, reshapeTerms: [] };
}

section('本机记忆的读取与校验');
{
  const s = mr.get();
  check(s.mode === 'model', '修图方式沿用 xh.mretouch.mode');
  check(s.modeForced === false && s.consent === false, '启动时不是系统强切、没有同意');
  check(s.concurrency === 3, '并发数坏值退回默认 3', String(s.concurrency));
  check(s.saveToAssets === false, '存进资产库的开关沿用');
  check(eq(s.lastStyles, { wedding: 'korean' }), '每个品类上次的风格：坏项丢掉', JSON.stringify(s.lastStyles));
  check(s.spec.kind === 'recipe' && s.spec.category === 'wedding' && s.spec.out === '2k', '上次的整套要求沿用');
  check(s.spec.custom === '', '补充要求不从本机记忆里恢复');
  check(s.favorites.length === 0, '坏的常用配方丢掉');
  check(P.sanitizeSpec({ kind: 'transform', transform: 'idphoto', option: null, body: null, options: { skin: 130, preserveMoles: true, darkCircles: false, strayHair: false }, custom: '', base: 'local', out: '4k', keepFace: false, provider: 'backup' })?.options.skin === 100, 'sanitizeSpec：强度夹到 0..100');
  check(P.sanitizeSpec({ kind: 'recipe', category: 'x' }) === null, 'sanitizeSpec：缺字段返回 null');
  check(eq(S.DEFAULT_SPEC, { kind: 'recipe', category: 'portrait', tier: 'standard', style: 'clean', options: { skin: 30, preserveMoles: true, darkCircles: false, strayHair: false }, custom: '', base: 'original', out: '1k', keepFace: true, provider: null }), 'DEFAULT_SPEC 与 7.2 节一致');
  check(S.BATCH_LIMIT === 50 && S.VERSIONS_IN_MEMORY === 6, 'BATCH_LIMIT 50、VERSIONS_IN_MEMORY 6');
}

section('修图方式');
{
  S.setMode('local');
  check(mr.get().mode === 'local' && ls.get('xh.mretouch.mode') === 'local', '手动切换写进本机');
  S.setMode('model', { forced: true });
  check(mr.get().mode === 'model' && mr.get().modeForced === true, '系统强切：modeForced 为真');
  check(ls.get('xh.mretouch.mode') === 'local', '系统强切不写本机记忆');
  S.setMode('local');
  check(mr.get().modeForced === false, '手动切换清掉 modeForced');
  S.storeEnv.localAvailable = () => true;
  S.setSpec({ ...S.DEFAULT_SPEC, kind: 'transform', transform: 'bg-white', option: null, body: null });
  S.enterRefine();
  const sp = mr.get().spec;
  check(mr.get().mode === 'model' && sp.kind === 'recipe' && sp.tier === 'refined' && sp.base === 'local', '模型精修：切到模型修图、精修、本机成片为底', JSON.stringify({ mode: mr.get().mode, kind: sp.kind, tier: sp.tier, base: sp.base }));
  S.storeEnv.localAvailable = () => false;
  S.enterRefine();
  check(mr.get().spec.base === 'original', '模型精修：本机成片不可用时底图是原片');
  S.setSpec({ ...S.DEFAULT_SPEC, category: 'wedding', style: 'cinema', custom: '头纱边缘的杂线去掉' });
  check(mr.get().lastStyles.wedding === 'cinema', 'setSpec 记下品类上次的风格');
  const saved = JSON.parse(ls.get('xh.mretouch.prefs'));
  check(saved.spec.custom === '' && saved.lastStyles.wedding === 'cinema', '落盘的要求去掉补充要求', JSON.stringify(saved.spec.custom));
  check(mr.get().spec.custom === '头纱边缘的杂线去掉', '内存里的补充要求还在');
  S.setConcurrency(3); S.setSaveToAssets(true);
  const saved2 = JSON.parse(ls.get('xh.mretouch.prefs'));
  check(saved2.concurrency === 3 && saved2.saveToAssets === true, '并发数、存进资产库落盘');
  check(!JSON.stringify([...ls.entries()]).includes('consent'), '同意不落盘');
}

section('同一张照片只有一版已通过；人像要先特写确认');
{
  const a = version(1), b = version(1), c = version(1, { level: 'na' });
  S.addVersion(a); S.addVersion(b);
  check(S.currentVersion(1)?.id === b.id, 'addVersion 设为当前版本');
  check(S.approve(a.id) === 'need-face-check', '人像没做特写确认：approve 返回 need-face-check');
  check(S.versionById(a.id).review === 'pending' && S.approvedVersion(1) === null, 'need-face-check 时不改状态');
  S.confirmFaceChecked(a.id);
  check(S.approve(a.id) === 'ok' && S.approvedVersion(1)?.id === a.id, '确认后通过');
  S.confirmFaceChecked(b.id);
  S.approve(b.id);
  const vs = mr.get().photos[1].versions;
  check(vs.filter((v) => v.review === 'approved').length === 1 && S.approvedVersion(1)?.id === b.id, '再通过另一版：只剩一版已通过');
  check(S.versionById(a.id).review === 'pending', '原先通过的那版改回待审');
  S.addVersion(c);
  check(S.approve(c.id) === 'ok', '非人像（把关 na）不需要特写确认');
  check(mr.get().photos[1].versions.filter((v) => v.review === 'approved').length === 1 && S.approvedVersion(1)?.id === c.id, '仍然只有一版已通过');
  S.reject(c.id);
  check(S.approvedVersion(1) === null && S.versionById(c.id).review === 'rejected', '不采用已通过的那版：清掉已通过');
  S.unreject(c.id);
  check(S.versionById(c.id).review === 'pending', '撤回不采用：回到待审');
  const d = version(1);
  S.addVersion(d);
  check(S.approve(d.id, { skipFaceCheck: true }) === 'ok', 'skipFaceCheck：全部通过时不拦');
  S.stepVersion(1, -1);
  check(S.currentVersion(1)?.id === c.id, 'stepVersion 往前一版');
  S.stepVersion(1, 1); S.stepVersion(1, 1);
  check(S.currentVersion(1)?.id === d.id, 'stepVersion 到头停住');
  S.setShow(d.id, 'kept');
  check(S.versionById(d.id).show === 'raw', '没有保脸成片时不能切到 kept');
}

section('超过 6 版挤掉最早的未通过版本');
{
  const pid = 2;
  const vs = Array.from({ length: 6 }, () => version(pid));
  vs.forEach((v, i) => check(S.addVersion(v) === null, `第 ${i + 1} 版不挤`));
  S.confirmFaceChecked(vs[0].id); S.approve(vs[0].id);
  const seventh = version(pid);
  const out = S.addVersion(seventh);
  check(out?.id === vs[1].id, '第 7 版：挤掉最早的未通过版本（第 1 版已通过，跳过）', out?.id);
  const ids = mr.get().photos[pid].versions.map((v) => v.id);
  check(ids.length === 6 && ids.includes(vs[0].id) && !ids.includes(vs[1].id) && ids.at(-1) === seventh.id, '内存里还是 6 版，已通过的留着');
  check(S.currentVersion(pid)?.id === seventh.id, '新版本是当前版本');
}

section('bulkApprovable 不含黄点红点的版本');
{
  S.storeEnv.photoOrder = () => [10, 11, 12, 13, 14, 15, 16, 17];
  S.addVersion(version(10, { level: 'consistent' }));
  S.addVersion(version(11, { level: 'review' }));
  S.addVersion(version(12, { level: 'mismatch' }));
  S.addVersion(version(13, { level: 'unknown' }));
  S.addVersion(version(14, { level: 'na' }));
  S.addVersion(version(15, { level: 'mismatch', keptLevel: 'consistent' }));
  S.addVersion(version(16, { level: 'mismatch', reshape: true }));
  S.addVersion(version(17, { level: 'mismatch', reshape: true, faceChecked: true }));
  const got = S.bulkApprovable().map((v) => v.photoId);
  check(eq(got, [10, 14, 15, 17]), '只含一致、非人像、保脸后一致、改脸型且已特写确认的', JSON.stringify(got));
  check(!got.includes(11) && !got.includes(12) && !got.includes(13), '黄点、红点、灰点（没找到脸）都不带过');
  check(!got.includes(16), '改脸型但没做过特写确认的不带过');
  check(S.shownGuard(S.currentVersion(15)).level === 'consistent', 'shownGuard 展示保脸成片时取 kept');
  S.setShow(S.currentVersion(15).id, 'raw');
  check(!S.bulkApprovable().some((v) => v.photoId === 15), '切到模型原样后按 raw 的红点算，不带过');
  check(S.nextPending(10) === 11, 'nextPending：往后找下一张待审');
  for (const v of S.bulkApprovable()) S.approve(v.id, { skipFaceCheck: true });
  check(S.nextPending(17) === 11, 'nextPending：到头绕回，跳过已通过的');
  check(!S.bulkApprovable().length, '通过以后不再出现在 bulkApprovable');
}

section('任务');
{
  const j1 = job(20), j2 = job(20, 'running'), j3 = job(21, 'failed'), j4 = job(22, 'unconfirmed');
  S.addJobs([j1, j2, j3, j4]);
  check(S.jobOf(20)?.id === j2.id, 'jobOf：这张最新的未结束任务');
  check(S.jobOf(21) === undefined, 'jobOf：失败的不算未结束');
  check(S.jobOf(22)?.id === j4.id, 'jobOf：待确认的算未结束');
  check(eq(S.countJobs(mr.get().jobs), { running: 1, queued: 1, unconfirmed: 1, failed: 1 }), 'countJobs');
  S.patchJob(j1.id, { status: 'preparing', id: 'hijack' });
  check(mr.get().jobs.find((j) => j.id === j1.id)?.status === 'preparing', 'patchJob 改状态，不能改 id');
  S.patchJob('nope', { status: 'done' });
  check(mr.get().jobs.length === 4, 'patchJob 对不存在的任务不做事');
  S.removeJob(j3.id);
  check(!mr.get().jobs.some((j) => j.id === j3.id), 'removeJob');
}

section('forgetPhoto 返回该张全部图片键');
{
  const a = version(30, { keptLevel: 'consistent' }), b = version(30);
  S.addVersion(a); S.addVersion(b);
  S.addJobs([job(30), job(31)]);
  S.startRegion(30, b.id);
  S.askBatch([30, 31], S.DEFAULT_SPEC);
  const keys = S.forgetPhoto(30).sort();
  const want = [a.rawKey, a.keptKey, a.baseKey, a.thumbKey, b.rawKey, b.baseKey, b.thumbKey].sort();
  check(eq(keys, want), '七个键（没有保脸成片的那版没有 kept 键）', JSON.stringify(keys));
  check(!(30 in mr.get().photos), '照片状态删掉');
  check(!mr.get().jobs.some((j) => j.photoId === 30) && mr.get().jobs.some((j) => j.photoId === 31), '只删这张的任务');
  check(mr.get().regionDraft === null, '这张的选区草稿清掉');
  check(eq(mr.get().pendingBatch?.photoIds, [31]), '批量确认里去掉这一张');
  check(eq(S.forgetPhoto(999), []), '没有这张：返回空数组');
}

section('局部重做与批量确认');
{
  S.startRegion(40, null);
  S.setRegion({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 });
  check(eq(mr.get().regionDraft, { photoId: 40, baseVersionId: null, region: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } }), 'startRegion + setRegion');
  S.cancelRegion();
  check(mr.get().regionDraft === null, 'cancelRegion');
  S.setRegion({ x: 0, y: 0, w: 1, h: 1 });
  check(mr.get().regionDraft === null, '不在框选时 setRegion 不做事');
  S.clearBatch();
  check(mr.get().pendingBatch === null, 'clearBatch');
}

section('常用配方');
{
  for (let i = 0; i < 13; i++) S.saveFavorite(`配方${i}`);
  const favs = mr.get().favorites;
  check(favs.length === 12 && favs[0].name === '配方1' && favs[11].name === '配方12', '最多 12 条，挤掉最早的');
  check(JSON.parse(ls.get('xh.mretouch.prefs')).favorites.length === 12, '常用配方落盘');
  S.setSpec({ ...S.DEFAULT_SPEC, style: 'film' });
  S.applyFavorite(favs[0].id);
  check(mr.get().spec.category === 'wedding', 'applyFavorite 把整套要求填回栏里');
  S.removeFavorite(favs[0].id);
  check(mr.get().favorites.length === 11, 'removeFavorite');
  const back = P.loadPrefs();
  check(back.favorites.length === 11 && back.favorites[0].spec.custom === '头纱边缘的杂线去掉', '常用配方保留补充要求，重新读出来完好');
}

section('resetAll 清空同意与任务');
{
  S.setConsent(true);
  S.setService({ configured: true, idempotent: true, providers: [] });
  S.addVersion(version(50));
  S.addJobs([job(50)]);
  S.startRegion(50, null);
  S.askBatch([50], S.DEFAULT_SPEC);
  mr.set({ paused: true });
  const specBefore = mr.get().spec;
  const keys = S.resetAll();
  const s = mr.get();
  check(s.consent === false, '同意清零');
  check(s.jobs.length === 0 && Object.keys(s.photos).length === 0, '任务、版本清空');
  check(s.regionDraft === null && s.pendingBatch === null && s.paused === false, '选区、批量确认、暂停清掉');
  check(keys.length > 0 && keys.every((k) => typeof k === 'string'), 'resetAll 返回全部图片键', String(keys.length));
  check(s.spec === specBefore && s.service !== null && s.mode === 'model', '修图方式、栏里的要求、服务状态保留');
}

section('偏好清除');
{
  S.setSlowHintOff(true);
  check(ls.get('xh.mretouch.slowHintOff') === '1' && P.loadPrefs().slowHintOff === true, '很慢提示已关：写 xh.mretouch.slowHintOff');
  P.clearPrefs();
  check(!ls.has('xh.mretouch.prefs') && !ls.has('xh.mretouch.mode') && !ls.has('xh.mretouch.slowHintOff'), 'clearPrefs 清掉三个键');
  check(eq(P.loadPrefs(), P.DEFAULT_PREFS), '清掉以后读出默认值');
}

rmSync(outDir, { recursive: true, force: true });
console.log(`\n${total - failures}/${total} 通过`);
if (failures) {
  console.log(`${failures} 项失败`);
  process.exit(1);
}
