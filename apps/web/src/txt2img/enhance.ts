// 提示词体检与提醒的纯函数。本期是本机版：按关键词表检查六要素，不调模型。
// 以后接 AI 扩写只动这个文件：让 aiEnhance 返回 Promise，界面上的按钮就会出现。
import { MODIFIER_GROUPS } from './library/index';

export type ElementId = 'subject' | 'scene' | 'light' | 'lens' | 'style' | 'texture';

export const ELEMENTS: readonly { id: ElementId; name: string; hint: string }[] = [
  { id: 'subject', name: '主体', hint: '画的是什么：产品、人物或物件，越具体越好' },
  { id: 'scene', name: '场景', hint: '放在哪里：背景、环境、台面' },
  { id: 'light', name: '光线', hint: '什么光：方向、软硬、色温' },
  { id: 'lens', name: '镜头', hint: '怎么拍：机位、景别、焦段、构图' },
  { id: 'style', name: '风格', hint: '什么调性：摄影类型、画风、色调' },
  { id: 'texture', name: '质感', hint: '细节与材质：清晰度、表面质感' },
];

/** 各要素的关键词。命中任意一个就算有 */
const WORDS: Record<Exclude<ElementId, 'subject'>, RegExp> = {
  scene: /背景|场景|环境|室内|户外|街|桌|台面|影棚|棚拍|窗|森林|海边|沙滩|天空|房间|厨房|客厅|卧室|城市|白底|纯色|空间|草地|花园|山|店|舞台|展台|无缝/,
  light: /光|灯|阴影|投影|色温|高调|低调|明暗|黄昏|日落|晨曦/,
  lens: /镜头|机位|俯拍|仰拍|平视|俯视|特写|近景|中景|全景|远景|视角|焦|景深|虚化|\d\s*mm|f\/\d|构图|居中|三分|对称|留白|微距|广角/i,
  style: /风格|摄影|插画|水彩|油画|写实|极简|复古|国潮|赛博|胶片|电影感|扁平|3D|渲染|手绘|日系|韩系|杂志|色调|配色|氛围|简约|高级感|清新/i,
  texture: /质感|细节|材质|纹理|光泽|磨砂|金属|丝绒|通透|高清|锐利|颗粒|细腻|清晰|8K|4K|哑光|水珠|绒毛/i,
};

/** 六要素各自有没有：按关键词表在全文里找。主体只看有没有写出像样的内容 */
export function checkElements(prompt: string): Record<ElementId, boolean> {
  const text = prompt.replace(/\{[^{}]*\}/g, '某物').trim();
  return {
    subject: text.replace(/[\s，。,.、；;：:！!？?]/g, '').length >= 2,
    scene: WORDS.scene.test(text),
    light: WORDS.light.test(text),
    lens: WORDS.lens.test(text),
    style: WORDS.style.test(text),
    texture: WORDS.texture.test(text),
  };
}

/** 要素对应的修饰词组：按组的 id 和中文名匹配，库里换了分组名也能对上 */
const GROUP_MATCH: Record<ElementId, RegExp> = {
  subject: /主体|subject|构图|composition/i,
  scene: /场景|背景|环境|scene|background|\bbg\b/i,
  light: /光|light/i,
  lens: /镜头|机位|视角|景别|构图|lens|camera|angle|shot|composition/i,
  style: /风格|style|色调|色彩|配色|氛围|color|tone|mood/i,
  texture: /质感|材质|画质|细节|texture|material|quality|detail/i,
};

/** 某个要素对应哪些修饰词组（ModifierGroup.id），补全时展示这些组 */
export function groupsFor(el: ElementId): string[] {
  const re = GROUP_MATCH[el];
  return MODIFIER_GROUPS.filter((g) => re.test(g.id) || re.test(g.name)).map((g) => g.id);
}

/** 说到「画里要有字」的词；前面带「无、不要」的不算 */
const TEXT_RE = /(?<!无|不要|没有|不带|不含|不出现|避免|禁止|去掉)(?:文字|标题|字样|写着|写有|标语|印着|slogan)/i;

/** 常见品牌、角色、名人。命中只提醒，不拦截。要增减直接改这张表 */
const BRAND_WORDS: readonly string[] = [
  '耐克', 'Nike', '阿迪达斯', 'Adidas', 'iPhone', '苹果手机', 'Apple', '华为', '小米手机', '特斯拉', 'Tesla',
  '可口可乐', '百事可乐', '星巴克', '麦当劳', '肯德基', '茅台', '奔驰', '宝马', '劳力士',
  '路易威登', '香奈儿', 'Chanel', '古驰', 'Gucci', '爱马仕', '迪奥', 'Dior', '乐高',
  '迪士尼', 'Disney', '米老鼠', '漫威', '蜘蛛侠', '钢铁侠', '皮卡丘', '宝可梦', '哆啦A梦', 'Hello Kitty',
  '奥特曼', '海绵宝宝', '小猪佩奇', '马斯克', '周杰伦', '刘德华', '泰勒·斯威夫特',
];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BRAND_RES = BRAND_WORDS.map((w) => ({ word: w, re: /^[\w\s]+$/.test(w) ? new RegExp(`(?<![A-Za-z])${escapeRe(w)}(?![A-Za-z])`, 'i') : new RegExp(escapeRe(w)) }));

/** 给人看的提醒：画中文字、疑似名人或品牌。没有返回空数组 */
export function warnings(prompt: string): { kind: 'text' | 'brand'; message: string }[] {
  const out: { kind: 'text' | 'brand'; message: string }[] = [];
  if (TEXT_RE.test(prompt)) out.push({ kind: 'text', message: '模型画中文字不稳，建议画面留白，出图后再加字。' });
  const hit = BRAND_RES.filter((b) => b.re.test(prompt)).map((b) => b.word).slice(0, 3);
  if (hit.length) out.push({ kind: 'brand', message: `提到了「${hit.join('、')}」。他人的商标、角色和真人肖像未经授权不要商用。` });
  return out;
}

/** 预留：调模型的 AI 扩写。本期返回 null，界面据此不显示按钮 */
export function aiEnhance(_prompt: string, _signal?: AbortSignal): Promise<string> | null {
  return null;
}
