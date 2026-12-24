# 用户删歌 checking→suppressed 与重新喜欢自愈

用户在目标 App 里把同步过来的歌取消喜欢后，Music Pilot 不会立刻补写：先进入 `checking` 观察，确认用户真的删了才 `suppressed`（不再写）；用户以后重新喜欢这首歌，它自动恢复纳入同步，全程零写入。

## Sub-features

- **首次查无 → `checking`**：`confirmed` 条目在目标列表首次查不到时 `markChecking`，本轮**不补写、不抑制**。源码：`src/core/ledger.ts:markChecking`、`src/core/engine.ts`。
- **观察窗口**：`MUSICPILOT_CHECKING_WINDOW_MS`（默认 120000ms）内保持 `checking` 不动，给用户反悔时间。源码：`src/core/engine.ts`。
- **窗口后按 ID 独立回读**：用 `target.has` 单独回读该曲目；回读失败保持 `checking`；仍不在库则 `bumpCheckingMiss`，`misses` 累加到 `CHECKING_MISS_LIMIT = 2` 转 `suppressed`，**转抑制时 `checkingSince` 会被清除**（`src/core/ledger.ts:465`）。源码：`src/core/ledger.ts:bumpCheckingMiss` / `CHECKING_MISS_LIMIT`、`src/core/engine.ts`。
- **`suppressed` 后零写入**：重复执行仍是 `suppressed`、`written: []`、零尝试。源码：`src/core/ledger.ts:decideWrite` / `canResend`。
- **重新喜欢自愈**：目标列表再次见到该曲目 → `restoreConfirmed`，计划条目 `state: "done"`、原因写「目标「我喜欢」再次见到该曲目：suppressed 恢复为 confirmed（不补写）」，零写入。源码：`src/core/ledger.ts:restoreConfirmed`、`src/core/engine.ts`。
- **落盘时机**：这些状态只在 `sync`（发出第一条写入前）落盘；预览只在内存里算，看不到迁移。源码：`src/core/engine.ts:sync`。
- **防误写护栏**：`assertNoDestructiveEntry`、`aliasBlocker`、`crossLedgerBlockers`——同曲目被其它方向占用或别名冲突时拒绝写入。源码：`src/core/ledger.ts`。
- **账本定位**：账本文件是 `state/ledgers/<scope>.json`，`scope` 是 `src/core/store.ts:scopeOf` 算出的 32 位 sha256（不是 `<源>2<目标>.json`），从 `preview` / `sync` 的 `--json` 输出里读 `plan.scope`。源码：`src/core/store.ts:52-57`、`src/core/engine.ts:342`。

## How to get to it (user POV)

- 用户在目标 App 里取消喜欢某首同步过来的歌。
- Music Pilot 下一轮不补写；再过一轮仍不在库，就把这首歌记成「用户已删，不再同步」。
- 用户以后在目标 App 里重新喜欢这首歌，下一轮它自动回到同步范围，且不会重复写入。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- 前置与 `sync-only.md` 相同：明确写入授权 + `bin/state-backup.sh "$RUN_DIR"` + 平台基线；且已有一首成功写入的曲目（`sync-only.md` 的 run1）。
- 凭证已按 `pre-check.md` 只读抽取（`QQ_ACCOUNT_ID`、`QQ_ACCOUNT_TOKEN` 现取；网易云用 `NETEASE_COOKIE` 与动态发现的 `NETEASE_LIKED_PID`）。
- 平台侧删除与重新喜欢手段可用：QQ `POST /api/qq/song/like {like:false|true}`；网易云 `/playlist/tracks?op=del`。
- 想快速复现就缩短观察窗口：`MUSICPILOT_CHECKING_WINDOW_MS=2000`（实测可用），否则默认 120 秒。

驱动命令（QQ 目标示例；凭证走环境变量，响应先脱敏再落盘；`tee` 会吞退出码，统一用 `run` / `save_json`）：

```bash
# 1) 目标侧删歌 + 回读
save_json 01-unlike.json curl -sS --noproxy '*' -X POST http://127.0.0.1:3300/api/qq/song/like -H 'content-type: application/json' \
  -d '{"accountId":"'"$QQ_ACCOUNT_ID"'","accountToken":"'"$QQ_ACCOUNT_TOKEN"'","like":false,"track":{"source":"qq","id":"'"$TARGET_ID"'"}}'
save_json 01b-likecheck.json curl -sS --noproxy '*' -X POST http://127.0.0.1:3300/api/qq/song/like/check \
  -H 'content-type: application/json' -d '{"ids":["'"$TARGET_ID"'"]}'
# 2) 删后第一次同步：应 checking，不补写
MUSICPILOT_CHECKING_WINDOW_MS=2000 run 02-run-checking.json node src/cli.ts sync netease qq --only "$SRC_ID" --yes --json
# 3) 窗口过后再跑：应 suppressed，零写入
sleep 3
MUSICPILOT_CHECKING_WINDOW_MS=2000 run 03-run-suppressed.json node src/cli.ts sync netease qq --only "$SRC_ID" --yes --json
# 4) 稳定性：再跑一次仍 suppressed
MUSICPILOT_CHECKING_WINDOW_MS=2000 run 04-run-suppressed-again.json node src/cli.ts sync netease qq --only "$SRC_ID" --yes --json
# 账本快照：文件名用 plan.scope，不用方向名
SCOPE="$(node -e 'const j=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.plan?.scope??"")' "$RUN_DIR/03-run-suppressed.json")"
[ -n "$SCOPE" ] || { echo "plan.scope 缺失：不能按方向名猜账本文件" >&2; exit 1; }
run 05-ledger-scope.txt echo "scope=$SCOPE"
cp "state/ledgers/$SCOPE.json" "$RUN_DIR/05-ledger-suppressed.json"
# 5) 目标重新喜欢 → 自愈
save_json 06-relike.json curl -sS --noproxy '*' -X POST http://127.0.0.1:3300/api/qq/song/like -H 'content-type: application/json' \
  -d '{"accountId":"'"$QQ_ACCOUNT_ID"'","accountToken":"'"$QQ_ACCOUNT_TOKEN"'","like":true,"track":{"source":"qq","id":"'"$TARGET_ID"'"}}'
MUSICPILOT_CHECKING_WINDOW_MS=2000 run 07-run-healed.json node src/cli.ts sync netease qq --only "$SRC_ID" --yes --json
cp "state/ledgers/$SCOPE.json" "$RUN_DIR/08-ledger-healed.json"
```

观察点：

- **删后第一次**：`written: []`，条目 `state: "checking"`，平台条数不回弹（没有补写）。
- **窗口后**：`state: "suppressed"`、`written: []`；账本该条目 `misses` 达到上限（`CHECKING_MISS_LIMIT = 2`），且 **`checkingSince` 已被清除**（`src/core/ledger.ts:465`）——不要指望抑制后还能从账本里读出观察起点。
- **稳定性**：再跑一次仍 `suppressed`、零写入、零尝试。
- **回读失败不误判**：临时停掉目标桥再跑一轮，应保持 `checking`，不得直接变 `suppressed`。
- **自愈**：重新喜欢后 `state: "done"`、原因含「suppressed 恢复为 confirmed（不补写）」、`written: []`；账本条目回 `confirmed`。
- **护栏**：同曲目被反向方向占用或别名冲突时，写入被 `aliasBlocker` / `crossLedgerBlockers` 拒绝，报告里有原因。

证据：`01`–`08` 的输出与账本快照（账本只含曲目信息，不含凭证）、`09-counts-each-step.txt`。收尾顺序：证据全部落盘 → `bin/evidence.sh "$RUN_DIR"` 固化清单 → `bin/cleanup.sh "$RUN_DIR"`。

复原：

- 平台侧：把目标侧状态还原到基线。**若本轮触发了「重新喜欢」而基线是「不在库」，结束时必须按基线再删一次并完整回读**：
  - QQ：`POST /api/qq/song/like {like:false}`（喜欢列表固定 ID `qq-liked:201`），再 `song/like/check` 响应里 `liked[<mid>]` 为 `false`；
  - 网易云：`POST /playlist/tracks?op=del&pid=<动态发现的歌单ID>&tracks=<id>`，再 `/playlist/track/all` 按实际返回条数递增 `offset` 读到空页回读确认；
  - 本轮若写过不止一首或跨了方向，用 `node .agents/skills/verify-music-pilot/bin/restore-targets.mjs --run-dir "$RUN_DIR"` 生成待删清单后逐首删除并逐首回读：**只取实际 `report.written`（源 ID）经同一 report 的 `plan.items` 映射出的目标 ID，按 `plan.to` 分流（`89-restore-qq.txt` / `89-restore-netease.txt`）并排除 `01-baseline-*-ids.txt` 里的基线 ID**；绝不按 `plan.items[].target.id` 全量汇总（`present` / `done` 带 `target.id`，是用户原有基线，全量汇总会误删真实收藏）。
- 本地：`bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes`，把 `state` / `misses` / `checkingSince` / `attempts` 全部还原；复核账本 sha256 与备份清单一致（脚本会校验备份来源目录并强制把目录收紧到 700、敏感文件收紧到 600）。

## Gotchas

- 预览**不落盘** `checking` / `suppressed`：必须跑 `sync --yes`，即使 `written` 为空也要跑，否则看不到任何迁移。
- 账本文件名不是 `netease2qq.json` 这种方向名：先从 `--json` 输出取 `plan.scope`，再去 `state/ledgers/<scope>.json` 找。
- 默认窗口 120 秒；设 `MUSICPILOT_CHECKING_WINDOW_MS=2000` 加速复现，但别设 0——那会丢掉「用户刚删先观察」的语义。
- 网易云删歌必须用 `/playlist/tracks?op=del`；`/like?like=false` 返回 200 但不删，会让整条链路看起来「删不掉」。
- 网易云 `/likelist` 滞后 + 桥 2 分钟 apicache 会让「还在库」看起来像没删；回读用歌单 + 绕缓存（唯一 `timestamp` 或 `x-apicache-force-fetch: true`）。
- `suppressed` 是「尊重用户删除」的预期终态，不是失败；不要当 bug 报。
- 只动本轮写入的那一首，不要用真实账号做大范围删除实验。
