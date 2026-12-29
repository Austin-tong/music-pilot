# ADR-0001：权威资产与平台条目两层分离的数据模型

- **状态**：已采纳（2026-12-27）
- **适用范围**：`music-pilot` v2 全阶段（Phase 1 / 2 / 3）

## 背景

跨平台同步的本质问题不是「在两个平台之间抄歌单」，而是沉淀一份跨平台可信、可去重、可追溯、可纠偏的统一音乐资产库（Vault）。若继续采用单宽表 JSON 或事件溯源账本：

- 单宽表 JSON 无法高效去重、无法按来源/目标状态做索引分页查询，也难以支持「同版优先，无同版再回退正式原版（Exact-Variant First, Canonical Fallback）」的变体保留与回退溯源。
- 事件溯源账本读写与人工换绑复杂度过高，违背无感直达与简单可运维原则。

## 决策

采用 **权威资产与平台条目两层分离** 的关系模型，由 5 张核心表组成：

1. `canonical_tracks`：权威曲目资产主表，包含 `user_id`、`isrc`、`title`、`artist`、`album`、`release_year`、`variant_kind`、`created_at`、`updated_at`、`deleted_at`。对 `(user_id, isrc) WHERE isrc IS NOT NULL` 建立部分唯一索引，并建查询索引。
2. `platform_items`：平台条目表，外键关联 `canonical_tracks.id`，包含 `platform`、`role`（`source` | `target`）、`platform_track_id`、`raw_title`、`raw_artist`、`raw_album`、`raw_url`、`variant_kind`、`sync_status`、`match_reason`、`created_at`、`updated_at`。对 `(user_id, platform, role, platform_track_id)` 建立唯一索引以保证幂等。
3. `sync_events`：同步与解析轨迹流水表，记录 `canonical_track_id`（可空外键）、`source_platform`、`target_platform`、`resolution_stage`、`status`、`reason`、`model_provider`、`model_id`、`input_tokens`、`output_tokens`、`latency_ms`、`created_at`。
4. `platform_accounts`：外部平台连接与加密凭据表，对 `(user_id, platform)` 建立唯一索引，保存 `status`、`encrypted_credentials`、`cursor`、`last_verified_at`、`created_at`、`updated_at`。凭据入库前必须由 `SecretCipher` 加密。
5. `entitlements`：权益与配额表，以 `user_id` 为主键，记录 `tier`、`monthly_sync_limit`、`updated_at`。

全表遵循统一约束：

- 所有表从第一天携带 `user_id`（Phase 1/2 固定为默认本地用户），实现严格多租户数据隔离。
- 所有主键使用应用层生成的 UUID 文本。
- 所有时间戳使用整数毫秒（Unix epoch ms），避免 SQLite 与 PostgreSQL 方言差异。
- 默认只增不删（保留 `deleted_at` 列以备未来可选软删）。

## 后果

- **正面**：天然实现 $O(N)$ 星型结构、ISRC 锚定去重、同版优先与无同版回退原版溯源（尊重官方 Live / 正式翻唱 / Remix / 伴奏，仅对非官方剪辑或目标无同版时优雅回退正式原版）、幂等重入以及事后 `rebindTargetItem` 低成本换绑。
- **代价**：写入时需在事务内维护主表与条目表一致性，通过 `VaultStore` 统一封装隐藏细节。
