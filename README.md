# 星绘 · 美学版

**星绘-image · 极致美学**——生图与修图一站完成，光影、肤质、色彩一次到位。给影楼和商家用的网站。本机修图把光修好、把皮肤匀开，脸型、五官、痣和皮肤纹理都不动。修图有两种方式：**本机修图**在浏览器里用显卡跑修图引擎，照片不上传；**模型修图**在你勾选同意后把照片交给生图模型精修或改造，给没有显卡的电脑和要求精度高的单张用，默认开保脸合成，五官和纹理用原片的。另有一个文生图工作台：选模板或写提示词，按电商、社媒、印刷的画幅出商业配图，成片存在本机浏览器的资产库里。

项目位置：`D:\龙虾工作文档\agents\coder\星绘美学版`（本机）。壳子 macOS 上另有一份工作副本 `~/coderkezi/星绘美学版`，两边以仓库 `keekezi/xinghui` 的 `aesthetic` 分支为准。

完整方案和施工图在 Claude 文档里：<https://claude.ai/artifact/4oqSm3gsAs4DwFwcVRSLZt>

## 现在做到哪了

| 里程碑 | 内容 | 状态 |
| --- | --- | --- |
| M0 | 项目骨架、标志、可点击设计稿、匀肤着色器对照测试 | 完成。视觉方向做了两版（暗房、影楼）供选，见 M4 |
| M1 | 浏览器里跑真正的修图引擎（解析、祛瑕、匀肤、四个风格的调色、真实导出） | 完成，解析器是不依赖模型的版本 |
| M2 | 批量处理、球谐补光、修图配方与规则保底、薄服务端 | 完成 |
| M3 | 前端接服务端（AI 微调）、可部署形态（一条命令起服务、Docker、Nginx/systemd 示例）、生图接口诊断 | 前端与服务端完成并对假上游测过；`/api/advice` 已对真实上游跑通（2026-11-12）；**生图已对真实上游跑通**（2026-11-15，`/api/generate`，`gpt-image-2.6-sunburst`，3:4 的 1K 档 16.3 秒出图，1086×1448）；`/api/retouch` 已在 M5 经本服务对真实上游跑通；`/api/look`、`/api/patch` 还没经本服务对真实上游调过；Docker/Nginx/systemd 未实测 |
| M4 | 文生图工作台（提示词库 20 个分类 325 条模板、11 组 149 项修饰词，队列，本机资产库，用量与备份）、设置窗口（网页上配模型与密钥、主备两个生图槽位）、修图工作台的「AI 生图」（已并入 M5 模型修图）、两套外观（暗房、影楼） | 代码完成（2026-11-15）。服务端 `npm run test:api` 122 项通过；设置与 AI 生图冒烟 90 项通过（对假服务端）；文生图底座 190 + 134 项、提示词库 48 项通过。界面还没接真服务端、真模型走过一遍，只在 Chromium 上测过。各验收记录在 `docs/验收/20261115-*/` |
| M5 | 模型修图（`apps/web/src/mretouch/`）：两种用法，没有显卡时自动进模型修图、以原片为底；有显卡时顶栏「模型精修」以本机成片为底再细修一步。31 个品类 186 个风格（普修 / 精修、皮肤修饰强度与保护项、补充要求）+ 14 个一键改造（原「AI 生图」并入）；保脸合成与成片结构比对，人像通过前强制看一次脸部特写；改脸型、改身材的要求只识别不拦，该版自动关保脸；批量（并发 2、单次最多 50 张，先做样片再「同样要求做其余 N 张」）；版本切换、重做、局部重做；断线后用同一个 `requestId` 取回结果、不重复付费；导出 1K / 2K / 4K 比例与原片一致，成片进「我的资产」并记用量 | 代码完成（2026-11-15）。测试：store 84 项、提示词编译 138 项、模板目录自检通过、像素把关 53 项、队列 60 项、端到端 90 项（假服务端）、服务端 158 项（含幂等 36 项）。真实上游（`gpt-image-2.6-sunburst`）：无显卡时自动进模型修图，约 33 秒出图，1086×1448 与原片比例一致，保脸合成照常、比对「与原片一致」，导出 2K 为 1536×2048；有显卡「模型精修」以本机成片为底约 24 秒；「把脸修瘦一点，下巴尖一些」识别为改脸型、该版保脸关闭。没验证的：比对与保脸的阈值没用真实客片校准；没有在真的无显卡电脑上实测，只在禁用 WebGL 的浏览器里测过。验收材料在 `docs/验收/20261115-模型修图/` |
| 之后 | 人脸关键点模型、多人合影、生成补丁的前端流程 | 未开始，见 `docs/计划/施工进度.md`。原尺寸导出的卡死修复见 `docs/验收/20261115-导出卡死修复/验收记录.md` |

自己拖进来的照片由引擎真实处理，全部在浏览器里完成，照片不上传（唯一的例外是你勾选同意后的模型修图，见下面「约定」）。每张新照片先按规则配方出片（看照片的实测数字定强度、补光、匀肤等）。有服务端且配了密钥时，出片后会在后台把一张缩小的预览图（长边 768）发给视觉大模型，按它的建议在规则附近微调。你动过的滑杆不会被改，看片台左上角有「AI 微调」标记，可以撤回，命令面板里可以关掉。手绘的示例人像仍然是示意效果。

## 跑起来

```bash
npm ci                  # 第一次
cp .env.example .env    # 填密钥；不填也能用，只是没有 AI 微调和生图
npm run serve           # 打包网站并启动服务，然后打开 http://127.0.0.1:8787/
```

需要 Node 22.9 以上。`.env` 最少写这几行（值换成自己的，密钥不要写进任何文档或提交）：

```bash
# 视觉模型（AI 微调）。生图没单独配时也用这一组
XH_API_KEY=<你的密钥>
XH_API_BASE=https://<上游地址>/v1
# 生图模型
XH_IMAGE_MODEL=gpt-image-2.6-sunburst
# 生图和视觉不在同一个上游时再加
# XH_IMAGE_API_KEY=<生图密钥>
# XH_IMAGE_API_BASE=https://<生图上游地址>/v1
# 要经过反向代理或从别的电脑在网页上改模型配置时必填
# XH_ADMIN_TOKEN=<一长串随机字符>
```

密钥也可以不写进 `.env`：启动后在这台电脑上打开网页，点顶栏的齿轮进「设置 → 模型与密钥」填，保存后立即生效，存到 `data/config.json`（不进版本库）。备用生图模型同样在那里配。全部变量见 `.env.example` 和 [apps/api/说明.md](apps/api/说明.md)。

部署到服务器（Docker、Nginx + systemd）见 [docs/部署说明.md](docs/部署说明.md)。

## 怎么看设计稿

最省事：双击 `docs/验收/20261112-M0设计稿/星绘设计稿.html`，不用装任何东西。

想改代码边改边看：

```bash
npm install
npm run dev
```

然后打开终端里提示的地址。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run serve` | 打包网站并启动服务（= `npm run build` + `npm start`） |
| `npm start` | 启动服务：托管 `apps/web/dist` 和 `/api`，自动读 `.env`（需要 Node 22.9+） |
| `npm run dev` | 启动开发服务器（`/api` 代理到 `127.0.0.1:8787`，要 AI 微调就另开一个终端 `npm start`） |
| `npm run build` | 打包网站到 `apps/web/dist`（正式部署用这个） |
| `npm run build:esbuild` | 备用构建（esbuild）到 `apps/web/dist-esbuild`，目录结构和 vite 产物一致；云端验收环境没有 vite 时用 |
| `npm run typecheck` | 类型检查 |
| `npm run preview:single` | 把设计稿打成一个单独的 HTML（内置示例照片 `apps/web/public/samples/sample.jpg`），输出到 `dist-preview/` |
| `npm run golden:ref` | 用 Python 参考实现生成对照数据（需要 numpy、scipy、opencv） |
| `npm run test:golden` | 对照测试：WebGL 着色器的输出必须和 Python 参考实现一致 |
| `npm run test:blemish` | 祛瑕对照测试（先运行 `python3 tests/golden/make_ref_blemish.py`） |
| `npm run check:parse` | 在 `tmp/样片.jpg` 上出解析检查图 |
| `npm run check:pipeline` | 在 `tmp/样片.jpg` 上出四个风格的成片 |
| `npm run test:e2e`、`npm run test:batch` | 整站流程测试、批量流程测试（无头浏览器） |
| `npm run test:relight`、`test:recipe`、`test:api` | 补光对照、配方规则、服务端测试（假上游；含生图、主备切换、管理鉴权与配置） |
| `npm run test:settings` | 设置窗口与「模型精修」入口冒烟（假服务端 + 无头浏览器，自己构建到 `tmp/settings-e2e/dist`） |
| `npm run test:mretouch` | 模型修图端到端（假服务端 + 无头浏览器，自己构建到 `tmp/mretouch-e2e/dist`；`XH_DIST=apps/web/dist` 用现成产物），截图写到 `docs/验收/20261115-模型修图/截图/` |
| `npm run test:mretouch-core` | 模型修图的五项核心测试依次跑：`test:mretouch-store`（状态）、`test:retouch-compile`（提示词编译）、`check:retouch-catalog`（模板目录自检）、`test:mretouch-guard`（配准、比对、保脸、局部闸门）、`test:mretouch-runner`（队列，禁用 GPU 的浏览器 + 假服务端）；也可以单独跑 |
| `npm run check:library` | 提示词库自检：一致性检查并打印各分类条数 |
| `npm run test:library` | 提示词库的汇总、查找、搜索测试 |
| `npm run test:t2i-core`、`npm run test:t2i-db` | 文生图底座：纯函数测试；真实浏览器里的 IndexedDB 测试 |
| `npm run test:composer`、`npm run test:assets` | 文生图创作主流程冒烟；画布与资产冒烟（后者先 `npm run build`） |
| `npm run test:export`、`test:patch`、`test:robust`、`test:qc`、`test:fence` | 原尺寸导出、贴补丁、显卡故障回退、质检、等 GPU 的超时与取消 |
| `node tests/api/smoke-generate.cjs` | 真实上游冒烟：读 `.env` 起服务并真的生成一张图（一次生图费用），只在本机手动跑 |
| `npm run test:static` | 静态托管测试（类型、缓存、gzip、目录穿越、安全头、CSP 下的完整修图流程） |
| `npm run test:advisor` | AI 微调端到端测试（真服务 + 假上游 + 无头浏览器） |
| `node --env-file=.env tests/api/diagnose-image.mjs` | 生图接口诊断（只在本机跑，会产生最多 4 次生图费用），结果写到 `tmp/本机/13-image-diagnose.json` |
| `npm run test:perf` | 性能验收：改动前后对照表，结果写到 `tmp/perf/结果.json` |
| `XH_API_KEY=... npm run api` | 启动服务端（不读 `.env`），说明见 `apps/api/说明.md` |
| `XH_SAMPLE=tmp/样片.jpg npm run preview:single` | 打一个带本地示例照片的预览，输出 `dist-preview/星绘本地预览.html` |

对照测试第一次运行前需要 `npx playwright install chromium`。

## 目录

每个文件是干什么的、想改某样东西该动哪个文件，见 [docs/文件结构说明.md](docs/文件结构说明.md)。

## 约定

- 动效始终开启，不跟随系统的「减少动态效果」设置。
- 密钥只放在服务端：`.env`，或网页设置保存的 `data/config.json`（两者都不进版本库）。浏览器拿不到密钥，设置窗口只显示「已保存」和末四位；日志不记录图片、提示词和密钥。
- 规则配方永远先出片，绝不等网络；大模型只在规则附近小幅微调，失败时静默维持规则配方。
- 本机修图引擎不上传原图。AI 微调只发一张长边 768 的预览图。
- 照片发给生图模型有两条通道，各有一道闸，互不替代：
  - `/api/patch`（生成补丁）只收不含人脸的裁块，请求里 `containsFace` 不是字面量 `false` 一律拒绝。这道硬闸没有变。
  - 修图工作台的「模型修图」（`/api/retouch`）是用户明确同意后的例外：会把整张照片（缩到长边 2048 以内的 JPEG，含人脸）发给生图模型。每批照片都要先勾选知情同意才能提交，同意只在这次打开的页面里有效、不记在本机；请求里 `consent` 不是字面量 `true` 服务端一律拒绝。原先「人脸区域永远不发给生图模型」的说法从此有了这一条例外。
  - 模型修图默认做保脸合成：脸部的五官和纹理取自原片，只取模型的光影和肤色。补充要求里写了改脸型、改身材的，照做不拦，这一版自动关闭保脸合成（否则原片的脸会把改动贴回去），界面上写明。
- 带 `requestId` 的模型修图结果会在服务器内存里保留最多 15 分钟，用于断线后取回，不写磁盘。
- 文生图工作台的成片、模板、流水只存在本机浏览器里（IndexedDB），服务端不存；换电脑或清浏览器数据前用「存储管理」导出备份。
- 生图尺寸（2026-11-15 实测）：上游 `gpt-image-2.6-sunburst` 不认 `size` 参数，固定出约 150 万像素，画幅由提示词里的比例说明决定。服务端把比例写进提示词，同时照常带 `size`（留给认参数的上游）。选 2K / 4K 而上游只给 1K 时，由浏览器在本机放大，界面如实标注「本机放大」。
- 主用生图模型报错或连不上时自动换备用再试一次；主用等满超时不换。

## 致谢与许可

界面动效的时长和曲线参考了 [Motion Prompt](https://showheyohtaki.github.io/motion-prompt/)（MIT © 2026 Shohei Ohtaki），用到的编号写在 `apps/web/src/app.css` 和各组件的注释里：#002 依次出现、#004 描线、#005 文字升起、#056 提示条、#060 分段滑块、#081 悬停上浮、#085 水波、#087 分屏对比、#092 页面转场。
