# 平台连接与同步偏好

平台连接页集中管理汽水音乐（来源）扫码续期与历史导入范围、Apple Music（目标）连接引导，以及持久化到 SQLite `user_settings` 表的「自动静默同步」与「AI 兜底识别」真实双开关。

## Sub-features

- `conn-qishui-card` 展示汽水连接状态、历史导入时间范围下拉框（最近 3 个月 / 最近 1 年 / 全部历史）与扫码续期按钮。
- `conn-apple-music-card` 展示 Apple Music 连接状态、网页登录引导、测试连通按钮及折叠的手动粘贴凭证表单。
- `settings-dual-switches` 切换 `自动静默同步` 与 `AI 兜底识别`，真实调用 `PATCH /v1/settings` 并持久化至 SQLite。

## How to get to it (user POV)

- 桌面端点击顶部导航 `aria-label="主导航"` 中的 `平台连接` 按钮。
- 移动端点击底部 Dock `aria-label="移动端主导航"` 中的 `连接` 按钮。

## Driving it with verify-music-pilot

Preconditions:

- 已通过 `launch.mjs` 启动默认预置演示数据的实例，`doctor.mjs` 退出码为 `0`。

- **进入平台连接.** 点击 `get_by_role("button", name="平台连接")`。页面标题为 `平台连接与同步偏好`，并发起 `GET /v1/connections` 与 `GET /v1/settings`。
- **切换历史导入范围.** 使用 `get_by_label("历史导入时间范围").select_option("3m")` 切换至「最近 3 个月」，确认下拉值更新为 `3m`。
- **展开 Apple Music 引导.** 点击 `一键网页登录续期`，确认出现 `music.apple.com` 指引；点击 `高级：手动粘贴凭证`，确认出现 `Developer Token`、`Media User Token` 与 `aria-label="区域码"` 输入框。
- **切换并持久化双开关.** 点击 `get_by_role("switch", name="自动静默同步")`，观察 `aria-checked` 由 `true` 变为 `false`，且 `PATCH /v1/settings` 返回 `200`。刷新页面后重新进入 `平台连接`，确认 `aria-checked` 仍为 `false`。
- **SQLite 副作用核对.** 只读查询 `user_settings` 表，确认 `auto_sync_enabled = 0`。

## Gotchas

- `verify-server.mjs` 未挂载真实汽水扫码网关与真实 Apple Music 上游接口，因此点击 `测试连通` 可走通本机 mock，而真实扫码二维码需在主人本机联调 `npm start` 时验证。
- `GET /v1/connections` 严格脱敏，只返回 `hasCredentials: true/false`，绝不返回明文或加密凭据原文。
- 未配置 LLM 密钥时，`AI 兜底识别` 开关下方会显示「当前服务端尚未配置模型密钥，开启后会在配置模型时自动生效」提示，但开关本身仍可真实持久化。
