# music-pilot v2 架构文档

本文档汇总 `music-pilot` v2 的产品宪章、功能与界面蓝图、七条深模块 Seam 架构以及 AI 工程验证金字塔。领域术语见 [GLOSSARY.md](../GLOSSARY.md)，关键不可逆决策见 [docs/adr/](adr/)。

---

## L1 产品宪章

为跨平台听歌的爱乐人构建一个像 1Password 一样权威、稳定、属于自己的统一音乐资产库：在任意平台发现好歌，自动沉淀为带行业标准资产 ID（如 ISRC）的正版曲目资产，并可靠投递到主力听歌平台。

### 四条核心原则
1. **Vault 是唯一事实源**：所有平台以统一音乐资产库为中心接入（$O(N)$ 星型结构），遵循 **「同版优先，无同版再回退正式原版（Exact-Variant First, Canonical Fallback）」** 策略——尊重官方 Live / 正式翻唱 / Remix / 伴奏等正式版本，仅对非官方剪辑（`unofficial_clip`）或目标曲库无对应同版时优雅回退至最佳正式原版。
2. **无感直达、事后可纠**：Agent 直接分辨并完成入库，不设确认队列打断体验；每次决策保留推理轨迹，支持一键重跑或手动换绑。
3. **稳定与克制优先**：默认只增不删、写入严格幂等、凭据加密存储、温和轮询加自动退避保护账号安全。
4. **一套内核贯穿三阶段**：Phase 1（本机服务 + Web 控制台）→ Phase 2（Docker 单镜像自托管 + BYOK）→ Phase 3（商业化云同步 + 原生 App），内核不推倒重写。

### 明确的非目标
- 洁净室重写：严禁阅读或搬运 `v0.2-legacy` 旧代码与过度防御逻辑。
- 不做音频播放、下载或破解付费曲库。
- Phase 1/2 不写支付代码、不做国内平台写入。

---

## L2 功能与三页控制台 UI / UX

控制台前端（PR-5）采用 `React + Vite + Tailwind CSS + shadcn/ui`，收敛为 **顶部全局动作栏 + 3 个核心页面**：

```mermaid
flowchart LR
  Nav["顶部常驻栏（标题 + 同步状态 + 立即同步）"] --> P1["统一音乐库 Vault（默认首页）"]
  Nav --> P2["平台连接 Connections"]
  Nav --> P3["同步动态 Activity"]
  P1 --> Drawer["曲目详情抽屉（ISRC / 来源变体 / Agent 理由 / 手动换绑与重试）"]
  P2 --> AuthModal["平台接入弹窗（扫码 / 凭证测试 / 历史分批导入）"]
```

1. **统一音乐库（Vault）**：展示标准曲名、艺人、专辑、类型徽标（原版 / 正式现场 / 正式翻唱 / 混音 / 伴奏 / 非官方剪辑）、ISRC、来源平台图标与目标状态（已入库 / 暂无正版 / 失败），支持关键词搜索、状态筛选和右侧详情抽屉纠偏。
2. **平台连接（Connections）**：卡片式管理汽水音乐、Apple Music、Spotify、网易云、QQ 音乐连接状态、验证时间、凭据更新与历史分批导入。
3. **同步动态（Activity）**：按时间倒序展示同步批次与单曲事件、解析阶段（`cache` / `deterministic` / `agent`）、耗时、token 消耗与失败重试。

---

## L3 七条深模块 Seam 架构

所有易变外部依赖收口在 `packages/core/src/seams/` 下的 7 个最小接口之后：

```mermaid
flowchart TB
  UI["Web 控制台 / 未来移动端"] --> API["Fastify HTTP API（PR-2）"]
  Sched["Scheduler 调度器（PR-3）"] --> Pipe["SyncPipeline（PR-2）"]
  API --> Pipe
  Pipe --> Store["Seam 1: VaultStore（PR-1 已实现 SqliteVaultStore）"]
  Pipe --> Match["Seam 2: TrackResolver（PR-2）"]
  Match --> LLM["Seam 3: LlmGateway（基于 @earendil-works/pi-ai）"]
  Pipe --> Src["Seam 4: SourceAdapter（PR-3）"]
  Pipe --> Tgt["Seam 5: TargetAdapter（PR-4）"]
  Store --> Cipher["Seam 6: SecretCipher（PR-1 已实现 AesGcmSecretCipher）"]
  Pipe --> Gate["Seam 7: EntitlementGate（PR-1 已实现 OpenSourceEntitlementGate）"]
```

| # | Seam 接口 | 核心职责 | PR-1 状态 |
| --- | --- | --- | --- |
| 1 | `VaultStore` | 权威曲目、平台条目、同步事件、加密账户的持久化与查询 | 接口 + `SqliteVaultStore`（Drizzle + SQLite WAL） |
| 2 | `TrackResolver` | 三级控本解析漏斗（`cache` → `deterministic` → `agent`） | 接口契约就绪 |
| 3 | `LlmGateway` | Provider 无关模型调用封装，对齐 `@earendil-works/pi-ai` | 接口契约就绪 |
| 4 | `SourceAdapter` | 国内源平台只读采集与结构化限流错误 | 接口契约就绪 |
| 5 | `TargetAdapter` | 海外目标平台检索、幂等入库与过期错误 | 接口契约就绪 |
| 6 | `SecretCipher` | 凭据加解密与密文版本控制 | 接口 + `AesGcmSecretCipher`（`AES-256-GCM`、`v1:` 前缀） |
| 7 | `EntitlementGate` | 权益与配额门禁 | 接口 + `OpenSourceEntitlementGate`（恒放行） |

### SQLite 存储 Schema（`packages/core/src/storage/sqlite/schema.ts`）

- `canonical_tracks`：权威曲目资产（`(user_id, isrc) WHERE isrc IS NOT NULL` 唯一索引）
- `platform_items`：平台来源/目标条目（`(user_id, platform, role, platform_track_id)` 唯一索引）
- `sync_events`：同步与解析流水（按 `(user_id, created_at DESC)` 索引）
- `platform_accounts`：加密平台凭据与游标（`(user_id, platform)` 唯一索引）
- `entitlements`：用户权益与月度配额（`user_id` 主键）

---

## AI 工程验证金字塔

每个 PR 按四层逐级验证：

```mermaid
flowchart TB
  L4["L4 独立跨模型对抗审查（Codex interrogate）"] --> L3["L3 真实集成与端到端验证（真实 SQLite / Fastify / 浏览器实测）"]
  L3 --> L2["L2 行为单测（Vitest 围绕 Seam 契约 + 性能基准）"]
  L2 --> L1["L1 秒级静态底座（tsc --noEmit + ESLint + Zod 运行时校验）"]
```

标准本地与 CI 校验命令：

- `npm run typecheck`：TypeScript 严格类型检查
- `npm run lint`：ESLint 静态代码检查
- `npm run build`：编译产物构建
- `npm test`：Vitest 单元、Live 持久化与 10,000 条查询性能基准测试
- `npm run db:migrate`：执行真实 SQLite 迁移 CLI
