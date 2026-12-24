---
name: verify-music-pilot
description: 端到端验证 Music Pilot（musicpilot-cli，跨汽水音乐/网易云音乐/QQ 音乐的歌单同步工具）时使用。覆盖三平台扫码登录与会话保活、控制台多 Provider LLM 配置与连通性、无 LLM 与有 LLM 的双向只读预览、单曲 --only 真实同步与幂等复测、用户删歌后的 checking→suppressed 与重新喜欢自愈、watch 增量监听与统一喜欢库 library.json、以及基线复原与账本还原。触发时机：用户要求「验收 / 实测 / 复测 / 端到端跑一遍 Music Pilot」，或改动涉及登录、保活、选曲匹配、账本状态机、写入、watch、library、控制台接口。
---
# verify-music-pilot
Music Pilot 的真机端到端业务验收地图。全部验收都走**真实用户路径**：真实扫码、真实桥、真实账号、真实写入（写入需授权），用可回读的平台侧结果和落盘状态作为判据，不靠 mock、不靠阅读源码推断。
本 skill 与 `.agents/skills/verify-music-pilot-formal/`（TLA+ 形式化验收）互补：那边证明状态机不变量，这边证明真实系统行为一致。
开跑前先读 `features/pre-check.md`：凭证只读抽取、平台基线完整快照、落盘脱敏与真实退出码都在那里定义，`features/*.md` 的驱动命令假定这些函数已在当前 shell 生效。

## 三大不变量
1. **先 doctor 自检再驱动。** 任何功能文档开跑前先跑 `bash .agents/skills/verify-music-pilot/bin/doctor.sh`（只读，无 run 目录参数）。自检不通过（桥不可达、会话过期、可用平台不足两个）就停手，先修环境再测；把自检输出存进证据，绝不在半残环境里产出「通过」。写入波次加 `--require-write`，不满足写入条件即非零退出。
2. **清理绝不伤证据。** 收尾只做三类动作：停掉**本次启动**的进程、还原**本次改动**的平台数据与本地状态、保留证据目录原样。清理前后都要跑 `bin/evidence.sh --check`；证据目录只增不删。两个自指陷阱：`evidence.sh` 的输出**不要**重定向进 run 目录（清单会把它算进去，而它随后又被追加内容，`cleanup.sh` 校验必然失败）；`cleanup.sh` 的输出文件必须在清单生成**之后**才创建。
3. **不留残留进程。** 启动服务时把**真实 node 的 PID** 写进 `$RUN_DIR/pids`，同时把期望命令行片段写进 `$RUN_DIR/pids.cmdline`（`<pid>\t<片段>`）；收尾只用 `bin/cleanup.sh` 停这些进程。**禁止** `killall node`、`pkill -f node`、按端口盲杀、**向进程组发信号**（pid 必须是 > 1 的正整数）——本机同时跑着其它 worktree 的桥与控制台。

## 环境约定
```bash
# 仓库根（可以是任意 worktree）
REPO="$(git rev-parse --show-toplevel)"
# 证据根：必须在仓库外，备份里含会话凭证，绝不能进 git
export MUSICPILOT_VERIFY_EVIDENCE="${MUSICPILOT_VERIFY_EVIDENCE:-$HOME/.local/share/music-pilot-verify/evidence}"
# 本机桥与信任模式（QQ 桥默认端口是 3000，会与网易云撞端口，必须显式设 3300）
export MUSICPILOT_NETEASE_BASE=http://127.0.0.1:3000
export MUSICPILOT_QQ_BASE=http://127.0.0.1:3300
export MUSICPILOT_TRUST_BRIDGE=enforce
# 本机 shell 挂了 7897 代理；打本机服务时 curl 统一加 --noproxy '*'
```
`MUSICPILOT_STATE` 缺省是 `<REPO>/state`；要跑隔离实验时把它指到仓库外的副本（副本必须带 `sessions/`，否则等于未登录）。
仓库读的只有 `MUSICPILOT_STATE` / `MUSICPILOT_NETEASE_BASE` / `MUSICPILOT_QQ_BASE` / `MUSICPILOT_TRUST_BRIDGE`（以及 `MUSICPILOT_LLM_*`、`QISHUI_SIGNER_URL` 等）；`MUSICPILOT_VERIFY_EVIDENCE`、`MUSICPILOT_BRIDGE_LOGS`、`MUSICPILOT_CONSOLE_BASE` 是**本 skill 自己的约定**，只被 `bin/*.sh` 读，改它们不影响仓库行为。

## Launch
只改桥管理或启动器时，先跑 `node --test tests/bridges.test.mjs`（`bash verify.sh` 已接入）；它用临时目录和回环假桥，不读取本机桥或凭证。真机一键启动可用 `npm run setup:bridges && npm start`，但不要在实测工作线程里拿它替代下面有独立 PID 与证据记录的启动流程；需要复用其他会话已运行的桥时，不要把其 PID 记为本次启动。

三个服务：网易云桥 `127.0.0.1:3000`、QQ 桥 `127.0.0.1:3300`、Music Pilot 控制台 `127.0.0.1:8730`。**先建 run 目录再启动**，pid 才有地方落。
```bash
RUN_DIR="$MUSICPILOT_VERIFY_EVIDENCE/$(date +%Y%m%d-%H%M%S)-<feature>"
mkdir -p "$RUN_DIR" && chmod 700 "$RUN_DIR"
: > "$RUN_DIR/pids"; : > "$RUN_DIR/pids.cmdline"
LOG_DIR="${MUSICPILOT_BRIDGE_LOGS:-$HOME/.local/share/music-pilot-bridges/logs}"
mkdir -p "$LOG_DIR"
# launch <日志> <期望命令行片段> <工作目录> <命令…>
# 子 shell 里用 exec：$! 才是真实 node 的 PID（nohup … & 记到的是 bash 壳，cleanup 杀不掉服务）
launch() {
  local log="$1" want="$2" dir="$3"; shift 3
  ( cd "$dir" && exec "$@" ) > "$log" 2>&1 &
  local pid=$!
  echo "$pid" >> "$RUN_DIR/pids"
  printf '%s\t%s\n' "$pid" "$want" >> "$RUN_DIR/pids.cmdline"
  echo "started pid=$pid want=$want log=$log"
}
# 网易云桥（api-enhanced 4.42.0；cwd 必须是包根，axios 写死 proxy:false）
launch "$LOG_DIR/netease-bridge.log" "app.js" \
  "$HOME/.local/share/music-pilot-bridges/netease-bridge/node_modules/@neteasecloudmusicapienhanced/api" \
  env HOST=127.0.0.1 PORT=3000 node app.js
# QQ 桥（simple-music；搜索必须已打 apply-qq-search-cookie-patch.diff）
launch "$LOG_DIR/qq-bridge.log" "server/index.ts" \
  "$HOME/.local/share/music-pilot-bridges/qq-bridge" \
  env PORT=3300 node --import tsx server/index.ts
# Music Pilot 控制台（仅监听 127.0.0.1）
launch "$LOG_DIR/music-pilot-serve.log" "src/cli.ts serve" "$REPO" node src/cli.ts serve --port 8730
```
**就绪判定（缺一不可）**
| 服务 | 判定 |
| --- | --- |
| 网易云桥 | `curl -sS --noproxy '*' -m 5 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/` 返回任意 HTTP 状态码（本机实测 200），且 `doctor --json` 里 netease 的 `bridgeReachable: true`、`trust` 以「通过」开头 |
| QQ 桥 | 同上但打 `http://127.0.0.1:3300/`，且 qq 的 `bridgeReachable: true` |
| 控制台 | `curl -sS --noproxy '*' http://127.0.0.1:8730/api/directions` 返回 `{"ok":true,...}` 且 `directions` 长度 6；`GET /` 返回 HTML |

易错点：`MUSICPILOT_TRUST_BRIDGE=enforce` 下，桥**没启动**时该平台的 `trust` 会显示「拒绝…无法确认为可信进程（未找到可核对的仓库与入口）」。那是不可达的结果，不是可信性失败——**以 `bridgeReachable` 为准**，桥起来后 trust 必须变成「通过」。反过来，本机探活 HTTP 000 而 `doctor` 声称可达属于**判据矛盾**，`doctor.sh` 按不可达处理（不把「没读到」当「通过」）。

**关闭（只用自己记的 pid，交给脚本）**
```bash
run 96-cleanup.txt bash .agents/skills/verify-music-pilot/bin/cleanup.sh "$RUN_DIR"
```
`cleanup.sh` 会校验 pid 是 > 1 的正整数、当前命令行与 `pids.cmdline` 记录相符，才 `kill`；不符就拒绝并以非零退出，交给人工。手动应急时也只 kill `$RUN_DIR/pids` 里通过同样校验的进程，然后确认 3000/3300/8730 已释放。

## Doctor
一条只读自检命令，它决定「本轮能不能驱动」：
```bash
run 01-doctor.txt bash .agents/skills/verify-music-pilot/bin/doctor.sh                    # 只读波次
run 01-doctor.txt bash .agents/skills/verify-music-pilot/bin/doctor.sh --require-write    # 写入波次
```
脚本不写任何状态、不带凭证、不联网到平台（只探本机桥与本地会话文件）。它做四件事：
1. Node 版本 ≥ 22.18（原生 TS 类型擦除的硬要求）。
2. 三个端口的可达性（`curl --noproxy '*'`）。
3. `node src/cli.ts doctor --json`，解析 `platforms[].bridgeReachable`、`trust`、`logged`、`sessions[].expired`、`state.mode`、`blockers`。
4. 给出结论：`可驱动只读` / `可驱动只读+写入` / `不可驱动：<原因>`；前两者退出码 0，后者非零。

**fail-closed**：`node` / `timeout` / `curl` 缺任何一个、`src/cli.ts doctor --json` 非零退出或输出无法解析、缺 `platforms` 数组——都判「不可驱动」并以非零退出；`--require-write` 下只有「可驱动只读+写入」才返回 0。
**blockers 的读法**：`汽水写请求缺少签名服务` 只挡汽水写入，预览与另两个平台照测；`本地 qq 桥不可达` 挡 QQ 的一切；`会话已过期` 挡该平台一切，需重新扫码。

## Drive
驱动面有三个，验收尽量用 CLI（输出最稳定、可落证据），页面行为用 HTTP 接口或真实浏览器复核：
- **CLI**：`node src/cli.ts <子命令>`，子命令 `directions / status / login / select / preview / preview-all / sync / serve / watch / library / doctor`。退出码语义：`0` 成功、`1` 业务失败（`Failure`，含空 `--only`）、`2` 用法错误（`sync` 不带 `--yes` 只预览后退出 2）、`3` 同步被中止、`4` 鉴权失效（`AuthFailure`）。
- **控制台 HTTP**：`http://127.0.0.1:8730/api/...`（`GET|POST /api/llm/config`、`POST /api/llm/test`、`/api/directions`、`/api/status?probe=1`、`/api/watch-state`、`/api/soda/state`、`POST /api/soda/select`、`POST /api/login/start`、`POST /api/login/poll`、`POST /api/preview`、`POST /api/preview-all`、`POST /api/sync`）。`/api/sync` 必须带 `confirm: true`，否则被拒；**它只接受 `confirm`/`from`/`to`/`searchLimit`，不支持 `--only`**——单曲验收只能走 CLI，别用网页同步代替（会变成整向写入）。
- **浏览器页面**：`http://127.0.0.1:8730/`，登录按钮句柄 `data-login="soda|netease|qq"`。

**稳定句柄**
- 平台：`soda|netease|qq`。
- 曲目：平台真实 ID（网易云数字 ID、QQ 的 mid 如 `003TLWoN0gQnP5`、汽水曲目 ID）。计划条目里目标 ID 读 `item.target.id`（写入引用 `item.ref.id`），**没有 `targetId` 字段**；`report.written` 是**源**曲目 ID；watch 的 `directions[].written` 是**条数**不是 ID 列表。
- 歌单：网易云「喜欢的音乐」= `/user/playlist` 里 `specialType=5` 且 `userId ?? creator.userId` 等于当前 uid 的那一个，**动态发现，不要写死本机 ID**；QQ 喜欢列表固定 `qq-liked:201`。
- 账本：`state/ledgers/<scope>.json`，`scope` 是 `plan.scope`（`scopeOf` 的 32 位 sha256），**不是** `<源>2<目标>.json`；汽水作源时 `scope` 还包含选单键（`system` / `playlist:<id>`），**换选单就换账本文件**。
- 汽水选单：源侧前置护栏——`node src/cli.ts select soda --list` / `GET /api/soda/state` 只读；`--confirm-system`、`--playlist <ID> --confirm [--i-verified]`、`--clear` 与 `POST /api/soda/select` 会写 `state/selections/soda.json`（本地状态写入，需备份与复原）。没有有效选单时汽水作源的方向直接 `Failure` 零写入中止，绝不凭歌单名自动选（详见 `features/preview.md`）。
- 其它状态：喜欢库 `state/library.json`（`tracks[].platforms.<平台>.trackId`）、游标 `state/watch-cursors.json`、会话 `state/sessions/<平台>.json`、汽水选单 `state/selections/soda.json`、锁 `state/locks/`、二维码 `state/qr/<平台>.png`。

**只读 vs 写入**
- 只读：`status`、`status --probe`（只在本次输出写 `row.note`，**不落盘 `expired`**）、`preview`、`preview-all`、`watch --dry-run`、`library`、`doctor`、`GET /api/*`。
- 会写入平台：`sync --yes`、`watch`（非 `--dry-run`）、`watch --once`、`POST /api/sync`。
- 会写入本地状态：登录（写 `sessions/`）、`POST /api/llm/config`（写 `llm.json`）、`POST /api/soda/select`（写 `selections/soda.json`）、非 dry-run 的 `watch`（写账本、`library.json`、`watch-cursors.json`、会话保活字段）。
**任何真实写入前必须拿到明确授权，并且已经完成基线备份**（见下节与 `features/restore.md`）。`ready=0` 只说明这一轮没有可写条目，**不能**当授权。没有授权就只跑只读路径，把「差一步写」写进报告，不要替用户决定。

## 基线备份与强制复原
**开跑前（强制）**——先按 `features/pre-check.md` 注入工具函数，再抽凭证、拍基线、备份状态：
```bash
cred_netease_cookie && cred_netease_uid && cred_qq_account_id && cred_netease_liked_pid
cred_qq_account_token                                    # 每次现取，复用旧值会 409
netease_liked_ids > "$RUN_DIR/01-baseline-netease-ids.txt"   # 分页读到空页 + 去重（完整 ID 列表）
qq_liked_ids      > "$RUN_DIR/01-baseline-qq-ids.txt"        # qq-liked:201 的 trackIds
run 02-state-backup.txt bash .agents/skills/verify-music-pilot/bin/state-backup.sh "$RUN_DIR"
```
- 平台侧基线用**完整曲目 ID 列表**，不要用 `/user/playlist` 的 `trackCount`（实测声明 559、实到 551）。
- 网易云回读必须按实际 `songs.length` 递增 `offset` 读到空页并去重；**只读 `limit=500&offset=0` 一页会把「还在库」误判成「已删」**。空页却 `more: true`、或整页没有新曲目，都判分页异常并中止。
- 汽水：本机无签名服务，写入会被拒绝，只需记录未登录/已登录。
- 本地状态备份产物：`state-backup/` + `state-manifest.txt`（只有数据行）+ `state-meta.json`（记录来源状态目录绝对路径）。

**测完（强制）**
1. 平台侧复原：先 `node .agents/skills/verify-music-pilot/bin/restore-targets.mjs --run-dir "$RUN_DIR"` 生成待删清单（**只取实际 `report.written` 经同一 report 的 `plan.items` 映射出的目标 ID，按 `plan.to` 分流成 `89-restore-qq.txt` / `89-restore-netease.txt`，并排除 `01-baseline-*-ids.txt` 里的基线 ID**；绝不按 `plan.items[].target.id` 全量汇总，那会把用户原有基线一起删掉），再把清单里的 ID **逐首**删除（多曲、跨方向也要逐首），每步回读。QQ 用 `POST /api/qq/song/like {…, like:false}` 后 `POST /api/qq/song/like/check {ids:[mid]}` 确认 `liked[<mid>] === false`；网易云用 `POST /playlist/tracks?op=del&pid=$NETEASE_LIKED_PID&tracks=<id>`（`/like?like=false` 实测返回 200 但不删歌，不能用它复原）后分页回读确认不在库；汽水需官方客户端手动取消。
2. 本地状态复原：`run 94-state-restore.txt bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes`。脚本校验 `state-meta.json` 的 `stateDir` 与当前状态目录一致（防备份 A 覆盖 B）、清单只接受数据行、还原后强制目录 700 / 文件 600（不按备份里的 0644 原样恢复）。
3. 复核：平台 ID 列表回到基线、目标已无本轮写入的曲目、账本与备份清单一致、无残留进程、证据完好。
详细步骤与命令见 `features/restore.md`。收尾顺序固定：**驱动与复原证据全部落盘 → `bin/evidence.sh "$RUN_DIR"` 固化清单 → `bin/cleanup.sh "$RUN_DIR"` 清场**。

## Evidence
- **位置**：只在 `$MUSICPILOT_VERIFY_EVIDENCE/<run-id>/`，默认 `$HOME/.local/share/music-pilot-verify/evidence/`。**绝不在仓库里放证据**（`.gitignore` 只忽略 `state/`、`*.log` 等，证据目录一旦落进仓库有被提交的风险）。
- **内容**：doctor 输出、每条驱动命令的完整 stdout/stderr 与退出码、关键 JSON（`--json` 输出）、平台侧回读结果（前后各一次）、`state` 相关文件的前后快照对比、桥与服务日志的尾部、页面截图（真实浏览器路径）。
- **命名**：`<序号>-<步骤>.txt|json|png`，例如 `01-doctor.txt`、`02-preview-netease2qq.json`、`03-sync-run1.json`、`04-likecheck-after-run1.json`。
- **红线**：证据里**绝不落** Cookie、`MUSIC_U`、QQ `accountToken`、LLM `apiKey`、会话文件原文。平台响应一律先过 `pre-check.md` 的 `redact` 再落盘（`save_json`），**不要先 `tee` 原始响应再事后删**；回读请求用环境变量传凭证（`curl -H "Cookie: $NETEASE_COOKIE"`，不要 `set -x`），会话快照只存字段名与 `sha256`（`state-backup.sh` 的 manifest 正是这么做的）。
- **退出码要看真的**：`cmd | tee` 会把退出码变成 0。判据命令统一用 `run` / `save_json`（两者都先落临时文件再取退出码，不依赖 `pipefail`）；确需 `tee` 时先 `set -o pipefail` 或先落临时文件再核对退出码。
- **动作与结果状态都要记**：每条记录写清「做了什么 / 期望什么 / 实际什么 / 判定」。只记成功的会让失败无法复盘。
- **固化清单**：收尾前跑一次 `bin/evidence.sh "$RUN_DIR"`，把证据文件清单（sha256/大小/路径）写进 `$RUN_DIR/evidence-manifest.txt`，`cleanup.sh` 靠它校验「清理没有伤到证据」。
- **副作用一并核验**：写入类步骤必须同时核验平台侧（曲目在不在库、ID 列表变化）与本地侧（账本状态、`library.json` 摘要、游标）。

## Cleanup
```bash
bash .agents/skills/verify-music-pilot/bin/evidence.sh "$RUN_DIR"     # 先固化清单；输出别重定向进 run 目录
run 96-cleanup.txt bash .agents/skills/verify-music-pilot/bin/cleanup.sh "$RUN_DIR"   # 清单生成之后再落盘
```
1. 只停 `$RUN_DIR/pids` 里的进程，且必须通过「pid 是 > 1 的正整数」与「当前命令行含 `pids.cmdline` 记录的片段（没有记录时至少含 node）」两道校验；pid 文件不存在就什么都不停（说明服务不是本轮启动的）。
2. 校验 `$RUN_DIR/evidence-manifest.txt` 里的每个证据文件仍然存在、非空、未被改动，缺一个就报错退出。
3. **不删除任何证据**，也不清 `$MUSICPILOT_VERIFY_EVIDENCE`。
4. 打印仍被占用的 3000/3300/8730 端口，提示那是别的工作区启动的服务，不要动。

## Helpers
| 脚本 | 作用 | 调用 |
| --- | --- | --- |
| `bin/doctor.sh` | 只读自检，判定本轮可驱动范围（无 run 目录参数） | `bash .agents/skills/verify-music-pilot/bin/doctor.sh [--require-write]` |
| `bin/state-backup.sh` | 备份 `$MUSICPILOT_STATE` 到 run 目录，写 `state-manifest.txt`（只有数据行）与 `state-meta.json`（来源目录/模式/是否缺失/文件数） | `bash .agents/skills/verify-music-pilot/bin/state-backup.sh "$RUN_DIR" [--force] [--allow-empty]` |
| `bin/state-restore.sh` | 从备份还原状态目录（保留 `state-before-restore/`），校验来源目录与清单，并强制收紧权限 | `bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes` |
| `bin/evidence.sh` | 生成证据清单；`--check` 校验证据仍存在、非空、未被改动 | `bash .agents/skills/verify-music-pilot/bin/evidence.sh "$RUN_DIR" [--check]` |
| `bin/cleanup.sh` | 停本轮进程（pid + cmdline 双校验）+ 校验证据完好 + 报告端口占用 | `bash .agents/skills/verify-music-pilot/bin/cleanup.sh "$RUN_DIR"` |
| `bin/restore-targets.mjs` | 生成平台侧复原的待删清单：只取实际 `report.written`（源 ID）经同一 report 的 `plan.items` 映射出的目标 ID，按 `plan.to` 分流成 `89-restore-qq.txt` / `89-restore-netease.txt` 并排除 `01-baseline-*-ids.txt`；任何映射不了/串台/基线缺失都非零退出并删掉旧清单 | `node .agents/skills/verify-music-pilot/bin/restore-targets.mjs --run-dir "$RUN_DIR" [--input <文件> …] [--dry-run]` |
五个 shell 脚本都只用 `bash` + `node` + `curl`，`restore-targets.mjs` 只用 `node`（无依赖）；都不安装依赖，不改仓库文件（备份/还原只碰 `$MUSICPILOT_STATE`）。它们一律 **fail-closed**：`find` / `cp` / `sha256sum` / `node` 任一失败立即非零退出并删掉半份产物，绝不生成 0 条清单或用退出码 0 伪装成功。本 skill 的文件不影响仓库自检 `bash verify.sh`。

## 功能地图
入口：`features/README.md`（含「易错口径速查」表）。功能文件按用户核心能力拆分，每个文件固定四个小节（`Sub-features` / `How to get to it (user POV)` / `Driving it with …` / `Gotchas`）；`features/pre-check.md` 是前置工具文档（凭证抽取、基线快照、脱敏落盘），不套四节契约。
| 功能 | 文件 |
| --- | --- |
| 前置：凭证只读抽取 / 基线快照 / 脱敏落盘 | `features/pre-check.md` |
| 三平台扫码登录与会话保活 | `features/login-session.md` |
| 控制台多 Provider LLM 配置与连通性 | `features/llm-config.md` |
| 无 LLM vs 有 LLM 双向只读预览 | `features/preview.md` |
| 单曲 `--only` 真实同步与幂等复测 | `features/sync-only.md` |
| 用户删歌 checking→suppressed 与重新喜欢自愈 | `features/suppression.md` |
| watch 增量监听与统一喜欢库 library.json | `features/watch-library.md` |
| 基线复原与账本还原 | `features/restore.md` |

## 报告口径
每个功能给一个结论，三选一：
- **clean**：行为与文档一致，证据齐全。
- **changed**：行为与文档/预期不一致，写清差异、复现命令、证据路径，不在本 skill 里改产品代码。
- **blocked**：环境或授权挡住（桥不可达、账号未登录、缺签名服务、未获写入授权），写清缺什么、谁能解。
真实写入的波次必须在报告里同时给出「授权来源」与「复原结果」。
