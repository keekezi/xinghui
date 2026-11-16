// 真图探针的页面入口：在浏览器里对真实照片跑「比对 + 保脸合成」，量耗时。不发任何网络请求。
// 「模型成片」用画布滤镜在本机模拟（提亮、加饱和、柔化、轻微平移与缩放），只用来检验算法，不代表真实模型的效果。
import { checkIdentity, decodeTo, findFace, guardEnv, guardSource, metricsLine } from '../../../apps/web/src/mretouch/guard';
import { keepFace } from '../../../apps/web/src/mretouch/faceKeep';
import { alignFace, mapBox } from '../../../apps/web/src/mretouch/align';
import { want, configure, PRIO } from '../../../apps/web/src/analyzer';

declare global { interface Window { __real(b64: string, mime: string, opts: { dx: number; dy: number; scale: number; filter: string; mono?: boolean }): Promise<unknown> } }

window.__real = async (b64, mime, opts) => {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const file = new Blob([u], { type: mime });
  configure(1024, 1536);
  guardEnv.file = () => file;
  guardEnv.analysis = async (_id, f) => { const a = await want(1, f, 'preview', PRIO.export); return { width: a.width, height: a.height, heal: a.heal, faceBox: a.faceBox ?? null }; };
  const bmp = await createImageBitmap(file);
  // 成片尺寸：长边 1448（与模型原生 3:4 的 1086×1448 同一量级）
  const k = 1448 / Math.max(bmp.width, bmp.height);
  const W = Math.round(bmp.width * k), H = Math.round(bmp.height * k);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d')!;
  g.filter = opts.filter;
  g.translate(W / 2 + opts.dx, H / 2 + opts.dy); g.scale(opts.scale, opts.scale); g.translate(-W / 2, -H / 2);
  g.drawImage(bmp, 0, 0, W, H);
  bmp.close();
  const model = g.getImageData(0, 0, W, H);
  const t0 = performance.now();
  const src = await guardSource(1, W, H);
  const t1 = performance.now();
  if (!src.face || !src.heal || !src.skin) return { error: '没拿到人脸或皮肤掩膜', face: src.face };
  const portrait = { original: src.original, face: src.face, skin: src.skin, portrait: true, checkFrame: true, multiFace: false, monochrome: !!opts.mono };
  const rawGuard = checkIdentity({ ...portrait, result: model });
  const t2 = performance.now();
  const al = alignFace(src.heal, model, src.face);
  const t3 = performance.now();
  const kr = keepFace({ model, detail: src.heal, skin: src.skin, face: src.face, monochrome: !!opts.mono }, al);
  const t4 = performance.now();
  const keptGuard = kr ? checkIdentity({ ...portrait, result: kr.image }, kr.alignment) : null;
  const t5 = performance.now();
  void decodeTo; void findFace;
  return {
    size: `${W}×${H}`, face: src.face, mapped: mapBox(src.face, al), alignment: al,
    raw: { level: rawGuard.level, line: metricsLine(rawGuard.metrics) },
    kept: keptGuard ? { level: keptGuard.level, line: metricsLine(keptGuard.metrics) } : null,
    ms: { source: Math.round(t1 - t0), guardRaw: Math.round(t2 - t1), align: Math.round(t3 - t2), keepNoAlign: Math.round(t4 - t3), keepWithAlign: Math.round(t4 - t2), guardKept: Math.round(t5 - t4) },
  };
};
