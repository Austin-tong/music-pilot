# 防封号静默保护与多目标韧性

本手册描述 v2.1+ 防封号工程保护的**用户视角验收口径**：保护动作全部静默完成，不向普通用户展示恐吓性技术文案，也不因为单目标限流或单曲失败导致丢歌或阻断其它健康目标。

## Sub-features

- `antiban-zero-scary-copy` 正常浏览、限流与失败提示均使用温和人话，不出现 `封号`、`风控`、`黑名单`、`违规` 等恐吓文案。
- `antiban-apple-catalog-no-user-token` Apple Music 公开目录搜索请求头（`buildCatalogHeaders`）严禁携带个人 `Media-User-Token` / `Music-User-Token`，避免占流量大头的只读搜索暴露个人凭证。
- `antiban-multitarget-429-isolation` 当 `apple_music` 返回 `429` 时：
  1. `POST /v1/sync/run` 将 `apple_music` 记入冷却表并上报 `rateLimitedTargets: ['apple_music']`；
  2. 健康目标 `spotify` **继续完成写入**，不被 `apple_music` 拖垮；
  3. 源平台游标保持冻结（`cursor` 不前移），确保冷却结束后可补回未同步曲目、零丢歌；
  4. 冷却期内 `GET /v1/targets/apple-music/search` 直接返回 `429`，**不再次触发上游搜歌请求**（跨路由共享冷却表）。
- `antiban-single-track-nonblocking` 批量同步中单曲写入返回 `400` / 永久错误时，仅标记该曲目 `failed`，后续正常曲目继续完成写入。
- `antiban-zero-secret-leak` 全部实例的服务端日志（`server.log`）与 SQLite 文本列零明文凭据/口令泄露，且 `GET /v1/connections` 只返回脱敏状态。

## Driving it with verify-music-pilot

Preconditions:

- `npm run build` 已完成，通过 `npm run test:e2e` 自动拉起 `--antiban-demo` 隔离实例（或手动调用 `launch.mjs --antiban-demo`）。

- **验证 Apple 目录搜索请求头剥离个人 Token.** 在 `--antiban-demo` 实例中直接运行**真实编译后的 `AppleMusicWebAdapter`**（注入回环 `fetchImpl` 抓取真实出站 HTTP 请求），分别经 `POST /v1/sync/run` 触发 `catalog_search`（返回 `429` + `Retry-After: 60`）与 `POST /v1/connections/apple-music/verify` 触发 `personal_check_auth`（返回 `200`），断言前者不含 `Media-User-Token` / `Music-User-Token` 且 `User-Agent` 为桌面 Chrome（非 `node`），后者正确携带双个人头。
- **验证多目标 429 跨路由隔离与游标冻结.** 调用 `POST /v1/sync/run`（`apple_music` 429、`spotify` 健康），断言 `aborted: true`、`rateLimitedTargets` 含 `apple_music`、SQLite `platform_items` 中健康曲目为 `sync_status='synced'`、源游标未推进；随后在冷却期内请求 `GET /v1/targets/apple-music/search?q=晴天`，断言返回 `429` 且上游调用计数不再增加。
- **验证单曲 400 不阻塞.** 确认含单曲永久错误（`400`）的批次仍成功同步其余正常曲目。
- **验证零恐吓文案与零明文泄露.** 扫描同步动态/平台连接页面可见文本不含恐吓词；`scan` 阶段遍历**全部实例**（含 `main`、`main-restarted`、`auth`、`v21`、`antiban`）的 `server.log`、SQLite 文本列，以及存活实例与鉴权实例的 HTTP 响应体和响应头（含 `200`、`401`、`429`），确认零模拟凭据与管理员口令明文。

## Gotchas

- 本手册验证的是隔离编译产物与回环 Seam mock 的工程保护契约，不向真实 Apple Music / Spotify / 网易云 / QQ / 汽水发请求，也不模拟真实平台封号风控策略。
- 冷却时长默认取决于上游 `Retry-After`；mock 场景下使用短可控时长以确保测试可重复且快速完成。
