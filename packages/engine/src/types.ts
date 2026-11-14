// 引擎各部分之间的约定。解析、祛瑕、匀肤、调色各写各的，只通过这里的类型对接。
import type { LookId } from '../../recipe/src/index';
import type { QcResult } from './qc';

/** 解析结果：都在「工作分辨率」下（输出给管线的那一档的尺寸）。 */
export interface ParseResult {
  width: number;
  height: number;
  /** 皮肤软掩膜 0..1，长度 width*height。眼、眉、唇、头发、背景应接近 0。 */
  skin: Float32Array;
  /** 瞳距估计（像素，工作分辨率）。所有空间尺度都按它缩放。 */
  iod: number;
  /** 主要人脸的外框；没找到人时为 null。 */
  face: { x: number; y: number; w: number; h: number } | null;
  /** 0..1。低于 0.3 时管线只做调色，不动皮肤。 */
  confidence: number;
  /** 可选：两眼（瞳孔附近）位置，画面左、右各一，工作分辨率像素坐标。解析器找不到时为空。 */
  eyes?: [{ x: number; y: number }, { x: number; y: number }];
}

/** 解析器。M1 用不依赖模型的实现；以后换成人脸关键点模型时只要实现这个接口。 */
export interface Parser {
  parse(rgba: Uint8ClampedArray, width: number, height: number): ParseResult | Promise<ParseResult>;
}

export interface Spot {
  x: number;
  y: number;
  r: number;
  /** blemish 会被修掉；mole 是身份特征，保留；uncertain 默认保留。 */
  kind: 'blemish' | 'mole' | 'uncertain';
}

export interface RenderParams {
  look: LookId;
  /** 总强度 0..1 */
  strength: number;
  /** 以下四项 0..1，对应「更多调整」的滑杆 */
  even: number;
  blemish: number;
  light: number;
  glow: number;
}

/** 修图单用的事实，全部来自实际计算，不许编。 */
export interface Report {
  hasFace: boolean;
  blemishesRemoved: number;
  molesKept: number;
  /** 中频色块能量下降的比例 0..1（皮肤区域内） */
  blotchReduction: number;
  /** 高频纹理能量保留的比例 0..1 */
  textureKept: number;
  /** 可选：补光方式。sh = 球谐完整补光；simple = 简化补光（回退）；none = 没有皮肤，不补光 */
  lightMode?: 'sh' | 'simple' | 'none';
  /** 可选：完整补光在 light=1 时阴影侧（增益 > 0.01 log）的平均提亮，EV。只有 lightMode='sh' 时有 */
  lightLift?: number;
  /** 可选：人脸框面积占画面的比例 0..1（没有人脸为 0）。规则保底用来猜构图（证件照、特写、全身） */
  faceFrac?: number;
  /** 可选：找到的人脸数（主脸之外还有几张见 faces） */
  faces?: number;
  /** 可选：质检（见 qc.ts 的 QC_RULES）。不阻塞导出 */
  qc?: QcResult;
}

/** 一张照片的修图会话：重活在创建时做一次，之后拖滑杆只跑最后一遍合成。 */
export interface Session {
  readonly width: number;
  readonly height: number;
  readonly report: Report;
  readonly spots: readonly Spot[];
  /**
   * 把结果画到画布上（画布尺寸由会话设置）。original=true 时画原片。必须在 16 ms 量级内完成。
   * maxEdge：只要一张长边不超过它的小图（风格小样、缩略图）。合成着色器直接画到小目标上，不是整图画完再缩小。
   */
  render(target: HTMLCanvasElement, params: RenderParams, original?: boolean, maxEdge?: number): void;
  /** 导出。maxLongEdge 为空则按会话分辨率。 */
  exportBlob(params: RenderParams, type: 'image/jpeg' | 'image/png', quality?: number, maxLongEdge?: number): Promise<Blob>;
  dispose(): void;
}

/** 旧接口 createSession 的工作分辨率（长边上限）。新管线按设备分档，见 device.ts 的 TIER_FULL_EDGE。 */
export const WORK_LONG_EDGE = 2048;
