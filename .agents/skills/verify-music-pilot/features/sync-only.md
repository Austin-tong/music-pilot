# 单曲 `--only` 真实同步与幂等复测

用户先预览，确认后只把指定的一首歌从源平台同步到目标平台「我喜欢」；同样的命令再跑一次不会重复写入；`--only` 写错或留空时一律零写入报错。

## Sub-features

- **授权写入**：`node cli.ts sync <源> <目标> --yes [--json] [--only <源ID>…]` 与 `POST /api/sync {from,to,confirm:true,…}`（`confirm` 必须为 true）。不带 `--yes` 时只预览并以退出码 2 结束。源码：`cli.ts:cmdSync`、`engine.ts:sync`、`server.ts`。
- **`--only` 精确限定**：只处理指定的源曲目 ID；未知 ID 直接报错且零写入；显式传 `--only ""` 或 `" , "` 解析不出有效 ID 时报错退出，**绝不放宽成全量**。源码：`cli.ts:onlyOf`。
- **落盘时机**：`sync` 在发出第一条写入前把 `suppressions` / `checkings` / `restores` 统一落盘（预览只在内存里算）。源码：`engine.ts:sync`、`ledger.ts:saveLedger`。
- **写入适配**：网易云 `POST /like {id, like:'true', timestamp, csrf_token}`；QQ `POST /api/qq/song/like {accountId, accountToken, like:true, track:{source:'qq', id}}`；汽水需 `QISHUI_SIGNER_URL`，缺失则拒绝写入。源码：`adapters.ts`。
- **幂等**：再次执行同一 `--only`，条目 `state: "done"`、`report.written` 为空、零尝试。源码：`engine.ts`（已写入判定）、`ledger.ts:decideWrite` / `canResend`。
- **报告**：`report.written`（成功写入的目标 ID）、`report.aborted`（中止，退出码 3）；`engine.ts:reportSummary` / `planSummary`。

## How to get to it (user POV)

- 终端：`node cli.ts sync netease qq --only 436514312 --yes`，看到「写入 1 首：成都 / 赵雷 → 003TLWoN0gQnP5」；再跑一次看到「无需写入」。
- 页面：选方向、点「同步」并在确认框确认；不确认时接口直接拒绝。
- 写错 ID：终端报错点名该 ID，退出码非 0，什么都没写。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- `bin/doctor.sh` 结论为 `可驱动只读+写入`；**已拿到明确写入授权**（授权来源写进报告）。
- 已跑 `bin/state-backup.sh "$RUN_DIR"`；已记平台基线（目标「我喜欢」条数、选定曲目是否在库）。
- 选定一首「源在库、目标未收藏、目标可搜得到」的曲目：先用 `preview --only` 确认 `state: "ready"` 且 `targetId` 明确。
- 平台侧删除手段可用（见 `restore.md`）：QQ `song/like {like:false}`；网易云 `/playlist/tracks?op=del`。

驱动命令（凭证走环境变量，不写进命令与证据）：

```bash
node cli.ts preview netease qq --only <源ID> --search-limit 8 --json | tee "$RUN_DIR/02-preview-only.json"
node cli.ts sync netease qq --only <源ID> --yes --json | tee "$RUN_DIR/03-sync-run1.json"; echo "exit=$?"
# 平台回读（QQ 示例）
curl -sS --noproxy '*' -X POST http://127.0.0.1:3300/api/qq/song/like/check \
  -H 'content-type: application/json' -d '{"ids":["'"$TARGET_ID"'"]}' | tee "$RUN_DIR/04-likecheck-after-run1.json"
# 幂等复测
node cli.ts sync netease qq --only <源ID> --yes --json | tee "$RUN_DIR/05-sync-run2.json"; echo "exit=$?"
# 边界：未知 ID / 空 --only / 不带 --yes
node cli.ts sync netease qq --only 999999999 --yes --json | tee "$RUN_DIR/06-sync-unknown-only.json"; echo "exit=$?"
node cli.ts sync netease qq --only '' --yes        | tee "$RUN_DIR/07-sync-empty-only.txt";  echo "exit=$?"
node cli.ts sync netease qq --only <源ID>           | tee "$RUN_DIR/08-sync-no-yes.txt";       echo "exit=$?"
node cli.ts library --json | tee "$RUN_DIR/09-library.json"
sha256sum state/ledgers/*.json state/library.json 2>/dev/null | tee "$RUN_DIR/10-state-hashes.txt"
```

观察点：

- **run1**：`report.written` 含目标 ID；平台回读「在库」；目标条数 +1；账本条目 `confirmed`。
- **run2（幂等）**：`written: []`、条目 `state: "done"`、零尝试；平台条数不变。
- **未知 ID**：非零退出、错误信息点名该 ID、平台条数与状态哈希不变。
- **空 `--only`**：报错退出，绝不放宽成全量。
- **不带 `--yes`**：只打印预览，退出码 2，零写入。
- `--search-limit` 只影响搜索预算，`--only` 之外零写入。
- 网易云写入后 `/likelist` 可能滞后超过 1 分钟：判据用「喜欢的音乐」歌单；二次同步因目标列表再次见到该曲目而记 `done`（防缓存读下可能短暂进 `checking`，**不补写**）。
- `library --json`：该曲目映射含 `targetId`，状态 `synced`。

证据：`01-baseline-counts.txt`、`02`–`10` 的输出、`11-counts-after.txt`；`accountToken` / Cookie 只走环境变量，不落证据。

复原：

- 平台侧（按 `restore.md`）：QQ `song/like {like:false}` 后 `like/check` 回读为 false、条数回基线；网易云 `/playlist/tracks?op=del&pid=<歌单ID>&tracks=<id>` 后用 `/playlist/track/all`（带唯一 `timestamp`）回读确认不在库。
- 本地：`bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes`，还原账本与 `library.json`。

## Gotchas

- 网易云删歌不能用 `/like?like=false`：实测返回 200 但不删歌，用它「复原」会留下脏数据。
- 网易云桥对 200 响应挂 2 分钟 apicache，会让「二次同步看起来没生效」；回读必须带唯一 `timestamp` 或 `x-apicache-force-fetch: true`。
- QQ 写入需要 `accountToken`（来自 `GET /api/qq/playback/session`）；桥不可达时 `MUSICPILOT_TRUST_BRIDGE=enforce` 会拒绝发送任何凭证。
- 汽水写入需要签名服务，本机没有：`sync` 拒绝写入，预览仍可用——这是预期，不是缺陷。
- 写入幂等不等于可以无脑重放：中途 401 或账号漂移会中止（`report.aborted`，退出码 3），先看账本再决定是否重跑。
- `--only` 只能收窄、不能放大；要全量就显式不带 `--only`。
