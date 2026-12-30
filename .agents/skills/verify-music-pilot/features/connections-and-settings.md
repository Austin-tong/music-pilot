# 平台连接与同步偏好

平台连接页集中管理 v2.1+ 五个平台的零配置连接与续期（来源：汽水音乐、网易云音乐、QQ 音乐；目标：Apple Music、Spotify）、按平台独立的历史红心同步起点与安全串行排队、断开保曲库，以及持久化到 SQLite `user_settings` 表的「AI 智能版本识别」与「后台自动静默同步」真实双开关。

## Sub-features

- `conn-five-platforms` 桌面端按「我常听的平台」（3 列：汽水音乐 / 网易云音乐 / QQ 音乐）与「同步到的目标库」（2 列：Apple Music / Spotify）分组展示连接状态与操作按钮；移动端单列自适应无横向溢出。
  - **网易云音乐**：内置进程内协议库，免除外部 `3000` 端口桥依赖，支持扫码与一键网页登录。
  - **QQ 音乐**：支持网页一键登录或手机扫码连接（`GetLoginUserInfo` 鉴权）。
  - **Spotify**：零开发者后台一键网页登录与持久化无头续期，回调授权后自动进入已连接态。
  - **Apple Music**：一键网页登录续期与折叠的手动粘贴凭证表单。
- `conn-disconnect-preserves-vault` 断开任一平台连接（`DELETE /v1/connections/:platform`）仅清除该平台绑定与加密凭据，**绝不删除**用户 Vault 内的 `canonical_tracks` 与历史同步记录。
- `conn-per-platform-history-import` 当存在 2 个及以上已连接来源平台时，展示 `aria-label="历史导入来源"` 切换胶囊；每个平台独立维护 `同步起点`（`仅从现在开始` / `从指定日期起` / `全部历史`）、`起始日期` 与导入提示，并通过 `localStorage` 在刷新后持久化；同时点击多个来源导入时自动进入安全串行排队（展示 `· 导入中` / `· 已排队` 与 `取消排队`），不并发打爆上游。
- `settings-dual-switches` 切换 `AI 智能版本识别` 与 `后台自动静默同步`（位于「高级同步设置」折叠区内），真实调用 `PATCH /v1/settings` 并持久化至 SQLite `user_settings`。

## How to get to it (user POV)

- 桌面端点击顶部导航 `aria-label="主导航"` 中的 `平台连接` 按钮。
- 移动端点击底部 Dock `aria-label="移动端主导航"` 中的 `连接` 按钮。

## Driving it with verify-music-pilot

Preconditions:

- 已通过 `launch.mjs` 启动实例（多平台场景使用 `--multi-platform` 预置五平台已连接），`doctor.mjs` 退出码为 `0`。

- **进入平台连接并核对五平台卡片.** 点击 `get_by_role("button", name="平台连接")`。页面标题为 `平台连接与设置`，并发起 `GET /v1/connections` 与 `GET /v1/settings`；确认可见 `汽水音乐`、`网易云音乐`、`QQ 音乐`、`Apple Music`、`Spotify` 全部 5 张卡片。
- **按平台独立历史导入状态与起点持久化.** 在 `aria-label="历史导入来源"` 中选择 `汽水音乐`，切换 `从指定日期起` 并将 `aria-label="起始日期"` 设为 `2025-06-01`；再切到 `网易云音乐` 选择 `全部历史`。刷新页面重新进入 `平台连接`，确认 `汽水音乐` 仍为 `从指定日期起` + `2025-06-01`，`网易云音乐` 仍为 `全部历史`。
- **断开保曲库.** 调用 `DELETE /v1/connections/qq`（或在 QQ 音乐绑定浮层点击断开），确认 `GET /v1/connections` 中 `qq.status` 变为 `disconnected`，同时 `GET /v1/vault/tracks` 与 SQLite `canonical_tracks` 曲目总数保持不变。
- **展开 Apple Music 引导.** 点击 Apple Music 卡片的 `连接` / `重新登录`，确认出现网页登录指引与折叠的手动粘贴凭证入口。
- **切换并持久化双开关.** 点击 `get_by_role("switch", name="AI 智能版本识别")`，观察 `aria-checked` 变化且 `PATCH /v1/settings` 返回 `200`；刷新页面或重启服务端后确认 `ai_fallback_enabled` 仍保持落盘值。
- **SQLite 副作用核对.** 只读查询 `user_settings` 与 `canonical_tracks` 表确认状态持久化且断开未删库。

## Gotchas

- `verify-server.mjs` 未挂载真实五平台登录网关与外网接口，因此真实扫码二维码、Spotify/QQ/网易云一键网页登录弹窗需在主人本机联调 `npm start` 时验证；隔离回归套件通过 `--multi-platform` 覆盖五平台已连接视图、独立导入配置持久化与断开保曲库。
- `GET /v1/connections` 严格脱敏，只返回 `hasCredentials: true/false`，绝不返回明文或加密凭据原文。
- 未配置 LLM 密钥时，开启 `AI 智能版本识别` 会弹出模型配置引导；开关本身仍可真实持久化。
