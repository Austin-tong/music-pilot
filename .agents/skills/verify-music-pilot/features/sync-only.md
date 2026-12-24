# 单曲 `--only` 真实同步与幂等复测

用户先预览，确认后只把指定的一首歌从源平台同步到目标平台「我喜欢」；同样的命令再跑一次不会重复写入；`--only` 写错或留空时一律零写入报错。**单曲验收只能走 CLI 的 `--only`**：网页控制台的同步接口没有单曲限定，用它替代会把整向歌单写进目标平台。

## Sub-features

- **授权写入**：`node src/cli.ts sync <源> <目标> --yes [--json] [--only <源ID>…]`（`--yes` 必须显式给）。不带 `--yes` 时只预览并以退出码 2 结束。源码：`src/cli.ts:cmdSync`、`src/core/engine.ts:sync`。
- **网页同步没有单曲限定**：`POST /api/sync` 只接受 `confirm` / `from` / `to` / `searchLimit`，**没有 `only`**（`src/server.ts:286-297`），`confirm` 不为 true 直接拒绝。源码：`src/server.ts`。
- **`--only` 精确限定**：只处理指定的源曲目 ID；未知 ID 直接报错且零写入；显式传 `--only ""` 或 `" , "` 解析不出有效 ID 时以退出码 1 报错，**绝不放宽成全量**。源码：`src/cli.ts:onlyOf`（`src/cli.ts:112-113`）。
- **落盘时机**：`sync` 在发出第一条写入前把 `suppressions` / `checkings` / `restores` 统一落盘（预览只在内存里算）。源码：`src/core/engine.ts:sync`、`src/core/ledger.ts:saveLedger`。
- **写入适配**：网易云 `POST /like {id, like:'true', timestamp, csrf_token}`；QQ `POST /api/qq/song/like {accountId, accountToken, like:true, track:{source:'qq', id}}`；汽水需 `QISHUI_SIGNER_URL`，缺失则拒绝写入。源码：`src/platforms/adapters.ts`。
- **幂等**：再次执行同一 `--only`，条目 `state: "done"`、`report.written` 为空、零尝试。源码：`src/core/engine.ts`（已写入判定）、`src/core/ledger.ts:decideWrite` / `canResend`。
- **报告口径**：`report.written` 是**成功写入的源曲目 ID**（`src/core/engine.ts:896`/`983` 推入 `sourceId`），目标平台 ID 要从计划条目里读 `item.target.id`（写入引用是 `item.ref.id`，QQ 另有 `ref.qqId` / `ref.songType`）；`report.aborted` 为 true 时退出码 3。源码：`src/core/engine.ts:reportSummary` / `planSummary`。

## How to get to it (user POV)

- 终端：`node src/cli.ts sync netease qq --only 436514312 --yes`，看到「写入 1 首：成都 / 赵雷 → 003TLWoN0gQnP5」；再跑一次看到「无需写入」。
- 页面：选方向、点「同步」并在确认框确认；不确认时接口直接拒绝。页面同步是**整向**的，单曲验收不要用它。
- 写错 ID：终端报错点名该 ID，退出码非 0，什么都没写。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- `bin/doctor.sh` 结论为 `可驱动只读+写入`（需要时加 `--require-write`）；**已拿到明确写入授权**（授权来源写进 `00-authorization.txt`）。`ready=0` 只是说明这一轮没有可写条目，**不能**拿来当授权。
- 已跑 `bin/state-backup.sh "$RUN_DIR"`；已按 `pre-check.md` 记平台基线（目标「我喜欢」完整曲目 ID 列表，含分页回读；选定曲目是否在库）。
- 凭证已按 `pre-check.md` 只读抽取到环境变量（`NETEASE_COOKIE`、`QQ_ACCOUNT_ID`、`QQ_ACCOUNT_TOKEN`；`QQ_ACCOUNT_TOKEN` 每次从 `GET /api/qq/playback/session` 现取）。
- 选定一首「源在库、目标未收藏、目标可搜得到」的曲目：先用 `preview --only` 确认 `state: "ready"` 且 `item.target.id` 明确。目标平台搜不到同一录音时条目是 `unmatched`（零候选），不是 `uncertain`，这种曲目不能拿来写。

驱动命令（凭证走环境变量，不写进命令与证据；`tee` 会吞掉左边命令的退出码，所以统一用 `run` 包装或先落临时文件再核对退出码）：

```bash
# pre-check.md 里的 run / redact / save_json 已在当前 shell 生效
run 02-preview-only.json      node src/cli.ts preview netease qq --only "$SRC_ID" --search-limit 8 --json
run 03-sync-run1.json         node src/cli.ts sync netease qq --only "$SRC_ID" --yes --json
# 平台回读（QQ 示例；汽水无写入，网易云见 restore.md）
save_json 04-likecheck-after-run1.json curl -sS --noproxy '*' -X POST http://127.0.0.1:3300/api/qq/song/like/check \
  -H 'content-type: application/json' -d '{"ids":["'"$TARGET_ID"'"]}'
# 幂等复测
run 05-sync-run2.json         node src/cli.ts sync netease qq --only "$SRC_ID" --yes --json
# 边界：未知 ID / 空 --only / 不带 --yes
run 06-sync-unknown-only.txt  node src/cli.ts sync netease qq --only 999999999 --yes --json
run 07-sync-empty-only.txt    node src/cli.ts sync netease qq --only '' --yes
run 08-sync-no-yes.txt        node src/cli.ts sync netease qq --only "$SRC_ID"
# 账本与喜欢库指纹（账本文件名是 plan.scope 的 32 位 sha256，不是 <源>2<目标>.json）
SCOPE="$(node -e 'const j=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.plan?.scope??"")' "$RUN_DIR/03-sync-run1.json")"
[ -n "$SCOPE" ] || { echo "plan.scope 缺失：不能按方向名猜账本文件" >&2; exit 1; }
run 10-ledger-scope.txt echo "scope=$SCOPE"
run 10-state-hashes.txt sha256sum "state/ledgers/$SCOPE.json" state/library.json
run 09-library.json           node src/cli.ts library --json
```

观察点：

- **run1**：`report.written` 含**源**曲目 ID；目标平台 ID 从 `plan.items[].target.id` 读；平台回读「在库」；目标条数 +1；账本条目 `confirmed`。
- **run2（幂等）**：`written: []`、条目 `state: "done"`、零尝试；平台条数不变。
- **未知 ID**：非零退出、错误信息点名该 ID、平台条数与状态哈希不变。
- **空 `--only`**：退出码 1 报错，绝不放宽成全量。**必须核对真实退出码**——直接 `… | tee` 会把 1 变成 0。
- **不带 `--yes`**：只打印预览，退出码 2，零写入。
- `--search-limit` 只影响搜索预算，`--only` 之外零写入。
- 网易云写入后 `/likelist` 可能滞后超过 1 分钟：判据用「喜欢的音乐」歌单；二次同步因目标列表再次见到该曲目而记 `done`（防缓存读下可能短暂进 `checking`，**不补写**）。
- `library --json`：该曲目的映射在 `tracks[].platforms.qq.trackId`，状态 `synced`（没有 `targetId` 字段）。

证据：`01-baseline-counts.txt`、`02`–`10` 的输出、`11-counts-after.txt`；所有平台响应先过 `redact` 再落盘，Cookie / `accountToken` 只走环境变量。收尾顺序：驱动与复原证据全部落盘 → `bin/evidence.sh "$RUN_DIR"` 固化清单 → `bin/cleanup.sh "$RUN_DIR"`。

复原：

- 平台侧（按 `restore.md`）：先用 `node .agents/skills/verify-music-pilot/bin/restore-targets.mjs --run-dir "$RUN_DIR"` 生成待删清单——**只取实际 `report.written`（源 ID）经同一 report 的 `plan.items` 按 `source.id` 映射出的 `item.target?.id ?? item.ref?.id`，按 `plan.to` 分流成 `89-restore-qq.txt` / `89-restore-netease.txt`，并排除 `01-baseline-qq-ids.txt` / `01-baseline-netease-ids.txt` 里的基线 ID**；`present` / `done` / `uncertain` / `blocked` 一律不进待删名单（它们是用户原有基线，按 `plan.items[].target.id` 全量汇总会误删真实收藏）。清单里的 ID **逐首**删除（多曲、跨方向时也要逐首），删除后按分页完整回读确认条数回基线；QQ 喜欢列表固定 ID `qq-liked:201`，用 `song/like {like:false}` 后 `like/check` 响应里 `liked[<mid>]` 为 `false`；网易云用 `/playlist/tracks?op=del&pid=<动态发现的歌单ID>&tracks=<id>` 后用 `/playlist/track/all`（带唯一 `timestamp`、按实际返回条数递增 `offset` 读到空页）回读确认不在库。
- 本地：`bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes`，还原账本与 `library.json`（脚本会校验备份来源目录并把目录收紧到 700、敏感文件收紧到 600）。

## Gotchas

- 网易云删歌不能用 `/like?like=false`：实测返回 200 但不删歌，用它「复原」会留下脏数据。
- 网易云桥对 200 响应挂 2 分钟 apicache，会让「二次同步看起来没生效」；回读必须带唯一 `timestamp` 或 `x-apicache-force-fetch: true`。
- QQ 写入需要 `accountToken`（来自 `GET /api/qq/playback/session`）；桥不可达时 `MUSICPILOT_TRUST_BRIDGE=enforce` 会拒绝发送任何凭证。
- 汽水写入需要签名服务，本机没有：`sync` 拒绝写入，预览仍可用——这是预期，不是缺陷。
- 写入幂等不等于可以无脑重放：中途 401 或账号漂移会中止（`report.aborted`，退出码 3），先看账本再决定是否重跑。
- `--only` 只能收窄、不能放大；要全量就显式不带 `--only`。网页 `POST /api/sync` 连收窄都做不到。
- 账本文件名不是方向名：`state/ledgers/<scope>.json` 的 `scope` 是 `src/core/store.ts:scopeOf` 算出的 32 位 sha256，从 `--json` 输出的 `plan.scope` 取。
