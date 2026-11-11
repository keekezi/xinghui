# 光叙修图：UI 素材与实现记录

## 最终设计依据

最终执行用户指定：主视觉使用 [Motion Prompt #095](https://showheyohtaki.github.io/motion-prompt/#095)，其他可用交互优先使用同库素材。早先只参考站点外壳的暖白陶土方向已被替换。

本机使用过 `skills/motion-prompt/SKILL.md`、`references/porting.md`、`skills/web-experience-learning/SKILL.md` 及其学习/入库/通用视觉参考。素材通过本机 CLI `get` 与 `kit` 获取，缓存限定在前端 `node_modules/.cache/motion-prompt`，没有把整个目录搬入项目。

源站的组件示例是 Canvas 演示，不是可直接提交表单的 React 组件。实现中保留算法、尺寸关系和时间曲线，把假鼠标、演示文本与自动成功替换为真实 DOM 控件、API 事件与服务器状态。以下明确区分逐段执行与交互适配。

## 素材到页面的映射

所有原始素材与所需 kit 位于 `frontend/src/motion-reference/`；未修改原始 `.txt` 的代码与声明。许可证来自官方仓库 `LICENSE`，保留完整 MIT 文本与 © 2026 Shohei Ohtaki 署名。

| 素材 | 原始文件 | 实际使用 | 复用与必要适配 |
| --- | --- | --- | --- |
| #095 Animated gradient | `095-animated-gradient.txt`、`kit-lp.js` | 首页主视觉、登录侧栏；`src/motion.tsx` 的 Gradient95 | 四团径向渐变、颜色、坐标、相位、0.85 alpha、4.8 秒公式直接执行。保留 511×168 坐标系，只做等比覆盖缩放；模拟文字和按钮换成中文 DOM 与真实导航。 |
| #085 Ripple | `085-ripple-effect.txt` | 通用 Button，覆盖登录、报价、生成、保存、订单等 | 真实点击点与最远角半径；0.6 秒 cubic-out 扩张、0.3–0.8 秒淡出，键盘点击从中心触发。 |
| #160 Loading button | `160-loading-button.txt`、`kit-lp2.js` | 所有真实提交按钮 | 真实请求期间按 0.3 秒 eIO 缩成按实际行高的圆形；文字淡出、0.7 秒白色旋转弧。忙碌结束恢复宽度；不把失败或请求结束自动当成绿色成功。 |
| #057 Tabs | `057-tabs.txt`、`kit-ui.js` | 会员账单与平台后台 | 实测 DOM 控件宽度，4px 指示线，0.25 秒 eIO 位移；支持方向键/Home/End；切换真实数据面板。 |
| #060 Segmented control | `060-segmented-control.txt` | 登录/注册与风格库普修/精修 | 4px 内距、白色圆角滑块、0.25 秒 eIO；适配中文及实际控件宽度。 |
| #061 Filter chips | `061-filter-chips.txt` | 风格库四分类筛选 | 34px 高、17px 圆角、18px 勾选展开、0.15 秒 cubic-out；切换真正的已发布配方筛选。 |
| #064 Pagination | `064-pagination.txt` | 风格库、任务、账单及后台记录 | 36px 蓝色圆点、8px 间距、0.2 秒 eIO；实际分页与上下页边界禁用。 |
| #049 Modal | `049-modal-dialog.txt` | 报价、项目、订单、邀请、返工、审片和后台编辑 | 原生 dialog 处理焦点、Esc；0.32 秒 cubic-out 从 0.9 放大，0.28 秒 eIO 关闭，0.42 遮罩、12px 圆角。忙碌提交时阻止误关闭。 |
| #050 Drawer | `050-drawer.txt` | 移动工作台侧导航 | 左侧滑入 0.38 秒 cubic-out、关闭 0.35 秒 eIO、0.36 遮罩；宽度从演示 210px 适配为可读的 236px。 |
| #056 Toast | `056-toast.txt` | 保存、失败、上传与操作结果反馈 | 240px 位移、0.35 秒入/出、3px 生命周期条；为中文可读性延长静止显示时间至 5.3 秒。只根据真实操作返回提示。 |
| #069 Skeleton | `069-skeleton-screen.txt` | 初次加载列表 | 同内容骨架块、160px 白色渐变带、0.9 秒扫光；加载完成由真实请求决定。 |
| #070 Spinner | `070-spinner.txt` | 排队/生成中的进度转盘 | 1.35π 弧、1.3 转/秒，按控件缩放；没有假的 0–100% 进度。 |
| #015 Particles | `015-particles.txt`、`kit-motion.js` | 实际 queued/processing 审片等待层 | 固定种子、84 粒子、随机相位、0.06 秒淡入与最后 30% smooth 淡出复用。庆祝式抛物线改为围绕中心聚散的平静轨道，色彩切换为 #095；清楚标记为适配。 |
| #075 Sticky header | `075-sticky-header.txt` | 顶部导航 | 真实页面滚动后 24px 内将阴影透明度从 0 增至 0.16；高度按实际中文工作台适配。 |
| #081 Hover lift | `081-hover-lift.txt` | 上传照片、场景、风格、任务、私有配方、会员与后台卡片 | 原 10px / 0.3 秒 cubic-out，阴影从 2/6/0.08 到 12/22/0.22；移动端操作不依赖悬停。焦点状态也提供可识别反馈。 |
| #082 Image zoom | `082-image-zoom-on-hover.txt` | 首页场景与风格图库 | 固定裁切框内 1→1.15、0.5 秒 cubic-out；审片图片不做缩放漂移。 |
| #087 Before/after slider | `087-before-after-slider.txt` | 真正的生成结果审片 | 原 3px 白色分割线、34px 手柄与标签。真实底图/结果、原生 range 键盘和拖动输入；不使用自动演示光标。 |
| #092 Page transition | `092-page-transition.txt` | 页面导航 | #FF5A2C 遮罩：0.4 秒 eIO 进入、覆盖后改路由、停留 0.1 秒、0.45 秒 eIO 离开。 |
| #007 Count-up | `007-count-up.txt` | 会员积分统计数值 | 2.45 秒 quartic-out 和原阻尼落点公式；目标只来自真实服务器值，可访问名称始终保留最终值；去掉不代表实际增长的上升箭头。 |

CSS 的 `--ease-out` / `--ease-io` 使用原函数采样的 `linear()`，页面遮罩使用原 eIO 函数生成关键帧。没有以不相同的默认 `ease` 宣称还原源曲线。

## 照片与真实业务边界

- `public/examples/maternity.jpg`、`children.jpg`、`family.jpg`、`wedding.jpg` 来自本项目经授权生成的虚构人物，分别为孕妇照、儿童照、全家福、婚纱照。首页与图库都标记“AI 合成演示”，不是客户案例或风格修图效果承诺。
- 审片界面只对比后端 `original_url`（本任务实际处理基底）与 `output_url`。返工“从原片”明确使用 `asset_original_url`，不误用父任务输出。
- 项目分类与配方分类一致；项目编辑不可改分类。新项目创建后才提交同类原片任务。
- 主工作台只提供保留背景内容。区域锁定用于局部返工，并带有效 `region`；清除选区后恢复整图模式。
- 局部选区保存归一化 6 位小数，拖动至少为宽高各 64 像素且图片各边的 5%，可手动输入/清除。区域外保护由后端处理，不用前端滤镜假装模型结果。
- 注册与改密码最短 10 位；前端权限与服务器角色一致，operator 可按后端许可审片。错误、无权限、待核实状态均保留真实反馈。
- 价格、余额、任务报价、订单、成本、收入与利润从服务器读取，不在客户端重算历史账。线下订单备注不等于付款完成；收款/退款必须后台核验。
- 保存期限明确提示：原片和结果默认保存设置中的天数，以最近一次上传或提交修图计；没有宣称下载、登录或审片会续期。

## 构建与功能核对

2026-11-09 首次全量可运行版本已通过 `npm run build`（TypeScript 严格检查 + Vite 生产构建），生成同源 Django 使用的 `frontend/dist/`。构建输出 1592 个转换模块，JS 约 388 KB、CSS 约 63 KB；这是构建记录，不作为业务性能承诺。

关键浏览器功能核对由主会话使用 Windows 本机 8790 服务进行，集中检查登录、报价、审片、会员与后台实际操作；未把纯 Canvas 演示成功作为 API 功能通过证据。未调用额外付费模型来测试动画。

本文件为项目内来源说明，不替代全局经验库索引。主会话统一完成共享学习库归档，避免多个执行者覆盖同一索引。
