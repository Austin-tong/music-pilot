---
name: verify-music-pilot
description: 端到端验证 Music Pilot（musicpilot-cli，跨汽水音乐/网易云音乐/QQ 音乐的歌单同步工具）时使用。覆盖三平台扫码登录与会话保活、控制台多 Provider LLM 配置与连通性、无 LLM 与有 LLM 的双向只读预览、单曲 --only 真实同步与幂等复测、用户删歌后的 checking→suppressed 与重新喜欢自愈、watch 增量监听与统一喜欢库 library.json、以及基线复原与账本还原。触发时机：用户要求「验收 / 实测 / 复测 / 端到端跑一遍 Music Pilot」，或改动涉及登录、保活、选曲匹配、账本状态机、写入、watch、library、控制台接口。
---

# verify-music-pilot

Music Pilot 的真机端到端业务验收地图。全部验收都走**真实用户路径**：真实扫码、真实桥、真实账号、真实写入（写入需授权），用可回读的平台侧结果和落盘状态作为判据，不靠 mock、不靠阅读源码推断。

本 skill 与 `.agents/skills/verify-music-pilot-formal/`（TLA+ 形式化验收）互补：那边证明状态机不变量，这边证明真实系统行为一致。

## 三大不变量

1. **先 doctor 自检再驱动。** 任何功能文档开跑前先跑 `bash .agents/skills/verify-music-pilot/bin/doctor.sh`。自检不通过（桥不可达、会话过期、状态目录权限过宽）就停手，先修环境再测；把自检输出存进证据，绝不在半残环境里产出「通过」。
2. **清理绝不伤证据。** 收尾只做三类动作：停掉**本次启动**的进程、还原**本次改动**的平台数据与本地状态、保留证据目录原样。清理前后都要跑 `bin/cleanup.sh` 的证据校验；证据目录只增不删。
3. **不留残留进程。** 启动服务时把 pid 写进 `$RUN_DIR/pids`，收尾逐个 `kill <pid>` 并确认端口已释放。**禁止** `killall node`、`pkill -f node`、按端口盲杀——本机同时跑着其它 worktree 的桥与控制台。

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

三个服务：网易云桥 `127.0.0.1:3000`、QQ 桥 `127.0.0.1:3300`、Music Pilot 控制台 `127.0.0.1:8730`。**先建 run 目录再启动**，pid 才有地方落。

```bash
RUN_DIR="$MUSICPILOT_VERIFY_EVIDENCE/$(date +%Y%m%d-%H%M%S)-<feature>"
mkdir -p "$RUN_DIR" && chmod 700 "$RUN_DIR"
: > "$RUN_DIR/pids"
LOG_DIR="${MUSICPILOT_BRIDGE_LOGS:-$HOME/.local/share/music-pilot-bridges/logs}"
mkdir -p "$LOG_DIR"

# 网易云桥（api-enhanced 4.42.0；cwd 必须是包根，axios 写死 proxy:false）
( cd "$HOME/.local/share/music-pilot-bridges/netease-bridge/node_modules/@neteasecloudmusicapienhanced/api" \
  && HOST=127.0.0.1 PORT=3000 nohup node app.js > "$LOG_DIR/netease-bridge.log" 2>&1 & echo $! >> "$RUN_DIR/pids" )
# QQ 桥（simple-music；搜索必须已打 apply-qq-search-cookie-patch.diff）
( cd "$HOME/.local/share/music-pilot-bridges/qq-bridge" \
  && PORT=3300 nohup node --import tsx server/index.ts > "$LOG_DIR/qq-bridge.log" 2>&1 & echo $! >> "$RUN_DIR/pids" )
# Music Pilot 控制台（仅监听 127.0.0.1）
( cd "$REPO" && nohup node cli.ts serve --port 8730 > "$LOG_DIR/music-pilot-serve.log" 2>&1 & echo $! >> "$RUN_DIR/pids" )
```

**就绪判定（缺一不可）**

| 服务 | 判定 |
| --- | --- |
| 网易云桥 | `curl -sS --noproxy '*' -m 5 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/` 返回任意 HTTP 状态码（本机实测 200），且 `doctor --json` 里 netease 的 `bridgeReachable: true`、`trust` 以「通过」开头 |
| QQ 桥 | 同上但打 `http://127.0.0.1:3300/`，且 qq 的 `bridgeReachable: true` |
| 控制台 | `curl -sS --noproxy '*' http://127.0.0.1:8730/api/directions` 返回 `{"ok":true,...}` 且 `directions` 长度 6；`GET /` 返回 HTML |

易错点：`MUSICPILOT_TRUST_BRIDGE=enforce` 下，桥**没启动**时该平台的 `trust` 会显示「拒绝…无法确认为可信进程（未找到可核对的仓库与入口）」。那是不可达的结果，不是可信性失败——**以 `bridgeReachable` 为准**，桥起来后 trust 必须变成「通过」。

**关闭（只用自己记的 pid）**

```bash
while read -r pid; do kill "$pid" 2>/dev/null || true; done < "$RUN_DIR/pids"
# 确认端口已释放：下面三条都应当连接失败
for p in 3000 3300 8730; do curl -sS --noproxy '*' -m 2 -o /dev/null "http://127.0.0.1:$p/" 2>&1 | tail -1; done
```

## Doctor

一条只读自检命令，它决定「本轮能不能驱动」：

```bash
bash .agents/skills/verify-music-pilot/bin/doctor.sh | tee "$RUN_DIR/doctor.txt"
```

脚本不写任何状态、不带凭证、不联网到平台（只探本机桥与本地会话文件）。它做四件事：

1. Node 版本 ≥ 22.18（原生 TS 类型擦除的硬要求）。
2. 三个端口的可达性（`curl --noproxy '*'`）。
3. `node cli.ts doctor --json`，解析 `platforms[].bridgeReachable`、`trust`、`logged`、`sessions[].expired`、`state.mode`、`blockers`。
4. 给出结论：`可驱动只读` / `可驱动只读+写入` / `不可驱动：<原因>`。

**blockers 的读法**：`汽水写请求缺少签名服务` 只挡汽水写入，预览与另两个平台照测；`本地 qq 桥不可达` 挡 QQ 的一切；`会话已过期` 挡该平台一切，需重新扫码。

## Drive

驱动面有三个，验收尽量用 CLI（输出最稳定、可落证据），页面行为用 HTTP 接口或真实浏览器复核：

- **CLI**：`node cli.ts <子命令>`，子命令 `directions / status / login / select / preview / preview-all / sync / serve / watch / library / doctor`。退出码语义：`0` 成功、`1` 业务失败（`Failure`）、`2` 用法错误（`sync` 不带 `--yes` 只预览后退出 2）、`3` 同步被中止、`4` 鉴权失效（`AuthFailure`）。
- **控制台 HTTP**：`http://127.0.0.1:8730/api/...`（`GET|POST /api/llm/config`、`POST /api/llm/test`、`/api/directions`、`/api/status?probe=1`、`/api/watch-state`、`/api/soda/state`、`POST /api/soda/select`、`POST /api/login/start`、`POST /api/login/poll`、`POST /api/preview`、`POST /api/preview-all`、`POST /api/sync`）。`/api/sync` 必须带 `confirm: true`，否则被拒。
- **浏览器页面**：`http://127.0.0.1:8730/`，登录按钮句柄 `data-login="soda|netease|qq"`。

**稳定句柄**：平台用 `soda|netease|qq`；曲目用平台真实 ID（网易云数字 ID、QQ 的 `003TLWoN0gQnP5`、汽水曲目 ID）；歌单用网易云「喜欢的音乐」歌单 ID（本机 2278085550）与 QQ 喜欢列表 ID；账本用 `state/ledgers/<scope>.json`，scope 为 `<源>2<目标>`；喜欢库用 `state/library.json`；会话用 `state/sessions/<平台>.json`。

**只读 vs 写入**

- 只读：`status`、`status --probe`、`preview`、`preview-all`、`watch --dry-run`、`library`、`doctor`、`GET /api/*`。
- 会写入平台：`sync --yes`、`watch`（非 `--dry-run`）、`watch --once`、`POST /api/sync`。
- 会写入本地状态：登录（写 `sessions/`）、`POST /api/llm/config`（写 `llm.json`）、`POST /api/soda/select`（写 `selections/soda.json`）、非 dry-run 的 `watch`（写账本、`library.json`、`watch-cursors.json`、会话保活字段）。

**任何真实写入前必须拿到明确授权，并且已经完成基线备份**（见下节与 `features/restore.md`）。没有授权就只跑只读路径，把「差一步写」写进报告，不要替用户决定。

## 基线备份与强制复原

**开跑前（强制）**

```bash
bash .agents/skills/verify-music-pilot/bin/state-backup.sh "$RUN_DIR"   # 本地状态整份备份 + manifest
# 平台侧基线：记录目标「我喜欢」的条数，以及本轮要动的那几首在不在库
#   网易云：读「喜欢的音乐」歌单（/playlist/track/all），不要用 /user/playlist 的 trackCount
#   QQ    ：/api/qq/playlist/tracks?id=<喜欢列表 ID>
#   汽水  ：本机无签名服务，写入会被拒绝，只需记录未登录/已登录
# 把条数与关键曲目状态写进 $RUN_DIR/baseline.md
```

**测完（强制）**

1. 平台侧复原：QQ 用 `POST /api/qq/song/like {…, like:false}`，网易云用 `POST /playlist/tracks?op=del&pid=<歌单ID>&tracks=<id>`（`/like?like=false` 实测返回 200 但不删歌，不能用它复原），汽水需官方客户端手动取消；每步都要回读确认。
2. 本地状态复原：`bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes`，覆盖账本、`library.json`、`watch-cursors.json`、`llm.json`、`selections/`。
3. 复核：平台条数回到基线、目标已无本轮写入的曲目、账本与备份 manifest 一致、无残留进程、证据完好。

详细步骤与命令见 `features/restore.md`。

## Evidence

- **位置**：只在 `$MUSICPILOT_VERIFY_EVIDENCE/<run-id>/`，默认 `$HOME/.local/share/music-pilot-verify/evidence/`。**绝不在仓库里放证据**（`.gitignore` 只忽略 `state/`、`*.log` 等，证据目录一旦落进仓库有被提交的风险）。
- **内容**：doctor 输出、每条驱动命令的完整 stdout/stderr 与退出码、关键 JSON（`--json` 输出）、平台侧回读结果（前后各一次）、`state` 相关文件的前后快照对比、桥与服务日志的尾部、页面截图（真实浏览器路径）。
- **命名**：`<序号>-<步骤>.txt|json|png`，例如 `01-doctor.txt`、`02-preview-netease2qq.json`、`03-sync-only.json`、`04-qq-likecheck-after.json`。
- **红线**：证据里**绝不落** Cookie、`MUSIC_U`、QQ `accountToken`、LLM `apiKey`、会话文件原文。回读请求用环境变量传凭证（`curl -H "Cookie: $COOKIE"`，不要 `set -x`），会话快照只存字段名与 `sha256`（`state-backup.sh` 的 manifest 正是这么做的）。
- **动作与结果状态都要记**：每条记录写清「做了什么 / 期望什么 / 实际什么 / 判定」。只记成功的会让失败无法复盘。
- **固化清单**：收尾前跑一次 `bin/evidence.sh "$RUN_DIR"`，把证据文件清单（sha256/大小/路径）写进 `$RUN_DIR/evidence-manifest.txt`，`cleanup.sh` 靠它校验「清理没有伤到证据」。
- **副作用一并核验**：写入类步骤必须同时核验平台侧（曲目在不在库、条数变化）与本地侧（账本状态、`library.json` 摘要、游标）。

## Cleanup

```bash
bash .agents/skills/verify-music-pilot/bin/evidence.sh "$RUN_DIR"                 # 收尾前先固化证据清单
bash .agents/skills/verify-music-pilot/bin/cleanup.sh "$RUN_DIR" | tee "$RUN_DIR/cleanup.txt"
```

1. 只停 `$RUN_DIR/pids` 里的进程；pid 文件不存在就什么都不停（说明服务不是本轮启动的）。
2. 校验 `$RUN_DIR/evidence-manifest.txt` 里的每个证据文件仍然存在、非空、未被改动，缺一个就报错退出。
3. **不删除任何证据**，也不清 `$MUSICPILOT_VERIFY_EVIDENCE`。
4. 打印仍被占用的 3000/3300/8730 端口，提示那是别的工作区启动的服务，不要动。

## Helpers

| 脚本 | 作用 | 调用 |
| --- | --- | --- |
| `bin/doctor.sh` | 只读自检，判定本轮可驱动范围 | `bash .agents/skills/verify-music-pilot/bin/doctor.sh [--require-write]` |
| `bin/state-backup.sh` | 备份 `$MUSICPILOT_STATE` 到 run 目录并写 manifest（只存路径/大小/模式/sha256） | `bash .agents/skills/verify-music-pilot/bin/state-backup.sh "$RUN_DIR"` |
| `bin/state-restore.sh` | 从备份还原状态目录（保留还原前副本），并校验 manifest | `bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes` |
| `bin/evidence.sh` | 生成证据清单；`--check` 校验证据仍存在、非空、未被改动 | `bash .agents/skills/verify-music-pilot/bin/evidence.sh "$RUN_DIR" [--check]` |
| `bin/cleanup.sh` | 停本轮进程 + 校验证据完好 + 报告端口占用 | `bash .agents/skills/verify-music-pilot/bin/cleanup.sh "$RUN_DIR"` |

五个脚本都只用 `bash` + `node` + `curl`，不安装依赖，不改仓库文件（备份/还原只碰 `$MUSICPILOT_STATE`）。本 skill 的文件不影响仓库自检 `bash verify.sh`。

## 功能地图

入口：`features/README.md`。功能文件按用户核心能力拆分，每个文件固定四个小节（`Sub-features` / `How to get to it (user POV)` / `Driving it with …` / `Gotchas`）：

| 功能 | 文件 |
| --- | --- |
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
