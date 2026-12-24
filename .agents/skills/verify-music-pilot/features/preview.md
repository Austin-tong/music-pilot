# 无 LLM vs 有 LLM 双向只读预览

用户先看「这次会写哪些、哪些不确定」：预览从源平台「我喜欢」读全量，在目标平台搜索匹配，输出计划，**一个字节都不写**。没配 LLM 时同名多候选标 `uncertain`、搜不到标 `unmatched`，都不猜；配了 LLM 就让模型从真实候选里挑一个，模型异常一律退回 `uncertain`。

## Sub-features

- **单向预览**：`node src/cli.ts preview <源> <目标> [--json] [--only <源ID>…] [--search-limit N]` 与 `POST /api/preview {from,to,resolve,searchLimit}`。源码：`src/cli.ts:cmdPreview`、`src/core/engine.ts:buildPlan` / `preview`、`src/server.ts`。
- **六向总览**：`node src/cli.ts preview-all [--json]`、`POST /api/preview-all`；`node src/cli.ts directions` 列出六个方向。源码：`src/core/engine.ts:previewAll`、`src/cli.ts`。
- **无 LLM 匹配**：同名多候选 → `uncertain`（附 `reason`），目标平台搜不到同一录音（零候选）→ `unmatched`（`src/core/engine.ts:578`），绝不猜一个写。源码：`src/core/matcher.ts`（规则分支）、`src/core/engine.ts`（计划状态）。
- **有 LLM 匹配**：LLM 只能从**真实候选**里选一个 → `ready`；超时、401、非法 JSON、幻觉 ID 一律回落 `uncertain`，零写入。源码：`src/core/matcher.ts`、`src/core/llm-config.ts:resolveLlmConfig`。
- **汽水选单（源侧前置）**：汽水作源时先解析「我喜欢」来源——系统判据可用就用系统收藏；探测 fatal（鉴权失效、网络/协议异常、空响应、残缺包络）一律**中止且零写入，绝不回退旧选择**；只有平台明确回业务码 `1001`（无系统收藏）才用人工确认记录，且要求该歌单仍在本人歌单里、指纹 `id|ownerId|name` 未变，否则拒绝。两者都不成立时 `resolveSodaSelection` 抛 `Failure`（预览/同步都零写入中止），**绝不凭歌单名或 `is_favorite` 自动选中疑似自建歌单**。只读查看：`node src/cli.ts select soda --list`、`GET /api/soda/state`（回 `{logged, account, probe, candidates, selection}`）。确认/清除（**写本地状态** `state/selections/soda.json`，需先备份）：`node src/cli.ts select soda --confirm-system`、`--playlist <歌单ID> --confirm [--i-verified]`（命中疑似自建判据必须显式 `--i-verified`）、`--clear`；接口 `POST /api/soda/select {kind:'system'}` / `{kind:'playlist',id,verified}` / `{clear:true}`。选单参与账本作用域（`scopeOf([源, 源账号, selectionKey, 目标, 目标账号, 'system'])`，`src/core/engine.ts:376`）：**换选单就换 `plan.scope`、换账本文件**。源码：`src/platforms/soda-select.ts:resolveSodaSelection` / `probeSodaSystemFavorites` / `confirmSodaPlaylist` / `saveSodaSelection` / `clearSodaSelection` / `selectionKey`、`src/core/engine.ts:316-324`、`src/server.ts:190-215`、`src/cli.ts:255-290`。
- **预览零副作用**：`buildPlan` 只读；`suppressions` / `checkings` / `restores` 只在内存里算，由 `sync` 在发出第一条写入前统一落盘；预览不写 `state/library.json`、不推进 `state/watch-cursors.json`、不改账本。
- **搜索预算与节流**：`--search-limit`、节流 `MUSICPILOT_SEARCH_DELAY_MS`（默认 700ms）、405/429 退避重试 `MUSICPILOT_SEARCH_RETRY_LIMIT`（默认 3）；预算耗尽记 `truncated` 与 `budgetSkipped`（条目 `unresolved`）。
- **计划状态集合**：`present / done / ready / pending / checking / suppressed / uncertain / unmatched / unresolved / blocked`。源码：`src/core/engine.ts`（计划条目）、`src/core/ledger.ts`（`EntryState`）。
- **目标 ID 的读法**：计划条目里目标平台 ID 是 `item.target.id`（`item.ref.id` 是写入引用，QQ 另有 `ref.qqId` / `ref.songType`）；账本是 `entry.targetRef.id`；喜欢库是 `tracks[].platforms.<平台>.trackId`。**没有 `targetId` 这个字段**。

## How to get to it (user POV)

- 终端：`node src/cli.ts preview netease qq`，看到「待写入 N 首 / 不确定 M 首 / 已在目标 K 首」和逐首原因；`--json` 给出完整计划。
- 页面：打开 `http://127.0.0.1:8730/`，选一个方向看清单；不确定的条目会写明原因（如「同名多候选」「目标搜不到」）。
- 预览不改任何平台数据，用户可以放心反复跑。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- `bin/doctor.sh` 结论至少为 `可驱动只读`；源平台已登录且「我喜欢」非空。
- **不需要写入授权**：预览零写入。但要对比 LLM 开关，必须先备份（`bin/state-backup.sh "$RUN_DIR"`），因为切换 `enabled` 会改写 `state/llm.json`。
- 先按 `pre-check.md` 记平台基线：目标「我喜欢」完整曲目 ID 列表（网易云读「喜欢的音乐」歌单，**按实际返回条数递增 `offset` 分页读到空页并按 ID 去重**；QQ 读 `/api/qq/playlist/tracks?id=qq-liked:201`）与本地状态哈希。

驱动命令（`tee` 会吞退出码，统一用 `run`；平台响应先过 `redact` 再落盘）：

```bash
run 02-directions.txt node src/cli.ts directions
run 03-preview-netease2qq.json node src/cli.ts preview netease qq --json
run 04-preview-qq2netease.json node src/cli.ts preview qq netease --json
run 05-preview-all.json       node src/cli.ts preview-all --json
run 06-preview-only.json      node src/cli.ts preview netease qq --only "$SRC_ID" --search-limit 8 --json
run 07-state-hashes-before.txt sha256sum state/ledgers/*.json state/library.json state/watch-cursors.json

# 关掉 LLM（只改 enabled，保留 providers；管道直传，不把密钥落到证据文件）
node -e 'const c=require("./state/llm.json");c.enabled=false;process.stdout.write(JSON.stringify(c))' \
  | curl -sS --noproxy '*' -X POST http://127.0.0.1:8730/api/llm/config -H 'content-type: application/json' --data-binary @- \
  | redact > "$RUN_DIR/08-llm-off.json"; echo "exit=${PIPESTATUS[1]}"
run 09-preview-only-nollm.json node src/cli.ts preview netease qq --only "$SRC_ID" --search-limit 8 --json
# 把 LLM 指向必然失败的地址再跑（应回落 uncertain，零写入）
# 恢复：把 enabled 改回 true（activeId 保持原值），或用 state-restore.sh
```

观察点：

- **零写入**：预览前后目标平台条数不变；`state/ledgers/*.json`、`state/library.json`、`state/watch-cursors.json` 的 sha256 不变；`ls state/ledgers | wc -l` 不变；预览不会新建 `state/library.json`。
- **无 LLM**：同名多候选的条目 `state: "uncertain"` 且带 `reason`，零候选的条目是 `state: "unmatched"`；`ready` 只出现在目标可唯一判定的条目上。
- **有 LLM**：同一 `--only` 条目从 `uncertain` 变 `ready`，`item.target.id` 必须是搜索结果里真实存在的 ID；把 LLM 指向失败地址再跑 → 回到 `uncertain`，且状态哈希仍不变。
- `plan.searches` / `searchRetries` / `truncated` 反映搜索次数、重试与预算截断；被预算跳过的条目为 `unresolved`。
- 六向：`preview-all` 输出六个方向；`directions` 计数 6；汽水缺签名服务时预览照常出计划（写入阶段才会被拒）。

证据：`01-baseline-counts.txt`、`03`–`06`、`09` 的预览 JSON、`07-state-hashes-before.txt` 与 `10-state-hashes-after.txt`、`11-counts-after.txt`。收尾顺序：证据全部落盘 → `bin/evidence.sh "$RUN_DIR"` 固化清单 → `bin/cleanup.sh "$RUN_DIR"`。

复原：

```bash
node -e 'const c=require("./state/llm.json");c.enabled=true;process.stdout.write(JSON.stringify(c))' \
  | curl -sS --noproxy '*' -X POST http://127.0.0.1:8730/api/llm/config -H 'content-type: application/json' --data-binary @- \
  | redact > "$RUN_DIR/12-llm-restored.json"; echo "exit=${PIPESTATUS[1]}"
# 或直接还原整份状态
bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes
save_json 13-llm-config-after.json curl -sS --noproxy '*' http://127.0.0.1:8730/api/llm/config   # 与基线一致
```

预览不改平台数据，无需平台侧复原。

## Gotchas

- 网易云「我喜欢」的条数不能信 `/user/playlist` 的 `trackCount`（实测声明 559、实到 551）；判据用 `/playlist/track/all`，**按实际返回的 `songs.length` 递增 `offset` 分页读到空页（`code 200` + `songs: []`）并按曲目 ID 去重**，严禁只读 `limit=500&offset=0` 一页就当完整。
- 网易云桥对 200 响应挂 2 分钟 apicache：回读要带唯一 `timestamp` 查询参数或 `x-apicache-force-fetch: true` 头，否则「条数没变」可能只是缓存。
- QQ 搜索必须带登录 Cookie（`u.y.qq.com` 对无 Cookie 请求稳定回业务码 2001）；桥已打补丁，若换回未打补丁的桥会全量 500，表现为大片 `uncertain`。开工前按 `pre-check.md` 做一次只读预检。
- 预览**不落盘** `checking` / `suppressed`：删歌后的状态迁移在预览里看不到，必须跑 `sync --yes`（见 `suppression.md`）。
- 预览也不推进游标：游标只在 `watch` 正式轮里按**已决项**推进（见 `watch-library.md`），预览与 `watch --dry-run` 都不动 `state/watch-cursors.json`。
- 汽水写入需要 `QISHUI_SIGNER_URL`，本机没有：预览不受影响，`sync` 会拒绝写入。
- 汽水作源时若报「未确认汽水「我喜欢」来源，已零写入中止」：这是选单护栏，不是缺陷——先 `node src/cli.ts select soda --list` 看系统判据与候选，再 `--confirm-system` 或 `--playlist <ID> --confirm`（疑似自建要加 `--i-verified`）。确认/清除会写 `state/selections/soda.json`，属于本地状态写入，必须先 `state-backup.sh`、收尾 `state-restore.sh`；换选单会换 `plan.scope`，旧账本不会自动迁移。
- LLM 只允许从真实候选里选；`item.target.id` 不在候选列表里就是幻觉，判 `changed`。
- `uncertain` / `unmatched` 不是失败：它们是「不猜、不写」的预期结果，别把大量 `uncertain` 直接当成缺陷。
- `tee` 会把左边命令的退出码变成 0：预览命令虽然不写平台数据，也要用 `run` 包装才能在报告里写下真实退出码。
