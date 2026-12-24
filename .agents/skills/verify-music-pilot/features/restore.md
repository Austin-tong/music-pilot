# 基线复原与账本还原

每个写入型验收 run 的强制收尾：把平台侧「我喜欢」还原到开跑前的状态，把本地状态目录（账本、喜欢库、游标、LLM 配置、会话）还原到备份，并核验没有残留进程、证据完好。

## Sub-features

- **平台侧复原（QQ）**：`POST /api/qq/song/like {accountId, accountToken, like:false, track:{source:'qq', id}}`；回读 `POST /api/qq/song/like/check {ids:[id]}` 与 `GET /api/qq/playlist/tracks?id=<喜欢列表ID>`。`accountToken` 取自 `GET /api/qq/playback/session`。源码：`adapters.ts`（QQ 写/查）。
- **平台侧复原（网易云）**：`POST /playlist/tracks?op=del&pid=<喜欢的音乐歌单ID>&tracks=<id>`（带会话 Cookie）；回读 `/playlist/track/all?id=<pid>&limit=500&offset=0`（带唯一 `timestamp` 或 `x-apicache-force-fetch: true`）。**不要用** `/like?like=false`——实测返回 200 但不删歌。
- **平台侧复原（汽水）**：本机无签名服务，不会产生写入；若配置了签名服务，需在官方客户端手动取消喜欢并回读确认。
- **本地状态备份与还原**：`bin/state-backup.sh` / `bin/state-restore.sh` 覆盖 `sessions/`、`ledgers/`、`library.json`、`watch-cursors.json`、`llm.json`、`selections/`、`soda-device.json`、`locks/`；manifest 只记录路径、大小、权限位与 sha256，不含凭证原文。
- **账本还原**：把 `state/ledgers/<scope>.json` 恢复到备份（`state` / `misses` / `checkingSince` / `attempts` 全部回基线），并删除本轮新建的 scope 账本。
- **喜欢库还原**：若基线没有 `state/library.json`，复原后必须确认它已消失，否则会污染后续 run。
- **收尾核验**：平台条数回基线、目标已无本轮曲目、manifest 校验通过、无残留进程（`bin/cleanup.sh`）、证据文件齐全。

## How to get to it (user POV)

用户不会主动做这一步。它是每个写入型验收 run 的强制收尾，报告里必须写出复原结果（平台条数前后、本地状态是否与备份一致、证据是否完好）。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- 本轮所有写入步骤已完成，证据已落盘。
- `$RUN_DIR/state-backup/` 存在（`bin/state-backup.sh` 产物），`$RUN_DIR/baseline.md` 记录了基线条数与关键曲目状态。
- 凭证走环境变量（`NETEASE_COOKIE`、`QQ_ACCOUNT_TOKEN`、`QQ_ACCOUNT_ID`、`NETEASE_LIKED_PID`），不写进命令历史与证据。

驱动命令：

```bash
# QQ：取消喜欢 + 回读
curl -sS --noproxy '*' -X POST http://127.0.0.1:3300/api/qq/song/like -H 'content-type: application/json' \
  -d '{"accountId":"'"$QQ_ACCOUNT_ID"'","accountToken":"'"$QQ_ACCOUNT_TOKEN"'","like":false,"track":{"source":"qq","id":"'"$TARGET_ID"'"}}' \
  | tee "$RUN_DIR/90-restore-qq.json"
curl -sS --noproxy '*' -X POST http://127.0.0.1:3300/api/qq/song/like/check \
  -H 'content-type: application/json' -d '{"ids":["'"$TARGET_ID"'"]}' | tee "$RUN_DIR/91-restore-qq-check.json"
# 网易云：从「喜欢的音乐」歌单删 + 绕缓存回读
curl -sS --noproxy '*' -X POST "http://127.0.0.1:3000/playlist/tracks?op=del&pid=$NETEASE_LIKED_PID&tracks=$NETEASE_TRACK_ID" \
  -H "Cookie: $NETEASE_COOKIE" | tee "$RUN_DIR/92-restore-netease.json"
curl -sS --noproxy '*' "http://127.0.0.1:3000/playlist/track/all?id=$NETEASE_LIKED_PID&limit=500&offset=0&timestamp=$(date +%s%N)" \
  -H "Cookie: $NETEASE_COOKIE" | tee "$RUN_DIR/93-restore-netease-readback.json"
# 本地状态 + 收尾
bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes | tee "$RUN_DIR/94-state-restore.txt"
bash .agents/skills/verify-music-pilot/bin/cleanup.sh "$RUN_DIR"        | tee "$RUN_DIR/95-cleanup.txt"
sha256sum state/ledgers/*.json 2>/dev/null | tee "$RUN_DIR/96-ledger-hashes.txt"
```

观察点：

- **QQ**：`like/check` 对该 ID 返回「不在库」；`/api/qq/playlist/tracks` 条数回到基线。
- **网易云**：歌单回读里搜不到该 ID；条数回到基线。`/likelist` 可能继续滞后，**不作为判据**。
- **本地**：`state-restore.sh` 输出 manifest 校验通过；`state/ledgers/*.json` 的 sha256 与备份一致；本轮新建的 scope 账本已删除；`state/library.json` 的存在性与基线一致。
- **进程与证据**：`cleanup.sh` 报告本轮 pid 已退出、证据文件齐全；若 3000/3300/8730 仍被占用，注明那是其它工作区的服务。
- 报告里写一行复原结论，例如「平台条数 559→559、目标已无本轮曲目、本地 manifest 一致、证据 N 个文件完好」。

证据：`90`–`96` 的输出。回读结果里若含 Cookie / token，保存前抹掉。

复原：本文件本身就是复原步骤，执行完即代表本轮收尾完成。

## Gotchas

- 网易云 `/like?like=false` 返回 200 但不删歌；用它「复原」会留下脏数据。
- 网易云桥 2 分钟 apicache + `/likelist` 滞后：立刻回读可能看不到变化，判据用歌单 + 唯一 `timestamp`。
- QQ `accountToken` 每次从 `/api/qq/playback/session` 现取；过期就重取，别复用旧值。
- 还原状态目录会覆盖会话文件：若本轮重新扫码登录过，机械还原会把会话退回旧 Cookie（可能已失效）——这种情况选择「保留新会话」并写进报告。
- `state-restore.sh` 会保留还原前副本 `state-before-restore/`，它同样含凭证：留在 run 目录即可，绝不提交。
- 收尾只杀 `$RUN_DIR/pids` 里的进程，禁止 `pkill -f node` / `killall node`。
- 证据目录只增不删：`cleanup.sh` 报证据缺失时要查原因，不要「顺手补一份」。
