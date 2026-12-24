# 前置：凭证只读抽取、基线快照与落盘脱敏

本文件**不是**功能验收文档（不套「四节」契约），而是每个 run 开跑前要粘进当前 shell 的工具集：只读抽取凭证到环境变量、给平台侧基线拍**完整 ID 列表**快照、把响应脱敏后落盘、保证退出码不被 `tee` 吞掉。`features/*.md` 里的驱动命令都假定这些函数已经定义。

## 0. 环境与 run 目录

```bash
REPO="$(git rev-parse --show-toplevel)"
export MUSICPILOT_STATE="${MUSICPILOT_STATE:-$REPO/state}"
export MUSICPILOT_NETEASE_BASE=http://127.0.0.1:3000
export MUSICPILOT_QQ_BASE=http://127.0.0.1:3300
export MUSICPILOT_TRUST_BRIDGE=enforce
export MUSICPILOT_VERIFY_EVIDENCE="${MUSICPILOT_VERIFY_EVIDENCE:-$HOME/.local/share/music-pilot-verify/evidence}"
RUN_DIR="$MUSICPILOT_VERIFY_EVIDENCE/$(date +%Y%m%d-%H%M%S)-<feature>"
mkdir -p "$RUN_DIR" && chmod 700 "$RUN_DIR"
```

## 1. 工具函数（粘进当前 shell）

下面这段可以整段粘贴，也可以整段注入（只取两个标记之间的函数行，跳过围栏；标记必须独占一行）：

```bash
eval "$(awk '/^<!-- helpers:begin -->$/{f=1;next} /^<!-- helpers:end -->$/{f=0} f && !/^```/' \
  .agents/skills/verify-music-pilot/features/pre-check.md)"
```

<!-- helpers:begin -->
```bash
# ---------- 凭证只读抽取：只写环境变量，不打印凭证本身；任何一步失败即非零退出 ----------
cred_netease_cookie() {   # -> NETEASE_COOKIE
  NETEASE_COOKIE="$(node -e 'const s=require(process.argv[1]);process.stdout.write(s.cookie??"")' \
    "$MUSICPILOT_STATE/sessions/netease.json")" \
    && [ -n "$NETEASE_COOKIE" ] || { echo "网易云会话缺 cookie（未登录？）" >&2; return 1; }
  export NETEASE_COOKIE
}
cred_netease_uid() {      # -> NETEASE_UID
  NETEASE_UID="$(node -e 'const s=require(process.argv[1]);process.stdout.write(String(s.accountId??""))' \
    "$MUSICPILOT_STATE/sessions/netease.json")" \
    && [ -n "$NETEASE_UID" ] || { echo "网易云会话缺 accountId" >&2; return 1; }
  export NETEASE_UID
}
cred_qq_account_id() {    # -> QQ_ACCOUNT_ID
  QQ_ACCOUNT_ID="$(node -e 'const s=require(process.argv[1]);process.stdout.write(String(s.accountId??""))' \
    "$MUSICPILOT_STATE/sessions/qq.json")" \
    && [ -n "$QQ_ACCOUNT_ID" ] || { echo "QQ 会话缺 accountId" >&2; return 1; }
  export QQ_ACCOUNT_ID
}
cred_qq_account_token() { # -> QQ_ACCOUNT_TOKEN（每次现取，不复用旧值）
  QQ_ACCOUNT_TOKEN="$(curl -sS --noproxy '*' -m 10 "$MUSICPILOT_QQ_BASE/api/qq/playback/session" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const t=j.accountToken??j.data?.accountToken??"";if(!t){process.stderr.write("accountToken 为空\n");process.exit(1)}process.stdout.write(t)})')" \
    || { echo "取 QQ accountToken 失败（桥不可达或未登录）" >&2; return 1; }
  export QQ_ACCOUNT_TOKEN
}
cred_netease_liked_pid() { # -> NETEASE_LIKED_PID：/user/playlist 按 more 翻页、offset 按实际返回条数递增，找 specialType=5 且归属当前 uid
  NETEASE_LIKED_PID="$(env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
      NETEASE_BASE="${MUSICPILOT_NETEASE_BASE:-http://127.0.0.1:3000}" \
      NETEASE_UID="$NETEASE_UID" NETEASE_COOKIE="$NETEASE_COOKIE" \
      node -e '
      (async () => {
        const base = process.env.NETEASE_BASE
        const uid = String(process.env.NETEASE_UID ?? "")
        const cookie = process.env.NETEASE_COOKIE ?? ""
        if (!uid) { console.error("缺 NETEASE_UID（先跑 cred_netease_uid）"); process.exit(1) }
        const PAGE = 50            // 与引擎 USER_PLAYLIST_PAGE 一致
        const MAX_PAGES = 500      // 与引擎 MAX_PAGES 一致
        let stamp = Date.now()     // 每次请求都换唯一 timestamp，绕开桥的 2 分钟 apicache
        let offset = 0             // 按**实际返回条数**递增，上游短页返回时不跳条目
        for (let page = 0; page < MAX_PAGES; page += 1) {
          stamp += 1
          const url = `${base}/user/playlist?uid=${uid}&limit=${PAGE}&offset=${offset}&timestamp=${stamp}-${offset}`
          const res = await fetch(url, { headers: { Cookie: cookie } })
          if (!res.ok) { console.error(`/user/playlist HTTP ${res.status}（offset=${offset}）`); process.exit(2) }
          const j = await res.json()
          if (!Array.isArray(j.playlist)) { console.error(`/user/playlist 缺 playlist 数组（offset=${offset}）`); process.exit(2) }
          const list = j.playlist
          for (const entry of list) {
            if (Number(entry?.specialType) !== 5) continue
            const owner = entry.userId ?? entry.creator?.userId
            if (owner === undefined || owner === null) {
              console.error("specialType=5 的歌单缺所属账号 ID（userId / creator.userId），无法确认归属，中止")
              process.exit(1)
            }
            if (!/^\d+$/.test(String(owner)) || String(owner) !== uid) {
              console.error(`specialType=5 的歌单 ${entry.id} 不属于当前账号（owner=${owner}，uid=${uid}），中止`)
              process.exit(1)
            }
            if (!/^\d+$/.test(String(entry.id))) { console.error(`歌单 ID 非法：${entry.id}`); process.exit(1) }
            process.stdout.write(String(entry.id))
            return
          }
          if (j.more !== true) break
          if (list.length === 0) { console.error(`空页却 more=true（offset=${offset}）：分页异常，中止`); process.exit(17) }
          offset += list.length    // 用实际返回条数推进，避免上游返回短页时跳过条目
        }
        console.error(`翻遍 ${MAX_PAGES} 页仍找不到 specialType=5 的「喜欢的音乐」歌单`)
        process.exit(1)
      })().catch((e) => { console.error(String(e)); process.exit(1) })
    ')" \
    && [ -n "$NETEASE_LIKED_PID" ] \
    || { echo "动态发现网易云「喜欢的音乐」歌单失败" >&2; return 1; }
  export NETEASE_LIKED_PID
}

# ---------- 平台基线：完整曲目 ID 列表（不是条数） ----------
# 网易云：/playlist/track/all 按实际 songs.length 递增 offset 读到空页，按 ID 去重；
#         空页却 more=true、整页没有新曲目 都判分页异常（非零退出），绝不「只读一页」。
netease_liked_ids() {
  env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
    NETEASE_BASE="${MUSICPILOT_NETEASE_BASE:-http://127.0.0.1:3000}" \
    NETEASE_LIKED_PID="$NETEASE_LIKED_PID" NETEASE_COOKIE="$NETEASE_COOKIE" \
    node -e '
      (async () => {
        const base = process.env.NETEASE_BASE
        const pid = process.env.NETEASE_LIKED_PID
        const cookie = process.env.NETEASE_COOKIE
        const seen = new Set()
        let offset = 0
        for (;;) {
          const url = `${base}/playlist/track/all?id=${pid}&limit=500&offset=${offset}&timestamp=${Date.now()}-${offset}`
          const res = await fetch(url, { headers: { Cookie: cookie } })
          if (!res.ok) { console.error(`网易云回读 HTTP ${res.status}`); process.exit(2) }
          const j = await res.json()
          const songs = j.songs ?? []
          if (songs.length === 0) {
            if (j.more === true) { console.error("空页却 more=true：分页异常"); process.exit(17) }
            break
          }
          const before = seen.size
          for (const s of songs) seen.add(String(s.id))
          if (seen.size === before) { console.error("整页没有新曲目：分页没有前进"); process.exit(17) }
          offset += songs.length
        }
        process.stdout.write([...seen].join("\n") + "\n")
      })().catch(e => { console.error(String(e)); process.exit(1) })
    '
}
# QQ：喜欢列表固定 ID qq-liked:201；响应 {loggedIn, trackIds, tracks}，未登录回 401
qq_liked_ids() {
  curl -sS --noproxy '*' -m 30 -f "$MUSICPILOT_QQ_BASE/api/qq/playlist/tracks?id=qq-liked:201" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);if(j.loggedIn===false){process.stderr.write("QQ 未登录\n");process.exit(1)}const ids=(j.trackIds??[]).map(String).filter(Boolean);const out=ids.length?ids:(j.tracks??[]).map(t=>String(t.mid??t.id??"")).filter(Boolean);process.stdout.write(out.join("\n")+"\n")})'
}

# ---------- 落盘：先脱敏再写文件；保留真实退出码 ----------
redact() {  # stdin -> stdout：键名匹配 cookie|token|secret|apikey|password|sessionid|sid_ 的值换成 <redacted>
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const drop=/cookie|token|secret|apikey|password|sessionid|sid_/i;const walk=v=>{if(v&&typeof v==="object"){for(const k of Object.keys(v)){if(drop.test(k))v[k]="<redacted>";else walk(v[k])}}return v};try{process.stdout.write(JSON.stringify(walk(JSON.parse(s)),null,2)+"\n")}catch{process.stdout.write("<non-json>\n")}})'
}
save_json() {  # save_json <文件名> <命令…>：先落临时文件取真实退出码，再脱敏写证据
  local out="$RUN_DIR/$1"; shift
  local tmp code=0
  tmp="$(mktemp)" || return 1
  "$@" > "$tmp" 2>&1 || code=$?          # 不走管道：管道里 $? 是最后一个命令（redact）的退出码
  redact < "$tmp" > "$out" || { rm -f "$tmp"; echo "脱敏写盘失败：$out" >&2; return 1; }
  rm -f "$tmp"
  [ "$code" -eq 0 ] || { echo "命令失败（exit=$code）：$*" >&2; return "$code"; }
}
run() {       # run <文件名> <命令…>：原样落盘并把真实退出码写进文件（不经过 tee / 管道）
  local out="$RUN_DIR/$1"; shift
  local code=0
  "$@" > "$out" 2>&1 || code=$?
  echo "exit=$code" >> "$out"
  return "$code"
}
```
<!-- helpers:end -->

## 2. 开跑前的固定动作

```bash
cred_netease_cookie && cred_netease_uid && cred_qq_account_id && cred_netease_liked_pid
cred_qq_account_token            # 票据每次现取；写入前若过期就重取
netease_liked_ids > "$RUN_DIR/01-baseline-netease-ids.txt"   # 分页读到空页 + 去重
qq_liked_ids      > "$RUN_DIR/01-baseline-qq-ids.txt"
run 01-baseline-counts.txt wc -l "$RUN_DIR"/01-baseline-*-ids.txt
{
  echo "# baseline $(date -Is)"
  echo "netease liked pid = $NETEASE_LIKED_PID（动态发现 + 归属校验）"
  echo "netease ids = $(wc -l < "$RUN_DIR/01-baseline-netease-ids.txt")"
  echo "qq ids      = $(wc -l < "$RUN_DIR/01-baseline-qq-ids.txt")"
  echo "soda        = 本机无签名服务，只记登录状态"
} > "$RUN_DIR/baseline.md"
bash .agents/skills/verify-music-pilot/bin/state-backup.sh "$RUN_DIR"
```

判据用**完整 ID 列表**而不是 `/user/playlist` 的 `trackCount`（实测声明 559、实到 551）。

## 3. 落盘与收尾

- 平台响应一律 `save_json`（先脱敏再写）；CLI 的 `--json` 输出用 `run`（原样落盘 + 真实退出码）。
- **不要**先 `tee` 原始响应再事后删——凭证可能已经进了 shell 历史、进程列表或文件残留。
- 带 `apiKey` / `accountToken` / Cookie 的**请求体不要写进证据**；需要留档时只记字段名与类型。
- 收尾顺序固定：驱动与复原证据全部落盘 → `bin/evidence.sh "$RUN_DIR"` 固化清单 → `bin/cleanup.sh "$RUN_DIR"` 清场。

## Gotchas

- `cmd | tee` 会把退出码变成 0：空 `--only`（退出 1）、`sync` 不带 `--yes`（退出 2）、HTTP 400/502 都要看真实退出码或落盘的 HTTP 状态码。判据命令一律用 `run` / `save_json`（两者都不经过管道，退出码是真的）。
- 网易云分页：空页却 `more: true`、或整页没有新曲目，都是分页异常（`netease_liked_ids` 以退出码 17 中止），不能当「读完了」；只读 `limit=500&offset=0` 一页会把「还在库」误判成「已删」。
- 网易云歌单 ID 必须动态发现并校验归属（`specialType=5` 且 `userId ?? creator.userId` 等于当前 uid），不要写死本机 2278085550。`cred_netease_liked_pid` 按 `more` 翻页（每页 `limit=50`、上限 500 页，与引擎 `src/platforms/adapters.ts` 一致），`offset` 按**实际返回的 `list.length`** 递增（上游返回短页时不会跳过条目）：歌单超过 50 个时也能找到；翻页中「空页却 `more: true`」判分页异常（退出码 17），找不到或归属不符即失败，绝不退化成第一页的结果。
- QQ 喜欢列表 ID 固定 `qq-liked:201`（桥内 `QQ_LIKED_PLAYLIST_ID`，写接口用 `dirId: 201`）；`/api/qq/playlist/tracks` 未登录回 401 且 `loggedIn: false`。
- QQ `POST /api/qq/song/like/check` 的 `ids` 必须是 **mid**（`/^[a-zA-Z0-9]{1,64}$/`，≤100 个），响应是 `{success:true, liked:{<mid>: boolean}}`；`POST /api/qq/song/like` 的 `accountId`/`accountToken` 与桥内 Cookie 不一致会回 409。
- 凭证只走环境变量（`curl -H "Cookie: $NETEASE_COOKIE"`），不要 `set -x`；会话文件只记字段名与 sha256。
- `cred_qq_account_token` 每次现取：票据会过期，复用旧值会让写入回 409。
