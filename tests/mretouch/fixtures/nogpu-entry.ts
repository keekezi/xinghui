// 无显卡分析验证的页面入口：只加载分析调度（analyzer.ts），不建任何 WebGL 上下文。
// 页面上暴露 window.__probe(blob) → 预览档分析的人脸框、皮肤掩膜统计、执行端信息。
import { want, analyzerInfo, configure, PRIO } from '../../../apps/web/src/analyzer';

declare global { interface Window { __probe(blob: Blob, edge?: number): Promise<unknown>; __gl(): unknown } }

window.__gl = () => {
  const c = document.createElement('canvas');
  let gl2: unknown = null, gl1: unknown = null;
  try { gl2 = c.getContext('webgl2'); } catch { gl2 = null; }
  try { gl1 = document.createElement('canvas').getContext('webgl'); } catch { gl1 = null; }
  return { webgl2: !!gl2, webgl: !!gl1, ctor: typeof (window as unknown as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext };
};

let key = 1;
window.__probe = async (blob: Blob, edge = 1536) => {
  configure(edge, 2048);
  const t = performance.now();
  const a = await want(key++, blob, 'preview', PRIO.current);
  const ms = performance.now() - t;
  let skinPx = 0, skinSum = 0;
  const n = a.width * a.height;
  for (let i = 0; i < n; i++) { const v = a.heal[4 * i + 3]!; skinSum += v; if (v > 127) skinPx++; }
  let healDiff = 0;
  for (let i = 0; i < a.orig.length; i += 4) if (a.orig[i] !== a.heal[i] || a.orig[i + 1] !== a.heal[i + 1] || a.orig[i + 2] !== a.heal[i + 2]) healDiff++;
  const info = analyzerInfo();
  return {
    ms: Math.round(ms), width: a.width, height: a.height, hasFace: a.hasFace, faceBox: a.faceBox ?? null, doSkin: a.doSkin,
    iod: a.iod, skinFrac: skinPx / n, skinMean: skinSum / n / 255, healChangedPx: healDiff, blemishesRemoved: a.blemishesRemoved, molesKept: a.molesKept,
    mode: info.mode, workerKind: info.workerKind, pixelMode: info.pixelMode, history: info.workerHistory.map((h) => `${h.kind}:${h.ok ? 'ok' : 'fail'}:${h.reason}`),
    gpuField: a.gpu ?? null,
  };
};
