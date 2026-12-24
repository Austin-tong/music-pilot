---
name: verify-music-pilot-formal
description: Music Pilot 收藏同步的账本、别名、重启回读、选单、账号、包络或并发锁路径变化时，复验真实 CLI/Web 离线行为和 TLA+ 安全不变量。
---

# Music Pilot 收藏安全复验

基线 **0.2.3-cn.4**，正式 Git 仓库 `/home/tonry/projects/music-pilot`（远程 `https://github.com/Austin-tong/music-pilot`），基线 commit `main@22e3873`（`feat: Music Pilot 0.2.3-cn.4 (soda/netease/qq favorites sync + TLA+ models)`）。仓库内**不再保留手工冻结清单**（根目录 `SHA256SUMS` 已删除），版本与完整性由 Git commit / tag 与 Release 产物 `SHA256SUMS` 承担。前版冻结包（cn.3 `/home/tonry/MusicPilot-cn3.4811dd1b`，`SHA256SUMS` SHA256 `559eccda8acd61c8a71d29c4375ad7206b799c6738b5df5736013ba20bd62611`；cn.2 摘要 `8997732941c00877850db1847eb2c940f35df3b5738d61298513d9fa73a08111`）仅作历史对照，引入 commit 以 Git 历史为准，不再从冻结差异推断。历史验收包里的 `old/` 保留前版模型和 cfg，原样重跑见 `evidence/old-*.log`。在本仓库工作副本（或新的独立验收包根）执行，禁止在只读冻结根直接运行自测。

1. 运行本仓库完整校验 `npm run verify`（含类型检查与构建；仅跑回环用 `node tests/selftest.ts`，报告路径可设 `MUSICPILOT_SELFTEST_REPORT`；不加 -O）；历史冻结验收包仍用 `python3 verify.py`（同版搬迁可设 SOURCE）。依赖 Linux `unshare -Urn`、ip、bash、sha256sum、Node 24.24.0、依赖（`npm ci` 重建）、Java、TLC 2.19 / tla2tools.jar 1.7.4（SHA256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`，本机缓存 `/home/tonry/.local/share/tla/tla2tools.jar`）。CI 门禁为 `formal/` 下三条核心配置：`Sync-ci.cfg`（strict-hypothesis / 常规上游，I2 I3 I4 I5）、`Race-ci-web.cfg`（web 单进程，Reopen）、`Race-ci-published.cfg`（published 正常锁，Reopen），均须 0 违例；完整图 `Sync.cfg` / `Race.cfg` 的 I1、I2Contract 为已知基线违例，只作人工复验。隔离失效即停。每次开头打印新结果目录，最终应明确报 **ISSUES** 并退出 1；任何其他错误均需复核。不要把 CLI harness 退出 0 理解为没有缺陷：它断言的是本版真实结果。
2. 对齐证据：`Sync.log`、`Race.log` 为单 worker BFS `-continue` 全图，队列归零；`I1.log`、`post401.log`、`I2Contract.log`、`race-short.log` 是原始最短路径。`remaining.log` 单独验证原 I2、I3、I4、I5。`bash offline issues` 回归原 11 例，`bash offline basic` 覆盖六向/重启等，`bash offline web` 检查 8730 监听、三家假取码及并发。`bash offline extra` 重放新增边界，`bash offline trace` 以 `steps.mjs` 调度两个 CLI、第二时钟 +601s，逐步核对并发 23 步；两者均为本地假服务。`guard.mjs` 阻止 CLI 请求非仿真地址，QQ 取码改送回环，崩溃样例在真实首次 pending rename 后退出；不推断真机服务行为。
3. 结合 pstack-statechart：`bash charts` 以随包 jar 在独立命名空间生成新目录，默认工具 `~/.agents/skills/pstack-statechart/scripts/statechart`，可设 STATECHART。使用随包 `evidence/*.cfg`，若改模型，先同步本次 cfg。逐步核对 `*/graph/report.md` 与 `chart.mmd`。Sync/Race 全图均超 500 状态，仅画违例路径；fresh 是不发生超龄的通过对照；ordinary 超预算无图。视图仅合并同名阶段，无主动删除路径，编号报告保留细节。
4. 判断标准：完整图 Sync I1 失败，原 I2（专门回读及原凭据）成立，新增 I2Contract（README.md:178 只允许确知未执行的拒绝后重发）失败，I3–I5 成立；Race I1 失败。`ordinary` 排除残缺成功应答、写后鉴权失败及登记后崩溃，`fresh` 排除活锁超龄，仅用于变异对照，不可代替完整图。脚本只在临时副本分别移除锁、别名门禁和 QQ 两次写前账号断言，以手工对应的模型开关检查 I1、I2、I5，同跑真实 TS，逐次还原重验 SHA；末尾完整图须重现原缺陷，对照图须复绿。

## 源码映射与边界

- `Source/ReadTarget/Incomplete/HardFailure`：src/core/engine.ts:110–185、src/platforms/adapters.ts:61–109,176–235,299–326,404–435、src/platforms/httpc.ts:177–212。三端 partial、空对象、分页及读异常合并到中止出口。`Unverified/Verified/ProbeFails/Absent1001/ReadPlaylist`：src/platforms/soda-select.ts:138–219 仅明确 1001 可走已核验选择；fatal 中止。疑似歌单确认与恢复分离。
- `Classify/SearchUnique/Begin/Recover/Has/Resend`：src/core/engine.ts:196–298,394–524、src/core/ledger.ts:98–204、src/platforms/adapters.ts:492–502。别名按目标 ID 先查 pending 再查 suppressed/confirmed；对应原始引用门禁。`CrashAfterBegin` 是 src/core/ledger.ts:165–166 发布后、184–194 登记次数前中断；结果 none 和 rejected 均可重试，unknown 禁止；前者与 README.md:178 不符。`Suppress/CancelSource/UserRemove` 及 `Confirm` 对应计划抑制与 src/core/ledger.ts:218–238，用户独立操作不算产品删除。
- `RecheckTarget/RecheckSource/BridgeSwitch/AddAccount/PlaybackSession/RecheckToken/Send/Apply/Ack/PostOk/PostChanged`：src/core/engine.ts:351–393、src/platforms/adapters.ts:24–30,457–490。`Drop/LoseResponse` 为 UncertainFailure；`Refused` 为写本身被拒。`MalformedAck` 及 `PostAuthFailure` 则是已生效后 QQ 返回 HTTP 200 空对象或写后复查 401，误走 `MarkRejected`（src/core/engine.ts:465–471,529–541、src/core/ledger.ts:207–215），导致重启查无再次写入。`permit` 记录真实拒绝，独立于本地标签。`ChangeLogin` 表示另一本空账本，旧账本保留由 HTTP 回放核对。
- `Race`：src/core/engine.ts:351–364,384–387,484–528、src/core/store.ts:75–186、src/server.ts 的并发同步入口。两个相同 ready 计划，Web 进程内排队，CLI 文件独占、开账、复核、登记、发出、生效、确认、释放独立。`AgeOut` 概括活 PID 仍因年龄超过 600000ms 被删除（src/core/store.ts:131,143）。`Timeout` 为竞争超时拒绝；不证明公平性。
- 有界检查：一首 QQ 目标、最多两源编号、两账号、三轮、每条两次尝试。别名切片到首项，后续源 ID 用 HTTP 补测。成功只读前缀、重复同值落盘折叠；稳定文件系统，不证明断电、任意进程数量、无界重试、真实桥、扫码与平台语义。原 I1–I5 未削弱。维护时先跑旧版，对照冻结差异逐项更新守卫、I/O 与落盘点，真实反例保留并回放；只在核对和复跑完成后推进基线。
