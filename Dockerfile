# 星绘美学版 · 容器镜像（未在本仓库的云端环境实测：那里没有 Docker 和网络。写法按 Docker 官方 Node 镜像的常规做法）
#
# 构建：docker build -t xinghui .
# 运行：docker run -d --name xinghui -p 8787:8787 --env-file .env -v xinghui-data:/app/data --restart unless-stopped xinghui
#   .env 不会被打进镜像（见 .dockerignore），运行时用 --env-file 传入；不配 XH_API_KEY 也能用，只是没有 AI 微调。
#
# 两个阶段：
#   build：装全部依赖（含 vite），npm run build 打出 apps/web/dist
#   run  ：只带服务端（apps/api，纯 Node 内置模块，零依赖；账号数据库用 Node 自带的 node:sqlite，所以要 Node 22.13 以上，这里用 24）和前端产物 apps/web/dist。
#          数据都在 /app/data（模型配置 config.json、账号数据库 xinghui.db），运行时挂一个卷：-v xinghui-data:/app/data
#          服务端运行时不需要 packages/ 和 node_modules（引擎和配方都已打进前端产物，服务端不引用它们）。

FROM node:24-alpine AS build
WORKDIR /app
# 构建阶段用不到测试用的浏览器
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
# 先只拷依赖清单，依赖没变时这一层可以复用缓存
COPY package.json package-lock.json* ./
COPY apps/web/package.json apps/web/
COPY apps/api/package.json apps/api/
COPY packages/engine/package.json packages/engine/
COPY packages/recipe/package.json packages/recipe/
# 有锁文件就严格按锁文件装（推荐把 package-lock.json 提交进版本库）
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
COPY . .
RUN npm run build

FROM node:24-alpine AS run
ENV NODE_ENV=production \
    XH_HOST=0.0.0.0 \
    PORT=8787
WORKDIR /app
COPY --from=build --chown=node:node /app/apps/api/server.mjs /app/apps/api/package.json ./apps/api/
COPY --from=build --chown=node:node /app/apps/api/accounts ./apps/api/accounts
COPY --from=build --chown=node:node /app/apps/web/dist ./apps/web/dist
# 数据目录：模型配置与账号数据库都写这里，交给运行用户
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]
# 官方镜像自带的非 root 用户
USER node
EXPOSE 8787
# 健康检查只看服务在不在（/api/health 不调用上游、不花钱）
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/api/server.mjs"]
