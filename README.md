# music-pilot

个人音乐资产库（Vault）：以只读方式采集汽水音乐、网易云音乐、QQ 音乐的红心收藏，经三级识别归并到正版曲目后，幂等同步至 Apple Music 与 Spotify 资料库，并配有 L1 暖光液态玻璃控制台。

## Mac 本机快速上手（3 步）

环境要求：**Node.js >= 22**。

```bash
# 1) 安装依赖、构建前后端并一键零配置启动
npm install && npm run build && npm start

# 2) 在浏览器打开控制台
#    http://127.0.0.1:8730

# 3) 在「平台连接」页面扫码连接汽水音乐，并连接 Apple Music
```

`npm start` 由 [`scripts/local-start.mjs`](scripts/local-start.mjs) 驱动，默认提供以下零配置行为：

- 仅监听本机回环地址 `127.0.0.1:8730`（可通过 `HOST` / `PORT` 覆盖），默认本机免登录模式；
- 数据目录默认位于 `~/.music-pilot/`（可通过 `MUSICPILOT_DATA_DIR` 覆盖），首次启动自动生成 32 字节 Base64 `master.key`（权限 `0600`），若已设置环境变量 `MUSICPILOT_MASTER_KEY` 则直接尊重；
- 启动前检查 `dist/` 与 `packages/web/dist/` 是否存在，自动执行幂等 SQLite 迁移，启动摘要绝不打印主密钥原文。

## 单容器 Docker 自托管

服务器或 NAS 部署可直接使用仓库根目录的 `Dockerfile` 与 `docker-compose.yml`：

```bash
cp .env.example .env
# 在 .env 中填入 MUSICPILOT_MASTER_KEY（32 字节 Base64）与强随机 MUSICPILOT_ADMIN_PASSWORD
docker compose up -d --build
```

监听非回环地址（如 `0.0.0.0`）时，服务端强制要求配置 `MUSICPILOT_ADMIN_PASSWORD`，未认证访问 `/v1/*` 返回 `401`，浏览器会自动弹出解锁浮层。完整备份、恢复、升级与反代安全说明见 [docs/docker-self-hosting.md](docs/docker-self-hosting.md)。

## 可选：BYOK AI 兜底模型

默认仅使用「复用历史归属记忆（`cache`）+ 精确直配（`deterministic`）」，匹配策略为 **「同版优先，无同版再回退正式原版（Exact-Variant First, Canonical Fallback）」**——尊重官方 Live、正式翻唱与 Remix/伴奏等正式版本；仅对目标平台不存在的非官方剪辑、改名标题或缺失同款版本的条目，才启用自带密钥（BYOK）模型优雅回退匹配最佳正式原版：

- `MUSICPILOT_LLM_PROVIDER`
- `MUSICPILOT_LLM_MODEL`
- `MUSICPILOT_LLM_BASE_URL`
- `MUSICPILOT_LLM_API_KEY`

完整模板见 [.env.example](.env.example)。

## 项目结构

```text
packages/
  core/        Vault 领域模型、7 条 Seam、SQLite 存储（Drizzle）、三级解析与同步流水线
  server/      Fastify 服务端、鉴权门禁、REST API 与静态 Web 托管
  web/         React + Vite L1 暖光液态玻璃控制台（音乐库 / 同步动态 / 平台连接）
  adapters/
    qishui/       汽水音乐（只读来源）
    netease/      网易云音乐（只读来源）
    qq/           QQ 音乐（只读来源）
    apple-music/  Apple Music（目标库）
    spotify/      Spotify（目标库）
scripts/
  local-start.mjs   Mac 本机零配置启动入口（npm start）
docs/               架构文档、ADR 与 Docker 自托管指南
.agents/skills/verify-music-pilot/   端到端隔离验证 skill 与功能地图
```

## 开发与验证

提交前运行四项标准门禁：

```bash
npm run typecheck
npm run lint
npm run build
npm test
```

数据库手动迁移：`npm run db:migrate`。

端到端 UI 与 API 隔离验证（默认优先使用 `orca browser`，脱离 Orca / 无头 CI 时回落 Playwright；使用独立临时 SQLite 目录、随机空闲端口与回环 mock，不接触真实音乐账号）请参阅 [`.agents/skills/verify-music-pilot/SKILL.md`](.agents/skills/verify-music-pilot/SKILL.md) 及其 [功能地图](.agents/skills/verify-music-pilot/features/README.md)。
