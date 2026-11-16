// 本机引擎可用性分档（方案 1.3）：只读现有状态，不改引擎。
//   failed：① 设备建不起来（deviceError 的 kind 为 gpu / browser）；② 修图台报 engine === 'failed' 且不是照片本身打不开；
//           ③ 显卡上下文反复丢失（gpu-lost，state.ts 重建 3 次仍失败后才会报 failed）。
//   slow：  引擎能用，但是软件渲染、着色器计时 > 20 ms、或第一张照片首帧 > 8 秒。
//   ok：    其余。
// watchCapability 把结果写进 capStore（界面用 useCapability 读），failed 时自动切到模型修图（modeForced，不写本机记忆）；
// 引擎后来又能用了（比如换了照片、显卡恢复），把系统切过去的模式还回用户自己选的。
import { createStore } from '../store';
import { getHealth, type Health } from '../api';
import { device, deviceError } from '../engine';
import { onSettingsClosed } from '../shell';
import { addPhotoHook, store } from '../state';
import { loadPrefs } from './prefs';
import { mr, setMode, setService, setSlowHintOff } from './store';

export type LocalEngine = 'unknown' | 'ok' | 'slow' | 'failed';
export interface Capability { local: LocalEngine; code: string | null; note: string | null }
export const SLOW_PROBE_MS = 20;
export const SLOW_FIRST_FRAME_MS = 8000;

/** 原因码 → 给人看的一句话（引导卡的「原因：」后面）。不写「示意效果」 */
export function reasonText(code: string | null): string {
  if (!code) return '本机修图引擎没能启动';
  if (code === 'gpu-no-webgl2') return '浏览器不支持图形加速';
  if (code === 'gpu-lost') return '显卡连接反复中断，没能恢复';
  if (code.startsWith('gpu-all-plans')) return '显卡的几种工作方式都没跑通';
  if (code.startsWith('memory')) return '这台电脑的内存不够本机修图用';
  if (code.startsWith('browser')) return '这个浏览器缺少本机修图需要的功能';
  if (code.startsWith('gpu')) return '图形加速初始化失败';
  return '本机修图引擎没能启动';
}

/** 首帧耗时：由 state.ts 的 photoHooks.opened 报上来，只看第一张 */
let firstFrameMs: number | null = null;
/** device() 第一次探测要等 bootEngine 的空闲回调之后再做，免得抢在它前面建上下文 */
let probed = false;
let lastEngine: string | null = null;
let lastDevice: { ok: boolean; code: string | null; software: boolean; probeMs: number } | null = null;

function probeDevice() {
  const prof = device();
  if (prof) lastDevice = { ok: true, code: null, software: !!prof.software, probeMs: prof.probeMs ?? 0 };
  else {
    const e = deviceError();
    lastDevice = { ok: false, code: e.kind === 'gpu' || e.kind === 'browser' ? e.code : null, software: false, probeMs: 0 };
  }
  probed = true;
}

/** 现算一次（读 device()、deviceError()、store.engine / engineCode、最近一次首帧耗时） */
export function capability(): Capability {
  const s = store.get();
  // 修图台已经认定引擎不可用（照片本身打不开不算）
  if (s.engine === 'failed' && s.engineCode && !s.engineCode.startsWith('decode')) {
    return { local: 'failed', code: s.engineCode, note: reasonText(s.engineCode) };
  }
  if (s.engine === 'failed' && !s.engineCode) return { local: 'failed', code: null, note: reasonText(null) };
  if (!probed && s.engine !== 'none') probeDevice();
  if (!probed) return { local: 'unknown', code: null, note: null };
  // 引擎状态变了（比如正常出片、上下文重建过）才再查一遍设备；平时只读缓存，不碰显卡
  if (s.engine !== lastEngine) {
    lastEngine = s.engine;
    if (s.engine === 'ready') probeDevice();
  }
  const d = lastDevice!;
  if (!d.ok && d.code) return { local: 'failed', code: d.code, note: reasonText(d.code) };
  if (!d.ok) return { local: 'unknown', code: null, note: null };
  if (d.software) return { local: 'slow', code: 'software', note: '软件渲染' };
  if (d.probeMs > SLOW_PROBE_MS) return { local: 'slow', code: 'probe', note: `着色器计时 ${d.probeMs.toFixed(1)} ms` };
  if (firstFrameMs != null && firstFrameMs > SLOW_FIRST_FRAME_MS) return { local: 'slow', code: 'first-frame', note: `第一张出片用了 ${(firstFrameMs / 1000).toFixed(1)} 秒` };
  return { local: 'ok', code: null, note: null };
}

/** 界面读的分档（watchCapability 维护） */
export const capStore = createStore<{ cap: Capability; slowHintClosed: boolean }>({
  cap: { local: 'unknown', code: null, note: null },
  slowHintClosed: false,
});
export const useCapability = () => capStore.use((s) => s.cap);

function same(a: Capability, b: Capability) {
  return a.local === b.local && a.code === b.code && a.note === b.note;
}

/** 在 <html> 上标出有没有硬件加速：没有时 shell.css 关掉全站的毛玻璃（软件渲染下每帧重算整屏模糊会越用越卡） */
function markGpu(c: Capability) {
  if (c.local === 'unknown') return;
  const v = c.local === 'ok' ? 'hw' : 'soft';
  if (document.documentElement.dataset.gpu !== v) document.documentElement.dataset.gpu = v;
}

function refresh() {
  const next = capability();
  markGpu(next);
  const prev = capStore.get().cap;
  if (!same(prev, next)) capStore.set({ cap: next });
  const m = mr.get();
  if (next.local === 'failed') {
    if (m.mode !== 'model' || !m.modeForced) setMode('model', { forced: true });
  } else if (m.modeForced && (next.local === 'ok' || next.local === 'slow')) {
    // 引擎又能用了：还回用户自己选的方式
    setMode(loadPrefs().mode);
  }
}

/** 问一次服务端：生图配没配、支不支持 requestId。没有服务端时 service 为 null */
export async function refreshService(known?: Health | null): Promise<void> {
  const h = known === undefined ? await getHealth(true) : known;
  serviceStore.set({ asked: true, admin: !!h?.admin?.open });
  if (!h) return setService(null);
  setService({
    configured: !!h.image?.configured,
    idempotent: h.image?.idempotent === true,
    providers: (h.image?.providers ?? []).map((p) => ({ id: p.id, label: p.label, enabled: p.enabled })),
  });
}

/** 服务端问过没有（引导卡据此区分「还在问」与「没有服务端」） */
export const serviceStore = createStore<{ asked: boolean; admin: boolean }>({ asked: false, admin: false });

/** 订阅修图台状态与 photoHooks，可用性变化时自动切换修图方式；返回取消订阅的函数 */
export function watchCapability(): () => void {
  const offOpened = addPhotoHook('opened', (_id: number, ms: number) => {
    if (firstFrameMs == null) firstFrameMs = ms;
    refresh();
  });
  // 修图台的 store 没有对外的订阅口：轻量轮询（只读几个字段），变化才写
  const timer = window.setInterval(refresh, 400);
  // 尽早探测设备（第一次打开弹层之前就要知道有没有硬件加速）；bootEngine 随后取到的是同一个缓存的设备。
  // 用不了时在拖照片之前就切到模型修图
  const boot = window.setTimeout(() => {
    if (!probed) probeDevice();
    refresh();
  }, 30);
  // 生图服务的状态：启动时问一次；设置窗口关上时再问一次（用户可能刚配好）
  const ask = () => void refreshService();
  ask();
  const offSettings = onSettingsClosed(ask);
  return () => {
    window.clearInterval(timer);
    offSettings();
    window.clearTimeout(boot);
    offOpened();
  };
}

/** 「不再提示」：记在本机 */
export function dismissSlowHint(): void {
  setSlowHintOff(true);
  capStore.set({ slowHintClosed: true });
}
/** 只关这一次（×） */
export function closeSlowHint(): void {
  capStore.set({ slowHintClosed: true });
}
