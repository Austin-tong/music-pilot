# 三平台扫码登录与会话保活

用户用手机 App 扫码把汽水音乐 / 网易云音乐 / QQ 音乐账号接进 Music Pilot，之后长期不必重扫：网易云会话自动续期，QQ 与汽水只做只读探活，失效时明确提示重登而不是把「我喜欢」当成空列表。

## Sub-features

- **终端扫码登录**：`node cli.ts login <平台>` 打印 ASCII 二维码并写 `state/qr/<平台>.png`，轮询到 `confirmed` 后落盘会话并联网验号，打印「登录成功：<平台> 账号 <id>」。源码：`cli.ts:cmdLogin`、`login.ts:startQr` / `pollQr` / `saveSession` / `requireSession`、`qqr.ts`、`qrcode.ts`、`adapters.ts`（`account()` 验号）。
- **网页扫码登录**：控制台 `POST /api/login/start` 返回 `{ok,id,platform,image,url,expiresAt,message,pollIntervalMs}`，`POST /api/login/poll {id}` 返回 `status: waiting|scanned|confirmed|expired|failed` 与 `retryAfterMs` / `cooling`。源码：`server.ts:216`（`/api/login/start`）、`server.ts:238`（`/api/login/poll`）；控制台页面不是独立文件，而是 `server.ts:327` 起的 `PAGE` 常量（`GET /` 与 `GET /index.html` 都返回它，`server.ts:159`），三个登录按钮的句柄是 `data-login="soda|netease|qq"`（`server.ts:381-383`）。
- **会话状态查看**：`node cli.ts status [平台] [--json] [--probe]`（`--probe` 联网复核账号）与 `GET /api/status?probe=1`。源码：`cli.ts:cmdStatus`、`login.ts:loadSession` / `sessionIdentity`、`keepalive.ts:sessionLiveness`。`--probe` 没写进 `cli.ts:30` 的用法文本，但 `cli.ts:174` 读 `flags.probe`，可以直接用。
- **保活与过期标记**：watch 每轮调 `keepaliveAll`；网易云走桥 `/login/refresh` 把新 Cookie 原子写回 `state/sessions/netease.json` 并记 `lastRefreshedAt`；QQ 只读探活 `/api/qq/login/status` 记 `lastVerifiedAt`；汽水低频探活 `/luna/pc/me`。鉴权失效或账号漂移一律 `AuthFailure`，会话标 `expired` + `expiredReason`。源码：`keepalive.ts:keepalivePlatform` / `keepaliveAll` / `sessionLiveness` / `keepaliveIntervalMs`、`login.ts:patchSessionCas`、`watch.ts`（每轮保活）。
- **汽水设备身份复用**：`state/soda-device.json`（0600）跨二维码与重启复用同一 `device_id`/`install_id`；扫码被限流（`error_code=7`）进入冷却而非无限重试。源码：`login.ts:sodaDeviceFile` / `loadSodaDeviceIdentity` / `SODA_RATE_LIMIT_COOLDOWN_MS`。

## How to get to it (user POV)

- 终端：`node cli.ts login netease`，手机网易云 App 扫码确认，终端从「等待扫码」变成「登录成功：网易云音乐 账号 1493686850」。
- 网页：打开 `http://127.0.0.1:8730/`，点「登录汽水/网易云/QQ」，页面显示二维码，扫完页面变成已登录并显示账号。
- 状态：`node cli.ts status` 一屏看三个平台的登录与保活状态；加 `--probe` 会联网复核账号。
- 保活：用户平时不用管；`watch` 常驻时每 6 小时（`MUSICPILOT_KEEPALIVE_INTERVAL_MS`）自动做一轮，失效时状态变「已过期需重登」。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- `bin/doctor.sh` 结论为可驱动；网易云桥 3000 / QQ 桥 3300 可达；三个 App 在手机上可扫码。
- 已跑 `bin/state-backup.sh "$RUN_DIR"`。登录会**覆盖** `state/sessions/<平台>.json`，保活会改写其中的 Cookie 与 `lastRefreshedAt`/`lastVerifiedAt`/`expired`。
- 保活验证需要一次**真实** watch 轮次（`--dry-run` 不刷新、不落盘过期标记），而 `watch --once` 会真实同步 → 必须先拿到写入授权，或先确认各方向无缺口（`node cli.ts preview-all --json` 中 `ready` 为 0）。

驱动命令：

```bash
node cli.ts login netease                                  # 逐平台：netease / qq / soda
node cli.ts status netease --probe
node cli.ts status --json
curl -sS --noproxy '*' -X POST http://127.0.0.1:8730/api/login/start \
  -H 'content-type: application/json' -d '{"platform":"qq"}'
curl -sS --noproxy '*' -X POST http://127.0.0.1:8730/api/login/poll \
  -H 'content-type: application/json' -d '{"id":"<上一步返回的 id>"}'
MUSICPILOT_KEEPALIVE_INTERVAL_MS=0 node cli.ts watch --once --json   # 真实轮次，含保活
node cli.ts doctor --json
ls -l state/sessions state/soda-device.json
```

观察点：

- `login`：先出 ASCII 二维码；`state/qr/<平台>.png` 存在；状态依次 `waiting → scanned → confirmed`；成功行含平台名与账号 ID；`ls -l state/sessions/netease.json` 为 `-rw-------`。
- `status --probe`：联网复核通过，账号 ID 与本地一致。账号漂移必须报「当前账号 X 与本地会话账号 Y 不一致，请重新扫码登录」并拒绝继续读写。
- `status --json` / `doctor --json` 的 `sessions[].note` 语义：`未登录` / `本地会话存在（尚未保活过）` / `会话有效（已探活）` / `会话有效（网易云已刷新）` / `已过期需重登：<reason>`。
- 保活轮次 `rounds[0].keepalive[]`：netease `action: "refresh"`、`ok: true`、`persisted: true`（`changed` 取决于上游是否下发新 Cookie），`lastRefreshedAt` 前进；qq `action: "probe"`、`ok: true`，`lastVerifiedAt` 前进；`MUSICPILOT_KEEPALIVE_INTERVAL_MS=0` 只是让本轮到期，不是跳过保活。
- 过期：把会话 Cookie 改成无效值（先备份）再跑 `status --probe` → `expired: true` + `expiredReason`，且**不得**把「我喜欢」当空列表返回。
- 汽水：两次扫码后 `state/soda-device.json` 的 `device_id`/`install_id` 不变；被限流时接口返回 `cooling` 与冷却时间，不无限重试。

证据：`$RUN_DIR/01-login-<平台>.txt`（完整输出与退出码）、`02-status-probe.json`、`03-keepalive-round.json`、`04-doctor-after.json`、`05-state-perms.txt`（`ls -l` 结果）。二维码图片与会话文件含登录凭证，**只记 sha256，不落原图/原文**。

复原：

- 本地：`bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes`，还原被覆盖的会话文件与保活字段。
- 平台侧：登录与保活本身不改歌单；若保活轮次产生了同步写入，按 `features/restore.md` 删除并回读确认。

## Gotchas

- `MUSICPILOT_TRUST_BRIDGE=enforce` 下桥**没启动**时，该平台 `trust` 会显示「拒绝…无法确认为可信进程（未找到可核对的仓库与入口）」——那是不可达的结果，判据看 `bridgeReachable`。
- 「保活没生效」最常见的原因是跑了 `watch --dry-run`：它严格只读，不刷新、不落盘过期标记。
- QQ 桥没有续期端点，`action: "probe"` 且 `changed`/`persisted` 为 false 是设计如此，不是缺陷。
- 网易云刷新成功也可能 `changed: false`（上游没下发新 Cookie）；判据看 `ok` 与 `lastRefreshedAt` 是否前进。
- 账号漂移时保活**不覆盖**原 Cookie、**不推进** `lastRefreshedAt`，别把它读成刷新成功。
- 汽水扫码确认后的跳转终点是 `https://api.qishui.com`，它返回 HTTP 404 是正常的：登录态在跳转链或终点响应的 `Set-Cookie` 里。
- 汽水 `error_code=7` 常见于每码随机设备身份；判据是复用 `state/soda-device.json` 后冷却 5 秒可恢复。
