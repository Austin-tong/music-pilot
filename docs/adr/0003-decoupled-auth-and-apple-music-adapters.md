# ADR-0003：两层认证解耦、本地加密凭据与 Apple Music 分阶段双适配器

- **状态**：已采纳（2026-12-27）
- **适用范围**：`music-pilot` v2 全阶段（Phase 1 / 2 / 3）

## 背景

在跨平台音乐同步中，用户自身身份与各外部音乐平台授权生命周期完全不同；同时，国内音乐平台对云端代登风控严格，而 Apple Music 在无 Apple Developer 账号的开源自托管阶段无法使用官方 MusicKit API。

## 决策

1. **两层认证彻底解耦**：
   - **用户身份层**：Phase 1 本机免登，Phase 2 Docker 可选管理员口令保护，Phase 3 接入标准账号体系（含 Sign in with Apple 与账号注销）。
   - **平台授权层**：每个 `(user_id, platform)` 独立保存连接状态、游标和加密凭据，互不干扰。
2. **凭据加密落盘**：
   所有外部平台凭据在写入 `platform_accounts.encrypted_credentials` 前，必须经由 `SecretCipher` 加密。默认实现 `AesGcmSecretCipher` 采用 `AES-256-GCM`，每次加密生成随机 12 字节 IV，密文带版本前缀（`v1:`），支持未来密钥轮换或无痛切换云端 KMS。
3. **国内源平台采集合一**：
   所有国内源平台均严格只读，统一经由 `ingest` 接缝提交元数据，避免 Phase 1/2 写入签名泥潭；Phase 3 可切换为手机/轻客户端端侧采集上报，规避云服务器代登风控红线。
4. **Apple Music 分阶段双适配器**：
   在同一 `TargetAdapter` 接口后分阶段提供两种实现：
   - Phase 1/2：`AppleMusicWebAdapter`（Web Bearer + `Music-User-Token` 调 `amp-api.music.apple.com/v1/me/library`，兼容 Mac 与 Linux Docker）。
   - Phase 3：官方 `AppleMusicKitAdapter` 与原生授权。

## 后果

- **正面**：无开发者账号即可跑通 Phase 1/2 黄金闭环；凭据落盘安全且具备版本演进能力；Phase 3 合规切换成本极低。
- **代价**：Phase 1/2 的 Apple Music Web Token 需在 PR-4 实机验证失效周期与用户引导流程。
