// 一键改造（14 个）与局部重做的专项预设（4 个）。
// 一键改造的 id、名称、说明、正文和小选项逐字迁自原「AI 生图」的 aigen/presets.ts（方案 3.4）；
// 每条另补默认底图 base、是否人像 portrait、轻修上限 gentle、黑白 monochrome。顺序按方案 3.4 的表。
import type { TransformDef } from '../types';

export const TRANSFORMS: readonly TransformDef[] = [
  // ── 精修 ──
  {
    id: 'studio-retouch', name: '影楼精修', group: '精修', hint: '肤质通透自然，保留纹理与痣', base: 'original', portrait: true,
    body: '对这张人像做影楼级精修：肤色均匀通透、白里透红，去掉痘印、油光和暂时性瑕疵，保留真实的皮肤纹理、毛孔、痣和雀斑，不要磨成塑料感；眼神清亮，牙齿自然洁白，发丝整齐有光泽；光线柔和立体，色彩干净。',
  },
  {
    id: 'id-photo', name: '证件照', group: '精修', hint: '纯色底、正装整洁、去杂发', optionLabel: '底色', base: 'original', portrait: true,
    options: [
      { id: 'white', label: '白底', text: '纯白色（#FFFFFF）' },
      { id: 'blue', label: '蓝底', text: '标准证件照蓝色（#438EDB）' },
      { id: 'red', label: '红底', text: '标准证件照红色（#D9001B）' },
    ],
    body: '把这张照片做成标准证件照：背景换成均匀无阴影的{选项}，边缘抠得干净，发丝自然；人物端正居中，面部光线均匀、没有阴阳脸，肤色真实；服装整洁平整，如果原本不是正装就保持原款式只做整理；去掉碎发、杂发和衣服上的线头灰尘。',
  },
  {
    id: 'business', name: '商务形象照', group: '精修', hint: '干练、可信，适合官网和名片', base: 'original', portrait: true,
    body: '把这张照片做成商务形象照：背景换成干净的中灰色或虚化的现代办公室，光线明亮均匀、略带侧光体现轮廓；人物神态自信自然，肤色干净，发型利落；服装平整挺括，去掉褶皱和线头；整体色调中性偏冷，显得专业可信。',
  },
  // ── 背景 ──
  {
    id: 'solid-bg', name: '换纯色背景', group: '背景', hint: '干净的纯色影棚背景', optionLabel: '颜色', base: 'original', portrait: true,
    options: [
      { id: 'gray', label: '浅灰', text: '柔和的浅灰色' },
      { id: 'cream', label: '米白', text: '温暖的米白色' },
      { id: 'blue', label: '雾蓝', text: '低饱和的雾蓝色' },
      { id: 'green', label: '墨绿', text: '沉稳的墨绿色' },
    ],
    body: '把背景换成{选项}的纯色影棚背景纸，背景平整、过渡均匀，人物脚下或身后有自然的轻微投影；人物边缘和发丝抠得干净，人物身上的光线方向和明暗保持原样。',
  },
  {
    id: 'gradient-bg', name: '影棚渐变背景', group: '背景', hint: '中间亮、四周暗的经典肖像背景', base: 'original', portrait: true,
    body: '把背景换成专业影棚的渐变背景：人物身后中间偏亮、向四周柔和变暗，颜色用低饱和的灰褐色，像手绘油画背景布，有轻微的纹理；人物轮廓处加一点自然的轮廓光，把人和背景分开。',
  },
  // ── 风格 ──
  {
    id: 'wedding-outdoor', name: '婚纱外景氛围光', group: '风格', hint: '逆光金边、空气感、柔和暖调', base: 'original', portrait: true,
    body: '给这张婚纱照加上外景黄昏的氛围光：柔和的逆光在头纱、发丝和肩部勾出金色的边，空气里有淡淡的光晕和通透感；整体暖调但婚纱保持干净的白色、细节和蕾丝纹理清楚；肤色健康自然；背景景物保留，只让光线更有层次。',
  },
  {
    id: 'japanese-airy', name: '日系清透', group: '风格', hint: '高调、低对比、淡淡青色', base: 'original', portrait: true,
    body: '把这张照片调成日系清透风格：整体明亮、对比柔和，暗部带一点点青色，高光干净不过曝；肤色白皙通透但有血色；色彩淡雅、饱和度略低，画面像被自然光洗过一样干净。',
  },
  {
    id: 'film', name: '胶片质感', group: '风格', hint: '柔和颗粒、暖调、轻微褪色', base: 'original', portrait: true,
    body: '让这张照片有彩色负片的质感：高光柔和地过渡，暗部略微抬起带一点暖褐色，绿色偏橄榄、红色偏橙，整体暖调；加上细腻均匀的胶片颗粒和非常轻微的光晕；肤色温润自然。',
  },
  {
    id: 'new-chinese', name: '新中式古风', group: '风格', hint: '水墨留白、暖灯、东方色彩', base: 'original', portrait: true,
    body: '给这张照片营造新中式古风氛围：背景换成素雅的中式场景，如宣纸色的留白墙面、木格窗、竹影或淡淡的水墨山水，暖色的灯光像灯笼一样柔和；色彩用朱红、黛青、米白这类东方色，低饱和、有韵味；人物的服装款式保持原样。',
  },
  {
    id: 'bw-portrait', name: '黑白肖像', group: '风格', hint: '经典黑白，层次丰富', base: 'original', portrait: true, monochrome: true,
    body: '把这张照片转成经典黑白肖像：黑白灰层次丰富，高光不死白、暗部有细节，脸部的明暗过渡细腻有立体感；皮肤质感真实；可以带一点细腻的银盐颗粒；背景适当压暗，让视线集中在人物脸上。',
  },
  {
    id: 'kids-warm', name: '亲子暖调', group: '风格', hint: '柔和、温暖、有阳光的感觉', base: 'original', portrait: true, gentle: true,
    body: '把这张亲子或儿童照片调成温暖柔和的风格：像午后的阳光从窗边照进来，画面明亮、暖调、对比柔和；孩子的皮肤细嫩自然，不要过度磨皮；色彩清新明快，背景干净不抢眼。',
  },
  // ── 修补 ──
  {
    id: 'remove-clutter', name: '去除路人与杂物', group: '修补', hint: '背景里多余的人和东西去掉', base: 'local', portrait: true,
    body: '去掉背景里的路人、车辆、垃圾桶、电线、指示牌等和主体无关的杂物，用周围的景物自然地补全，补过的地方看不出痕迹；主体人物和主要景物一点都不要动，光线和色彩保持原样。',
  },
  {
    id: 'lift-backlight', name: '提亮逆光与暗部', group: '修补', hint: '脸黑了、暗部死了，救回来', base: 'local', portrait: true,
    body: '这张照片逆光、人物偏暗：把人物的脸和身体自然地提亮，像补了一块柔和的反光板，暗部恢复细节但不发灰；背景的高光压回来一些，保留天空和窗外的层次；整体明暗自然，不要有抠图一样的亮边。',
  },
  {
    id: 'smooth-clothes', name: '服装去皱平整', group: '修补', hint: '衣服褶皱、线头、污渍处理干净', base: 'local', portrait: true,
    body: '把人物衣服上不该有的褶皱、压痕、线头、毛球和污渍处理干净，让面料平整挺括；保留服装本来的款式、颜色、花纹、纽扣和自然的垂坠褶；人物的身形不要改。',
  },
];

/** 一键改造的分组顺序 */
export const TRANSFORM_GROUPS: readonly TransformDef['group'][] = ['精修', '背景', '风格', '修补'];

/**
 * 局部重做的专项预设（方案 3.5，原文）。点一下填进补充要求。
 * relaxStructure：局部闸门的结构门槛放宽到 0.5（「去背景杂物」本来就要改内容，方案 5.6）。
 */
export const REGION_PRESETS: readonly { id: string; name: string; text: string; relaxStructure?: boolean }[] = [
  { id: 'declutter', name: '去背景杂物', relaxStructure: true, text: '只去掉这一块里的路人或杂物，按周围的背景自然补全；前景人物、发丝和投影保持原样。' },
  { id: 'scratch', name: '修复划痕', text: '修复这一块里的划痕、裂纹和褪色；原有的五官和年代质感保留，认不出来的身份特征不补造。' },
  { id: 'unwrinkle', name: '服装去皱', text: '只减轻这一块衣料上的细小褶皱；印花文字、面料织纹和衣服轮廓保持原样。' },
  { id: 'relight', name: '局部补光', text: '只在这一块里轻微调整光影方向；肤色和轮廓保持原样，和外面现有的光线平滑衔接。' },
];
