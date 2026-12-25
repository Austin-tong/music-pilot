# watch 增量监听与统一喜欢库 library.json

用户让 Music Pilot 常驻监听：每轮把源平台新增的「我喜欢」增量同步到目标，只处理变化的部分；`--dry-run` 可以先看这一轮会做什么而什么都不改；所有平台的喜欢被归一成一份统一喜欢库 `state/library.json`，随时可查。

## Sub-features

- **增量监听**：`node src/cli.ts watch [--interval 秒] [--platforms …] [--once] [--dry-run] [--backfill] [--json] [--search-limit N]`，默认间隔 300 秒。每个源账号 → 目标账号方向首个健康轮次只记录基线（零搜索、零平台写入）；之后只把尚未处理的新增源 ID 用 `only` 交给同步引擎。换号独立建基线。只有显式 `--backfill` 才触发历史缺口全量回填，使用独立的旧版兼容游标。源码：`src/cli.ts:cmdWatch`、`src/watch/watch.ts:runWatchRound`。
- **只读演练**：`--dry-run` 严格只读——不刷新会话、不落盘 `expired`、不推进游标、不创建 `state/library.json`。源码：`src/watch/watch.ts`（readOnly 传参）、`src/platforms/keepalive.ts`（`readOnly`）。
- **可写目标过滤**：`writableTarget(platform)`——汽水缺签名服务时相关方向被跳过并给出原因。源码：`src/watch/watch.ts:writableTarget`。
- **游标推进口径**：`state/watch-cursors.json` 的 `baselines` 中存在方向键即已建基线（空源也保留空数组）；`cursors` 是显式回填用的旧版兼容游标。`report.aborted`、读取或搜索失败、账号漂移都不推进；正常轮次仅推进已决项，搜索截断、跨源拦截或默认模式下写入仍待确认的项留待下轮；`unmatched` / `uncertain` 算已决。源码：`src/watch/watch-cursor.ts`、`src/watch/watch.ts:runWatchRound`。
- **防回灌**：默认模式用 `src/core/ledger.ts:syncCopyCandidates` 按平台、账号、目标曲目 ID 识别已确认的副本和写入结果未知的 `pending` 疑似副本，均不作为新红心反向或跨平台转发；未发出或明确拒绝的写入不拦截。这不会推进原方向的游标，原方向仍独立回读确认或补齐。显式 `--backfill` 不用此过滤。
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
- 先对要跑的模式执行 `watch --once --dry-run --json`。测试历史回填时，对预览和正式轮次都加 `--backfill`；测试默认增量时，在基线完成后按授权加入一首测试喜欢。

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
- **正式轮次结构**：`rounds[0].platforms[]`（`logged` / `paused` / `message`）、`rounds[0].directions[]`（`status` / `written` 条数 / `baselineInitialized` / `newTrackIds` 待处理源 ID / `writtenTargetIds` 本轮确认写入的目标 ID / `message`）、`rounds[0].keepalive[]` 与 `rounds[0].library`。
- **幂等**：首轮只建基线；无新增的第二轮 `writtenTargetIds` 为空、零尝试，平台条数不变。加一首源端喜欢后只应搜索并写入该新增，历史曲目不进入同步计划。
- **单平台隔离**：把某平台会话 Cookie 改坏后跑一轮 → 只有该平台 `paused` 并带原因，其余方向照常，退出码仍 0。
- **目标不可用**：首次遇故障不建基线，恢复后先建基线；若已有基线，读取/搜索失败留下待处理新增，恢复后重试。已发出但结果未知的写入仍遵守账本规则，只回读、绝不盲重发。
- **防回灌**：同步一首测试喜欢后，取消原红心或任一目标的红心，再跑一轮，确认 `writtenTargetIds` 为空，且已取消的红心未复活。写入生效但丢响应时，双平台和三平台的删除场景也应保持零写入，原方向仍可回读确认。模拟单目标搜索 503 后恢复，确认只由原方向补写该目标，不由另一个目标的副本转发。
- **预算截断**：`--search-limit 1` 时未搜项不记入游标，下轮继续；**本轮已决项的游标照样推进**。
- **喜欢库**：`library --json` 的 `byStatus` 分布与 `tracks` 映射（读 `platforms.<平台>.trackId` 与 `status`）；`state/library.json` 为 `-rw-------`；`/api/watch-state` 与 CLI 摘要一致。
- **不可写方向**：汽水缺签名服务时相关方向被跳过并给出原因，不是静默失败。

证据：`01-baseline.txt`、`02`–`09`、桥与服务日志尾部（`tail -n 200`）、`10-counts-after.txt`。收尾顺序：证据全部落盘 → `bin/evidence.sh "$RUN_DIR"` 固化清单 → `bin/cleanup.sh "$RUN_DIR"`。

复原：

- 平台侧：按 `restore.md` 用 `node .agents/skills/verify-music-pilot/bin/restore-targets.mjs --run-dir "$RUN_DIR"` 生成待删清单后逐首删回并分页回读确认条数回基线（多曲、跨方向都要逐首）。清单**只取各方向 report 里实际 `written`（源 ID）经同一 report 的 `plan.items` 映射出的目标 ID，按 `plan.to` 分流成 `89-restore-qq.txt` / `89-restore-netease.txt`，并排除 `01-baseline-qq-ids.txt` / `01-baseline-netease-ids.txt` 里的基线 ID**；`present` / `done` / `uncertain` / `blocked` 绝不进待删名单（按 `plan.items[].target.id` 全量汇总会误删用户原有收藏）。对未识别新版 watch 输出的脚本，若以退出码 4 中止，用 `rounds[].directions[].writtenTargetIds` 按方向的 `to` 分流，并与基线比对后手工复原；绝不根据待处理源 ID 或写入条数猜测目标 ID。
- 本地：`bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes`，还原账本、`library.json`、`watch-cursors.json` 与会话保活字段；若基线没有 `library.json`，复原后确认它已消失（脚本会校验备份来源目录并强制收紧权限）。

## Gotchas

- `--dry-run` 不刷新会话、不落盘 `expired`：想验证保活必须跑正式轮次。
- 正式 `--once` 会真的写平台数据，别把它当「只是看看」。
- 游标按**已决项**推进，不是「整方向成功才推进」：预算截断时已决项照样记入游标，只有 `budgetSkipped` / `unresolved` / `blocked` 未决项留到下轮；`aborted` 与账号漂移才是整方向不动。看到下轮重复处理同一批不要当成重复写入。
- 单平台 401 不影响退出码（仍 0），别只看退出码判断成功。
- `state/library.json` 是跨平台规范键的统一喜欢库，不是某个平台的原始列表；同一首歌在三个平台会合并成一条，字段是 `platforms.<平台>.trackId`，不是 `targetId`。
- 汽水无签名服务导致方向不可写，这不是 watch 故障。
- 汽水作源的方向还受选单约束：没有有效选单（系统判据不可用且无有效人工确认记录）时该方向读取直接 `Failure` 中止、零写入，表现为方向级失败而不是「汽水没有喜欢」。选单确认/清除写 `state/selections/soda.json`，见 `preview.md` 的「汽水选单」；换选单会换 `plan.scope`（账本按新 scope 隔离）；方向游标仍按平台和账号分键。
- 网页 `POST /api/sync` 不支持 `--only`（`src/server.ts:286-297`）：watch 面板触发的同步是整向的，不能用来做单曲验证。
