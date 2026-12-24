# 无 LLM vs 有 LLM 双向只读预览

用户先看「这次会写哪些、哪些不确定」：预览从源平台「我喜欢」读全量，在目标平台搜索匹配，输出计划，**一个字节都不写**。没配 LLM 时同名多候选或搜不到就标 `uncertain` 不猜；配了 LLM 就让模型从真实候选里挑一个，模型异常一律退回 `uncertain`。

## Sub-features

- **单向预览**：`node cli.ts preview <源> <目标> [--json] [--only <源ID>…] [--search-limit N]` 与 `POST /api/preview {from,to,resolve,searchLimit}`。源码：`cli.ts:cmdPreview`、`engine.ts:buildPlan` / `preview`、`server.ts`。
- **六向总览**：`node cli.ts preview-all [--json]`、`POST /api/preview-all`；`node cli.ts directions` 列出六个方向。源码：`engine.ts:previewAll`、`cli.ts`。
- **无 LLM 匹配**：同名多候选或零候选 → `uncertain`（附 `reason`），绝不猜一个写。源码：`matcher.ts`（规则分支）、`engine.ts`（计划状态）。
- **有 LLM 匹配**：LLM 只能从**真实候选**里选一个 → `ready`；超时、401、非法 JSON、幻觉 ID 一律回落 `uncertain`，零写入。源码：`matcher.ts`、`llm-config.ts:resolveLlmConfig`。
- **预览零副作用**：`buildPlan` 只读；`suppressions` / `checkings` / `restores` 只在内存里算，由 `sync` 在发出第一条写入前统一落盘；预览不写 `state/library.json`、不推进 `state/watch-cursors.json`、不改账本。
- **搜索预算与节流**：`--search-limit`、节流 `MUSICPILOT_SEARCH_DELAY_MS`（默认 700ms）、405/429 退避重试 `MUSICPILOT_SEARCH_RETRY_LIMIT`（默认 3）；预算耗尽记 `truncated` 与 `budgetSkipped`（条目 `unresolved`，不推进游标）。
- **计划状态集合**：`present / done / ready / pending / checking / suppressed / uncertain / unmatched / unresolved / blocked`。源码：`engine.ts`（计划条目）、`ledger.ts`（`EntryState`）。

## How to get to it (user POV)

- 终端：`node cli.ts preview netease qq`，看到「待写入 N 首 / 不确定 M 首 / 已在目标 K 首」和逐首原因；`--json` 给出完整计划。
- 页面：打开 `http://127.0.0.1:8730/`，选一个方向看清单；不确定的条目会写明原因（如「同名多候选」「目标搜不到」）。
- 预览不改任何平台数据，用户可以放心反复跑。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- `bin/doctor.sh` 结论至少为 `可驱动只读`；源平台已登录且「我喜欢」非空。
- **不需要写入授权**：预览零写入。但要对比 LLM 开关，必须先备份（`bin/state-backup.sh "$RUN_DIR"`），因为切换 `enabled` 会改写 `state/llm.json`。
- 先记平台基线：目标「我喜欢」条数（网易云读「喜欢的音乐」歌单、QQ 读 `/api/qq/playlist/tracks`）与本地状态哈希。

驱动命令：

```bash
node cli.ts directions
node cli.ts preview netease qq --json | tee "$RUN_DIR/02-preview-netease2qq.json"
node cli.ts preview qq netease --json | tee "$RUN_DIR/03-preview-qq2netease.json"
node cli.ts preview-all --json     | tee "$RUN_DIR/04-preview-all.json"
node cli.ts preview netease qq --only <源ID> --search-limit 8 --json | tee "$RUN_DIR/05-preview-only.json"
sha256sum state/ledgers/*.json state/library.json state/watch-cursors.json 2>/dev/null | tee "$RUN_DIR/06-state-hashes-before.txt"

# 关掉 LLM（只改 enabled，保留 providers；管道直传，不把密钥落到证据文件）
node -e 'const c=require("./state/llm.json");c.enabled=false;process.stdout.write(JSON.stringify(c))' \
  | curl -sS --noproxy '*' -X POST http://127.0.0.1:8730/api/llm/config -H 'content-type: application/json' --data-binary @-
node cli.ts preview netease qq --only <源ID> --search-limit 8 --json | tee "$RUN_DIR/07-preview-only-nollm.json"
# 把 LLM 指向必然失败的地址再跑（应回落 uncertain，零写入）
# 恢复：把 enabled 改回 true（activeId 保持原值），或用 state-restore.sh
```

观察点：

- **零写入**：预览前后目标平台条数不变；`state/ledgers/*.json`、`state/library.json`、`state/watch-cursors.json` 的 sha256 不变；`ls state/ledgers | wc -l` 不变；预览不会新建 `state/library.json`。
- **无 LLM**：同名多候选或零候选的条目 `state: "uncertain"` 且带 `reason`；`ready` 只出现在目标可唯一判定的条目上。
- **有 LLM**：同一 `--only` 条目从 `uncertain` 变 `ready`，`targetId` 必须是搜索结果里真实存在的 ID；把 LLM 指向失败地址再跑 → 回到 `uncertain`，且状态哈希仍不变。
- `plan.searches` / `searchRetries` / `truncated` 反映搜索次数、重试与预算截断；被预算跳过的条目为 `unresolved`。
- 六向：`preview-all` 输出六个方向；`directions` 计数 6；汽水缺签名服务时预览照常出计划（写入阶段才会被拒）。

证据：`01-baseline-counts.txt`、`02`–`05`、`07` 的预览 JSON、`06-state-hashes-before.txt` 与 `08-state-hashes-after.txt`、`09-counts-after.txt`。

复原：

```bash
node -e 'const c=require("./state/llm.json");c.enabled=true;process.stdout.write(JSON.stringify(c))' \
  | curl -sS --noproxy '*' -X POST http://127.0.0.1:8730/api/llm/config -H 'content-type: application/json' --data-binary @-
# 或直接还原整份状态
bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes
curl -sS --noproxy '*' http://127.0.0.1:8730/api/llm/config   # 与基线一致
```

预览不改平台数据，无需平台侧复原。

## Gotchas

- 网易云「我喜欢」的条数不能信 `/user/playlist` 的 `trackCount`（实测声明 559、实到 551）；判据用 `/playlist/track/all`，读到空页（`code 200` + `songs: []`）即读完。
- 网易云桥对 200 响应挂 2 分钟 apicache：回读要带唯一 `timestamp` 查询参数或 `x-apicache-force-fetch: true` 头，否则「条数没变」可能只是缓存。
- QQ 搜索必须带登录 Cookie（`u.y.qq.com` 对无 Cookie 请求稳定回业务码 2001）；桥已打补丁，若换回未打补丁的桥会全量 500，表现为大片 `uncertain`。
- 预览**不落盘** `checking` / `suppressed`：删歌后的状态迁移在预览里看不到，必须跑 `sync --yes`（见 `suppression.md`）。
- 汽水写入需要 `QISHUI_SIGNER_URL`，本机没有：预览不受影响，`sync` 会拒绝写入。
- LLM 只允许从真实候选里选；`targetId` 不在候选列表里就是幻觉，判 `changed`。
- `uncertain` 不是失败：它是「不猜、不写」的预期结果，别把大量 `uncertain` 直接当成缺陷。
