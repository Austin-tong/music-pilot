# 音乐库浏览与一键替代

音乐库是用户的核心资产视图，支持浏览红心收藏、关键词搜索、筛出需留意曲目、打开歌曲详情 Sheet，并从 Apple Music 相似候选中一键替换目标归属。

## Sub-features

- `vault-list` 桌面端与移动端展示全部红心收藏与最近红心入库卡片（按最新活动稳定排序）。
- `vault-search` 按歌名/歌手/专辑实时过滤并支持一键清空。
- `vault-attention-filter` 通过 `需留意 (N)` 胶囊筛选；多目标场景下按**每个目标平台的最新同步事件**判定是否仍需留意（任一目标最新事件为 `failed` / `unavailable` 则保留在需留意列表，已修复的目标不再误留）。
- `vault-sheet-rebind` 打开详情 Sheet、检索目标平台候选并点击 `选这首`，展示加载中反馈（`正在写入 <平台>...` / `同步中...`）并在完成后弹出「已同步到 `<平台>`」Toast、写入 SQLite 且最近红心横条保持入库时间稳定排序（换绑不插队重排）。

## How to get to it (user POV)

- 打开首页 `/` 默认位于「音乐库」视图（或点击顶部导航 `音乐库` / 移动端 Dock `音乐库`）。
- 在 `搜索音乐库` 输入框输入关键词，或点击右侧 `需留意 (N)` 筛选胶囊。
- 点击任意 `.song-row` 或最近红心卡片打开 `歌曲详情` Sheet。

## Driving it with verify-music-pilot

Preconditions:

- 已通过 `launch.mjs` 启动默认预置演示数据的实例，`doctor.mjs` 退出码为 `0`。
- 演示数据包含 `晴天`（synced）、`稻香`（synced）、`夜曲`（failed）、`七里香`（unavailable）。

- **Orca 浏览器驱动（默认优先）.** 在 Orca 环境中用 `orca browser tab create --url "$INSTANCE_URL" --json` 打开标签页，通过 `wait`、`snapshot`、`fill`、`click` 依次完成浏览、搜索 `夜曲`、切换 `需留意`、打开 `夜曲` 详情 Sheet、点击 `不对？挑一首替代` 与 `选这首`，用 `orca browser screenshot --page "$PAGE_ID"` 留存截图，完成后执行 `orca browser tab close --page "$PAGE_ID"` 关闭新建标签页。
- **Playwright 回落驱动（脱离 Orca / 无头 CI）.** 运行 `/Users/tonry/.local/share/uv/tools/playwright/bin/python .agents/skills/verify-music-pilot/scripts/drive-vault.py --url "$INSTANCE_URL" --evidence-dir "$EVIDENCE_DIR"`。脚本自动执行桌面端浏览、搜索 `夜曲` 并验证 `晴天` 被过滤、清空搜索、切换 `需留意`、打开 `夜曲` 详情 Sheet、点击 `不对？挑一首替代`、点击首个候选 `选这首`，最后切换 `390×844` 校验无横向溢出。
- **HTTP 与 SQLite 核对.** 观察 `drive-report.json` 中 `GET /v1/targets/apple-music/search` 与 `POST /v1/vault/tracks/:id/rebind` 均为 `200`；只读查询 `platform_items` 中 `11111111-1111-4111-8111-111111111103` 新增了 `platform='apple_music'`、`role='target'`、`sync_status='synced'` 的记录。
- **证据文件.** 确认 `$EVIDENCE_DIR` 下存在 `01-vault-desktop.png`、`01-vault-aria.txt`、`02-attention-filter.png`、`03-track-sheet.png`、`04-rebind-candidates.png`、`05-after-rebind.png`、`06-mobile-vault.png`、`drive-report.json`。

## Gotchas

- `需留意 (N)` 按钮仅在存在 `failed` 或 `unavailable` 曲目时显示；若使用 `--no-seed` 空库启动则不会出现该按钮。
- 详情 Sheet 打开后，仅对 `failed` / `unavailable` 曲目自动展开「同步与归属详情」手风琴；`synced` 曲目需手动点击展开。
- 搜索输入框带有防抖（220ms），自动化脚本输入后需等待列表请求完成再做断言。
- `drive-vault.py` 会将 `夜曲` 换绑为 `synced`，若需在同一实例重复运行该旅程，请重新 `launch.mjs` 新临时实例。
