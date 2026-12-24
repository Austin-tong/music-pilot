# Music Pilot 0.2.3-cn.4（本地授权配置同步）

把一个平台的「我喜欢」单向增量同步到另一个平台：**只新增，绝不删除目标平台收藏**。
首批平台：汽水音乐、网易云音乐、QQ 音乐（Apple Music / Spotify 暂缓）。

- 第一版核心效果：本地处理授权配置，一个平台加到「我喜欢」后，另一个平台也同步加上。
- 授权方式：三平台**手机扫码登录**。不要求手动抓包、不要求贴 cookie/token、不要求手填歌单 ID。
- 安全默认值：预览永远零写入；同步必须显式确认；任何判据不成立一律零写入并说明原因。

---

## cn.3 安全修复摘要（根治 TLA+/TLC 与真实回放复现的 5 类 I1–I5 违例）

| # | 缺陷（cn.2 可复现） | cn.3 根治方式 | 落点 |
| --- | --- | --- | --- |
| 1 | 并发同步竞态导致同一曲目写 2 次（破 I1） | 同一 `scope` 的 `sync` 加**进程内队列 + 原子文件锁**（`O_EXCL`），且**拿锁后重新 `openLedger`**，禁止两个请求同时读旧账本并发写；锁带 120s 等待超时与 10 分钟陈旧锁回收 | `store.ts:withScopeLock` / `store.ts:acquireLockFile`；`engine.ts:sync` |
| 2 | 多源编号指向同一目标曲目绕过 `pending`/`suppressed`；丢响应后用户移出又被重发（破 I1/I2/I3） | 账本新增**目标曲目维度索引**（`targetKey`）：任一记录对同一目标曲目处于 `confirmed`/`suppressed` → 其他源编号一律 `skip`；处于 `pending` → 只走该目标的回读/人工确认门禁，**绝不绕过回读直接写**。同时区分「明确失败（确定未落库）」与「响应丢失/超时（结果未知）」：结果未知且回读查无**一律保持 `pending` 不重发** | `ledger.ts:targetKeyOf` / `entriesByTarget` / `aliasBlocker` / `outcomeOf` / `markRejected` / `canResend`；`engine.ts:buildPlan`（别名门禁）、`engine.ts:runSync`；`httpc.ts:UncertainFailure` |
| 3 | QQ / 汽水残缺包络被放行写入（破 I4） | 三平台统一包络完整性校验：出现 `partial === true`、缺少预期列表字段、空对象 `{}` 一律抛错中止、零写入 | `adapters.ts:assertComplete` / `qqEnvelope` / `sodaEnvelope` / `neteaseEnvelope` |
| 4 | 汽水系统喜欢探测 401/403/空响应时静默回退旧歌单继续写（破 I4） | 探测鉴权失败、网络/协议异常、空响应体一律判为 `fatal` 并**中止零写入**，绝不静默回退旧选择；只有探测正常完成且明确返回「无唯一系统喜欢」时，才允许使用此前经指纹校验通过的人工确认歌单 | `soda-select.ts:probeSodaSystemFavorites`（`fatal`）、`soda-select.ts:resolveSodaSelection` |
| 5 | 写入途中换号导致串写到错误账号（破 I5） | 计划阶段的 `expectedTargetAccountId` / `expectedSourceAccountId` 透传到 `target.add(...)` 与 `target.has(...)`；**发请求前**与**写入后**各复核一次桥账号/会话，与期望不一致立即 `AuthFailure` 中止（写前）或按结果未知处理（写后），三平台一致加固 | `adapters.ts:ExpectedAccounts` / `assertAccount` / `QqAdapter.add` / `NeteaseAdapter.add` / `SodaAdapter.add`；`engine.ts:runSync` |

回归覆盖：`selftest.ts` 由 10 个场景扩到 **18 个场景**（新增别名 `pending`/`suppressed` 门禁、丢响应后用户移出不重发、并发同步互斥、QQ/汽水残缺包络零写入、汽水探测失败不回退、写入途中换号，以及结果未知不重发 / 明确拒绝才重发）。
同一套 18 场景回归放到 cn.2 源码上跑：**9/18 通过、9 个新场景全部失败**（并发写 4 次、别名绕过门禁写回、探测失败仍写、换号串写、结果未知盲目重发均被复现），在 cn.3 上 **18/18 通过、428 项断言**。

---

## cn.4 精准边界修复摘要（cn.3 独立复验残余的 3 项）

| # | 缺陷（cn.3 可复现） | cn.4 根治方式 | 落点 |
| --- | --- | --- | --- |
| 1 | 写请求**已发出**后的异常被错记为 `rejected`：收到 200 `{}`（残缺确认）或写后复核账号返回 401/`AuthFailure` 时调用了 `markRejected`，用户把目标移出后重启又被重发写回（破 I1） | 引入 `RejectedFailure`：只有「写请求**尚未发出**」与「平台**明确拒绝且未执行**」（非 200 4xx、明确拒绝业务码）两类才允许 `markRejected`。`recordAttempt` 之后网络写请求已离手，后续任何异常（200 `{}`/非预期包络、丢响应、超时、5xx、写后查号 401/`AuthFailure`、写后账号切换）**一律 `UncertainFailure`**：保持 `pending` + `lastOutcome === 'unknown'`，绝不 `markRejected`、绝不重发 | `httpc.ts:RejectedFailure` / `send`；`adapters.ts:notSent` / `afterSend` / `explicitReject` / `verifyAfterWrite`（QQ、网易云、汽水三平台 `add()` 一致）；`engine.ts:runSync`（首次写入与重发两个 catch） |
| 2 | 活进程锁被超时强删：第二进程时钟偏移或持锁超过 10 分钟时，即使 `pidAlive(pid)` 为真也按 `LOCK_STALE_MS` 删了活进程的锁文件，导致两个活进程并发进入 `sync` 重复写入（破 I1） | 陈旧判定**只看进程是否存活**：锁文件里的 `pid` 在本机仍存活（`pidAlive(pid) === true`）时，**绝不因超过 `LOCK_STALE_MS` 删锁**（宁可等超时后拒绝进入）。仅当确认进程已死（`pidAlive(pid) === false`），或锁文件内容损坏拿不到有效 pid 且文件修改时间已超过 `LOCK_STALE_MS` 时才清理 | `store.ts:acquireLock` |
| 3 | `attempts === 0` 崩溃重启契约与文档字面冲突：首次 `pending` 落盘即崩溃（请求从未发出）时重启允许发首写，而旧文档写成「仅明确拒绝才重发」 | 文档与注释明确区分**首次写入**与**重发**：`attempts === 0` 表示首次落盘后尚未发出任何写请求，重启回读确认未收藏后**允许发出首次写入**；一旦 `attempts >= 1`，**只有 `lastOutcome === 'rejected'`（明确未落库）才允许同一凭据重发**，任何结果未知（丢响应/超时/200 `{}`/写后异常）一律冻结 `pending` 绝不重发 | `ledger.ts`（文件头契约、`outcomeOf` / `decideWrite` / `recordAttempt` / `canResend` / `markRejected` 注释）、`README.md` I2 行 |

回归覆盖：`selftest.ts` 由 18 个场景扩到 **21 个场景**（新增「写请求已发出后的异常一律判结果未知」「活进程锁不得被超时强删」「`attempts === 0` 首次写入与 `attempts >= 1` 重发契约」）。在 cn.4 上 **21/21 通过、544 项断言**。

---

## cn.5 后台监听 + 统一喜欢库 + 登录态保活（PR #5）

| # | 能力 | 说明 | 落点 |
| --- | --- | --- | --- |
| 1 | 后台常驻多平台自动监听同步 `watch` | 每轮巡检所有已登录平台的「我喜欢」，发现新增即向其余**已登录且支持写入**的平台增量同步；完全复用 `engine.ts`（作用域锁、LLM 选曲、搜索节流、幂等账本、`checking→suppressed`、汽水无签名服务时只作只读源）；`--once` 便于 cron/systemd；SIGINT/SIGTERM 优雅退出；单平台 401/`AuthFailure` 或临时异常**只暂停并告警该平台**，绝不阻塞其余平台 | `watch.ts`（`runWatch` / `watchRound`）、`cli.ts`（`watch` 子命令）、`server.ts`（`/api/watch/status` 轻量状态） |
| 2 | 统一本地用户喜欢库 `state/library.json` | 以用户为中心的本地音乐档案：规范键（归一化歌名+艺人+时长）、首次发现时间、来源平台、各平台映射记录（`platform`/`trackId`/`title`/`artist`/`album`/`ms`/`status`/`updatedAt`）；权限 0600 + 原子 rename 落盘；每次 `sync` / `watch` 结束后原子更新 | `library.ts`（`loadLibrary` / `updateLibrary` / `summarizeLibrary` / `runLibraryCommand`）、`cli.ts`（`library` 子命令） |
| 3 | 三平台登录态保活与自动续期 | 网易云每 `MUSICPILOT_KEEPALIVE_INTERVAL_MS`（默认 6 小时）调桥 `/login/refresh`，有新 Cookie 则原子更新 `state/sessions/netease.json` 并记 `lastRefreshedAt`；QQ 无上游续期端点，只做只读探活 `/api/qq/login/status` 并记 `lastVerifiedAt`；汽水只做低频轻量探活；401/失效一律标「已过期需重登」，**绝不把鉴权失效当成空列表** | `keepalive.ts`（`runKeepalive` / `keepaliveDue` / `markExpired`）、`login.ts`（`sessionLastRefreshedAt` 等）、`cli.ts`（`doctor` 展示过期） |

不变式边界：本 PR **未触及核心状态机**（`engine.ts` / `core.ts` / `ledger.ts` / `store.ts` 零改动），`formal/Sync.tla` 无需更新；I1–I5 全部由既有实现承担，`watch` 只做编排。

回归覆盖：`selftest.ts` 由 30 个场景扩到 **34 个场景**（新增 `watch-auto-sync`、`library-ledger`、`netease-keepalive-refresh`、`platform-auth-isolation`），在 cn.5 上 **34/34 通过、1004 项断言**。

### PR #5 独立复核修复（PilotQA 3 个 P1 + 1 个 P2）

| # | 缺陷 | 修复方式 | 落点 |
| --- | --- | --- | --- |
| P1-1 | 触发条件只看「源端是否有新增」：`--dry-run` 先记「已见」导致随后正式执行零写入；某目标首轮 503 后次轮恢复时永久漏同步 | 触发改为**按有向对（src → dst）**判断：每个方向用「目标端是否已覆盖」+ 方向游标 `state/watch-cursors.json` 独立决定；方向游标**只在该方向本轮真正同步完成后**才推进；`--dry-run` **绝不推进**「已见」与方向游标（状态与请求全部只读）；本轮任何方向写入前**一次性算好各方向缺口**（避免同轮靠前方向写入让靠后方向误判已覆盖）；目标 503/临时失败只跳过该方向，下轮恢复必须补齐 | `watch.ts`（`watchRound`：游标读写、`gaps` 预计算、`dryRun` 早退）、`library.ts`（`uncoveredForTarget`） |
| P1-2 | 单接口 401 归属不明：`/cloudsearch` 401 会连坐无关方向，`/like` 401 只报中止，均未标 expired | 平台请求抛出的鉴权失效统一带平台标识（`AuthFailure` + `platform`）；`watch` 精准定位失效平台，**只暂停并标记该平台 expired**（写会话过期状态供 `doctor` / 网页展示），其余健康方向照常完成；被拒写入不重发 | `httpc.ts`（`AuthFailure` 携带 `platform`）、`adapters.ts`、`watch.ts`、`keepalive.ts:markExpired` |
| P1-3 | 保活先落盘后验号：账号不匹配时原 Cookie 已被覆盖、`lastRefreshedAt` 已被推进 | 严格**先在内存用新 Cookie 验号**（账号 ID 与当前会话一致），**校验通过才原子落盘**新 Cookie 并推进 `lastRefreshedAt`；校验失败/账号不匹配**绝不覆盖原 Cookie、绝不推进 `lastRefreshedAt`**，仅标记会话过期 | `keepalive.ts`（`runKeepalive` 网易云分支） |
| P2 | 网页手动触发 sync 成功后未更新 `state/library.json`（与 CLI 不一致） | `/api/sync` 成功后与 CLI 一样原子更新 `state/library.json`（0600），响应带库摘要 | `server.ts`（`/api/sync`） |

回归覆盖：`selftest.ts` 由 34 个场景扩到 **40 个场景**（新增 `watch-outage-recovery`、`watch-dry-run-no-pollution`、`watch-search-auth-isolation`、`watch-write-auth-isolation`、`keepalive-account-mismatch`、`web-sync-updates-library`；仿真器新增 `unavailablePaths`（503）与 `neteaseAccountAfterRefresh`（刷到别人账号）故障注入），**40/40 通过、1121 项断言**。

并发与状态收口一轮再新增 6 个场景：`keepalive-concurrent-login-cas`、`watch-dry-run-readonly`、`watch-target-account-switch`、`watch-rejected-no-pending-block`、`library-concurrent-merge`、`auth-platform-attribution`（仿真器新增 `onRequest` 请求钩子）；与 `main` 合并后共 **48/48 通过、1345 项断言**。
终轮再新增 3 个场景：`cross-source-unknown-no-resend`（同一目标曲目的写后未知跨来源拦截，整轮只发 1 次写入）、`watch-account-switch-no-cursor-drift`（建计划前 / 写前换号均零写入、不推进旧账号游标，切回旧账号后补齐）、`watch-search-limit-cursor`（`--search-limit` 预算截断未搜索的曲目不写入游标，调大上限后补齐）；现共 **51/51 通过、1408 项断言**。

---

## 1. 一条命令启动

```bash
node cli.ts doctor            # 可选：扫码前置条件自检（本地桥、签名服务、会话、目录权限）
node cli.ts serve --port 8730 # 本地网页：http://127.0.0.1:8730/
```

网页提供：二维码展示与扫码轮询、三平台连接状态、汽水选单确认、六向只读差异预览、带确认的同步触发。
网页只监听 `127.0.0.1`，并拒绝非本机 `Host` 与跨站 `Origin`；`POST /api/sync` 必须带 `confirm=true`。

不想开网页也可以全程用 CLI（见第 4、5、6 节）。

## 2. 运行环境

- Node.js **≥ 22.18**（原生 TypeScript 类型擦除；已在 v24.24.0 验证）。
- **零运行时依赖**。`node_modules/` 只用于类型检查（`npm ci` 可重建，缺失时 `verify.sh` 会跳过类型检查）。

## 3. 本地状态与环境变量

本版本只有**一套本地状态模型**，全部落在状态目录 `MUSICPILOT_STATE`（默认 `<本目录>/state`；目录 `0700`、文件 `0600`）：

| 文件 | 内容 | 作用域（隔离依据） |
| --- | --- | --- |
| `sessions/<平台>.json` | 扫码得到的会话：`cookie`、`bridgeCookie`、`accountId`、`nickname`、`savedAt` | 平台 |
| `soda-device.json` | 汽水扫码用的设备身份：`device_id`、`install_id`、`ms_token`、`verify_portrait_id`（纯随机串，**不含任何凭证**；跨二维码、跨重启复用；读回时逐字段严格校验，不合格即整份重建） | 全局（同一状态目录） |
| `selections/soda.json` | 汽水「我喜欢」来源的人工确认结果与身份指纹 | 账号 |
| `ledgers/<scope>.json` | 写入账本：`pending` / `confirmed` / `suppressed`、目标凭据、`attempts`、结局 `lastOutcome` | 源平台+源账号+目标平台+目标账号+选单 |
| `locks/<scope>.lock` | 同一作用域同步互斥锁（`O_EXCL` 原子创建，进程内队列 + 文件锁） | 同账本作用域 |
| `llm.json` | 已保存的大模型 Provider、API Key、启用状态和当前生效项 | CLI 与本地控制台共享 |

`scope = sha256(JSON.stringify([源平台, 源账号, 源选单, 目标平台, 目标账号, 'system']))` 前 32 位（`store.ts:scopeOf`）。
账号、平台或源选单任何一项变化都会换作用域，因此切换账号后缓存、账本、pending 记录天然不跨账号复用（不变量 I5）。
目标侧固定为 `'system'`：**写入永远走目标平台的系统「我喜欢」**，人工确认歌单只用于读取。

环境变量（除签名服务外都有默认值）：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `MUSICPILOT_STATE` | `<本目录>/state` | 状态目录 |
| `MUSICPILOT_SODA_BASE` | `https://api.qishui.com` | 汽水接口 |
| `MUSICPILOT_SODA_SEARCH_BASE` | 同上 | 汽水搜索接口（会去掉结尾 `/luna`） |
| `MUSICPILOT_NETEASE_BASE` | `http://127.0.0.1:3000` | 网易云本地桥 |
| `MUSICPILOT_QQ_BASE` | `http://127.0.0.1:3000` | QQ 本地桥 |
| `MUSICPILOT_TRUST_BRIDGE` | `warn` | 本地桥可信性：`warn` 告警 / `enforce` 无法确认即拒绝发凭证 / `off` 关闭 |
| `QISHUI_SIGNER_URL`、`QISHUI_SIGNER_TOKEN` | 空 | 汽水写请求签名服务；**缺失则拒绝写入**（只读预览不受影响） |
| `MUSICPILOT_SODA_REQUIRE_SIGNER` | `1` | 设为 `0` 才允许无签名写入（仅调试用） |
| `MUSICPILOT_SODA_PASSPORT_BRIDGE` | 空 | 汽水扫码改走本地桥（官方安全组件页面代发请求） |
| `MUSICPILOT_SODA_UA`、`MUSICPILOT_SODA_SEARCH_UA`、`MUSICPILOT_SODA_DURATION_UNIT` | 见 `platforms.ts` | 汽水 UA 与时长单位 |
| `MUSICPILOT_SELFTEST_REPORT` | `<目录>/selftest-report.json` | 自测报告输出路径 |
| `MUSICPILOT_LLM_BASE_URL` | 空 | 环境变量连接组的 Base URL（OpenAI-compatible Chat Completions，如 `https://api.openai.com/v1`） |
| `MUSICPILOT_LLM_API_KEY` | 空 | LLM 接口密钥 |
| `MUSICPILOT_LLM_MODEL` | 空 | LLM 模型名 |
| `MUSICPILOT_LLM_TIMEOUT_MS` | `20000` | 单次 LLM 请求超时 |
| `MUSICPILOT_LLM_MAX_RETRIES` | `1` | LLM 请求失败后的重试次数（不含首次） |
| `MUSICPILOT_SEARCH_DELAY_MS` | `700` | 两次目标搜索之间的最小间隔（离线自测设 `0`） |
| `MUSICPILOT_SEARCH_RETRY_LIMIT` | `3` | 目标搜索被限流（HTTP 405/429）时最多退避重试几次 |
| `MUSICPILOT_CHECKING_WINDOW_MS` | `120000` | 写入后缓存观察窗口：窗口内不累计第二次缺失 |

## 4. 扫码入口（三平台）

```bash
node cli.ts login soda       # 汽水音乐
node cli.ts login netease    # 网易云音乐
node cli.ts login qq         # QQ 音乐
```

终端直接打印二维码（图片型二维码同时给 data URL），并轮询到确认后把会话写入 `sessions/<平台>.json`。
网页入口：`http://127.0.0.1:8730/?login=<平台>`，或页面上的「扫码登录」按钮（`/api/login/start` + `/api/login/poll`）。
二维码过期返回 `expired`，重新执行 `login` 即可；会话失效（401）时 `node cli.ts status --probe` 会提示重新扫码。

### 4.1 汽水音乐（直连，无需本地桥）

- 取码：`GET /passport/web/get_qrcode/` 取得轮询 token，优先展示服务端返回的 `data.qrcode` PNG，否则按原样渲染官方 `data.qrcode_index_url`；不自行拼接扫码地址。
- 设备身份：`device_id` / `install_id` / `ms_token` / `verify_portrait_id` 首次生成后落盘到 `state/soda-device.json`（0600，原子写，文件锁串行），之后每次取码复用同一套。上游按 `device_id` 风控，每个二维码都换新身份会在扫码确认阶段被判 `error_code=7`。删除该文件即重新生成一套新身份。
- 落盘身份读回时**逐字段严格校验**（`device_id` 16 位、`install_id` 15 位且首位非 0；`ms_token` 必须是 88 位小写十六进制加 `==`；`verify_portrait_id` 必须是 8-4-4-4-11 位数字加 `.login`）。任何一项缺失、类型不对、截断或畸形（例如 20 个连字符加 `.login`）都**不原样复用**，而是重新生成一套并原子落盘。
- 原子写严格 0600：临时文件写完后、rename 之前**显式 chmod 0600**——临时文件若已存在（崩溃残留或被别处以更宽权限预建），`openSync` 的 mode 不生效，rename 会原样继承旧权限。权限为 0644 的正式文件会被重新写成 0600（身份照常复用）。
- 轮询：`POST /passport/web/check_qrconnect/`，表单里的 `is_frontier` 取自取码响应的 `data.is_frontier`（上游没给时按 `true`）。**仅当本轮请求成功、上游明确确认且取得有效会话 Cookie 时才算登录成功**。如上游要求确认跳转，直连模式逐跳校验官方 HTTPS 域名，不跨源转发汽水 Cookie；本地桥模式不在桥外重放跳转。确认后仍缺 Cookie 会明确报错，不再提示「等待扫码」。
- 确认跳转的终点可能根本没有网页：取码 / 轮询传的 `next` 与上游 libresoda 一致（`https://api.qishui.com`），这个地址本身返回 HTTP 404。因此**跳转链与终点响应头里的 `Set-Cookie` 都按域名规则收集**（同源跳接受 host-only、`Domain=qishui.com`、`Domain=api.qishui.com`；其它白名单跳只接受显式 `Domain=qishui.com` 且该跳自身在 `qishui.com` 域下，跨源 host-only 一律不进罐子），终点 4xx/5xx 也不例外。终点既非 2xx 也非重定向时，只要同源罐子里已有有效会话 Cookie（`sessionid` / `sessionid_ss` / `sid_guard` / `sid_tt`）就算登录成功并继续验号落盘；仍然没有才报「确认跳转返回 HTTP xxx」。白名单、HTTPS、无端口 / 无 userinfo 的校验不变：后续非白名单跳转即使罐子里已有会话也照样拒绝。`Set-Cookie` 属性按 RFC 6265 解析：属性名与等号两侧允许空白（`Domain = other.invalid` 必须被识别并整条作废，不得退化成 host-only）；多个 `Domain` 取最后一个，且必须域匹配下发它的那一跳，否则整条 Cookie 作废（所以 bff-pc 返回 `Domain=qishui.com; Domain=bff-pc.qishui.com` 不会进 api 罐子）；`Max-Age<=0`（含负数）或 `Expires` 早于当前时间是撤销，必须把该键从罐子里删除（302 先下发有效 `sessionid`、后续跳撤销后不得再当有效会话），`Max-Age` 优先于 `Expires`，非数字 `Max-Age` / 解析失败的 `Expires` 按 RFC 忽略该属性；撤销同样受域名规则约束，跨源 host-only 的撤销不会删掉 api 罐子里的会话。
- `error_code=7`：上游限流，按 `waiting` 处理并冷却 5 秒，**绝不当作失败**。上游在响应里给的 `retry_after_ms=60000` 只是提示；真按 60 秒冷却会把「扫码后确认」的窗口整段跳过，表现为一直卡在已扫码。冷却期内后端不向上游发请求，冷却结束后自动恢复轮询。
- 护照请求（取码 / 轮询 / 确认跳转）的 UA 为 `LunaPC/3.0.0(290101097)`；读写接口的 UA 仍是 `MUSICPILOT_SODA_UA` / `MUSICPILOT_SODA_SEARCH_UA`。
- `error_code=2046`：需要二次验证。**本版本未实现验证窗口**（如实说明）；可改用 `MUSICPILOT_SODA_PASSPORT_BRIDGE` 走本地桥签名页，或稍后重试。
- 其他非零 `error_code` → `failed`，仅显示错误码与安全摘要，不回显上游原始描述。

### 4.2 网易云音乐（依赖本地 api-enhanced 桥）

需要本机运行一个 api-enhanced 兼容服务（默认 `http://127.0.0.1:3000`），本项目按下列接口调用：

| 用途 | 接口 |
| --- | --- |
| 取 key | `GET /login/qr/key` → `data.unikey` |
| 取二维码 | `GET /login/qr/create?key=<unikey>&qrimg=true` → `data.qrimg`（PNG data URL，会校验 PNG 魔数） |
| 轮询 | `GET /login/qr/check?key=<unikey>`：`800` 过期 / `801` 等待 / `802` 已扫 / `803` 成功（必须拿到 `MUSIC_U`） |
| 账号 | `GET /user/account` |
| 收藏 | `GET /likelist`、`GET /song/detail` |
| 搜索 | `GET /cloudsearch` |
| 写入 | `POST /like`（`id`、`like=true`、`csrf_token`） |

可信性检查识别的仓库：`https://github.com/neteasecloudmusicapienhanced/api-enhanced`。

### 4.3 QQ 音乐（ptlogin2 直连取码 + 本地桥读写）

- 二维码由本项目 `qqr.ts` 直接生成与轮询（`ssl.ptlogin2.qq.com`，appid `716027609`，仅允许白名单主机，`hash33` 校验 qrsig）。
- 确认后把票据交给本地桥：`POST /api/qq/login/cookie {cookie}`；桥返回的 Cookie 存为 `bridgeCookie`。
- 其余读写全部走该桥：`GET /api/qq/login/status`、`GET /api/qq/playlist/tracks`、`GET /api/qq/search`、
  `GET /api/qq/playback/session`、`POST /api/qq/song/like`、`GET /api/qq/song/like/check`。
- 可信性检查识别的仓库：`https://github.com/yyyangshenghao/simple-music`。

### 4.4 真实联调前必须知道的边界（如实说明）

1. **网易云与 QQ 依赖各自本地桥**，本交付**不包含第三方桥代码**；请先自行启动桥（默认端口 3000），再用 `node cli.ts doctor` 确认可达。
2. **汽水写请求需要签名服务**（`QISHUI_SIGNER_URL`）。未配置时：`preview` 正常，`sync` 一律拒绝写入并说明原因。
3. 汽水 `error_code=2046`（二次验证）未实现。
4. 离线自测用本机仿真器覆盖全部协议与状态机，**不验证真实平台的当前风控与接口变更**；真实联调需主人扫码实测。
5. `MUSICPILOT_TRUST_BRIDGE=enforce` 时，若无法确认桥进程归属（`/proc` 归属 + 仓库标识），会**拒绝发送任何凭证**。

## 5. 汽水「我喜欢」来源判定（修复 cn.1 缺陷 #1）

**绝不**仅凭歌单名为「我喜欢」或 `is_favorite=true` 自动选中疑似自建歌单。

```bash
node cli.ts select soda --list                              # 只读列出本人歌单与疑似判据
node cli.ts select soda --confirm-system                    # 确认使用系统「我喜欢」
node cli.ts select soda --playlist <歌单ID> --confirm       # 人工核对后确认某个本人歌单
node cli.ts select soda --playlist <歌单ID> --confirm --i-verified   # 命中疑似判据时必须加
node cli.ts select soda --clear                             # 清除已确认的选单
```

- 系统判据：系统收藏接口 `/luna/pc/user/collection/mixed` 可用且包络成功（`soda-select.ts:probeSodaSystemFavorites`）。
- 疑似判据（`soda-select.ts:suspectReasons`）：名称命中 `我喜欢的|我的喜欢|我最爱|最爱|收藏夹|favorite|liked`，或带 `is_favorite=true`。
  命中即 `suspect=true`，**永远不会被自动选中**；人工确认必须显式 `--i-verified`。
- 系统判据不成立且没有有效人工确认 → 抛 `Failure`（`soda-select.ts:SELECT_REFUSAL`），**零写入中止**并提示二选一。
- 已确认歌单会记录身份指纹；名称或归属变化、或者歌单不在本人歌单中 → 拒绝继续（零写入）。
- 系统收藏与人工确认歌单落在**不同账本作用域**（`selectionKey`）。
- **人工确认歌单只用于读取；写入永远走目标平台的系统「我喜欢」。** 目标为汽水时，若系统收藏接口不可用，读取即失败并零写入。

## 6. 六向只读预览与单向增量同步（修复 cn.1 缺陷 #2）

```bash
node cli.ts directions                      # 六个方向
node cli.ts preview <源> <目标> [--json]    # 只读差异预览，零写入
node cli.ts preview-all [--json]            # 六个方向一次性只读预览
node cli.ts sync <源> <目标> --yes [--json] # 单向增量同步（只新增）；不带 --yes 只预览
node cli.ts preview <源> <目标> --only 123,456             # 只处理指定源曲目 ID（逗号分隔）
node cli.ts sync <源> <目标> --yes --only 123 --only 456   # 也可重复传参
```

`--only <sourceId>` 让 `preview` / `sync` 只针对指定的源曲目执行（可逗号分隔，也可重复传参），彻底避免单曲测试或精细同步时 `--search-limit N` 的次轮名额顺延误写下一首歌；传入未知源曲目 ID 直接报错且零写入。显式传入 `--only` 却解析不出任何有效 ID（例如 `--only ""` 或 `--only " , "`）同样直接报错退出且零写入，**绝不会放宽成全量同步**。

目标搜索默认带间隔 `MUSICPILOT_SEARCH_DELAY_MS=700`（防网易云 `/cloudsearch` 405「操作频繁」）；遇到 HTTP 405/429 自动指数退避重试（`MUSICPILOT_SEARCH_RETRY_LIMIT=3`），重试用尽即报错中止并在错误里说明限流原因与已完成进度，**绝不把限流当成空结果**。

六个方向：汽水↔网易云、汽水↔QQ、网易云↔QQ。计划条目状态：

| 状态 | 含义 |
| --- | --- |
| `present` | 目标平台已有，跳过 |
| `done` | 账本已确认写入过，跳过 |
| `ready` | 可新增 |
| `pending` | 写入结果不明，必须先回读确认 |
| `checking` | 已确认写入的曲目在目标列表首次查无：进入缓存观察期，不补写也不抑制；再次见到或独立回读命中立即恢复 `confirmed`，连续两次可靠缺失才转 `suppressed` |
| `suppressed` | 目标被用户手动移出，已抑制，不再补写 |
| `uncertain` | 需人工判断（缺艺人/时长、多个同名同艺人候选、同一目标被两首源曲目认领） |
| `unmatched` | 目标平台无此曲 |
| `unresolved` | 源曲目无法解析 |

退出码：`0` 成功；`1` 拒绝继续（`Failure`）；`2` 用法错误；`3` 同步中止（`report.aborted`）；`4` 鉴权失效（`AuthFailure`）。

### 6.1 LLM 候选分析与选曲（可选）

目标平台搜出多个同名/相近候选时，不再一律标 `uncertain` 跳过，而是把源曲目信息（歌名、艺人、专辑、时长、版本特征）与候选列表交给单模型 LLM 判断哪一版最匹配；规则对齐 NAS 部署版：**优先原专辑正式版，避开非对应的 Live / Remix / Instrumental / 翻唱 / 伴奏 / 合集**。

在本地控制台的「大模型选曲配置」卡片新增 Provider，可选用自定义、MiniMax 中国站、LM Studio 本地或 OpenAI 预设。填写 Base URL、服务提供的 Model ID 和 API Key（本地服务不要求鉴权时留空），选择生效 Provider、开启选曲并保存。「测试连通性」仅发一条合成消息，可先测试再保存；测试通过不代表模型能正确选曲。

保存后，使用同一状态目录的 CLI 和控制台在下一次预览或同步读取新配置，无需重启。密钥保存在本机 `llm.json`（POSIX 权限 `0600`），页面/API 只显示掩码；留空保留旧密钥。如需移除旧密钥，可删除该 Provider 后新建。远程服务建议使用 HTTPS；启用后，存疑曲目的元数据会发送给所选 Provider。

已启用且选有有效 Provider 的本地配置优先，完整或部分环境变量都不会覆盖它。只有本地配置不存在、未启用或没有有效生效项时，才回退到下面三项均已填写的环境变量配置。超时和重试次数随各自来源生效，不混用；两者都不可用时，存疑曲目不写入。

```bash
export MUSICPILOT_LLM_BASE_URL='https://api.openai.com/v1'   # OpenAI-compatible Chat Completions
export MUSICPILOT_LLM_API_KEY='sk-...'
export MUSICPILOT_LLM_MODEL='gpt-4o-mini'
# 可选：MUSICPILOT_LLM_TIMEOUT_MS（默认 20000）、MUSICPILOT_LLM_MAX_RETRIES（默认 1）
```

严格边界：LLM 只能从**真实搜到的候选列表**里选一个（`selectedId` 必须命中候选，编造 ID 一律拒绝）；未配置 LLM、LLM 判「无合适匹配」、请求失败 / 超时 / 401 或返回非法 JSON，全部安全降级为 `uncertain` 且**零写入**。

### 6.2 后台常驻监听、统一喜欢库与登录态保活

```bash
node cli.ts watch                                   # 常驻：每 300 秒巡检一轮
node cli.ts watch --interval 600 --platforms soda,netease,qq
node cli.ts watch --once --json                     # 跑一轮巡检后退出（自测 / cron / systemd）
node cli.ts watch --dry-run                         # 只巡检与出计划，零写入
node cli.ts library [--json]                        # 查看本地统一喜欢库统计与曲目
```

`watch` 每轮对**已登录且指定参与**的平台拉「我喜欢」，发现新增即向其余已登录且支持写入的平台跑增量同步（复用 `engine.ts` 全套能力与全部 I1–I5 保护）。任一平台会话失效（`AuthFailure`/401）或单平台临时异常时，**只暂停并告警该平台并提示重登，其余平台继续监听与同步**；退出码仍为 0（看 `report.platforms[].paused` 与 `alerts`）。SIGINT/SIGTERM 优雅收尾。

`state/library.json`（权限 0600，原子 rename 落盘）以用户为中心记录每首曲目的规范键、首次发现时间、来源平台与各平台映射状态（`present`/`synced`/`checking`/`suppressed`/`pending`/`uncertain`），每次 `sync` 与 `watch` 结束后原子更新。

保活：网易云每 `MUSICPILOT_KEEPALIVE_INTERVAL_MS`（默认 6 小时）调桥 `/login/refresh`，有新 Cookie 则原子更新会话并记 `lastRefreshedAt`；QQ 音乐上游桥**没有**续期端点，只做只读探活（`/api/qq/login/status`）并记 `lastVerifiedAt`；汽水只做低频轻量探活（防护照接口限流）。任何平台 401/失效一律标「已过期需重登」，在 `doctor`、`watch` 日志与本地网页状态中展示，**绝不把鉴权失效当成空列表**。

本地网页 `node cli.ts serve --port 8730` 的状态页额外展示本地喜欢库概要与各平台会话存活 / 上次保活时间。

## 7. 状态机不变量与实现位置（供 TLA+/TLC 建模）

| 不变量 | 落点 |
| --- | --- |
| **I1 永不重复写** | `ledger.ts:decideWrite`（`confirmed`/`suppressed` 一律 skip；无记录先落盘 `pending` 再返回 `write`）；**目标曲目维度索引** `ledger.ts:entriesByTarget` / `aliasBlocker`（任一源编号对同一 `targetKey` 已 `confirmed`/`suppressed` → 其他源编号一律 skip，**不得绕过**）；`engine.ts:buildPlan` 的 `claimed` 集合（同一目标候选只认领一次）；`ledger.ts:recordAttempt` 只允许 `pending` 且先落盘；**并发互斥** `store.ts:withScopeLock`（进程内队列 + `O_EXCL` 文件锁，拿锁后重新 `openLedger`）；`store.ts:acquireLock` **只删确认已死进程的锁**（`pidAlive(pid) === false`）或内容损坏且超时的锁，**持锁进程仍存活时绝不因超过 `LOCK_STALE_MS` 而删锁**（防时钟偏移/长同步下的双进程重复写） |
| **I2 不明状态绝不盲写** | `ledger.ts:decideWrite` 对 `pending` 只返回 `recover`/`gate`，并 `check` 目标凭据一致（**拒绝换版本**）；`engine.ts:runSync` pending 分支先 `target.has(entry.targetRef)` 回读：已收藏→`confirm`（不重发）；未收藏→按 `ledger.ts:canResend` 判定，两种情形严格区分：① **`attempts === 0`（从未发出过任何写请求）**：首次落盘 `pending` 后就崩溃，重启回读确认目标未收藏后**允许发出首次写入**（这不是重发）；② **`attempts >= 1`（已发出过写请求）**：**只有 `lastOutcome === 'rejected'`（明确未落库）且 `attempts < MAX_ATTEMPTS=2` 才允许用同一凭据重发一次**；任何结果未知（丢响应/超时/5xx、**200 `{}` 残缺包络**、**写后查号 401/`AuthFailure`**，`lastOutcome === 'unknown'`）**一律冻结 `pending` 待人工核对，绝不重发**；其他源编号命中同一目标的 `pending` 只回读不写 |
| **I3 只增不删 & 取消抑制** | 全程只有 `target.add`，没有任何删除/取消收藏调用；源取消喜欢只会让该曲不再出现在计划里；`ledger.ts:suppress`（要求 `confirmed`）+ `engine.ts` 的 `plan.suppressions` 落盘，`suppressed` 之后 `decideWrite` 永久 skip；**查无不再一次判死刑**：`ledger.ts:markChecking`（`confirmed` 首次查无 → `checking`，`misses=1` 并记 `checkingSince`）、`ledger.ts:bumpCheckingMiss`（观察窗口 `MUSICPILOT_CHECKING_WINDOW_MS` 过后按 ID 独立回读仍不在库 → `misses+1` 与达到 `CHECKING_MISS_LIMIT=2` 时的转 `suppressed` 合并为单次原子更新 + 单次落盘，磁盘绝不出现 `checking` 且 `misses>=2`）、`engine.ts` 锁内复核（必须仍是计划阶段那一轮 checking：`entry.checkingSince === expectedCheckingSince` 且窗口按同一时钟已过，否则放弃抑制、不累计缺失、零写入——防 ABA）、`ledger.ts:restoreConfirmed`（观察期内再次见到或回读命中 → 立即恢复 `confirmed` 并清零 `misses`）；TLA+ 对应 `formal/Sync.tla` 的 `FirstMiss` / `SeenAgain` / `ReadbackHit` / `ReadbackFail` / `SecondMiss` / `NoTransition` / `UserReadd`，`I3` 追加 `checking => misses=1`、`suppressed => misses>=2` |
| **I4 残缺快照/鉴权失效零写入** | `httpc.ts`：`401`/`403` → `AuthFailure`、空响应体拒绝当空列表；**三平台统一包络守卫** `adapters.ts:assertComplete`（`sodaEnvelope`/`neteaseEnvelope`/`qqEnvelope` 一律拒绝 `partial === true`、`success=false`、`error`、缺预期列表字段、空对象 `{}`）；汽水收藏分页游标重复、缺 `has_more`、声明还有更多却没有游标、出现重复曲目即抛 `Failure`（网易云/QQ 校验重复曲目）；**汽水系统喜欢探测遇 401/403/网络异常/空响应体判 `fatal` 并中止，绝不静默回退旧歌单**（`soda-select.ts:probeSodaSystemFavorites` / `resolveSodaSelection`）；`engine.ts:runSync` 写入前重查账号，任何异常 → `markAborted` 且不再发出写入；`ledger.ts:assertNoDestructiveEntry` 在 `buildPlan` 与 `sync` 打开账本后立即校验（出现未知/破坏性状态即中止，早于第一个写入请求） |
| **I5 换号与选单硬隔离** | `store.ts:scopeOf`/`ledgerFile`（源平台+源账号+源选单+目标平台+目标账号，任一变化即换作用域）；`engine.ts:assertSessionAccount`（会话账号与实际账号不符即中止）；`runSync` 写入前再次核对源/目标账号；**计划阶段期望账号透传** `adapters.ts:ExpectedAccounts` → `target.add`/`target.has`：发请求前取到的桥账号/会话与期望不一致立即 `AuthFailure` 中止零写入，写入后复核不一致按**结果未知**处理（保持 `pending`、不得记 `confirmed`）；`soda-select.ts` 未确认的疑似自建列表绝不自动选中 |

## 8. 离线回环自测

```bash
bash verify.sh          # 语法闸门 + 类型检查 + 离线回环自测 + 六向入口自检
node selftest.ts        # 只跑自测；报告写入 MUSICPILOT_SELFTEST_REPORT
```

只连本机 `127.0.0.1` 仿真器，**不碰真实账号、不写任何真实收藏**。当前结果：**52/52 场景通过，共 1833 项断言**。

自测的状态目录与真实环境彻底隔离：进程内（in-process）场景的状态目录被重定向到系统临时目录，子进程各自用场景独立的临时目录；整轮结束还有一道**状态目录隔离闸门**——外部 `MUSICPILOT_STATE` 与仓库默认 `state/` 下的 `soda-device.json` 一旦被改写即判失败（并写入报告的 `isolation` 字段）。因此只读副本（`chmod -R a-w`）也能跑通全部场景。

| 场景 | 覆盖 |
| --- | --- |
| 三平台六向只读差异预览 6/6 | 六个方向都出计划，预览写入 0 次、账本 0 个 |
| **汽水扫码设备身份持久化** | `state/soda-device.json` 权限 0600、只含四个身份字段（不写 token）；同一进程连续取码与跨进程重启都复用同一 `device_id`/`install_id`/`ms_token`/`verify_portrait_id`；`is_frontier` 按取码响应透传（缺字段回落 `true`）；护照 UA 为 `LunaPC/3.0.0(290101097)` |
| **落盘身份严格校验 + 原子写严格 0600** | 10 种非法落盘（`ms_token` 截断到 16 位、20 个连字符加 `.login`、位数不对、首位为 0、大写十六进制、缺字段、类型不对、数组、JSON 损坏）全部重建并原子落盘，非法值一个都不被原样复用；预建 0644 的 `.tmp` 与 0644 的正式文件最终都严格 0600（内容合法时只修权限、不重建）；生成器产出 200/200 通过严格校验 |
| **汽水确认跳转终点 404 不丢 sessionid** | 302 链上或终点响应头里下发 `sessionid` 时，终点 404 / 500 仍判登录成功并返回该 Cookie；终点 404 且全链无会话、只有相似 Cookie 名、跨源 host-only 同名 Cookie、非 `qishui.com` 域替 `qishui.com` 下发 Cookie 时一律拒绝；后续非白名单跳转即使罐子里已有会话也拒绝；白名单跳不向跨源发送汽水 Cookie；`next` 固定为 `https://api.qishui.com`（与 libresoda 口径一致）；`Set-Cookie` 属性按 RFC 6265 解析：`Max-Age<=0` / 已过期 `Expires` 视为撤销并删键（`Max-Age` 优先，非数字 / 解析失败按 RFC 忽略；302 先下发后撤销、只撤销 `sessionid` 仍有 `sid_tt` 时分别判失败 / 成功），`Domain` 允许等号两侧空白且必须域匹配下发跳、多个 `Domain` 取最后一个（bff-pc 返回 `Domain=qishui.com; Domain=bff-pc.qishui.com` 不进 api 罐子），跨源 host-only 的撤销不删 api 罐子里的会话 |
| **自测状态目录隔离** | 进程内场景写系统临时目录、子进程写场景独立临时目录；外部 `MUSICPILOT_STATE` 与仓库默认 `state/` 下的 `soda-device.json` 前后快照一致，整轮隔离闸门通过 |
| **汽水 `error_code=7` 冷却 5 秒** | 冷却期内不向上游发请求（3 次轮询只发 1 次），剩余时间递减；冷却结束后自动恢复轮询 |
| 汽水同名自建「我喜欢」歌单拦截 | 未确认零写入；疑似歌单需 `--i-verified`；改名后拒绝继续 |
| 首曲写入丢响应 → pending → 重启先回读再决定 | I1/I2；重启后零重发 |
| 写入结果未知（响应丢失/超时）→ 回读查无也不盲目重发 | I1/I2/I3；保持 `pending` 待人工核对 |
| 平台明确拒绝（确定未落库）→ 回读确认未收藏 → 同凭据重发一次 | I2；`lastOutcome === 'rejected'` 才允许重发 |
| 401、分页中断、残缺快照一律零写入 | I4；缺签名与写入 401 只留 `pending`、零生效写入 |
| 换号隔离 | I5；旧账本哈希不变、选单按账号隔离 |
| 源取消不删目标；目标被手动移出后 suppressed | I3 |
| 同一目标候选只写一次；歧义与信息不足存疑零写 | I1/I4 |
| 本地网页：二维码页、连接状态、六向预览只读、跨站拒绝、同步需确认 | 网页安全默认值 |
| CLI 安全默认值 | `sync` 不带 `--yes` 只预览；状态文件权限收紧 |
| **另一源编号指向同一目标曲目且处于 pending** | I1/I2；只回读、零写入、别名不得新建记录 |
| **另一源编号指向同一目标曲目且已被用户移出** | I3；抑制按目标曲目生效、零写入零请求 |
| **丢响应已落库 → 用户手动移出目标 → 重启回读查无** | I1/I3；不得重发（避免把用户删掉的曲目写回） |
| **两个并发 `sync` 同一作用域** | I1；进程内队列 + 文件锁，每首只写一次、合计写入 2 次 |
| **QQ / 汽水残缺包络（partial、空对象）** | I4；7 个组合全部中止，写入 0 次、账本 0 个 |
| **汽水系统喜欢探测 401/403/空响应** | I4；必须中止，绝不静默回退旧歌单 |
| **写入途中换号（QQ 写前、QQ/网易云/汽水 写后）** | I5；写前零写入中止，写后按结果未知保持 `pending` |
| **写请求已发出后的异常（200 `{}` 残缺确认 / 写后查号 401）** | I1/I2；三平台 6 个组合一律判结果未知：保持 `pending`、`lastOutcome === 'unknown'`、用户移出目标后重启也**零重发** |
| **活进程锁不得被超时强删** | I1；存活 pid 的旧锁（>10 分钟）必须拒绝进入，死 pid 的锁才能清理 |
| **`attempts === 0` 崩溃重启契约** | I2；首次落盘后从未发出请求，重启回读查无后允许首次写入；`attempts >= 1` 只有 `rejected` 才重发 |
| **LLM 候选分析与选曲（多候选 / 无匹配 / 401 / 超时 / 幻觉 ID / 非严格 JSON）** | 选中原专辑版才 `ready`；无匹配、401、超时、编造 ID、夹带垃圾文本或顶层非对象的输出 一律 `uncertain` 零写入 |
| **已写入曲目在目标列表查无** | I3；一次查无只进 `checking`，回读 / 再次见到恢复 `confirmed`，连续两次可靠缺失才 `suppressed`（`misses+1` 与转 `suppressed` 单次原子落盘） |
| **`--only` 精准同步** | 只处理指定源曲目 ID（逗号分隔 / 重复传参）；搜索上限不误写下一首；未知 ID 报错零写入 |
| **目标搜索限流（405/429）** | 指数退避重试后继续；重试用尽必须报错并零写入，不得当成空结果 |
| **计划快照过期（等锁期间已恢复 `confirmed`）** | I1/I3；锁内复核后放弃抑制，不累计缺失、零写入，报告不得误报抑制 |
| **`--only` 显式传入但无有效 ID** | 报错退出、零写入、零账本记录；绝不放宽成全量同步 |
| **ABA 跨轮 `checkingSince` + 单次原子落盘** | I1/I3；锁内复核必须核对 `checkingSince` 与观察窗口（跨轮或窗口未过一律不累计、不抑制、零写入）；`misses+1` 与转 `suppressed` 合并为单次原子更新 + 单次落盘，磁盘绝不出现 `checking` 且 `misses >= 2` |
| **`watch --once` 自动多向增量同步与不重复写** | 三个已登录平台一轮内 6 个方向全部同步、第二轮零写入零尝试；第三轮单平台新增只向其余平台各写一次 |
| **`state/library.json` 原子落盘与跨平台映射** | 权限 0600、无临时文件残留、规范键与来源平台、三平台映射状态正确、重复同步不新增记录 |
| **网易云 `/login/refresh` 会话刷新持久化** | 每轮刷新一次并写入新 Cookie + `lastRefreshedAt`；间隔未到跳过；QQ/汽水只探活不改 Cookie |
| **单平台 401 失效不阻塞其他平台** | 网易云整站 401 → 该平台暂停并提示重登、其余平台照常双向同步、失效平台绝不落成空列表（`library` 中该平台映射为 0）、`doctor` 标过期 |
| **目标平台首轮 503 → 只跳过该方向 → 恢复后补齐** | 503 不得提示重登、不得标 expired；涉及该平台的方向一律 `skipped` 且**不推进方向游标**；恢复后即使源端本轮零新增也必须补齐漏掉的曲目，且不重复写；补齐后零写入零请求 |
| **`--dry-run` 不污染状态** | 预览轮零写入零请求、不创建 `state/library.json`、不推进「已见」与方向游标、如实列出各方向待同步缺口（`planned`）；随后正式执行必须真的写入；再次预览不改已落盘的库 |
| **只有 `/cloudsearch` 401 的精准隔离** | 只标记并暂停网易云（会话 `expired` + 原因，`doctor` 可见），汽水 ↔ QQ 照常同步，网易云侧零写入，绝不连坐 |
| **只有 `/like` 401 的精准隔离** | 同上，且被拒的写入**只发出 1 次**、不重发；其余方向照常完成 |
| **保活账号不匹配** | 刷新后的新 Cookie 先在内存验号；账号不匹配时**原 Cookie 不变、`lastRefreshedAt` 不推进**，只标过期；其余平台不被连坐 |
| **网页手动 sync 更新 `state/library.json`** | `POST /api/sync` 成功后原子落盘（0600），平台映射为 `synced` 且带目标曲目 ID，响应带库摘要，CLI `library` 看到同一份库；重复触发不重复记账 |
| **保活刷新期间并发新登录（会话 CAS）** | 阻塞验号期间会话文件被换成新账号：落盘前在文件锁内重读比对，放弃旧刷新写入——新会话的 Cookie / 账号不被覆盖、`lastRefreshedAt` 不推进、不误标过期 |
| **`watch --dry-run` 严格 100% 只读** | 不调 `/login/refresh`、不改写任何会话文件、遇到 401 也不落盘 `expired`（只在预览里提示）；随后正式执行才刷新并落盘过期标记 |
| **换目标账号必须补齐** | `state/library.json` 按（平台 + 账号）维度判断覆盖：换到空账号后自动视为未覆盖，搜索与写入都真的发生，库记录更新为新账号 |
| **`/like` 401 明确拒写不阻塞重登** | 记 `rejected` 且库里不在目标端留 `pending`；重登后先回读再用同一凭据补写 1 首 |
| **并发同步合并 `state/library.json`** | 文件锁内重读合并（read-modify-write）+ 0600 原子 rename：两个并发方向各自写入的映射都保留，零丢失、零临时文件残留 |
| **写前 / 写后验号 401 保留平台归属** | 错误携带平台标识，Watch 精准标记该平台 `expired` 且不连坐；账本语义不变（写前 `rejected` 零写入、写后 `unknown` 不重发） |

## 9. 校验、CI 与发版

仓库内**不再保留手工冻结清单**（原根目录 `SHA256SUMS` 已删除）；完整性由 Git commit / tag 与 Release 产物承担。

```bash
npm ci
npx tsc --noEmit        # 类型检查
bash verify.sh          # 语法闸门 + 类型检查 + 52 场景自测 + 六向入口自检 + 仓库自检
```

- **CI**（`.github/workflows/ci.yml`，PR 与 `main` push 自动触发）：
  - job `verify`（Node 24）：`npm ci` → `npx tsc --noEmit` → `bash verify.sh`（52 场景 / 1833 断言 + 六向预览 + 状态目录隔离闸门）。
  - job `formal-tla`（Temurin 21 + `tla2tools.jar` v1.7.4，SHA256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`）：在 `formal/` 跑三条核心配置——`Sync-ci.cfg`（strict-hypothesis / 常规上游，校验 I2 I3 I4 I5）、`Race-ci-web.cfg`（web 单进程，校验 Reopen + I1）、`Race-ci-published.cfg`（published 正常锁，校验 Reopen + I1），均须 0 违例；单 worker 全图合计约 3 秒，故每次 PR 必跑。
  - 完整图 `Sync.cfg` / `Race.cfg` 的 `I1`、`I2Contract` 为已知基线违例，只用于人工复验，不作为 CI 门禁。
- **发版**（`.github/workflows/release.yml`，推送 `v*` tag 触发）：复跑 `npm ci` + `tsc --noEmit` + `verify.sh`，打包排除 `.git` / `node_modules` / `state` / `selftest-report.json` 的源码压缩包并生成 `SHA256SUMS`，发布 GitHub Release。
- 贡献流程（禁止直推 `main`、分支开发、本地自测、PR、CI 绿灯、独立验收、合并、打 tag）见 `CONTRIBUTING.md`；凭证与私密数据规范见 `SECURITY.md`。

## 10. 文件职责

| 文件 | 职责 |
| --- | --- |
| `core.ts` | 平台枚举、六向常量、`Failure`/`check` |
| `store.ts` | 状态目录、原子写入、权限、账本作用域、**同一作用域同步互斥锁** |
| `httpc.ts` | HTTP 客户端：Cookie 罐、401→`AuthFailure`、4xx→`RejectedFailure`（明确未执行）、空响应守卫、签名钩子 |
| `platforms.ts` | 三平台基址、汽水参数与签名、本地桥可信性检查 |
| `qqr.ts` | QQ ptlogin2 二维码生成与轮询（主机白名单、`hash33`） |
| `qrcode.ts` | 纯本地二维码编码与 SVG/终端渲染 |
| `login.ts` | 三平台扫码：取码、轮询、会话保存与读取 |
| `adapters.ts` | 三平台适配器：账号、收藏快照、搜索、写入、是否已收藏 |
| `soda-select.ts` | 汽水「我喜欢」来源判定、疑似判据、人工确认与指纹 |
| `ledger.ts` | 写入账本状态机（`pending`/`confirmed`/`checking`/`suppressed`） |
| `llm-config.ts` | 大模型多 Provider 配置持久化、脱敏及环境变量优先级 |
| `matcher.ts` | LLM 连通性探针及候选分析与选曲（OpenAI-compatible Chat Completions；只能从真实候选中选一个，未配置 / 失败 / 非法 ID 一律降级 `uncertain` 零写入） |
| `engine.ts` | 计划生成（只读）与单向增量同步 |
| `watch.ts` | 后台常驻多平台监听：巡检、增量同步编排、单平台隔离、优雅退出 |
| `library.ts` | 统一本地用户喜欢库 `state/library.json`（原子落盘、跨平台映射、统计） |
| `keepalive.ts` | 三平台登录态保活：网易云 `/login/refresh` 续期、QQ / 汽水只读探活、过期标记 |
| `server.ts` | 本地网页与只读/确认接口（仅 `127.0.0.1`） |
| `cli.ts` | 命令行入口 |
| `emulators.ts` | 离线自测用的三平台仿真器与故障注入 |
| `selftest.ts` | 离线回环自测 |
| `verify.sh` | 一键自测脚本 |
