# AGENTS.md

这份文件只回答一个问题：历史上反复踩过的坑，靠什么机制保证不再犯。

改代码前先看对应那一行；新增或改动强制机制时，同步更新本表。表里的实现位置若与代码不符，以代码为准，并立刻修本表。

## 规则对照表

| # | 反复踩的坑 | 硬规则 | 强制执行机制 |
| --- | --- | --- | --- |
| 1 | 汽水登录协议靠猜：每个二维码换一套设备身份、扫码冷却照抄上游 60 秒、把 302/404 当失败、Cookie 乱收 | 按真实上游契约仿真：设备身份跨码跨重启复用；限流只冷却 5 秒；确认跳转链上每一跳都按域名规则收 `Set-Cookie`（终点非 2xx 也收），Cookie 按 RFC 6265 解析 | 实现：`src/platforms/platforms.ts` 的 `SodaDeviceIdentity` / `newSodaDeviceIdentity()` / `isSodaDeviceIdentity()`；`src/platforms/login.ts` 的 `sodaDeviceFile()`（`state/soda-device.json`，0600 原子写）、`loadSodaDeviceIdentity()`（`withScopeLock('soda-device')` 串行，权限被改宽时按 0600 重写）、`SODA_RATE_LIMIT_COOLDOWN_MS = 5_000`、`parseSodaSetCookie()` / `sodaDomainMatches()` / `sodaCookieAllowed()` / `finishSodaRedirect()`。契约场景（`bash verify.sh` 必跑）：`soda-device-identity`、`soda-qr-protocol`、`soda-rate-limit-cooldown`、`keepalive-concurrent-login-cas` |
| 2 | 写后未知被记成「明确被拒」，下一轮重发把用户已移出的曲目写回去；两个来源各写各的，同一目标曲目被写两次 | 结果未知的写入永不重发。任何来源对同一目标曲目还有未结 pending 时，另一来源一律不发第二次写——本来源自己那次是「明确未落库」也一样 | 类型层：`src/platforms/adapters.ts` 的 `WriteOutcome`（`confirmed` / `not_sent_rejected` / `sent_unknown`）与 `writeFailureOutcome()`；`src/core/ledger.ts` 的 `markRejected(ledger, sourceId, outcome: NotSentRejected)` 只接受 `not_sent_rejected`，`sent_unknown` 在编译期就传不进去。运行时：`src/core/ledger.ts` 的 `crossLedgerBlockers()` + `src/core/engine.ts` 三处门禁（计划阶段候选、锁内写前复核、重发路径）+ 目标级锁 `src/core/engine.ts` 的 `acquireScopeLock(scopeOf(['target-write', 目标平台, 目标账号]))`（锁内整段原子：跨源扫描 → 发布 pending → 写请求 → 写后结账；加锁顺序固定「作用域锁 → 目标锁」）。锁内写前复核有两道：跨源未结 pending（`crossLedgerBlockers()`）与「本轮期间新增的 confirmed」（`src/core/ledger.ts` 的 `crossLedgerConfirmations()`，以 `plan.targetSnapshotStartedAt`（发起目标快照读取之前）为界——读完空快照之后才由并发来源完成的确认一律算本轮新增；历史上早已确认、之后被用户移出的曲目仍允许按计划补写，绝不误拦）。模型门禁：`formal/Sync.tla` 的 `I6`（`~(peer.pending /\ x.sent)`）与三条动作断言 `NoBeginUnderPeer` / `NoRecordUnderPeer` / `NoSendUnderPeer`（`PeerRace` 允许对方 pending 在本来源发包前出现，三处 `~peer.pending` 门禁都承重：只删掉任意一处 TLC 必报违例），`formal/Sync-ci.cfg`（CI job `formal-tla`）。自测：`unknown-outcome-no-resend`、`definite-rejection-resend`、`cross-source-unknown-no-resend`、`cross-source-resend-blocked`、`cross-source-concurrent-write`（双 CLI 并发 + 账本落盘屏障；同时覆盖「A 停在 pending」与「A 正常 confirmed」两种结局，均断言整轮只发 1 次写入）、`cross-source-snapshot-gap`（双屏障：B 停在「读完空目标快照、正要开自己账本」，A 随后写入并确认，B 锁内按快照起点判定为本轮新增、零写入） |
| 3 | 状态文件并发「读—改—写」互相覆盖；临时文件权限没管，rename 之后留下 0644 的凭据 | 状态文件一律在作用域锁内重读—改—原子写，落盘权限严格 0600 | `src/core/store.ts` 的 `withScopeLock()`（进程内队列 + 跨进程文件锁；拿锁后调用方必须重新 `openLedger`）与 `acquireScopeLock()`（同一套锁，返回释放句柄）、`saveJson()`（临时文件 → fsync → rename 前 `chmodSync(mode)` → rename）、`fileMode()`；`src/watch/library.ts` 的锁内读—改—写；`src/watch/watch-cursor.ts` 的 `saveCursors()`（`withScopeLock(scopeOf(['watch-cursors']))` 内重读合并 + 0600，不许整本覆写）；`src/platforms/soda-select.ts` 的 `saveSodaSelection()` / `clearSodaSelection()`（`withScopeLock(scopeOf(['soda-selection']))` 内落盘 `state/selections/soda.json`）；`src/core/llm-config.ts` 的 `saveLlmConfig()`（`withScopeLock(scopeOf(['llm-config']))` 内读—改—写 `state/llm.json` + 0600 原子写）。状态写入口审计结论：全部持久 JSON 状态文件（ledgers / library / sessions / soda-device / watch-cursors / soda-selection / llm）均持锁落盘——`src/core/ledger.ts`（写阶段在作用域锁 + 目标锁内）、`src/watch/library.ts`、`src/platforms/login.ts`（`patchSessionCas()` / `saveSession()` / `loadSodaDeviceIdentity()`）、`src/watch/watch-cursor.ts`、`src/platforms/soda-select.ts`、`src/core/llm-config.ts` 没有裸写；新增状态文件写入口时必须同样持锁。例外：`src/cli.ts` 生成的 `state/qr/*.png` 为一次性临时二维码预览图，不在持久状态范围。自测：`concurrent-sync-mutex`、`library-concurrent-merge`（0600 + 零丢失）、`watch-cursor-concurrent-merge`（游标 0600 + 两路并发零丢失）、`library-ledger`（0600）、`netease-keepalive-refresh`（会话 0600）、`llm-console-config`（配置 0600 + 状态目录 0700）、`soda-device-identity`（0600 回归） |
| 4 | 收藏读接口命中本地桥 2 分钟 apicache，读到旧列表，误判「查无」→ 误抑制或误写 | 「我喜欢」相关读一律防缓存；同毫秒并发也要拿到不同 timestamp；歌单与 likelist 交叉确认，`/user/playlist` 声明的 trackCount 不当完整性判据 | `src/platforms/adapters.ts` 的 `private freshGet()`（唯一 `timestamp` + `x-apicache-force-fetch: true`）与模块级单调 `freshTimestamp()`（`max(当前毫秒, 上次 + 1)`）；`/user/playlist`（specialType=5）+ `/playlist/track/all` 交叉确认。自测：`netease-fresh-read-cache-bust`、`netease-fresh-timestamp-unique`、`netease-likelist-stale-crosscheck`、`netease-playlist-fail-closed`、`netease-playlist-paging` |

| 5 | 一键启动或收尾时重复拉桥、误杀已有外部桥，或把凭证送给仅仅能探活的端口 | 复用健康回环桥；仅向有归属记录且当前身份仍匹配的托管进程发信号；启动器只清理自己本次新增的桥；探活不代替凭证信任检查 | `scripts/bridges.mjs` 的 `ensureBridges()` / `owned()` / `stopStarted()`（逐桥逐端口独立 PID 文件，校验记录端口、`/proc` 进程身份及 `HOST` / `PORT`）；`scripts/start.mjs` 的退出清理与 `MUSICPILOT_TRUST_BRIDGE=enforce`；`tests/bridges.test.mjs` 经 `bash verify.sh` 离线验证复用、启停、PID 冲突、跨端口误停与失败回滚 |

## 改代码时的自检

- 动写入结果：只能返回 `WriteOutcome` 的三种 `kind` 之一，`src/core/engine.ts` 的 `switch` 要覆盖全部分支；`sent_unknown` 分支里不允许出现 `markRejected`。
- 动任何写目标收藏的路径：确认三处跨来源门禁与目标级锁都还在（锁键只按目标平台 + 目标账号，不含来源；顺序「作用域锁 → 目标锁」）；改了 `formal/Sync.tla` 就跑三条 TLC 配置（`Sync-ci`、`Race-ci-web`、`Race-ci-published`），并做一次变异验证——回退关键逻辑后 TLC 必须报违例（跨源门禁要逐处删 `~peer.pending` 验证）。
- 动 `src/core/store.ts` / `src/watch/library.ts` / `src/watch/watch-cursor.ts` / `src/platforms/soda-select.ts` / `src/core/llm-config.ts`：落盘走 `saveJson()`，读改写在 `withScopeLock()` 内；游标只许锁内重读合并，不许整本覆写；新增任何状态文件写入口，先确认它在某个 `withScopeLock()` 内落盘，并同步更新规则 3 的审计清单。
- 动收藏读：走 `freshGet()`，并补一条防缓存自测。
- 提交前：`npm run typecheck` 与 `bash verify.sh` 全绿（后者也验证构建与 `dist/cli.js`）。

## 不要做

- 不要为了让测试通过而放宽门禁，或把 `sent_unknown` 降级成 `not_sent_rejected`。
- 不要绕过 `withScopeLock` 直接读写 `state/` 下的文件（含 `watch-cursors.json`：不许整本覆写；`selections/soda.json`：只许走已持锁的 `saveSodaSelection()` / `clearSodaSelection()`，不许裸 `saveJson`；`llm.json`：只许走已持锁的 `saveLlmConfig()`，不许裸写）；`state/qr/*.png` 是 `src/cli.ts` 生成的一次性临时二维码预览图，不受本条约束；不要在持目标锁时再取作用域锁（会死锁）。
- 不要把 `dist/`、`state/`、`.env`、`*.jar`、`selftest-report.json` 纳入 Git（`verify.sh` 第 5 步会拦）。
