# ADR-0004：开源 BYOK、三级控本漏斗与商业化边界

- **状态**：已采纳（2026-12-27）
- **适用范围**：`music-pilot` v2 全阶段（Phase 1 / 2 / 3）

## 背景

若所有曲目同步都无差别调用大模型 Agent，不仅延迟高，也会在 Phase 3 商业化订阅制下击穿单曲边际成本。而开源 Phase 1/2 不应背负支付与计费代码复杂度。

## 决策

1. **开源阶段零支付代码**：
   Phase 1/2 采用 BYOK（用户自配本地或云端模型 Key），不接入任何支付 SDK。`EntitlementGate` 默认提供 `OpenSourceEntitlementGate`，恒返回 `{ allowed: true }`，同时保留 `entitlements` 表结构以便未来平滑接入。
2. **内核固化三级控本漏斗**：
   `TrackResolver` 始终按以下顺序解析曲目，并将命中阶段与开销写入 `sync_events`：
   - 第一级 `cache`：ISRC / 历史映射缓存命中（LLM token 恒为 0）。
   - 第二级 `deterministic`：标准化元信息确定性直配（LLM token 恒为 0）。
   - 第三级 `agent`：仅在歧义、译名差异或变体归属不清时触发多轮工具调用分辨。
3. **可观测成本计量**：
   所有 `ResolutionResult` 与 `sync_events` 统一记录 `resolutionStage`、`modelProvider`、`modelId`、`inputTokens`、`outputTokens`、`latencyMs`，为 Phase 3 订阅定价提供真实数据基线。
4. **商业化边界**：
   Phase 3 采用月/年订阅制（iOS IAP + Android Google Play Billing，配合 RevenueCat 统一权益），通过替换 `EntitlementGate` 实现平滑上线，不修改同步内核。

## 后果

- **正面**：Phase 1/2 轻量纯净，单曲成本与延迟天然可控，Phase 3 定价与配额控制有据可依。
- **代价**：需要在 `TrackResolver` 中严格维护三级漏斗分流与 `UsageMetrics` 上报契约。
