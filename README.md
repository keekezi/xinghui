# 星绘 · 美学版

给影楼用的一键修图网站。招牌是「修光不修脸」：把光修好、把皮肤匀开，脸型、五官、痣和皮肤纹理都不动。

项目位置：`~/coderkezi/星绘美学版`

完整方案和施工图在 Claude 文档里：<https://claude.ai/artifact/4oqSm3gsAs4DwFwcVRSLZt>

## 现在做到哪了

| 里程碑 | 内容 | 状态 |
| --- | --- | --- |
| M0 | 项目骨架、标志、可点击设计稿、匀肤着色器对照测试 | 完成，等视觉方向确认 |
| M1 | 浏览器里跑真正的修图引擎（解析、祛瑕、匀肤、四个风格的调色、真实导出） | 完成，解析器是不依赖模型的版本 |
| M2 | 批量处理、球谐补光、修图配方与规则保底、薄服务端 | 完成 |
| M3 | 前端接服务端（AI 微调）、可部署形态（一条命令起服务、Docker、Nginx/systemd 示例）、生图接口诊断 | 前端与服务端完成并对假上游测过；`/api/advice` 已对真实上游跑通；**生图接口还没对真实上游跑通**，诊断脚本要在本机跑；Docker/Nginx/systemd 未实测 |
| 之后 | 人脸关键点模型、多人、生成补丁、质检、原尺寸导出 | 未开始，见 `docs/计划/施工进度.md` |

自己拖进来的照片由引擎真实处理，全部在浏览器里完成，照片不上传。每张新照片先按规则配方出片（看照片的实测数字定强度、补光、匀肤等）。有服务端且配了密钥时，出片后会在后台把一张缩小的预览图（长边 768）发给视觉大模型，按它的建议在规则附近微调。你动过的滑杆不会被改，看片台左上角有「AI 微调」标记，可以撤回，命令面板里可以关掉。手绘的示例人像仍然是示意效果。

## 跑起来

```bash
npm ci                  # 第一次
cp .env.example .env    # 填 XH_API_KEY；不填也能用，只是没有 AI 微调
npm run serve           # 打包网站并启动服务，然后打开 http://127.0.0.1:8787/
```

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
| `npm run test:relight`、`test:recipe`、`test:api` | 补光对照、配方规则、服务端测试 |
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
- 密钥只放在服务端环境变量（`.env`）里，浏览器拿不到；日志不记录图片内容。
- 规则配方永远先出片，绝不等网络；大模型只在规则附近小幅微调，失败时静默维持规则配方。
- 人脸网格区域不发给生成模型。

## 致谢与许可

界面动效的时长和曲线参考了 [Motion Prompt](https://showheyohtaki.github.io/motion-prompt/)（MIT © 2026 Shohei Ohtaki），用到的编号写在 `apps/web/src/app.css` 和各组件的注释里：#002 依次出现、#004 描线、#005 文字升起、#056 提示条、#060 分段滑块、#081 悬停上浮、#085 水波、#087 分屏对比、#092 页面转场。
