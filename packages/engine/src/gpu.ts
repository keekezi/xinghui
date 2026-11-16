// 管线用的 GPU 小工具：多种格式的纹理、缓存了 uniform 位置的程序、画到纹理或画布、读回。
// 建在 GLContext 之上（共用它的顶点缓冲与浮点扩展），不改 gl.ts 的行为。
//
// 防御式写法（真显卡与 SwiftShader 的差异都在这一层兜住）：
// - 纹理一律最近邻采样 + 边缘夹取，放大在着色器里手写双线性。规范依据：浮点纹理的 LINEAR 过滤要 OES_texture_float_linear，
//   不保证有；NEAREST 对任何格式都合法。
// - 每张纹理第一次当渲染目标时查 checkFramebufferStatus，不完整就抛 GpuError（会换下一套显卡方案），不再静默画黑。
// - 读回浮点纹理（readPixels）的 format/type 组合：WebGL2 只保证 RGBA8 帧缓冲能用 RGBA/UNSIGNED_BYTE 读；
//   浮点帧缓冲在 EXT_color_buffer_float 下保证 RGBA/FLOAT。真显卡上仍可能报 INVALID_OPERATION（各家实现不一），
//   所以按顺序试：RGBA/FLOAT → 实现声明的 IMPLEMENTATION_COLOR_READ_FORMAT/TYPE（若是 RGBA/HALF_FLOAT）→
//   先画一遍「打包」着色器把数据存进 RGBA8 再按字节读（任何显卡都合法）。每种格式试出能用的那条路后记住，下次直接走。
// - 方案 C（packed）：浮点纹理物理上是 RGBA8、宽度翻倍，见 codec.ts。
import type { GLContext } from './gl';
import { codecGlsl, halvesToFloats, unpackHalfTexture, packHalfTexture } from './codec';
import { drainGlErrors, EngineAborted, GpuError, GpuLostError } from './errors';
import { SHADER_HEAD } from './gl';

export type TexFormat = 'rgba8' | 'rgba16f' | 'rgba32f' | 'r16f' | 'r32f';

/** 每像素字节数（显存估算用；packed 的浮点纹理一律 8） */
export const TEX_BYTES: Readonly<Record<TexFormat, number>> = { rgba8: 4, rgba16f: 8, rgba32f: 16, r16f: 2, r32f: 4 };

export interface Tex { readonly tex: WebGLTexture; readonly w: number; readonly h: number; readonly fmt: TexFormat; readonly packed?: boolean }

export type UniformValue = number | readonly number[];

/** 一套显卡方案用的纹理格式 */
export interface GpuFormats {
  /** 缩小图、模糊等中间层 */
  mid: TexFormat;
  /** 全分辨率的信号与匀肤结果 */
  work: TexFormat;
  /** 单通道小图 */
  one: TexFormat;
  /** 实测（能量平方和）用的格式 */
  exact: TexFormat;
}

export type ReadPath = 'float' | 'half' | 'pack' | 'bytes';

// ———— 等 GPU（栅栏）————
//
// 正常路径：fenceSync 之后 flush，每 FENCE_POLL_MS 查一次 clientWaitSync(sync, 0, 0)，不阻塞主线程。
// 保险：等满 FENCE_TIMEOUT_MS 仍没有信号时依次兜底——
//   1. 再 flush 一次，多等 FENCE_FLUSH_GRACE_MS（栅栏之后的命令没送到 GPU 进程时，这一步就够了）；
//   2. gl.finish() 加一次 1×1 的同步读回（浏览器的 finish 不保证真的等完，同步读回一定等完），然后照常往下走；
//   3. 同步等完之后上下文丢了由调用方抛 GpuLostError，积压了 GL 错误抛 GpuError('gpu-gl-error')；
//      栅栏自己报 WAIT_FAILED 也走第 2 步。
// 每一轮都查取消（AbortSignal 或回调），取消时抛 EngineAborted。走过兜底的等待记进 Gpu.waitNotes（诊断信息里看得到）。

/** 栅栏等待的总超时（毫秒）。超过后走兜底，不再无限等 */
export const FENCE_TIMEOUT_MS = 8000;
/** 超时后再 flush 一次、多等的时间（毫秒） */
export const FENCE_FLUSH_GRACE_MS = 500;
/** 查栅栏的间隔（毫秒） */
export const FENCE_POLL_MS = 8;
/**
 * 栅栏已经确认靠不住之后（超时过一次，而同步等完只花了不到 FENCE_DEAD_FINISH_MS，说明 GPU 早就做完、只是信号不来），
 * 后面的等待只等这么久就直接同步等完，不再每次都等满总超时（原尺寸导出有十几块，每块等 8 秒不可接受）。
 * 之后只要有一次栅栏正常给了信号，就恢复原来的总超时。
 */
export const FENCE_DEAD_TIMEOUT_MS = 250;
export const FENCE_DEAD_FINISH_MS = 1000;

export interface WaitOptions {
  /** 总超时（毫秒），默认 FENCE_TIMEOUT_MS */
  timeoutMs?: number;
  /** 取消信号：aborted 后下一轮（≤ FENCE_POLL_MS）抛 EngineAborted */
  signal?: AbortSignal;
  /** 取消检查：每一轮调用一次，返回 true 时抛 EngineAborted */
  cancelled?: () => boolean;
  /** 这一步是什么（诊断用），如「导出分块 3/12」 */
  step?: string;
  /** 这一步在画 / 读的纹理尺寸（诊断用），如「1024×1024 rgba8」 */
  size?: string;
}

/** 一次走了兜底（或被取消）的栅栏等待 */
export interface WaitNote {
  at: string;
  /** 哪一步 */
  step: string;
  /** 等了多久（毫秒，含兜底） */
  waitedMs: number;
  /** 查了多少轮 */
  polls: number;
  /** 怎么收的场：flush = 再 flush 后等到了；finish = 同步等完；lost = 上下文丢了；error = 同步等完后有 GL 错误；aborted = 调用方取消 */
  outcome: 'flush' | 'finish' | 'lost' | 'error' | 'aborted';
  /** 走到兜底的原因：timeout = 超时；wait-failed = clientWaitSync 报 WAIT_FAILED；none = 没走兜底（只是被取消） */
  reason: 'timeout' | 'wait-failed' | 'none';
  /** 兜底时取到的 GL 错误 */
  glErrors: string[];
  /** 纹理尺寸 */
  size: string;
  /** 同步等完那一步花的时间（毫秒；没走到为 0） */
  finishMs: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Program {
  private readonly locs = new Map<string, WebGLUniformLocation | null>();
  constructor(readonly gl: WebGL2RenderingContext, readonly program: WebGLProgram) {}
  loc(name: string): WebGLUniformLocation | null {
    let l = this.locs.get(name);
    if (l === undefined) { l = this.gl.getUniformLocation(this.program, name); this.locs.set(name, l); }
    return l;
  }
}

const bytesOf = (t: Tex) => t.w * t.h * (t.packed ? 8 : TEX_BYTES[t.fmt]);

/** 打包着色器：读原生浮点纹理，按 codec 的 packed 写法写进 RGBA8（读回用） */
const PACK = SHADER_HEAD + codecGlsl(true) + `uniform sampler2D src; uniform vec2 off;
void main(){ o = stF(texelFetch(src, FC() + ivec2(off), 0)); }`;

export class Gpu {
  readonly gl: WebGL2RenderingContext;
  private readonly fbo: WebGLFramebuffer;
  private readonly owned = new Map<WebGLTexture, number>();
  /** 已确认能当完整渲染目标的格式（完整性取决于内部格式；每种格式只查一次，checkFramebufferStatus 是同步调用） */
  private readonly okFormats = new Set<string>();
  /** 每种原生浮点格式试出来能用的读回方法 */
  readonly readPaths = new Map<TexFormat, ReadPath>();
  /** 读回时遇到过的问题（诊断用） */
  readonly readNotes: string[] = [];

  /**
   * @param packed 方案 C：浮点纹理存进 RGBA8（codec.ts）
   * @param formats 这一套方案的纹理格式
   */
  constructor(readonly ctx: GLContext, readonly formats: GpuFormats, readonly packed = false) {
    this.gl = ctx.gl;
    const f = this.gl.createFramebuffer();
    if (!f) throw new GpuLostError('无法创建帧缓冲（上下文可能已丢失）');
    this.fbo = f;
  }

  /** 这一套方案的着色器存取函数 */
  get codec(): string { return codecGlsl(this.packed); }

  tex(w: number, h: number, fmt: TexFormat, data: ArrayBufferView | null = null): Tex {
    const { gl } = this;
    const tex = gl.createTexture();
    if (!tex) throw new GpuLostError('无法创建纹理（上下文可能已丢失）');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const packed = this.packed && fmt !== 'rgba8';
    if (packed) {
      const bytes = data ? packHalfTexture(data as Float32Array, w, h, fmt === 'r16f' || fmt === 'r32f' ? 1 : 4) : null;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2 * w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    } else if (fmt === 'rgba8') gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    else if (fmt === 'r16f' || fmt === 'r32f') gl.texImage2D(gl.TEXTURE_2D, 0, fmt === 'r16f' ? gl.R16F : gl.R32F, w, h, 0, gl.RED, gl.FLOAT, data);
    else gl.texImage2D(gl.TEXTURE_2D, 0, fmt === 'rgba16f' ? gl.RGBA16F : gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const t: Tex = packed ? { tex, w, h, fmt, packed: true } : { tex, w, h, fmt };
    this.owned.set(tex, bytesOf(t));
    return t;
  }

  free(...ts: (Tex | null | undefined)[]): void {
    for (const t of ts) if (t && this.owned.delete(t.tex)) this.gl.deleteTexture(t.tex);
  }

  /** 这个 Gpu 当前持有的纹理总字节数（估算） */
  get bytes(): number {
    let n = 0;
    for (const b of this.owned.values()) n += b;
    return n;
  }

  prog(fragment: string): Program {
    return new Program(this.gl, this.ctx.program(fragment));
  }

  /** 把 target 挂到帧缓冲上；第一次挂时检查完整性 */
  private attach(target: Tex): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.tex, 0);
    const key = target.packed ? 'packed' : target.fmt;
    if (this.okFormats.has(key)) return;
    const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (st !== gl.FRAMEBUFFER_COMPLETE) {
      if (gl.isContextLost()) throw new GpuLostError();
      throw new GpuError('gpu-fbo-incomplete', `渲染目标不完整（${target.packed ? 'packed ' : ''}${target.fmt}，状态 0x${st.toString(16)}）`);
    }
    this.okFormats.add(key);
  }

  /**
   * 跑一遍全屏片元着色器。target 为 null 时画到画布（默认帧缓冲），尺寸由 viewport 参数给出。
   * packed 目标的视口是物理尺寸（宽 × 2）。
   */
  run(p: Program, target: Tex | null, inputs: Record<string, Tex>, uniforms: Record<string, UniformValue> = {},
      viewport?: [number, number]): void {
    const { gl } = this;
    gl.useProgram(p.program);
    if (target) {
      this.attach(target);
      gl.viewport(0, 0, target.packed ? 2 * target.w : target.w, target.h);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      const [w, h] = viewport ?? [gl.drawingBufferWidth, gl.drawingBufferHeight];
      gl.viewport(0, 0, w, h);
    }
    let unit = 0;
    for (const name in inputs) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, inputs[name].tex);
      gl.uniform1i(p.loc(name), unit);
      unit++;
    }
    for (const name in uniforms) {
      const v = uniforms[name];
      const l = p.loc(name);
      if (typeof v === 'number') gl.uniform1f(l, v);
      else if (v.length === 2) gl.uniform2f(l, v[0], v[1]);
      else if (v.length === 3) gl.uniform3f(l, v[0], v[1], v[2]);
      else gl.uniform4f(l, v[0], v[1], v[2], v[3]);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** 读回一张 RGBA8 纹理的字节（帧缓冲行序：行 0 = 纹理第 0 行）。RGBA/UNSIGNED_BYTE 对 RGBA8 永远合法。 */
  readBytes(t: Tex): Uint8ClampedArray {
    if (t.fmt !== 'rgba8' || t.packed) throw new Error('readBytes 只读 RGBA8');
    this.attach(t);
    const out = new Uint8ClampedArray(t.w * t.h * 4);
    this.gl.readPixels(0, 0, t.w, t.h, this.gl.RGBA, this.gl.UNSIGNED_BYTE, out);
    return out;
  }

  /** 读回一张纹理（只用于小图统计、自检，不用于主图），每像素 4 个 float。rgba8 返回 0..1。 */
  read(t: Tex): Float32Array {
    return this.readRect(t, 0, 0, t.w, t.h);
  }

  /** 读回纹理的一块（逻辑坐标，行 0 = 纹理第 0 行）。 */
  readRect(t: Tex, x: number, y: number, w: number, h: number): Float32Array {
    const { gl } = this;
    if (t.packed || t.fmt === 'rgba8') {
      this.attach(t);
      const bytes = new Uint8Array(w * h * (t.packed ? 8 : 4));
      gl.readPixels(t.packed ? 2 * x : x, y, t.packed ? 2 * w : w, h, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      this.throwIfError('读回 RGBA8');
      if (t.packed) return unpackHalfTexture(bytes, w, h);
      const out = new Float32Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) out[i] = bytes[i] / 255;
      return out;
    }
    const known = this.readPaths.get(t.fmt);
    const order: ReadPath[] = known ? [known] : ['float', 'half', 'pack'];
    let lastErr = '';
    for (const path of order) {
      const r = this.tryRead(t, x, y, w, h, path);
      if (r.data) {
        if (!known) this.readPaths.set(t.fmt, path);
        return r.data;
      }
      lastErr = r.err;
      if (!known) this.readNotes.push(`${t.fmt} 用 ${path} 读回失败：${r.err}`);
    }
    throw new GpuError('gpu-readback', `浮点纹理读回失败（${t.fmt}）：${lastErr}`);
  }

  private tryRead(t: Tex, x: number, y: number, w: number, h: number, path: ReadPath): { data: Float32Array | null; err: string } {
    const { gl } = this;
    drainGlErrors(gl);
    if (path === 'pack') {
      const tmp = this.packTemp(t, x, y, w, h);
      try {
        this.attach(tmp);
        const bytes = new Uint8Array(w * h * 8);
        gl.readPixels(0, 0, 2 * w, h, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        const errs = drainGlErrors(gl);
        return errs.length ? { data: null, err: errs.join(',') } : { data: unpackHalfTexture(bytes, w, h), err: '' };
      } finally {
        this.freeRaw(tmp);
      }
    }
    this.attach(t);
    if (path === 'half') {
      // 只有实现声明了 RGBA/HALF_FLOAT 才试（规范：除保证组合外，只有实现声明的那一组合法）
      const f = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT), ty = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE);
      if (f !== gl.RGBA || ty !== gl.HALF_FLOAT) return { data: null, err: `实现声明的读回组合是 0x${Number(f).toString(16)}/0x${Number(ty).toString(16)}` };
      const half = new Uint16Array(w * h * 4);
      gl.readPixels(x, y, w, h, gl.RGBA, gl.HALF_FLOAT, half);
      const errs = drainGlErrors(gl);
      return errs.length ? { data: null, err: errs.join(',') } : { data: halvesToFloats(half), err: '' };
    }
    const out = new Float32Array(w * h * 4);
    gl.readPixels(x, y, w, h, gl.RGBA, gl.FLOAT, out);
    const errs = drainGlErrors(gl);
    if (errs.length) return { data: null, err: errs.join(',') };
    if (out.some((v) => Number.isNaN(v))) return { data: null, err: '读回含 NaN' };
    return { data: out, err: '' };
  }

  /** 把原生浮点纹理的一块打包进临时 RGBA8（2w×h），返回这张临时纹理（调用方用 freeRaw 释放） */
  private packTemp(t: Tex, x: number, y: number, w: number, h: number): Tex {
    const tmp = this.rawTex(2 * w, h);
    const p = this.prog(PACK);
    const { gl } = this;
    gl.useProgram(p.program);
    this.attach(tmp);
    gl.viewport(0, 0, 2 * w, h);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.uniform1i(p.loc('src'), 0);
    gl.uniform2f(p.loc('off'), x, y);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return tmp;
  }

  private rawTex(w: number, h: number): Tex {
    const { gl } = this;
    const tex = gl.createTexture();
    if (!tex) throw new GpuLostError();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return { tex, w, h, fmt: 'rgba8' };
  }
  private freeRaw(t: Tex): void { this.gl.deleteTexture(t.tex); }

  /** 走过兜底或被取消的栅栏等待（最多留 16 条，诊断用） */
  readonly waitNotes: WaitNote[] = [];
  /** 栅栏等待的计数（诊断用）：一共等了几次、最久一次多少毫秒、几次走了兜底 */
  readonly waitStats = { count: 0, maxMs: 0, fallbacks: 0, fenceDead: false };
  private scratch: WebGLTexture | null = null;

  private note(n: WaitNote): void {
    this.waitNotes.push(n);
    while (this.waitNotes.length > 16) this.waitNotes.shift();
  }

  /**
   * 同步等 GPU 做完：finish 之后从一张 1×1 的 RGBA8 纹理读 1 个像素（读回必须等前面的命令全部做完）。
   * 会阻塞主线程，只在栅栏兜底时用。返回取到的 GL 错误（错误队列已清空）。
   */
  private finishSync(): string[] {
    const { gl } = this;
    gl.finish();
    if (gl.isContextLost()) return [];
    if (!this.scratch) {
      this.scratch = gl.createTexture();
      if (this.scratch) {
        gl.bindTexture(gl.TEXTURE_2D, this.scratch);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      }
    }
    if (this.scratch) {
      // 帧缓冲的挂载点每次用之前都会重新挂（attach / run），这里改掉不影响别人
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.scratch, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    }
    return drainGlErrors(gl);
  }

  /**
   * 等一个栅栏：每 FENCE_POLL_MS 查一次，不阻塞主线程；有总超时与兜底（见文件头「等 GPU」一节）。
   * 上下文丢失时正常返回（调用方接着查 dead / isContextLost）；取消抛 EngineAborted；兜底后有 GL 错误抛 GpuError。
   */
  private async waitSync(sync: WebGLSync, opts: WaitOptions | undefined, fallbackStep: string): Promise<void> {
    const { gl } = this;
    const dead = this.waitStats.fenceDead;
    const timeout = Math.max(0, Math.min(opts?.timeoutMs ?? FENCE_TIMEOUT_MS, dead ? FENCE_DEAD_TIMEOUT_MS : Infinity));
    const grace = dead ? 0 : FENCE_FLUSH_GRACE_MS;
    const t0 = performance.now();
    const step = opts?.step ?? fallbackStep;
    let polls = 0, flushed = false, reason: WaitNote['reason'] = 'none';
    const done = (outcome: WaitNote['outcome'], glErrors: string[] = [], finishMs = 0) => {
      this.note({ at: new Date().toISOString(), step, waitedMs: Math.round(performance.now() - t0), polls, outcome, reason, glErrors, size: opts?.size ?? '', finishMs: Math.round(finishMs) });
    };
    const stat = () => {
      const ms = performance.now() - t0;
      this.waitStats.count++;
      if (ms > this.waitStats.maxMs) this.waitStats.maxMs = Math.round(ms);
    };
    for (;;) {
      if (opts?.signal?.aborted || opts?.cancelled?.()) {
        // 取消是常事（换照片）：只有已经等了很久或走过兜底的才值得记
        if (flushed || performance.now() - t0 >= 1000) done('aborted');
        throw new EngineAborted();
      }
      const st = gl.clientWaitSync(sync, 0, 0);
      polls++;
      if (st === gl.ALREADY_SIGNALED || st === gl.CONDITION_SATISFIED) {
        if (flushed) done('flush');
        this.waitStats.fenceDead = false;
        return stat();
      }
      if (gl.isContextLost()) {
        if (flushed) done('lost');
        return stat();
      }
      const waited = performance.now() - t0;
      if (st === gl.WAIT_FAILED) reason = 'wait-failed';
      else if (!flushed && waited >= timeout) {
        // 兜底 1：再 flush 一次，多等一小段
        reason = 'timeout';
        flushed = true;
        this.waitStats.fallbacks++;
        gl.flush();
      }
      if (st === gl.WAIT_FAILED || (flushed && waited >= timeout + grace)) {
        // 兜底 2：同步等完，然后照常往下走
        if (!flushed) this.waitStats.fallbacks++;
        const tf = performance.now();
        const errs = this.finishSync();
        const finishMs = performance.now() - tf;
        stat();
        if (gl.isContextLost()) return done('lost', errs, finishMs);
        // 同步等完几乎不花时间：GPU 早就做完了，是栅栏信号不来。记下来，后面的等待不再等满总超时
        if (reason === 'timeout' && finishMs < FENCE_DEAD_FINISH_MS) this.waitStats.fenceDead = true;
        if (errs.length) {
          done('error', errs, finishMs);
          throw new GpuError('gpu-gl-error', `${step}：等 GPU 超时，同步等完后有 GL 错误：${errs.join(', ')}`, { waitedMs: Math.round(performance.now() - t0), size: opts?.size });
        }
        return done('finish', errs, finishMs);
      }
      await sleep(FENCE_POLL_MS);
    }
  }

  /**
   * 等 GPU 把已提交的命令做完（栅栏 + 每 8 ms 查一次），不阻塞主线程。
   * 有总超时与兜底，每轮检查取消（见 WaitOptions）。上下文丢失时正常返回，调用方接着查。
   */
  async settle(opts?: WaitOptions): Promise<void> {
    const { gl } = this;
    if (opts?.signal?.aborted || opts?.cancelled?.()) throw new EngineAborted();
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    // 栅栏之后必须 flush：否则栅栏停在本进程的命令缓冲里，GPU 进程看不到
    gl.flush();
    if (!sync) return;
    try {
      await this.waitSync(sync, opts, 'settle');
    } finally {
      gl.deleteSync(sync);
    }
  }

  /** 有积压的 GL 错误就抛（只在创建会话、自检、读回时调用） */
  throwIfError(where: string): void {
    const errs = drainGlErrors(this.gl);
    if (!errs.length) return;
    if (this.gl.isContextLost()) throw new GpuLostError();
    throw new GpuError('gpu-gl-error', `${where}：${errs.join(', ')}`);
  }

  /**
   * 异步读回（像素打包缓冲 + 栅栏）：主线程只提交命令，GPU 做完之前不等它（每 8 ms 查一次栅栏）。
   * 用在「修图单实测」这种不急的读回上。读回方法沿用同步读回试出来的那条路（没试过就先用 1×1 试一次）。
   * 等待有总超时与兜底、可取消（见 WaitOptions）。
   */
  async readAsync(t: Tex, opts?: WaitOptions): Promise<Float32Array> {
    const { gl } = this;
    let src = t, path: ReadPath = 'bytes', tmp: Tex | null = null;
    if (!t.packed && t.fmt !== 'rgba8') {
      if (!this.readPaths.has(t.fmt)) this.readRect(t, 0, 0, 1, 1);
      path = this.readPaths.get(t.fmt)!;
      if (path === 'pack') { tmp = this.packTemp(t, 0, 0, t.w, t.h); src = tmp; path = 'bytes'; }
    }
    const n = t.w * t.h * 4;
    const physW = src === tmp ? 2 * t.w : t.packed ? 2 * t.w : t.w;
    const byteLen = path === 'float' ? n * 4 : path === 'half' ? n * 2 : physW * t.h * 4;
    this.attach(src);
    const buf = gl.createBuffer();
    if (!buf) { if (tmp) this.freeRaw(tmp); throw new GpuLostError(); }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buf);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLen, gl.STREAM_READ);
    gl.readPixels(0, 0, physW, t.h, gl.RGBA, path === 'float' ? gl.FLOAT : path === 'half' ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    try {
      if (sync) await this.waitSync(sync, { size: `${t.w}×${t.h} ${t.fmt}`, ...opts }, 'readAsync');
      if (gl.isContextLost()) throw new GpuLostError();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buf);
      let out: Float32Array;
      if (path === 'float') { out = new Float32Array(n); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out); }
      else if (path === 'half') { const h16 = new Uint16Array(n); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, h16); out = halvesToFloats(h16); }
      else {
        const bytes = new Uint8Array(byteLen);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, bytes);
        if (src === tmp || t.packed) out = unpackHalfTexture(bytes, t.w, t.h);
        else { out = new Float32Array(n); for (let i = 0; i < n; i++) out[i] = bytes[i] / 255; }
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      return out;
    } finally {
      // 出错时也把像素打包缓冲的绑定解开（留着会让之后的同步读回全部报 INVALID_OPERATION）
      if (!gl.isContextLost()) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      if (sync) gl.deleteSync(sync);
      gl.deleteBuffer(buf);
      if (tmp) this.freeRaw(tmp);
    }
  }

  dispose(): void {
    for (const t of this.owned.keys()) this.gl.deleteTexture(t);
    this.owned.clear();
    if (this.scratch) { this.gl.deleteTexture(this.scratch); this.scratch = null; }
    this.gl.deleteFramebuffer(this.fbo);
  }
}

/** GLSL：把缩小 f 倍的浮点小图双线性放大，按全分辨率像素中心坐标取值（用 codec 的 ldF/szF，放在 codecGlsl 之后） */
export const GLSL_UPSAMPLE = `
vec4 upsample(sampler2D t, vec2 px, float f){
  ivec2 n = szF(t) - 1;
  vec2 p = px / f - 0.5; vec2 i0 = floor(p); vec2 a = p - i0;
  ivec2 c0 = clamp(ivec2(i0), ivec2(0), n); ivec2 c1 = clamp(ivec2(i0) + 1, ivec2(0), n);
  vec4 s00 = ldF(t, c0), s10 = ldF(t, ivec2(c1.x, c0.y));
  vec4 s01 = ldF(t, ivec2(c0.x, c1.y)), s11 = ldF(t, c1);
  return mix(mix(s00, s10, a.x), mix(s01, s11, a.x), a.y);
}
`;
