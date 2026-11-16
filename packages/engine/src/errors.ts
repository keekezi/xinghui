// 引擎报错的分类。界面按 code 给人话（apps/web/src/engine.ts 的 fallbackReason），不再用正则猜报错文字。
//
//   gpu      显卡/图形接口用不了（没有 WebGL2、三套显卡方案都失败、上下文丢了恢复不了）
//   browser  浏览器缺必要的接口（createImageBitmap、2D 画布等），太旧
//   decode   照片本身打不开（解码失败、尺寸为 0）
//   memory   照片太大、这台电脑的内存/显存放不下（导出时会自动降尺寸）
//   process  其它处理出错（引擎自身的问题）
export type EngineErrorKind = 'gpu' | 'browser' | 'decode' | 'memory' | 'process';

export class EngineError extends Error {
  /** 分类，决定给人看的话 */
  readonly kind: EngineErrorKind;
  /** 简短原因码（写进诊断信息与状态角标的 title），如 gpu-no-webgl2、gpu-fbo-incomplete */
  readonly code: string;
  /** 附带的细节（降级历史、原始报错等），只进诊断信息 */
  readonly detail: unknown;
  constructor(kind: EngineErrorKind, code: string, message: string, detail?: unknown) {
    super(message);
    this.name = 'EngineError';
    this.kind = kind;
    this.code = code;
    this.detail = detail;
  }
}

/** 显卡这一层的错误（帧缓冲不完整、GL 报错、自检不过）。会话创建时遇到它，会换下一套显卡方案重试。 */
export class GpuError extends EngineError {
  constructor(code: string, message: string, detail?: unknown) {
    super('gpu', code, message, detail);
    this.name = 'GpuError';
  }
}

/** 图形上下文丢失（驱动重置、显卡切换、内存压力）。界面收到后重建设备与会话。 */
export class GpuLostError extends GpuError {
  constructor(message = '图形上下文已丢失') {
    super('gpu-lost', message);
    this.name = 'GpuLostError';
  }
}

/**
 * 等待被调用方取消（换了照片、点了取消导出）。不算出错：不是 EngineError，不触发显卡方案降级、导出缩小重试，
 * 调用方按「已取消」处理。
 */
export class EngineAborted extends Error {
  constructor(message = '已取消') {
    super(message);
    this.name = 'AbortError';
  }
}

/** 任意错误 → { kind, code, message }。不是 EngineError 的一律算 process（不猜） */
export function classifyError(e: unknown): { kind: EngineErrorKind; code: string; message: string } {
  if (e instanceof EngineError) return { kind: e.kind, code: e.code, message: e.message };
  const message = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return { kind: 'process', code: 'process', message };
}

/** 把 GL 错误码换成名字 */
export function glErrorName(gl: WebGL2RenderingContext, code: number): string {
  const names: Record<number, string> = {
    [gl.INVALID_ENUM]: 'INVALID_ENUM', [gl.INVALID_VALUE]: 'INVALID_VALUE', [gl.INVALID_OPERATION]: 'INVALID_OPERATION',
    [gl.INVALID_FRAMEBUFFER_OPERATION]: 'INVALID_FRAMEBUFFER_OPERATION', [gl.OUT_OF_MEMORY]: 'OUT_OF_MEMORY', [gl.CONTEXT_LOST_WEBGL]: 'CONTEXT_LOST_WEBGL',
  };
  return names[code] ?? `0x${code.toString(16)}`;
}

/** 取完所有积压的 GL 错误（getError 一次只返回一个）。只在创建会话、自检时调用，不在每帧调用。 */
export function drainGlErrors(gl: WebGL2RenderingContext): string[] {
  const out: string[] = [];
  for (let i = 0; i < 16; i++) {
    const e = gl.getError();
    if (e === gl.NO_ERROR) break;
    out.push(glErrorName(gl, e));
    if (e === gl.CONTEXT_LOST_WEBGL) break;
  }
  return out;
}
