# Claude Code 入口：星绘美学版

本项目唯一路径：`星绘美学版`（相对 `D:\龙虾工作文档\agents\coder`），是旧版「星绘-image」（`影楼一键P图工作台`，已于 2026-11-29 删除）的重做工程，状态「已交付」，2026-11-17 上线 image.fatesage.cn。项目状态见 `memory/项目索引.md`，进度、版本与验收见本项目 `docs/项目进度.md`，施工清单见 `docs/计划/施工进度.md`。

启动本目录任务前，先读 `../../AGENTS.common.md` 与 `../memory/项目索引.md`，再读 `../AGENTS.md` 或 `../CLAUDE.md` 中的工作区规则。项目记忆、进度、验收证据、发布包和临时文件只写本目录，不另起平行项目目录。`docs/项目进度.md`、`docs/文件结构说明.md`、`CLAUDE.md` 是本目录必备文件。

- 重做工程独立设计，不复用旧版源码、样式或数据。
- 仓库 `keekezi/xinghui` 分支 `aesthetic`，与远端 `main`（旧版）历史无关，不要合并两者。壳子 macOS 上另有工作副本，动手前先 `git pull`。
- 密钥只放 `.env`，不写进文档或提交。
