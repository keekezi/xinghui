// 画幅预设：基础比例八项 + 平台尺寸（电商、社媒、印刷）。
// 基础八项的 id 与提示词库的 RatioId 完全一致，模板的 ratio 字段可以直接当 presetId 用。
// 平台像素是常见规格，上线前逐项对一遍各平台现行说明；要改只改这一个文件。
//
// 服务端 /api/generate 限制长短边之比不超过 3（apps/api/server.mjs 的 RATIO_MAX）。
// 方案里「店铺横幅 16:5」超过这个上限会被拒绝，所以这里按 3:1 出图（1920×640），上传平台前裁到 1920×600。
import type { Ratio } from '../api';
import type { RatioPreset } from './types';

const basic = (w: number, h: number, name: string): RatioPreset => ({ id: `${w}:${h}`, group: 'basic', name, ratio: { w, h } });
const sized = (
  group: RatioPreset['group'], id: string, name: string, w: number, h: number, width: number, height: number,
  extra: Pick<RatioPreset, 'note' | 'extreme'> = {},
): RatioPreset => ({ id, group, name, ratio: { w, h }, px: { width, height }, ...extra });

export const PRESETS: readonly RatioPreset[] = [
  basic(1, 1, '方图'),
  basic(3, 4, '竖图 3:4'),
  basic(4, 3, '横图 4:3'),
  basic(2, 3, '竖图 2:3'),
  basic(3, 2, '横图 3:2'),
  basic(9, 16, '竖屏 9:16'),
  basic(16, 9, '横屏 16:9'),
  basic(21, 9, '宽幅 21:9'),

  sized('ecom', 'taobao-main', '淘宝/天猫主图', 1, 1, 800, 800),
  sized('ecom', 'taobao-34', '淘宝主图竖版', 3, 4, 750, 1000),
  sized('ecom', 'jd-main', '京东主图', 1, 1, 800, 800),
  sized('ecom', 'detail', '详情页首屏', 3, 4, 750, 1000),
  sized('ecom', 'shop-banner', '店铺横幅', 3, 1, 1920, 640, { extreme: true, note: '按 3:1 出图，上传前裁到 1920×600' }),

  sized('social', 'xhs-34', '小红书封面', 3, 4, 1242, 1660),
  sized('social', 'xhs-11', '小红书方图', 1, 1, 1080, 1080),
  sized('social', 'douyin', '抖音/视频号竖屏', 9, 16, 1080, 1920),
  sized('social', 'wechat-cover', '公众号头图', 2.35, 1, 900, 383),
  sized('social', 'wechat-sub', '公众号次图', 1, 1, 500, 500),
  sized('social', 'moments', '朋友圈方图', 1, 1, 1080, 1080),
  sized('social', 'bilibili', 'B 站封面', 16, 10, 1146, 717),

  sized('print', 'a4', 'A4 竖版海报', 210, 297, 2480, 3508, { note: '300 dpi' }),
  sized('print', 'a4-land', 'A4 横版', 297, 210, 3508, 2480, { note: '300 dpi' }),
  sized('print', 'rollup', '易拉宝', 2, 5, 1536, 3840, { extreme: true }),
  sized('print', 'poster-169', '横版屏幕海报', 16, 9, 1920, 1080),
];

export const PRESET_GROUPS: readonly { id: RatioPreset['group']; name: string }[] = [
  { id: 'basic', name: '基础' },
  { id: 'ecom', name: '电商' },
  { id: 'social', name: '社媒' },
  { id: 'print', name: '印刷' },
];

const BY_ID = new Map(PRESETS.map((p) => [p.id, p]));

/** 找不到时返回 '1:1' 那项 */
export function presetOf(id: string): RatioPreset {
  return BY_ID.get(id) ?? PRESETS[0]!;
}

/** 和某个比例一致（误差 1% 内）且带平台像素的预设：导出面板用 */
export function platformSizesFor(ratio: Ratio): RatioPreset[] {
  if (!(ratio.w > 0) || !(ratio.h > 0)) return [];
  const r = ratio.w / ratio.h;
  return PRESETS.filter((p) => {
    if (!p.px) return false;
    const pr = p.px.width / p.px.height;
    return Math.abs(pr - r) / r <= 0.01;
  });
}

const num = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100));

/** 比例的显示文字，如 '3:4' */
export function ratioText(ratio: Ratio): string {
  return `${num(ratio.w)}:${num(ratio.h)}`;
}

/** 上游固定出约 157 万像素（1:1 时 1254×1254）。按这个面积估各比例的模型原生尺寸，界面上标「约」。文生图参数面板和修图里的「AI 生图」共用这一个估法 */
const NATIVE_AREA = 1254 * 1254;
export function nativeGuess(ratio: Ratio): { width: number; height: number } {
  const r = ratio.w / ratio.h;
  return { width: Math.round(Math.sqrt(NATIVE_AREA * r)), height: Math.round(Math.sqrt(NATIVE_AREA / r)) };
}
