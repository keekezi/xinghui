// WebGL2 基础件：程序编译、浮点纹理、全屏通道。引擎与界面无关，可在无头浏览器里单独测试。
import { EngineError, GpuError, GpuLostError } from './errors';

const VERTEX = `#version 300 es
in vec2 p; void main(){ gl_Position = vec4(p, 0., 1.); }`;

export const SHADER_HEAD = `#version 300 es
precision highp float; precision highp sampler2D; out vec4 o;
const vec3 W = vec3(0.2126, 0.7152, 0.0722); const float EPS = 1e-6;`;

export type Uniforms = Record<string, number | [number, number]>;

export class GLContext {
  readonly gl: WebGL2RenderingContext;
  private readonly fbo: WebGLFramebuffer;

  /** 32 位浮点纹理可以当渲染目标（EXT_color_buffer_float，同时也覆盖 16 位） */
  readonly float32: boolean;
  /** 16 位浮点纹理可以当渲染目标（EXT_color_buffer_float 或 EXT_color_buffer_half_float） */
  readonly float16: boolean;

  /**
   * @param allowHalfOnly 浮点渲染目标的要求：false（默认）要求 32 位（对照测试的 evenSkin 用 32 位）；
   *   true 接受只有 16 位的显卡；'none' 什么都不要求（方案 C：浮点数据打包进 RGBA8，见 codec.ts）。
   */
  constructor(canvas: HTMLCanvasElement | OffscreenCanvas, allowHalfOnly: boolean | 'none' = false) {
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, antialias: false }) as WebGL2RenderingContext | null;
    if (!gl) throw new EngineError('gpu', 'gpu-no-webgl2', '此浏览器不支持 WebGL2');
    this.float32 = !!gl.getExtension('EXT_color_buffer_float');
    // EXT_color_buffer_float 在 WebGL2 里同时让 16 位浮点可渲染；只有 half 扩展时 R16F 不一定可渲染，由帧缓冲检查兜底
    this.float16 = !!gl.getExtension('EXT_color_buffer_half_float') || this.float32;
    if (allowHalfOnly !== 'none' && !this.float32 && !(allowHalfOnly && this.float16)) throw new EngineError('gpu', 'gpu-no-float-target', '显卡不支持浮点渲染目标');
    this.gl = gl;
    this.fbo = gl.createFramebuffer()!;
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  }

  /** 同一段片元着色器只编译一次（共用上下文时，换照片不再重新编译） */
  private readonly programs = new Map<string, { program: WebGLProgram; vs: WebGLShader; fs: WebGLShader; checked: boolean }>();
  private parallel: { COMPLETION_STATUS_KHR: number } | null | undefined;

  /** 只提交编译与链接、不等结果（有 KHR_parallel_shader_compile 时驱动在后台编译，主线程不被占住）。 */
  private submit(fragment: string) {
    let e = this.programs.get(fragment);
    if (e) return e;
    const { gl } = this;
    const mk = (type: number, source: string) => {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      return shader;
    };
    const program = gl.createProgram()!;
    const vs = mk(gl.VERTEX_SHADER, VERTEX), fs = mk(gl.FRAGMENT_SHADER, fragment);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, 'p');
    gl.linkProgram(program);
    e = { program, vs, fs, checked: false };
    this.programs.set(fragment, e);
    return e;
  }

  program(fragment: string): WebGLProgram {
    const e = this.submit(fragment);
    if (e.checked) return e.program;
    const { gl } = this;
    if (!gl.getProgramParameter(e.program, gl.LINK_STATUS)) {
      this.programs.delete(fragment);
      const msg = !gl.getShaderParameter(e.fs, gl.COMPILE_STATUS) ? gl.getShaderInfoLog(e.fs) : gl.getProgramInfoLog(e.program);
      // 上下文丢失时 LINK_STATUS 也是 false：分开报，界面才知道该重建而不是降级
      if (gl.isContextLost()) throw new GpuLostError();
      throw new GpuError('gpu-shader', `着色器编译失败：${(msg || '').slice(0, 300)}`);
    }
    e.checked = true;
    return e.program;
  }

  /**
   * 预编译：把这些着色器全部提交，返回「是否都编译完了」的查询函数（没有并行编译扩展时总是返回 true，
   * 真正的编译发生在第一次用到时）。
   */
  prewarm(fragments: readonly string[]): () => boolean {
    const { gl } = this;
    if (this.parallel === undefined) this.parallel = gl.getExtension('KHR_parallel_shader_compile') as { COMPLETION_STATUS_KHR: number } | null;
    const list = fragments.map((f) => this.submit(f));
    const ext = this.parallel;
    return () => !ext || list.every((e) => e.checked || gl.getProgramParameter(e.program, ext.COMPLETION_STATUS_KHR));
  }

  /** RGBA32F 纹理；data 为空则只分配。 */
  texture(width: number, height: number, data: Float32Array | null = null): WebGLTexture {
    const { gl } = this;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  pass(program: WebGLProgram, target: WebGLTexture, width: number, height: number,
       inputs: Record<string, WebGLTexture>, uniforms: Uniforms = {}): void {
    const { gl } = this;
    gl.useProgram(program);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    gl.viewport(0, 0, width, height);
    Object.entries(inputs).forEach(([name, tex], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(gl.getUniformLocation(program, name), unit);
    });
    for (const [name, value] of Object.entries(uniforms)) {
      const loc = gl.getUniformLocation(program, name);
      if (Array.isArray(value)) gl.uniform2f(loc, value[0], value[1]);
      else gl.uniform1f(loc, value);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  read(width: number, height: number): Float32Array {
    const out = new Float32Array(width * height * 4);
    this.gl.readPixels(0, 0, width, height, this.gl.RGBA, this.gl.FLOAT, out);
    return out;
  }
}
