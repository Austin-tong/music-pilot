# watch 增量监听与统一喜欢库 library.json

用户让 Music Pilot 常驻监听：每轮把源平台新增的「我喜欢」增量同步到目标，只处理变化的部分；`--dry-run` 可以先看这一轮会做什么而什么都不改；所有平台的喜欢被归一成一份统一喜欢库 `state/library.json`，随时可查。

## Sub-features

- **增量监听**：`node src/cli.ts watch [--interval 秒] [--platforms …] [--once] [--dry-run] [--json] [--search-limit N]`，默认间隔 `DEFAULT_WATCH_INTERVAL_MS = 300000`。源码：`src/cli.ts:cmdWatch`、`src/watch/watch.ts:watch` / `runWatchRound` / `DEFAULT_WATCH_INTERVAL_MS`。
- **只读演练**：`--dry-run` 严格只读——不刷新会话、不落盘 `expired`、不推进游标、不创建 `state/library.json`。源码：`src/watch/watch.ts`（readOnly 传参）、`src/platforms/keepalive.ts`（`readOnly`）。
- **可写目标过滤**：`writableTarget(platform)`——汽水缺签名服务时相关方向被跳过并给出原因。源码：`src/watch/watch.ts:writableTarget`。
- **游标推进口径**（`src/watch/watch.ts:307-357`）：每方向游标存 `state/watch-cursors.json`。
  - `report.aborted`（401 / 账号漂移等）→ 该方向**整方向不推进**；
  - 报告账号与游标键账号不一致 → **不推进**；
  - 否则按**已决项**推进：`settled = settledSourceIds(report.plan)`（`src/core/engine.ts:1024-1028` 排除 `budgetSkipped === true`、`state === 'unresolved'`、`state === 'blocked'`），`deferred` 只发告警，**仍然 `advanceCursor(cursors, key, settled)`**——`unmatched` / `uncertain` 也算已决、会被记入；
  - 目标已全覆盖时 `status: 'skipped'` 直接 `continue`，不动游标。
- **故障隔离**：某平台 401 只暂停该平台（`platforms[].paused` + `message`），其余平台照常，退出码仍 0；目标不可用只跳该方向。源码：`src/watch/watch.ts`。
- **保活**：每轮调 `keepaliveAll`（详见 `login-session.md`）。源码：`src/watch/watch.ts`、`src/platforms/keepalive.ts:keepaliveAll`。
- **统一喜欢库**：`state/library.json`（0600 + 原子 rename），规范键 `canonicalKey`（归一化歌名 + 艺人 + 时长），状态集合 `LIBRARY_STATUSES = ['present','synced','checking','suppressed','pending','uncertain']`；条目形状是 `tracks[].platforms[<平台>] = { platform, trackId, accountId?, title, artist, album, ms, status, updatedAt }`（`src/watch/library.ts:26-55`，**没有 `targetId` 字段**，目标平台 ID 读 `platforms.<平台>.trackId`）；`updateLibraryFromReport` 并入本轮结果，`librarySummary` / `libraryLines` 供展示，`uncoveredForTarget` 找目标未覆盖的曲目。源码：`src/watch/library.ts`、`src/cli.ts:cmdLibrary`、`src/server.ts`（`GET /api/watch-state`、`POST /api/sync` 回 `library`）。

## How to get to it (user POV)

- 终端：`node src/cli.ts watch --interval 300` 常驻；`node src/cli.ts watch --once` 跑一轮；加 `--dry-run` 先看会做什么。
- 统一喜欢库：`node src/cli.ts library`（或 `--json`）看每首歌在三个平台的状态与目标 ID。
- 页面：`http://127.0.0.1:8730/` 的 watch 面板显示同样的摘要（`/api/watch-state`）。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- `bin/doctor.sh` 可驱动；**正式轮次需要写入授权**（`watch --once` 会真实同步并保活），`--dry-run` 不需要。`ready=0` 不能当授权。
- 已跑 `bin/state-backup.sh "$RUN_DIR"`；已按 `pre-check.md` 记平台基线（网易云分页回读到空页、QQ `qq-liked:201`）与 `state/library.json` / `state/watch-cursors.json` 是否存在。
- 先跑 `preview-all` 摸清缺口，避免正式轮次一次写入一大片。

驱动命令（`tee` 会吞退出码，统一用 `run`；响应先脱敏再落盘）：

```bash
run 02-preview-all.json     node src/cli.ts preview-all --json
run 03-watch-dryrun.json    node src/cli.ts watch --once --dry-run --json
run 04-hashes-after-dryrun.txt sha256sum state/ledgers/*.json state/library.json state/watch-cursors.json state/sessions/*.json
run 05-watch-round1.json    node src/cli.ts watch --once --json
run 06-watch-round2.json    node src/cli.ts watch --once --json
run 07-library.json         node src/cli.ts library --json
save_json 08-watch-state.json curl -sS --noproxy '*' http://127.0.0.1:8730/api/watch-state
run 09-library-perm.txt ls -l state/library.json state/watch-cursors.json
```

观察点：

- **`--dry-run` 零副作用**：与 dry-run 前相比，`state/ledgers/*.json`、`state/library.json`、`state/watch-cursors.json`、`state/sessions/*.json` 的 sha256 完全一致；基线不存在的 `library.json` 仍不存在；`directions[].status` 写明「若正式执行会怎样」。
- **正式轮次结构**：`rounds[0].platforms[]`（`logged` / `paused` / `message`）、`rounds[0].directions[]`（`status` / `written` / `message`）、`rounds[0].keepalive[]`、`rounds[0].library`（`tracks` 与 `byStatus`）。注意方向的 `written` 是**条数**（`src/watch/watch.ts` 的 `DirectionOutcome`），不是 ID 列表；实际写入的源 ID 在该方向的 `report.written` 里（当前 CLI 的 watch JSON 不带 `report` / `plan`，只有条数），目标平台 ID 要从 `report.plan.items[].target.id` 或喜欢库的 `platforms.<平台>.trackId` 读——所以复原清单必须走 `bin/restore-targets.mjs`，映射不了时它以退出码 4 中止。
- **幂等**：第二轮 `written` 全空、零尝试，平台条数不变。
- **单平台隔离**：把某平台会话 Cookie 改坏后跑一轮 → 只有该平台 `paused` 并带原因，其余方向照常，退出码仍 0。
- **目标不可用**：临时停掉目标桥 → 该方向 `aborted`/跳过且**整方向游标不推进**；恢复后下一轮补齐（不丢歌）。
- **预算截断**：`--search-limit 1` 时被跳过的条目为 `unresolved`/`budgetSkipped`；**本轮已决项的游标照样推进**，只有这些未搜项不记入游标，下轮补齐（`src/watch/watch.ts:351-357`）。
- **喜欢库**：`library --json` 的 `byStatus` 分布与 `tracks` 映射（读 `platforms.<平台>.trackId` 与 `status`）；`state/library.json` 为 `-rw-------`；`/api/watch-state` 与 CLI 摘要一致。
- **不可写方向**：汽水缺签名服务时相关方向被跳过并给出原因，不是静默失败。

证据：`01-baseline.txt`、`02`–`09`、桥与服务日志尾部（`tail -n 200`）、`10-counts-after.txt`。收尾顺序：证据全部落盘 → `bin/evidence.sh "$RUN_DIR"` 固化清单 → `bin/cleanup.sh "$RUN_DIR"`。

复原：

- 平台侧：按 `restore.md` 用 `node .agents/skills/verify-music-pilot/bin/restore-targets.mjs --run-dir "$RUN_DIR"` 生成待删清单后逐首删回并分页回读确认条数回基线（多曲、跨方向都要逐首）。清单**只取各方向 report 里实际 `written`（源 ID）经同一 report 的 `plan.items` 映射出的目标 ID，按 `plan.to` 分流成 `89-restore-qq.txt` / `89-restore-netease.txt`，并排除 `01-baseline-qq-ids.txt` / `01-baseline-netease-ids.txt` 里的基线 ID**；`present` / `done` / `uncertain` / `blocked` 绝不进待删名单（按 `plan.items[].target.id` 全量汇总会误删用户原有收藏）。watch 方向只带 `written` 条数、没有 `report` / `plan` 时脚本以退出码 4 中止：要人工核对该方向到底写了什么再手工复原，绝不猜 ID。
- 本地：`bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes`，还原账本、`library.json`、`watch-cursors.json` 与会话保活字段；若基线没有 `library.json`，复原后确认它已消失（脚本会校验备份来源目录并强制收紧权限）。

## Gotchas

- `--dry-run` 不刷新会话、不落盘 `expired`：想验证保活必须跑正式轮次。
- 正式 `--once` 会真的写平台数据，别把它当「只是看看」。
- 游标按**已决项**推进，不是「整方向成功才推进」：预算截断时已决项照样记入游标，只有 `budgetSkipped` / `unresolved` / `blocked` 未决项留到下轮；`aborted` 与账号漂移才是整方向不动。看到下轮重复处理同一批不要当成重复写入。
- 单平台 401 不影响退出码（仍 0），别只看退出码判断成功。
- `state/library.json` 是跨平台规范键的统一喜欢库，不是某个平台的原始列表；同一首歌在三个平台会合并成一条，字段是 `platforms.<平台>.trackId`，不是 `targetId`。
- 汽水无签名服务导致方向不可写，这不是 watch 故障。
- 汽水作源的方向还受选单约束：没有有效选单（系统判据不可用且无有效人工确认记录）时该方向读取直接 `Failure` 中止、零写入，表现为方向级失败而不是「汽水没有喜欢」。选单确认/清除写 `state/selections/soda.json`，见 `preview.md` 的「汽水选单」；换选单会换 `plan.scope`（游标键与账本都按新 scope 走）。
- 网页 `POST /api/sync` 不支持 `--only`（`src/server.ts:286-297`）：watch 面板触发的同步是整向的，不能用来做单曲验证。
