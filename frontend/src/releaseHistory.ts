import { useEffect, useState } from 'react';

export type ReleasePoint = { title: string; body: string };
export type ReleaseEntry = {
  id: string;
  date: string;
  label: string;
  title: string;
  summary: string;
  releaseId?: string;
  initial?: boolean;
  points: ReleasePoint[];
};

// Historical release IDs and scope are taken from the corresponding deployment
// records in docs/验收. A date label does not invent a product semantic version.
export const releaseHistory: readonly ReleaseEntry[] = [
  {
    id: '20261114-recovery-history', date: '2026-11-14', label: '11 月 14 日更新',
    title: '异常结果可继续处理，版本更新有记录',
    summary: '生成异常后查看原因并重新确认处理；在迭代记录中逐版查阅更新。',
    points: [
      { title: '生成失败恢复', body: '生成失败后可重新确认报价处理，原任务与积分退回记录保留。' },
      { title: '结果核对', body: '保留上游请求的故障信息；超时清理前先核对已保存的结果，减少可用结果被遗漏的情况。' },
      { title: '版本时间线', body: '按日期浏览每次更新，展开查看具体改动，也可从左侧刻度定位；首次上线的功能清单完整保留。' },
      { title: '未读提示', body: '每版单独显示未读红点，展开后标记为已读。已读记录按当前账号保存在本浏览器，其他账号分别记录。' },
    ],
  },
  {
    id: '20261111-continuous-review', date: '2026-11-11', label: '11 月 11 日 · 连续审片',
    releaseId: '20261111-a66cfec5992d',
    title: '修图师逐张确认，换片前等高清图就绪',
    summary: '通过或标记返工后进入下一张；本轮看过的原片自动跳过。',
    points: [
      { title: '单人门店', body: '修图师可直接确认生成结果，无需另设审片人。通过或标记需返工后，优先打开同批次的另一张待审照片。' },
      { title: '按原片接续', body: '本轮已处理的原片不再自动进入，其余版本仍可手动打开。没有下一张时关闭弹窗并返回当前项目。' },
      { title: '换片叠化', body: '下一张原片和结果图都载入后，新照片用 1.5 秒叠入；切换期间锁定审片按钮，避免重复提交。' },
      { title: '失败可重试', body: '保存意见失败时保留照片和备注。标记需返工只记录意见，生成返工版本另行确认报价。' },
    ],
  },
  {
    id: '20261111-batch-progress', date: '2026-11-11', label: '11 月 11 日 · 批量修图',
    releaseId: '20261111-ad0264a14ba9',
    title: '多选照片逐张出片，等待进度持续更新',
    summary: '多选默认按整批报价，每张单独建任务和结算；生成中显示预计进度。',
    points: [
      { title: '整批提交', body: '多选后按全部勾选照片计算报价，每张照片各建一个任务，逐张预占、结算或释放积分。' },
      { title: '复用样片', body: '确认复用已批准的同配方样片时，从本次计费数量中扣除已经完成的那张。' },
      { title: '预计进度', body: '进度每 250 毫秒更新，在后台确认的处理阶段内逐渐增加；等待越久增长越慢，服务端确认成功后才到 100%。' },
      { title: '接续审片', body: '批准后优先进入同批次的下一张待审成片，其次查看当前项目；全部审完后返回项目工作台。' },
    ],
  },
  {
    id: '20261111-studio-upgrade', date: '2026-11-11', label: '11 月 11 日 · 门店升级',
    releaseId: '20261111-224904cabfa8',
    title: '上传、精修、交付与门店运营衔接',
    summary: '大图断点续传、局部精修、抠图换底、超分和门店协作进入工作流。',
    points: [
      { title: '断点续传', body: '大图按分片上传，断网后核对已接收的分片继续传送，重复完成回执不会重复入库。' },
      { title: '局部精修', body: '圈选区域、核对蒙版后处理，保留底图和结果版本；完成通知可直接打开对应候选。' },
      { title: '抠图与换底', body: '生成蒙版后按原图尺寸合成，可恢复底图并检查边缘。' },
      { title: '超分与人像核对', body: '提供四倍超分，并对照修前修后的人脸信号；结果分别标明一致、需要回退或无法判断。' },
      { title: '多规格交付', body: '下载实际 PNG、JPEG 或 WebP，按需导出带水印或多尺寸 ZIP。' },
      { title: '门店协作', body: '按订单查项目、分配负责人，查看门店运营情况；总部与分店可独立核对风格预设版本并回滚。' },
      { title: '语言与支持', body: '中日文字助手将要求整理为待确认参数；门店可创建工单、读取平台答复并关闭问题。' },
      { title: 'Windows 助手', body: '客户端支持分片上传、接收选片清单，并核对打印 ZIP 与文件摘要。' },
      { title: '照片保留', body: '新照片默认保存 7 天，门店可缩短为 1–7 天；RAW 相机清单、具体打印厂商和存储地区仍待门店确认。' },
    ],
  },
  {
    id: '20261109-first-release', date: '2026-11-09', label: '11 月 9 日 · 首次上线',
    releaseId: '20261109-751b32765172', initial: true,
    title: '从样片到交付的影楼云端工作台',
    summary: '在浏览器里建立客片项目、选择修图配方、确认结果，再下载交付。',
    points: [
      { title: '账号与空间', body: '注册、登录和修改密码，在授权的影楼空间之间切换。' },
      { title: '团队权限', body: '负责人、门店管理员、修图操作员、审片员和财务分别办理自己的工作，通过邀请链接加入团队。' },
      { title: '客片项目', body: '记录客户名称、拍摄和交付日期，检索项目，管理制作、待交付、已交付阶段及归档恢复。' },
      { title: '原片上传', body: '上传 JPEG、PNG、WebP，按 EXIF 方向处理，生成工作副本与缩略图；原片独立保存。' },
      { title: '类型与风格', body: '首发提供 30 个照片品类、180 种分类风格及普修、精修共 360 套版本化初始配方，可分组、搜索和筛选。' },
      { title: '自定义配方', body: '补充修图要求并收藏私有配方，历史任务保留当时的配方与报价快照。' },
      { title: '先定样片', body: '先制作并核对一张样片，再把相同配方用于整组照片；符合条件的已批准样片可以复用。' },
      { title: '确认报价', body: '提交前查看所需积分，任务逐张预占，取得有效结果后结算，失败时释放预占。' },
      { title: '分类修饰', body: '人像、商品和场景使用各自规则；儿童与新生儿保持轻度修饰限制。' },
      { title: '修饰强度', body: '皮肤修饰以 0–100% 整数滑条调节，儿童与新生儿上限 30%。' },
      { title: '局部处理', body: '框选矩形区域进行修图，处理后以边缘过渡贴回底图，选区外保留底图像素。' },
      { title: '原片对照', body: '在原片、结果和对比视图间切换，缩放、拖动平移或打开大图核对细节。' },
      { title: '审片与返工', body: '记录审片意见，批准、标记需返工或不采用；基于原片或已通过结果重新生成时确认新报价。' },
      { title: '下载交付', body: '下载单张候选，将已通过的结果集中导出 ZIP。' },
      { title: '会员与积分', body: '查看会员权益、可用和预占积分及不可变流水，已有订单保留购买时的权益快照。' },
      { title: '配方运营', body: '平台可新增、编辑和暂停品类与风格，发布、暂停或回滚提示词模板。' },
      { title: '经营与成本', body: '按影楼、日期和状态查看经营汇总与 CSV，区分现金、消费收入、API 估算与核验成本。' },
      { title: '操作手册', body: '按负责人、操作员、审片员、财务和平台管理员的职责阅读使用帮助及 PDF 手册。' },
    ],
  },
];

export const currentRelease = releaseHistory[0];
type StorageReader = Pick<Storage, 'getItem' | 'setItem'>;
const seenInSession = new Map<string, Set<string>>();
const readChanged = 'xinghui-release-read';
const knownIds = new Set(releaseHistory.map(release => release.id));

function readKey(userId: string | number) { return `xinghui:release-read:v1:${encodeURIComponent(String(userId))}`; }
function browserStorage(): StorageReader | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; }
}
export function loadReleaseRead(userId: string | number | null, storage = browserStorage()): Set<string> {
  if (userId === null) return new Set();
  const key = readKey(userId);
  const ids = new Set(seenInSession.get(key));
  try {
    const saved: unknown = JSON.parse(storage?.getItem(key) || '[]');
    if (Array.isArray(saved)) for (const id of saved) if (typeof id === 'string' && knownIds.has(id)) ids.add(id);
  } catch { /* Readable even if local storage is unavailable or corrupted. */ }
  return ids;
}
export function markReleaseRead(userId: string | number | null, id: string, storage = browserStorage()): Set<string> {
  const ids = loadReleaseRead(userId, storage);
  if (userId === null || !knownIds.has(id)) return ids;
  ids.add(id);
  seenInSession.set(readKey(userId), ids);
  try { storage?.setItem(readKey(userId), JSON.stringify([...ids])); } catch { /* Keep this tab's choice. */ }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(readChanged));
  return ids;
}

export function useReleaseReadState(userId: string | number | null) {
  const [state, setState] = useState(() => ({ userId, ids: loadReleaseRead(userId) }));
  useEffect(() => {
    const update = () => setState({ userId, ids: loadReleaseRead(userId) });
    const onStorage = (event: StorageEvent) => {
      if (userId !== null && (event.key === null || event.key === readKey(userId))) update();
    };
    update();
    window.addEventListener(readChanged, update);
    window.addEventListener('storage', onStorage);
    return () => { window.removeEventListener(readChanged, update); window.removeEventListener('storage', onStorage); };
  }, [userId]);
  const readIds = state.userId === userId ? state.ids : loadReleaseRead(userId);
  return {
    readIds,
    unreadCount: userId === null ? 0 : releaseHistory.filter(release => !readIds.has(release.id)).length,
    markRead: (id: string) => setState({ userId, ids: markReleaseRead(userId, id) }),
  };
}
