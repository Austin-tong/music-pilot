# Docker 单容器自托管部署指南

本文档说明如何使用 `Dockerfile` 与 `docker-compose.yml` 在 Linux 服务器或 NAS 上一键部署 `music-pilot` v2。

## 1. 快速启动

```bash
# 1) 复制配置模板
cp .env.example .env

# 2) 生成加密主密钥与强随机管理员口令
openssl rand -base64 32   # 填入 MUSICPILOT_MASTER_KEY
openssl rand -base64 24   # 填入 MUSICPILOT_ADMIN_PASSWORD

# 3) 构建并后台启动容器
docker compose up -d --build

# 4) 查看健康状态与日志
docker compose ps
docker compose logs -f music-pilot
```

容器启动时会自动执行幂等数据库迁移（`cli-migrate.js`），并将单文件 SQLite 持久化到命名卷 `music-pilot-data` 的 `/data/music-pilot.sqlite`。

## 2. 健康检查与管理员鉴权

- **健康探活（始终公开）**：`GET /health` 返回 `{ "status": "ok", "database": "connected", "timestamp": ... }`，供 Docker `HEALTHCHECK` 与监控系统使用。
- **鉴权状态**：`GET /v1/auth/status` 返回当前鉴权模式与登录状态。
- **登录获取会话**：

```bash
curl -sS -X POST http://127.0.0.1:8730/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"password":"你的管理员口令"}'
```

登录成功后，响应会同时下发 `HttpOnly` 会话 Cookie（`musicpilot_session`）与 `token`，后续访问 `/v1/*` 业务接口时可携带 Cookie 或请求头：

```bash
curl -sS http://127.0.0.1:8730/v1/vault/tracks \
  -H "Authorization: Bearer <token>"
```

- **登出**：`POST /v1/auth/logout` 会立即吊销当前会话并清除 Cookie。
- **防爆破保护**：同一来源 IP 在 60 秒内连续 5 次口令错误将触发 `429 RATE_LIMITED`，并携带 `Retry-After` 响应头。

## 3. 备份与恢复单文件 SQLite

由于全部音乐资产与加密平台凭据都存放在 `/data/music-pilot.sqlite`（启用 WAL 模式），建议先停止容器再完整复制数据目录：

```bash
# 备份（停止容器以确保 WAL 落盘完整）
docker compose stop music-pilot
docker run --rm \
  -v music-pilot-data:/data:ro \
  -v "$(pwd)":/backup \
  alpine tar czf /backup/music-pilot-backup-$(date +%Y%m%d).tar.gz -C /data .
docker compose start music-pilot

# 恢复（使用 music-pilot 镜像内置 node + better-sqlite3 在暂存目录只读执行 PRAGMA integrity_check，
# 校验结果为 ok 后才原子替换原库并清理旧 WAL/SHM；损坏或截断归档会立即非零退出并保留原库）
docker compose stop music-pilot && \
docker compose run --rm --no-deps --entrypoint sh \
  -v "$(pwd)":/backup:ro \
  music-pilot -eu -c '
    stage=/data/.restore-tmp
    rm -rf "$stage" && mkdir -p "$stage"
    trap "rm -rf \"$stage\"" EXIT
    tar xzf /backup/music-pilot-backup-YYYYMMDD.tar.gz -C "$stage"
    test -s "$stage/music-pilot.sqlite"
    node -e "
      const Database = require(\"better-sqlite3\");
      const db = new Database(\"/data/.restore-tmp/music-pilot.sqlite\", { readonly: true, fileMustExist: true });
      try {
        const res = db.pragma(\"integrity_check\", { simple: true });
        if (res !== \"ok\") throw new Error(\"integrity_check failed: \" + res);
      } finally {
        db.close();
      }
    "
    mv -f "$stage/music-pilot.sqlite" /data/music-pilot.sqlite
    rm -f /data/music-pilot.sqlite-wal /data/music-pilot.sqlite-shm
  ' && \
docker compose start music-pilot
```

> 恢复后必须继续使用原来的 `MUSICPILOT_MASTER_KEY`，否则已加密保存的外部平台凭据无法解密。

## 4. 升级与迁移

```bash
git pull
docker compose up -d --build
```

镜像启动入口会在启动 HTTP 服务前自动运行幂等迁移脚本；已应用过的迁移记录保存在 `__schema_migrations` 表中，不会重复执行。

## 5. 安全说明

- 默认监听 `0.0.0.0:8730` 时必须配置 `MUSICPILOT_ADMIN_PASSWORD`，否则服务会拒绝启动。
- 若仅在受信任的本机回环地址（`127.0.0.1` / `localhost` / `::1`）运行且未设置口令，服务保持零门槛免登录模式。
- 若通过 Nginx / Caddy / Traefik 提供公网 HTTPS 反向代理，建议设置 `MUSICPILOT_COOKIE_SECURE=true`。
- 切勿在日志、工单或公开仓库中提交 `.env`、`MUSICPILOT_MASTER_KEY` 或 `MUSICPILOT_ADMIN_PASSWORD`。
