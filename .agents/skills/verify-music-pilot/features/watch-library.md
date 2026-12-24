# watch 增量监听与统一喜欢库 library.json

用户让 Music Pilot 常驻监听：每轮把源平台新增的「我喜欢」增量同步到目标，只处理变化的部分；`--dry-run` 可以先看这一轮会做什么而什么都不改；所有平台的喜欢被归一成一份统一喜欢库 `state/library.json`，随时可查。

## Sub-features

- **增量监听**：`node cli.ts watch [--interval 秒] [--platforms …] [--once] [--dry-run] [--json] [--search-limit N]`，默认间隔 `DEFAULT_WATCH_INTERVAL_MS = 300000`。源码：`cli.ts:cmdWatch`、`watch.ts:watch` / `runWatchRound` / `DEFAULT_WATCH_INTERVAL_MS`。
- **只读演练**：`--dry-run` 严格只读——不刷新会话、不落盘 `expired`、不推进游标、不创建 `state/library.json`。源码：`watch.ts`（readOnly 传参）、`keepalive.ts`（`readOnly`）。
- **可写目标过滤**：`writableTarget(platform)`——汽水缺签名服务时相关方向被跳过并给出原因。源码：`watch.ts:writableTarget`。
- **游标**：每方向游标存 `state/watch-cursors.json`，只在该方向本轮**真正同步完成**后推进；失败或预算截断不推进，下轮补齐。源码：`watch.ts`。
- **故障隔离**：某平台 401 只暂停该平台（`platforms[].paused` + `message`），其余平台照常，退出码仍 0；目标不可用只跳该方向。源码：`watch.ts`。
- **保活**：每轮调 `keepaliveAll`（详见 `login-session.md`）。源码：`watch.ts`、`keepalive.ts:keepaliveAll`。
- **统一喜欢库**：`state/library.json`（0600 + 原子 rename），规范键 `canonicalKey`（归一化歌名 + 艺人 + 时长），状态集合 `LIBRARY_STATUSES = ['present','synced','checking','suppressed','pending','uncertain']`；`updateLibraryFromReport` 并入本轮结果，`librarySummary` / `libraryLines` 供展示，`uncoveredForTarget` 找目标未覆盖的曲目。源码：`library.ts`、`cli.ts:cmdLibrary`、`server.ts`（`GET /api/watch-state`、`POST /api/sync` 回 `library`）。

## How to get to it (user POV)

- 终端：`node cli.ts watch --interval 300` 常驻；`node cli.ts watch --once` 跑一轮；加 `--dry-run` 先看会做什么。
- 统一喜欢库：`node cli.ts library`（或 `--json`）看每首歌在三个平台的状态与目标 ID。
- 页面：`http://127.0.0.1:8730/` 的 watch 面板显示同样的摘要（`/api/watch-state`）。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- `bin/doctor.sh` 可驱动；**正式轮次需要写入授权**（`watch --once` 会真实同步并保活），`--dry-run` 不需要。
- 已跑 `bin/state-backup.sh "$RUN_DIR"`；已记平台基线与 `state/library.json` / `state/watch-cursors.json` 是否存在。
- 先跑 `preview-all` 摸清缺口，避免正式轮次一次写入一大片。

驱动命令：

```bash
node cli.ts preview-all --json | tee "$RUN_DIR/02-preview-all.json"
node cli.ts watch --once --dry-run --json | tee "$RUN_DIR/03-watch-dryrun.json"
sha256sum state/ledgers/*.json state/library.json state/watch-cursors.json state/sessions/*.json 2>/dev/null \
  | tee "$RUN_DIR/04-hashes-after-dryrun.txt"
node cli.ts watch --once --json | tee "$RUN_DIR/05-watch-round1.json"; echo "exit=$?"
node cli.ts watch --once --json | tee "$RUN_DIR/06-watch-round2.json"; echo "exit=$?"
node cli.ts library --json    | tee "$RUN_DIR/07-library.json"
curl -sS --noproxy '*' http://127.0.0.1:8730/api/watch-state | tee "$RUN_DIR/08-watch-state.json"
ls -l state/library.json state/watch-cursors.json | tee "$RUN_DIR/09-library-perm.txt"
```

观察点：

- **`--dry-run` 零副作用**：与 dry-run 前相比，`state/ledgers/*.json`、`state/library.json`、`state/watch-cursors.json`、`state/sessions/*.json` 的 sha256 完全一致；基线不存在的 `library.json` 仍不存在；`directions[].status` 写明「若正式执行会怎样」。
- **正式轮次结构**：`rounds[0].platforms[]`（`logged` / `paused` / `message`）、`rounds[0].directions[]`（`status` / `written` / `message`）、`rounds[0].keepalive[]`、`rounds[0].library`（`tracks` 与 `byStatus`）。
- **幂等**：第二轮 `written` 全空、零尝试，平台条数不变。
- **单平台隔离**：把某平台会话 Cookie 改坏后跑一轮 → 只有该平台 `paused` 并带原因，其余方向照常，退出码仍 0。
- **目标不可用**：临时停掉目标桥 → 该方向失败/跳过且游标不推进；恢复后下一轮补齐（不丢歌）。
- **预算截断**：`--search-limit 1` 时被跳过的条目为 `unresolved`，该方向游标不推进。
- **喜欢库**：`library --json` 的 `byStatus` 分布与 `tracks` 映射（含 `targetId`）；`state/library.json` 为 `-rw-------`；`/api/watch-state` 与 CLI 摘要一致。
- **不可写方向**：汽水缺签名服务时相关方向被跳过并给出原因，不是静默失败。

证据：`01-baseline.txt`、`02`–`09`、桥与服务日志尾部（`tail -n 200`）、`10-counts-after.txt`。

复原：

- 平台侧：按 `restore.md` 删回本轮写入的曲目并回读确认条数回基线。
- 本地：`bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes`，还原账本、`library.json`、`watch-cursors.json` 与会话保活字段；若基线没有 `library.json`，复原后确认它已消失。

## Gotchas

- `--dry-run` 不刷新会话、不落盘 `expired`：想验证保活必须跑正式轮次。
- 正式 `--once` 会真的写平台数据，别把它当「只是看看」。
- 游标只在方向真正完成后推进，「失败不丢歌」正是靠不推进实现的；看到下轮重复处理同一批不要当成重复写入。
- 单平台 401 不影响退出码（仍 0），别只看退出码判断成功。
- `state/library.json` 是跨平台规范键的统一喜欢库，不是某个平台的原始列表；同一首歌在三个平台会合并成一条。
- 汽水无签名服务导致方向不可写，这不是 watch 故障。
