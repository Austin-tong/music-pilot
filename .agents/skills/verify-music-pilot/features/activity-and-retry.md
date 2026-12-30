# 同步动态与失败重试

同步动态以清晰的人话阶段展示每次自动匹配与写入记录，并为失败或暂无正版的条目提供内联「让 AI 重试」与「挑一首替代」操作。

## Sub-features

- `activity-list` 按时间倒序展示同步事件、来源/目标平台与人话阶段标签（如复用记忆、精确直配、AI 兜底）。
- `activity-inline-retry` 对 `failed` / `unavailable` 事件直接触发 `POST /v1/vault/tracks/:id/retry`。
- `activity-inline-rebind` 点击 `挑一首替代` 直接打开对应曲目的详情 Sheet 并自动展开 Apple Music 候选检索。

## How to get to it (user POV)

- 桌面端点击顶部导航 `aria-label="主导航"` 中的 `同步动态` 按钮。
- 移动端点击底部 Dock `aria-label="移动端主导航"` 中的 `动态` 按钮。

## Driving it with verify-music-pilot

Preconditions:

- 已通过 `launch.mjs` 启动默认预置演示数据的实例，`doctor.mjs` 退出码为 `0`。
- 演示数据在 `sync_events` 中包含 `晴天`、`稻香`、`夜曲`（failed）、`七里香`（unavailable）的事件记录。

- **切换至同步动态.** 点击 `get_by_role("button", name="同步动态")`。页面标题为 `同步动态`，副标题为 `记录每次自动匹配与写入结果`，并请求 `GET /v1/activity?limit=50&offset=0` 返回 `200`。
- **核对内联操作按钮.** 定位包含 `夜曲` 的卡片，确认可见 `让 AI 重试` 与 `挑一首替代` 两个按钮；而 `晴天` 的已同步卡片不展示这两个按钮。
- **触发内联替代入口.** 点击 `夜曲` 卡片中的 `挑一首替代`。弹出 `role="dialog" aria-label="歌曲详情"`，且自动展开候选列表并调用 `GET /v1/targets/apple-music/search`。
- **触发内联重试.** 点击失败卡片中的 `让 AI 重试`，核对 `POST /v1/vault/tracks/:id/retry` 返回 `200` 且页面出现 Toast 反馈。
- **HTTP 二次核对.** 运行 `curl -fsS "$INSTANCE_URL/v1/activity?limit=10"` 确认返回最新事件记录。

## Gotchas

- `verify-server.mjs` 默认不配置外部 LLM（`aiConfigured: false`），因此「让 AI 重试」在无模型情况下走 `deterministic` / `cache` 分支，若无可靠命中会如实返回提示而非虚构成功。
- 卡片标题优先使用服务端返回并映射的真实歌名，不再回退为通用的 `同步曲目` 占位文本（即使直接打开同步动态页且未先加载音乐库列表）。
