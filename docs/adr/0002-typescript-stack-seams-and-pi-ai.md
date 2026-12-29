# ADR-0002：TypeScript 技术栈、深模块 Seam 与 `@earendil-works/pi-ai` 统一模型层

- **状态**：已采纳（2026-12-27）
- **适用范围**：`music-pilot` v2 全阶段（Phase 1 / 2 / 3）

## 背景

v2 需要一套能从本机原型（Phase 1）平滑演进到单容器 Docker 自托管（Phase 2）及商业化云端与移动端（Phase 3）的工程架构。如果业务层直接耦合特定数据库驱动或特定 LLM SDK，后续切换 PostgreSQL、云端 KMS 或多模型路由时会触发大面积重写。

## 决策

1. **主流 TypeScript 全栈选型**：
   - 运行时与构建：Node.js >= 22、ESM、TypeScript 严格模式（`strict: true`、`noUncheckedIndexedAccess: true`）。
   - 存储与校验：`Drizzle ORM` + `SQLite`（Phase 1/2 单文件 WAL 持久化）+ `Zod`（运行时边界校验）。
   - 服务与前端（后续 PR）：`Fastify`（HTTP API）+ `React + Vite + Tailwind CSS + shadcn/ui`（三页控制台）。
   - 模型抽象：`@earendil-works/pi-ai` 屏蔽本地 OpenAI 兼容模型（Ollama / LM Studio）与云端 Provider（OpenAI / Anthropic / Gemini 等）的鉴权、参数、工具调用和 token usage 差异。
   - 质量工具：`Vitest` + `ESLint` + `typescript-eslint` + `tsc --noEmit`。
2. **七条深模块 Seam 隔离层**：
   所有易变外部依赖收口在 `packages/core/src/seams/` 下的 7 个最小接口之后：
   - `VaultStore`（SQLite 实现，未来可换 PostgreSQL）
   - `TrackResolver`（三级控本解析漏斗）
   - `LlmGateway`（基于 `@earendil-works/pi-ai` 的 Provider 无关模型层）
   - `SourceAdapter`（国内源平台只读采集）
   - `TargetAdapter`（海外目标平台检索与写入）
   - `SecretCipher`（AES-256-GCM 凭据加密，未来可换 KMS）
   - `EntitlementGate`（开源恒放行，未来接订阅权益）
3. **依赖铁律**：
   业务代码与测试禁止直接引用 Drizzle 表对象或特定 LLM SDK 内部实现，统一穿过 Seam 接口交互。

## 后果

- **正面**：核心模块高内聚、可独立单测，阶段 3 切换数据库、KMS 或模型网关无需重写同步内核。
- **代价**：引入适量运行时依赖（放弃旧版零依赖执念），换取更低维护成本与更清晰的工程边界。
