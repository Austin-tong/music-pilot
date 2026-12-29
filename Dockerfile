# 多阶段精简构建：music-pilot v2 单容器自托管镜像（含 L1 暖光液态玻璃 Web 控制台）
FROM node:24-bookworm-slim AS builder

WORKDIR /app

# 为 better-sqlite3 原生模块提供构建工具（仅保留在构建阶段，不进入运行镜像）
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY packages ./packages
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  PORT=8730 \
  MUSICPILOT_DB_PATH=/data/music-pilot.sqlite

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/packages/core/drizzle ./packages/core/drizzle
COPY --from=builder /app/packages/web/dist ./packages/web/dist

# 以非 root 用户运行，数据目录挂载到 /data 卷
RUN mkdir -p /data && chown -R node:node /app /data
USER node

EXPOSE 8730
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||'8730')+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 启动前自动执行幂等 SQLite 迁移，再用 exec 托管主进程以确保正确接收 SIGTERM
CMD ["sh", "-c", "node dist/packages/core/src/storage/sqlite/cli-migrate.js \"$MUSICPILOT_DB_PATH\" && exec node dist/packages/server/src/main.js"]
