# 基线复原与账本还原

每个写入型验收 run 的强制收尾：把平台侧「我喜欢」还原到开跑前的状态，把本地状态目录（账本、喜欢库、游标、LLM 配置、会话）还原到备份，并核验没有残留进程、证据完好。**多曲、跨方向都要逐首复原**，只删一首不算复原完。

## Sub-features

- **平台侧复原（QQ）**：`POST /api/qq/song/like {accountId, accountToken, like:false, track:{source:'qq', id}}`；回读 `POST /api/qq/song/like/check {ids:[id]}` 与 `GET /api/qq/playlist/tracks?id=qq-liked:201`（QQ 喜欢列表 ID **固定为 `qq-liked:201`**，`adapters.ts:651`）。`accountToken` 取自 `GET /api/qq/playback/session`。源码：`adapters.ts`（QQ 写/查）。
- **平台侧复原（网易云）**：`POST /playlist/tracks?op=del&pid=<喜欢的音乐歌单ID>&tracks=<id>`（带会话 Cookie）；回读 `/playlist/track/all?id=<pid>&limit=500&offset=<n>`，**按实际返回的 `songs.length` 递增 `offset` 分页读到空页并按曲目 ID 去重**（`adapters.ts:476-524`），严禁只读 `limit=500&offset=0` 一页。**不要用** `/like?like=false`——实测返回 200 但不删歌。
- **网易云歌单 ID 动态发现**：`/user/playlist?uid=<uid>&limit=50&offset=<n>` 里找 `specialType === 5` 的歌单，并**校验 `userId ?? creator.userId` 等于当前 uid**（不等或缺失即中止，`adapters.ts:398-455`）；**不写死本机的 2278085550**，换账号或换环境会直接删错歌单。
- **平台侧复原（汽水）**：本机无签名服务，不会产生写入；若配置了签名服务，需在官方客户端手动取消喜欢并回读确认。
- **本地状态备份与还原**：`bin/state-backup.sh` / `bin/state-restore.sh` 覆盖 `sessions/`、`ledgers/`、`library.json`、`watch-cursors.json`、`llm.json`、`selections/`、`soda-device.json`、`locks/`；清单只记录路径、大小、权限位与 sha256，不含凭证原文；来源目录写在 `$RUN_DIR/state-meta.json`，还原时校验目标目录一致；还原后目录强制 700、敏感文件强制 600。
- **账本还原**：把 `state/ledgers/<scope>.json` 恢复到备份（`state` / `misses` / `checkingSince` / `attempts` 全部回基线），并删除本轮新建的 scope 账本。`scope` 是 `store.ts:scopeOf` 算出的 32 位 sha256，从 `preview` / `sync` 的 `--json` 输出读 `plan.scope`。
- **喜欢库还原**：若基线没有 `state/library.json`，复原后必须确认它已消失，否则会污染后续 run。
- **收尾核验**：平台条数回基线、目标已无本轮曲目、清单校验通过、证据清单固化（`bin/evidence.sh`）、无残留进程（`bin/cleanup.sh`）。**顺序固定**：驱动与复原证据全部落盘 → `evidence.sh` 固化清单 → `cleanup.sh`。

## How to get to it (user POV)

用户不会主动做这一步。它是每个写入型验收 run 的强制收尾，报告里必须写出复原结果（平台条数前后、本地状态是否与备份一致、证据是否完好）。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- 本轮所有写入步骤已完成，驱动与复原的证据已落盘。
- `$RUN_DIR/state-backup/` 存在（`bin/state-backup.sh` 产物），`$RUN_DIR/baseline.md` 记录了基线完整曲目 ID 列表与关键曲目状态（网易云按分页读到空页）。
- 凭证按 `pre-check.md` **只读抽取**到环境变量，不写进命令历史与证据：

```bash
# 只读抽取（不打印凭证本身）
cred_netease_cookie        # -> NETEASE_COOKIE
cred_netease_uid           # -> NETEASE_UID
cred_qq_account_id         # -> QQ_ACCOUNT_ID
cred_qq_account_token      # -> QQ_ACCOUNT_TOKEN（每次从 /api/qq/playback/session 现取）
cred_netease_liked_pid     # -> NETEASE_LIKED_PID（/user/playlist specialType=5 + 归属校验）
```

驱动命令（响应先过 `redact` 再落盘，**不要先 `tee` 原始响应再事后删**；`tee` 会吞退出码，用 `run` / `save_json`）：

```bash
set -euo pipefail   # 复原块 fail-closed：任何一步失败立刻停手，绝不静默跳过（跑完可 `set +e`）
# 0) 汇总本轮写入的（源→目标）目标 ID：多曲、跨方向都逐首处理
node -e 'const fs=require("node:fs");const seen=new Set();for(const f of process.argv.slice(1)){const j=JSON.parse(fs.readFileSync(f,"utf8"));for(const it of (j.plan?.items??[])){if(it.target?.id)seen.add(it.target.id)}}process.stdout.write([...seen].join("\n")+"\n")' \
  "$RUN_DIR"/0*-sync-run*.json > "$RUN_DIR/89-restore-targets.txt" || { echo "汇总目标 ID 失败，中止复原" >&2; exit 1; }
# 文件为空 = 本轮没有写入任何目标 ID（正常），但仍要回读确认条数回基线

# 1) QQ：逐首取消喜欢 + 回读（喜欢列表固定 qq-liked:201）
while IFS= read -r id; do
  save_json "90-restore-qq-$id.json" curl -sS --noproxy '*' -X POST http://127.0.0.1:3300/api/qq/song/like \
    -H 'content-type: application/json' \
    -d '{"accountId":"'"$QQ_ACCOUNT_ID"'","accountToken":"'"$QQ_ACCOUNT_TOKEN"'","like":false,"track":{"source":"qq","id":"'"$id"'"}}'
  save_json "91-restore-qq-check-$id.json" curl -sS --noproxy '*' -X POST http://127.0.0.1:3300/api/qq/song/like/check \
    -H 'content-type: application/json' -d '{"ids":["'"$id"'"]}'
done < "$RUN_DIR/89-restore-targets.txt"
save_json 91b-restore-qq-list.json curl -sS --noproxy '*' "http://127.0.0.1:3300/api/qq/playlist/tracks?id=qq-liked:201"

# 2) 网易云：逐首从「喜欢的音乐」删 + 分页绕缓存回读
while IFS= read -r id; do
  save_json "92-restore-netease-$id.json" curl -sS --noproxy '*' -X POST \
    "http://127.0.0.1:3000/playlist/tracks?op=del&pid=$NETEASE_LIKED_PID&tracks=$id" -H "Cookie: $NETEASE_COOKIE"
done < "$RUN_DIR/89-restore-targets.txt"
netease_liked_ids > "$RUN_DIR/93-restore-netease-readback.txt"   # pre-check.md：分页读到空页 + 去重

# 3) 本地状态 → 证据清单 → 清场（顺序不能换）
run 94-state-restore.txt bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes
run 97-ledger-hashes.txt bash -c 'sha256sum state/ledgers/*.json 2>/dev/null || echo "（无账本文件）"'   # 放在固化清单之前，才会进证据清单
bash .agents/skills/verify-music-pilot/bin/evidence.sh "$RUN_DIR"     # 输出直接看终端：清单本身就是证据，不要把自己的输出重定向进 run 目录
run 96-cleanup.txt bash .agents/skills/verify-music-pilot/bin/cleanup.sh "$RUN_DIR"   # 这个文件必须在清单生成之后才创建
```

观察点：

- **QQ**：每个目标 ID 的 `like/check` 响应里 `liked[<mid>]` 都是 `false`；`/api/qq/playlist/tracks?id=qq-liked:201` 的 `trackIds` 条数回到基线。
- **网易云**：分页回读的完整 ID 列表里搜不到本轮任何目标 ID；条数回到基线。`/likelist` 可能继续滞后，**不作为判据**。
- **本地**：`state-restore.sh` 输出清单校验通过、来源目录匹配、权限已收紧；`state/ledgers/*.json` 的 sha256 与备份一致；本轮新建的 scope 账本已删除；`state/library.json` 的存在性与基线一致。
- **进程与证据**：`evidence.sh` 固化清单并全部校验通过；`cleanup.sh` 报告本轮 pid 已退出（按 `pids` + `pids.cmdline` 校验）、证据文件齐全；若 3000/3300/8730 仍被占用，注明那是其它工作区的服务。
- 报告里写一行复原结论，例如「平台条数 559→559、目标已无本轮曲目、本地清单一致、证据 N 个文件完好」。

证据：`89`–`97` 的输出。所有平台响应在落盘前已过 `redact`，Cookie / `accountToken` 不进证据。

复原：本文件本身就是复原步骤，执行完即代表本轮收尾完成。

## Gotchas

- 网易云 `/like?like=false` 返回 200 但不删歌；用它「复原」会留下脏数据。
- 网易云回读必须分页：`offset += songs.length` 读到空页（`code 200` + `songs: []`）并按 ID 去重；空页却带 `more: true`、或整页没有新曲目，都是分页异常要中止，不能当「读完了」。只读一页会把「还在库」误判成「已删」。
- 网易云桥 2 分钟 apicache + `/likelist` 滞后：立刻回读可能看不到变化，判据用歌单 + 唯一 `timestamp`（或 `x-apicache-force-fetch: true`）。
- 网易云歌单 ID 要动态发现并校验归属（`specialType=5` + `userId` 等于当前 uid），不要写死本机 ID。
- QQ `accountToken` 每次从 `/api/qq/playback/session` 现取；过期就重取，别复用旧值。QQ 喜欢列表 ID 固定 `qq-liked:201`。
- 还原状态目录会覆盖会话文件：若本轮重新扫码登录过，机械还原会把会话退回旧 Cookie（可能已失效）——这种情况选择「保留新会话」并写进报告。
- `state-restore.sh` 会保留还原前副本 `state-before-restore/`，它同样含凭证：留在 run 目录即可，绝不提交。
- 收尾只杀 `$RUN_DIR/pids` 里经 `pids.cmdline` 校验过的进程，禁止 `pkill -f node` / `killall node`；`cleanup.sh` 只报告端口占用，不盲杀。
- 证据目录只增不删：`cleanup.sh` 报证据缺失时要查原因，不要「顺手补一份」；`evidence.sh` 必须在 `cleanup.sh` 之前跑。
- 账本文件名是 `state/ledgers/<scope>.json`（`plan.scope` 的 32 位 sha256），不是 `<源>2<目标>.json`。
