// 分析 Worker：解析、祛瑕、补光拟合这些 CPU 重活都在这里做，主线程只收结果、上传纹理。
// 一次只跑一个任务；主线程发「取消」时，任务在下一个检查点（各段之间）停下。
// 结果里的大缓冲（原片、祛瑕图、补光增益）用 transfer 交回主线程，不拷贝。
//
// 打包：scripts/build-preview.cjs 先用 esbuild 把这个文件单独打成一段脚本，以字符串注入主包，
// 运行时用 Blob URL 建 Worker（单文件 HTML 也能用）；vite 下由 analyzer.ts 里的
// new Worker(new URL('./analyze.worker.ts', import.meta.url), { type: 'module' }) 处理。
import { analysisTransfer, classifyError, type AnalysisCore } from '@xinghui/engine';
import { Aborted, runJob, warmup, type BitmapHolder, type JobRequest } from './analyzeJob';

export type ToWorker =
  | { type: 'job'; req: JobRequest }
  | { type: 'cancel'; id: number }
  | { type: 'forget'; key: number }
  | { type: 'warmup'; id: number; rounds: number };

export type FromWorker =
  | { type: 'stage'; id: number; stage: string }
  | { type: 'result'; id: number; result: import('./analyzeJob').JobResult }
  | { type: 'done'; id: number }
  | { type: 'aborted'; id: number }
  | { type: 'error'; id: number; message: string; kind: string; code: string }
  | { type: 'warm'; id: number; ms: number }
  /** 启动握手：Worker 脚本加载成功、能收发消息。caps：这个 Worker 里自己解码缩放需要的接口在不在 */
  | { type: 'ready'; caps: WorkerCaps };

export interface WorkerCaps { offscreen2d: boolean; bitmapOptions: boolean }

const scope = self as unknown as {
  postMessage(msg: FromWorker, opts?: { transfer?: Transferable[] }): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
};

const cores = new Map<number, AnalysisCore>();
const bitmap: BitmapHolder = { cur: null };
const cancelled = new Set<number>();
const queue: ToWorker[] = [];
let busy = false;

/** 让出一下（宏任务），好让「取消」消息进来 */
const breathe = () => new Promise<void>((r) => setTimeout(r, 0));

function checkpoint(id: number) {
  return async (stage: string) => {
    scope.postMessage({ type: 'stage', id, stage });
    await breathe();
    if (cancelled.has(id)) throw new Aborted();
  };
}

async function handle(msg: ToWorker) {
  if (msg.type === 'warmup') {
    try {
      let ms = 0;
      for (let i = 0; i < msg.rounds; i++) ms += await warmup(checkpoint(msg.id));
      scope.postMessage({ type: 'warm', id: msg.id, ms });
    } catch {
      scope.postMessage({ type: 'aborted', id: msg.id });
    }
    return;
  }
  if (msg.type !== 'job') return;
  const { req } = msg;
  try {
    await runJob(req, cores, bitmap, checkpoint(req.id), (result) => {
      scope.postMessage({ type: 'result', id: req.id, result }, { transfer: analysisTransfer(result.analysis) });
    });
    scope.postMessage({ type: 'done', id: req.id });
  } catch (e) {
    if (e instanceof Aborted) scope.postMessage({ type: 'aborted', id: req.id });
    else {
      const c = classifyError(e);
      scope.postMessage({ type: 'error', id: req.id, message: c.message, kind: c.kind, code: c.code });
    }
  } finally {
    cancelled.delete(req.id);
  }
}

async function pump() {
  if (busy) return;
  busy = true;
  try {
    for (let m = queue.shift(); m; m = queue.shift()) await handle(m);
  } finally {
    busy = false;
  }
}

scope.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'cancel') {
    cancelled.add(msg.id);
    return;
  }
  if (msg.type === 'forget') {
    cores.delete(msg.key);
    if (bitmap.cur?.key === msg.key) { bitmap.cur.src.close(); bitmap.cur = null; }
    return;
  }
  queue.push(msg);
  void pump();
};

/** 探一下自己解码缩放要用的接口（几毫秒），随握手报给主线程；缺了主线程就替它解码 */
async function probeCaps(): Promise<WorkerCaps> {
  let offscreen2d = false, bitmapOptions = false;
  try {
    offscreen2d = typeof OffscreenCanvas !== 'undefined' && !!new OffscreenCanvas(1, 1).getContext('2d');
  } catch {
    offscreen2d = false;
  }
  try {
    if (typeof createImageBitmap === 'function' && typeof ImageData !== 'undefined') {
      const bm = await createImageBitmap(new ImageData(1, 1), { imageOrientation: 'from-image' });
      bm.close();
      bitmapOptions = true;
    }
  } catch {
    bitmapOptions = false;
  }
  return { offscreen2d, bitmapOptions };
}
void probeCaps().then((caps) => scope.postMessage({ type: 'ready', caps }));
