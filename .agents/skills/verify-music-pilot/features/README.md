# verify-music-pilot 功能地图

Music Pilot（`musicpilot-cli`）的真机端到端验收地图。每个文件对应一项用户核心能力，写清用户可见行为、源码入口、前置条件、精确验证命令与观察点、证据落盘路径、复原步骤。

## 基线前置（每个 run 都要满足）

1. `run 01-doctor.txt bash .agents/skills/verify-music-pilot/bin/doctor.sh`（要写入就加 `--require-write`，不满足即非零退出）：结论须为 `可驱动只读` 或 `可驱动只读+写入`；`run` 会把真实退出码写进证据，**不要**用 `| tee` 落盘。
2. 桥与控制台按 `../SKILL.md` 的 Launch 启动，**真实 node 的 PID 记在 `$RUN_DIR/pids`，同时把期望命令行片段记在 `$RUN_DIR/pids.cmdline`**（收尾只杀经 cmdline 校验的进程）。
3. 凭证与基线按 `pre-check.md` 准备：`cred_netease_cookie` / `cred_netease_uid` / `cred_qq_account_id` / `cred_qq_account_token` / `cred_netease_liked_pid` 只读抽取到环境变量；网易云「喜欢的音乐」按**分页读到空页 + 去重**取完整 ID 列表，QQ 读 `qq-liked:201`；结果写 `$RUN_DIR/baseline.md`。
4. `bash .agents/skills/verify-music-pilot/bin/state-backup.sh "$RUN_DIR"` 已完成（产物 `$RUN_DIR/state-backup/` + 清单 + `state-meta.json`）。
5. 需要真实写入的功能已拿到明确授权（授权来源写进 `$RUN_DIR/00-authorization.txt`）。`ready=0` 不能当授权。

## 驱动约定

- **首选 CLI**：`node src/cli.ts … --json`，输出可落证据；页面行为用控制台 HTTP 接口复核，确需看渲染再用真实浏览器截图。
- **环境变量固定**：`MUSICPILOT_NETEASE_BASE=http://127.0.0.1:3000`、`MUSICPILOT_QQ_BASE=http://127.0.0.1:3300`、`MUSICPILOT_TRUST_BRIDGE=enforce`；curl 打本机一律 `--noproxy '*'`。
- **只读优先**：先跑只读路径（`status --probe`、`preview`、`watch --dry-run`），确认判据成立后再决定要不要写入。
- **写入必授权、必复原**：写入前确认授权，写入后立刻按 `features/restore.md` 复原（多曲、跨方向逐首删并回读），并在报告里给出复原结果。
- **退出码要看真的**：`cmd | tee` 会把退出码变成 0。判据命令统一用 `pre-check.md` 的 `run` / `save_json`（两者都先落临时文件再取退出码，不依赖 `pipefail`）；确需 `tee` 时先 `set -o pipefail`，或先落临时文件再核对退出码。
- **先脱敏再落盘**：平台响应一律过 `redact` 再写证据文件，不要先 `tee` 原始响应再事后删。
- **证据**：全部落 `$MUSICPILOT_VERIFY_EVIDENCE/<run-id>/`（仓库外），按 `<序号>-<步骤>.<ext>` 命名；不落 Cookie / token / API Key / 会话原文。
- **收尾顺序固定**：驱动与复原证据全部落盘 → `bin/evidence.sh "$RUN_DIR"` 固化清单 → `bin/cleanup.sh "$RUN_DIR"` 清场。
- **结论口径**：每个功能给 `clean` / `changed` / `blocked` 之一，附证据路径与复现命令。

## 证明与跳过

- **证明**：每条断言都要有证据文件（命令输出、JSON、回读结果、截图）+ 判据。判据优先用平台侧可回读事实（曲目在不在「我喜欢」、条数变化）和落盘状态（账本 `state`、`library.json` 摘要、游标），不用「日志看起来正常」。
- **跳过**：任何功能被跳过都要写明原因与解除条件（如「汽水写入：缺 `QISHUI_SIGNER_URL`，需签名服务」）。被跳过的功能结论是 `blocked`，不是 `clean`。
- **部分通过**：只读部分通过、写入部分被授权挡住的，写清两段结论，不要合并成一个 `clean`。

## Feature entry contract

每份功能文件固定四个 H2，按此顺序，不增删：

1. `## Sub-features` —— 该能力拆出的可独立验收点，每条给用户可见行为 + 源码入口（`文件.ts:函数`）。
2. `## How to get to it (user POV)` —— 用户从哪进入（命令 / 页面 / 接口），看到什么。
3. `## Driving it with Music Pilot CLI 与本地控制台接口` —— 以 `Preconditions:` 开头，依次给 `驱动命令`、`观察点`、`证据`、`复原`。
4. `## Gotchas` —— 会让人误判或误伤环境的坑。

新增功能时：在本 README 的表格里登记一行，按同样四节写文件，并在 `../SKILL.md` 的功能地图同步。

## 易错口径速查

| 口径 | 正确说法 | 源码 |
| --- | --- | --- |
| 账本文件名 | `state/ledgers/<scope>.json`，`scope` 是 32 位 sha256（**不是** `<源>2<目标>.json`），从 `--json` 输出的 `plan.scope` 取 | `src/core/store.ts:52-57`、`src/core/engine.ts:342` |
| 目标平台 ID | 计划条目 `item.target.id`（写入引用 `item.ref.id`，QQ 另有 `ref.qqId`/`songType`）；账本 `entry.targetRef.id`；喜欢库 `tracks[].platforms.<平台>.trackId`。**没有 `targetId` 字段** | `src/core/engine.ts`、`src/core/ledger.ts:254`、`src/watch/library.ts:26-55` |
| `report.written` | 是**源**曲目 ID，不是目标 ID | `src/core/engine.ts:896`/`983` |
| 零候选 | `unmatched`；同名多候选才是 `uncertain` | `src/core/engine.ts:578` |
| 网页同步 | `POST /api/sync` 只有 `confirm`/`from`/`to`/`searchLimit`，**不支持 `--only`**；单曲验收只能走 CLI | `src/server.ts:286-297` |
| `status --probe` | 只在本次输出写 `row.note`，**不落盘 `expired`** | `src/cli.ts:155-192` |
| 抑制后账本 | 转 `suppressed` 时 `checkingSince` 被清除 | `src/core/ledger.ts:465` |
| 游标推进 | 按**已决项**推进（`unmatched`/`uncertain` 也算已决）；只有 `budgetSkipped`/`unresolved`/`blocked` 不记入；`aborted` 与账号漂移整方向不推进；全已覆盖 `skipped` 不动游标 | `src/watch/watch.ts:307-357`、`src/core/engine.ts:1024-1028` |
| QQ 喜欢列表 | 固定 ID `qq-liked:201` | `src/platforms/adapters.ts:651` |
| 网易云歌单 ID | 动态发现：`/user/playlist` 里 `specialType=5` 且 `userId ?? creator.userId` 等于当前 uid；不写死本机 ID | `src/platforms/adapters.ts:398-455` |
| 网易云回读 | `/playlist/track/all` 按实际 `songs.length` 递增 `offset` 读到空页并去重；空页带 `more:true` 或整页无新曲目即分页异常中止 | `src/platforms/adapters.ts:476-524` |
| 扫码时效 | TTL 网易云 3 分钟 / QQ 4 分钟 / 汽水 5 分钟；轮询 3s / 3s / 6s；汽水限流冷却 5s | `src/platforms/login.ts:122-134` |
| 汽水选单 | 源侧前置：系统判据可用→系统收藏；fatal 一律中止零写入不回退；仅业务码 `1001`（无系统收藏）才用人工确认记录（歌单仍在本人列表 + 指纹未变）；`select soda --list` / `GET /api/soda/state` 只读，`--confirm-system` / `--playlist <ID> --confirm [--i-verified]` / `--clear` 与 `POST /api/soda/select` 写 `state/selections/soda.json`；换选单换 `plan.scope` | `src/platforms/soda-select.ts:213-260`、`src/core/engine.ts:316-324,376`、`src/server.ts:190-215` |

## 功能列表

| 功能 | 文件 | 主要判据 |
| --- | --- | --- |
| 三平台扫码登录与会话保活 | `login-session.md` | 扫码到 `confirmed` 后会话落盘 0600；保活只刷新网易云、QQ/汽水只探活；失效标 expired 不当空列表；`--probe` 不落盘 expired |
| 控制台多 Provider LLM 配置与连通性 | `llm-config.md` | 配置落 `state/llm.json` 0600、接口只回掩码；`/api/llm/test` 成功 200 / 失败 502 且不泄露密钥 |
| 无 LLM vs 有 LLM 双向只读预览 | `preview.md` | 预览零写入、零落盘、不推进游标；无 LLM 同名多候选 → uncertain、零候选 → unmatched；有 LLM 选出真实候选 → ready；LLM 异常一律 uncertain |
| 单曲 `--only` 真实同步与幂等复测 | `sync-only.md` | 只能走 CLI `--only`（网页同步无单曲限定）；授权后写入且平台回读在库；`written` 是源 ID、目标 ID 读 `item.target.id`；二次执行 `written: []`、条目 `done`；`--only` 非法零写入且退出码为真 |
| 用户删歌 checking→suppressed 与重新喜欢自愈 | `suppression.md` | 删歌后先 checking 不补写，窗口后 suppressed 零写入且 `checkingSince` 被清除；目标重新喜欢后恢复 confirmed 零写入；结束时按基线再删一次并回读 |
| watch 增量监听与统一喜欢库 library.json | `watch-library.md` | `--dry-run` 100% 只读；正式轮次幂等；单平台 401 只暂停该平台；游标按已决项推进；`library.json` 读 `platforms.<平台>.trackId` 与状态分布 |
| 基线复原与账本还原 | `restore.md` | 多曲跨方向逐首删除并分页回读、平台条数回基线、账本与清单一致、来源目录与权限收紧、无残留进程、证据完好 |
