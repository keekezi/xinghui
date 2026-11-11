# Windows 门店助手与选片打印交接

从星绘帮助页下载 Windows 门店助手 ZIP，将全部文件解压到同一目录。电脑需已安装带 Tcl/Tk 的 Python 3.11 或更新版本。双击 `启动门店助手.cmd` 打开窗口；项目开发环境也可执行 `backend\.venv\Scripts\python.exe scripts\desktop_assistant.py`。

## 上传与续传

1. 用本人的门店账号登录。正式站采用 HTTPS；测试时可通过 `--origin http://127.0.0.1:8790` 连接本机。登录密码、会话 cookie 和 CSRF 标识仅在当前进程内使用。
2. 从下拉框选择门店和项目。新项目在网页工作台创建。点击“选择原片并续传”，可一次选择多张 JPEG、PNG 或 WebP。单张最多 50 MiB，服务器会实际解码检查格式与像素。
3. 断开网络或重新打开助手后，登录同一账号，选择同一项目与文件。助手核对完整 SHA256、文件名和长度，向服务查询本人已保存的分片，每片 4 MiB。已有同一份原片时显示入库完成。未完成会话有效期为 24 小时；过期后从头上传。

## 选片与打印交接

1. 在网页上完成修图并将所选版本标为“审片通过”。助手点击“刷新已审片”，可用 Ctrl/Shift 多选，也可以导入选片系统提供的 UTF-8 JSON。当前列表最多读取该项目最近 500 个成功任务。
2. V1 选片清单使用如下字段。将示例编号替换为当前项目和实际已通过版本的编号。

   ```json
   {"schema":"xinghui.selection/v1","project_id":"11111111-1111-4111-8111-111111111111","job_ids":["22222222-2222-4222-8222-222222222222"]}
   ```

3. 点击“导出打印交付包”，选择保存目录。助手在其下创建一个带时间与随机后缀的新文件夹。每次最多 100 个候选，受服务器单次转换 3 亿像素限制。ZIP 按清单顺序存放原尺寸 JPEG；保持纵横比，不加水印。
4. 将整个交付文件夹交给选片或打印系统。内有 `photos.zip` 和 `manifest.json`。清单版本为 `xinghui.print-handoff/v1`，记录项目、任务、原片标识、每张 JPEG 实际像素尺寸、字节数、成员名称、每张及整个 ZIP 的 SHA256。接收方先运行 `python desktop_assistant.py --verify "交付目录"`，验证通过后再按本店打印流程处理。打印机型号、纸张、ICC 打印配置与厂商驱动联调留待设备确定。

已验证格式仅包括 JPEG、PNG、WebP。相机 RAW 格式、超过 50 MiB 的单张原片及具体打印厂商接口留待样机和接口资料确认。

## V1 程序接口

根路径为 `/api/v1`。先 GET `/bootstrap`，再 POST `/auth/login`。写操作使用同源会话及 `X-CSRFToken`，登录后采用响应中轮换的新值。对接方使用门店账号并校验证书；下列接口沿用网页的角色和门店权限。

| 操作 | 路径及契约 |
| --- | --- |
| 切换门店与项目列表 | POST `/tenant/switch` 提交 `tenant_id`；GET `/projects` 返回可见项目 |
| 按本人上传指纹查询 | GET `/upload-lookup?project_id=…&filename=…&byte_size=…&sha256=…`，返回 `asset_id` 或待续传的 `session` |
| 建立上传 | POST `/uploads`，提交上述四项及 UUID `request_key`。返回会话编号、分片尺寸、收到的从零起算的序号和到期时间 |
| 分片与确认 | GET `/uploads/{id}` 查进度；PUT `/uploads/{id}/parts/{index}` 传原始字节，带 `Content-Type: application/octet-stream` 及 `X-Part-SHA256`；POST `/uploads/{id}/complete` 返回成片，DELETE `/uploads/{id}` 放弃未完成上传 |
| 选片、导出 | GET `/jobs?project_id=…&status=succeeded`，本地筛选 `review_status=approved`；POST `/export` 提交 `job_ids`、`variants:[{"format":"jpeg","edge":0}]`、`watermark:false`，服务端再次核对交付权限和版本状态 |
| 保存期限、退出 | 管理员 GET/PATCH `/privacy/retention`，用 `days` 指定后续原片 1–7 天；POST `/auth/logout` 终止会话 |

401 需要重新登录；403 表示权限、CSRF 或交付资格不满足；409 表示分片冲突、缺失或配额不足；410 表示会话或照片已到期；429 可等待后重试；507 表示暂存空间不足。用户可对同一会话重复提交相同分片及完成操作。
