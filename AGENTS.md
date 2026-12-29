# AGENTS.md

本文档是 `music-pilot` v2 的精简工程约束。所有开发与审查工作必须遵守以下规则。

## 1. 洁净室重写原则
- `v0.2-legacy` 已作为 Git tag 归档，v2 全部模块从零洁净实现。
- 严禁参考或搬运旧版本的过度防御逻辑与紧耦合实现。

## 2. 仓库包布局
- `packages/core`：领域模型、7 条 Seam、Drizzle/SQLite 存储、三级解析、同步流水线与调度器。
- `packages/server`：Fastify API 服务、管理员口令鉴权、静态控制台托管。
- `packages/web`：React + Vite L1 暖光液态玻璃控制台。
- `packages/adapters/{qishui,netease,qq,apple-music,spotify}`：来源只读与目标幂等适配器。
- `scripts/local-start.mjs`：本机一键零配置启动入口（`npm start`）。
- `.agents/skills/verify-music-pilot/`：隔离端到端验证脚本与用户视角功能地图。
- `.agents/skills/{design-principles,project-goals,empirical-research}/SKILL.md`：项目长期取舍原则、产品目标与新需求实证调研入口。

## 3. 七条 Seam 边界铁律
所有易变外部依赖必须通过 `packages/core/src/seams/` 下的 7 个接口访问：
1. `VaultStore`：业务层严禁直接引用 Drizzle schema 表对象或手写 SQL；数据库方言细节严格封装在 `packages/core/src/storage/sqlite/` 内。
2. `TrackResolver`：解析结果必须显式区分 `matched` 与 `unavailable`，并携带 `resolutionStage`、`reason`、`usage` 与 `latencyMs`。
3. `LlmGateway`：业务层严禁直接调用特定 LLM SDK（OpenAI / Anthropic / Gemini 等），必须通过面向 `@earendil-works/pi-ai` 封装的 `LlmGateway`。
4. `SourceAdapter`：国内源平台严格只读，限流必须返回结构化 `RateLimitedError`。
5. `TargetAdapter`：目标平台写入必须幂等、只增不删，令牌失效必须抛出结构化 `AuthExpiredError`。
6. `SecretCipher`：任何外部平台凭据落盘前必须经过加密（默认 `AES-256-GCM`、`v1:` 前缀）。
7. `EntitlementGate`：Phase 1/2 恒放行，禁止在内核中硬编码支付逻辑。

## 4. 代码与数据约束
- Node.js >= 22，ESM（`"type": "module"`），TypeScript 严格模式（`strict`、`noUncheckedIndexedAccess`）。
- 全部数据库表必须携带 `user_id`，使用应用层 UUID 文本主键与整数毫秒时间戳。
- 外部输入写边界必须经过 Zod 校验；禁止显式 `any` 与未处理的 Promise。
- 文档、ADR、词表与注释使用清晰中文；代码标识符、类型与文件名使用规范英文。

## 5. 标准验证入口
提交前必须保证以下命令全部退出 0：
- `npm run typecheck`
- `npm run lint`
- `npm run build`
- `npm test`

SQLite 迁移入口：`npm run db:migrate`。端到端隔离验证见 `.agents/skills/verify-music-pilot/SKILL.md`；长期取舍、产品目标与新需求实证调研见 `.agents/skills/{design-principles,project-goals,empirical-research}/SKILL.md`。
