---
name: verify-music-pilot
description: "Verify music-pilot v2 end to end: launch an isolated compiled server with a disposable SQLite vault and loopback platform mocks, run read-only doctor checks, drive the L1 web console (Playwright Chromium) and HTTP API, capture screenshots + DB side-effect evidence, and clean up strictly by recorded PID without deleting evidence. Use whenever verifying music-pilot v2 UI, API, auth gate, rebind, retry, or settings behavior."
---

# Verify music-pilot v2

本项目专属验证 skill 面向冷启动 Agent，用于在不接触任何真实音乐账号或外网平台的前提下，以隔离、可并行、可取证的方式驱动 `music-pilot` v2 的真实编译产物（Fastify 服务端 + `SqliteVaultStore` + `packages/web/dist` L1 暖光液态玻璃控制台）。

## E2E 回归套件（一条命令，首选）

日常回归**不要手写一次性脚手架**。仓库内已沉淀一条命令可重复执行的确定性浏览器 E2E 套件：

```bash
npm run build          # 首次或产物过期时；套件需要 dist/ 与 packages/web/dist/
npm run test:e2e
```

可选参数（透传给 `.agents/skills/verify-music-pilot/scripts/run-e2e.mjs`）：

```bash
# 保留截图与报告供人工审阅
npm run test:e2e -- --evidence-dir /tmp/verify-music-pilot-e2e-proof

# 保留自动创建的临时证据目录
npm run test:e2e -- --keep-evidence

# 指定浏览器驱动（默认自动探测）
npm run test:e2e -- --python /Users/tonry/.local/share/uv/tools/playwright/bin/python
npm run test:e2e -- --chromium "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

- **退出码**：`0` 全部通过；`1` 存在失败步骤、结果文件不可信、阶段未执行或清理后仍有残留；`2` 环境不可用（缺构建产物、找不到可用 Chromium 驱动，或 `--evidence-dir` 被路径安全拒绝——**绝不静默假通过**）。
- **结果新鲜度**：每次运行生成唯一 `runId`；每个阶段启动前先删除上一轮遗留的 `phase-*.result.json`，并把 `--run-id` 传入驱动写入结果 JSON。读取时强制校验文件存在且 `runId` 与本次一致，缺失 / 无法解析 / `runId` 不匹配一律判 FAIL——**复用旧证据目录或驱动未真实执行都不可能假通过**。
- **自包含与隔离**：自动创建独立临时数据目录（含临时 SQLite、`server.log`、`master.key`）与空闲端口（`--port 0`）；临时目录、显式 `--evidence-dir` 与 `--master-key-file` 全部经 `path-safety.mjs` 校验（**用 `lstatSync` + `readlinkSync` 逐层解析符号链接后再判，悬空符号链接同样会被解析到真实目标**），拒绝文件系统根、真实 `$HOME`、`~/.music-pilot` 及其子路径，以及与临时数据目录重叠的证据目录，**绝不触碰 `~/.music-pilot`**。
- **拒绝跟随符号链接写入**：任何产物（`report.json`、`report.md`、`phase-*.{config,result}.json`、主密钥文件）在写入前都用 `lstatSync` 判定目标是否为符号链接（含悬空链接），是则直接拒绝。证据目录内预先存在的 `report.json -> ~/.music-pilot/report.json` 之类链接会在**任何写入之前**以退出码 `2` 被拒绝；`launch.mjs` / `verify-server.mjs` 的 `--master-key-file` 指向符号链接时以退出码 `1` 拒绝——两种情况保护区均为零写入。
- **零残留**：无论成功、失败还是被信号打断，一律按已登记数据目录的 `verify-instance.json` / `server.pid` 记录 PID 停止全部实例并删除临时数据目录；汇总行如实报告 `残留进程 / 残留临时目录 / 残留临时文件 / 残留临时根`，并核对 `cleanup.mjs` 的真实 `stopResult.stopped` 与 `dataDirRemoved`——任何一项不为真都不会被报成「残留 0」。
- **信号安全**：`launch.mjs` 调用**之前**即登记目标数据目录；`SIGINT` / `SIGTERM` 到达时先终止活跃子进程，再按记录 PID 停掉所有已登记目录上的 detached server 并清理，最后以退出码 `130` 退出。
- **浏览器驱动探测**：优先 `MUSICPILOT_E2E_PYTHON` / `--python`；显式传入 `--python` 时**只探测它且不回退**。探测要求解释器真实输出有效的 Playwright 探测 JSON——退出码 0 但无输出的可执行文件（例如 `/usr/bin/true`）会被拒绝；全部不可用时以退出码 `2` 输出可操作的安装/指定提示。
- **产物位置**：
  - 默认：证据写入临时目录，跑完即删；
  - `--evidence-dir <dir>` / `--keep-evidence`：保留 `report.json`、`report.md`、`phase-*.{config,result}.json` 与 28 张场景截图（命名见下）。

### 场景覆盖范围

共 6 个阶段、29 个断言步骤（`main` 8 / `persist` 3 / `auth` 5 / `v21` 5 / `antiban` 5 / `scan` 3）。

| 场景 | 覆盖内容 | 关键断言 |
| --- | --- | --- |
| 1. 三页双端布局与触控健康 | `main` 阶段 1280×800 与 390×844 走查音乐库 / 同步动态 / 平台连接 | 每页 `scrollWidth <= innerWidth`；阶段首步与末步各断言一次零 `pageerror`、零 console error、零非预期 4xx/5xx（末步覆盖场景 2、3 全程） |
| 2. 音乐库筛选、换绑与横条排序稳定 | 搜索、「需留意」筛选、详情抽屉手动换绑 | 换绑弹出「已同步到 Apple Music」、写入 SQLite 且状态切为 `synced`；最近红心横条按入库时间稳定排序（换绑不插队重排） |
| 3. AI 开关持久化 + 同步幂等 | 平台连接页点击 AI 开关、触发同步两次 | 开关落盘且刷新后保持；首轮新增写入、次轮命中缓存并「跳过写入」且零重复行 |
| 4. 管理员口令鉴权闭环 | 独立 `--with-auth` 实例（`auth` 阶段） | 未登录 401 且控制台锁定；错口令拒登；正确口令在浏览器浮层解锁；登出后恢复拦截；末步断言零 `pageerror` 且除白名单路径的预期 401 外零失败响应（**本阶段不检查 console error**） |
| 5. 重启持久化与敏感扫描 | 停止 PID 后重启连接同一临时 SQLite（`persist` + `scan` 阶段） | 曲目标题、两次换绑选定的目标条目 ID（`platform_items.platform_track_id`）与 `sync_status='synced'`、以及 `aiFallbackEnabled` 设置完整保留；末步断言零 `pageerror` 与零非预期 4xx/5xx（**本阶段不检查 console error**）；全部实例的服务端日志与 SQLite 明文列零模拟凭据/口令泄露——任一预期 `server.log` 或 SQLite 文件缺失即判 FAIL，**不按空文件静默跳过** |
| 6. 五平台连接与按平台历史导入配置持久化 + 断开保曲库 | 独立 `--multi-platform` 实例（`v21` 阶段） | 桌面与移动双端完整展示汽水/网易云/QQ/Apple Music/Spotify 5 张已连接卡片且零横向溢出；按平台独立维护历史起点与 `起始日期` 并在刷新后保持；`DELETE /v1/connections/qq` 仅标记未连接且 Vault 曲库零删除 |
| 7. 多目标 429 冷却跨路由隔离 + Apple 搜歌零个人头 + 单曲 400 不阻塞 | 独立 `--antiban-demo` 实例（`antiban` 阶段） | 编译产物 `buildCatalogHeaders` 不含 `Media-User-Token` / `Music-User-Token`；Apple 429 时健康 Spotify 仍成功写入、源游标冻结、单曲 400 不阻塞后续正常曲目；冷却期内 `GET /v1/targets/apple-music/search` 直接返回 429 且零新增上游调用；三页界面零恐吓文案且同步动态展示真实歌名 |

### 覆盖边界（不夸大）

- 仅在外部平台边界使用回环确定性 mock（`verify-server.mjs`），其中 `antiban` 阶段直接运行**真实编译后的 `AppleMusicWebAdapter`** 并注入回环 `fetchImpl` 抓取真实出站 HTTP 请求头；不触达任何真实音乐平台、扫码网关或外网网页登录弹窗。
- 敏感扫描覆盖本次各实例（`main`、`main-restarted`、`auth`、`v21`、`antiban`）的 `server.log`、对应 SQLite 文本列，以及存活实例的 HTTP 响应体与响应头（含 `200`、`401`、`429` 与鉴权实例未登录/错口令/登录后/登出后响应），不扫描系统其他位置。
- `run-e2e.mjs` 对全部 6 个阶段强制校验固定必跑步骤 ID 清单（`EXPECTED_STEP_IDS`），缺项、重复、未登记或失败一律判 FAIL；`s3_sync_and_idempotency` 通过 `GET /__verify/write-stats` 严格校验第二轮幂等同步触发的真实外部 `addToLibrary` 增量 `=== 0`。
- 实例以 `aiConfigured: false` 启动，**不覆盖真实 LLM 调用**；AI 兜底识别路径在本套件中不触发。
- 鉴权（场景 4）、重启持久化（场景 5）与防封号（场景 7）阶段只断言 `pageerror` 与失败响应，不检查 console error。
- 历史导入串行排队动画依赖多页慢速上游，目前通过组件单测覆盖，本回归套件重点覆盖按平台独立配置持久化与断开保曲库。

截图命名：`s1-{desktop,mobile}-{vault,activity,connections}.png`、`s2-{search,attention,rebind-qilixiang,after-rebind,strip-scrolled,strip-reset}.png`、`s3-{ai-off,ai-off-after-reload,after-first-sync,after-second-sync}.png`、`s4-{locked,wrong-password,unlocked,logged-out}.png`、`s5-{tracks,settings}-after-restart.png`、`s6-{five-platforms-desktop,five-platforms-mobile,per-platform-import-persisted,after-disconnect-vault-preserved}.png`、`s7-antiban-{vault,activity}.png`。

后续的 Launch / Doctor / Drive / Evidence / Cleanup 章节用于**单步排查与自定义取证**，日常回归请直接用 `npm run test:e2e`。

## Launch

先确保仓库已编译出 `dist/` 与 `packages/web/dist/`：

```bash
npm run build
```

然后启动一个独立实例（默认分配空闲回环端口与独立临时数据目录，自动执行 SQLite 迁移并预置 4 首演示曲目）：

```bash
DATA_DIR="/tmp/verify-music-pilot-data-run1"
EVIDENCE_DIR="/tmp/verify-music-pilot-proof"

node .agents/skills/verify-music-pilot/scripts/launch.mjs \
  --port 0 \
  --data-dir "$DATA_DIR" \
  --evidence-dir "$EVIDENCE_DIR"
```

- 如需验证管理员口令鉴权浮层，追加 `--with-auth --password <pass>`（不传 `--password` 时默认使用 `verify-pass-123`）。
- 如需空库冷启动测试，追加 `--no-seed`。
- 如需**复用已有临时数据目录**验证进程重启持久化，追加 `--reuse-data-dir`（仍要求目录带有托管标记且通过 `path-safety.mjs`），并用 `--master-key-file <path>` 让新旧实例共享同一把 AES-256-GCM 主密钥（否则重启后凭据无法解密）。`--master-key-file` 同样经过 `path-safety.mjs` 校验：拒绝文件系统根、真实 `$HOME`、`~/.music-pilot` 及其子路径（解析符号链接后再判），被拒绝时以退出码 `1` 输出 JSON 错误且不写入任何文件。
- **并行隔离**：每次运行使用不同的 `--data-dir`（及 `--port 0` 自动选空闲端口），多实例互不共享 SQLite 文件或 PID 记录。
- **真正就绪判断**：`launch.mjs` 不会只检查 `/health`，而是依次确认：
  1. `GET /health` 返回 HTTP `200` 且 `{ status: "ok", database: "connected" }`；
  2. `GET /` 返回 HTTP `200` 且包含 `<div id="root"` 静态前端入口；
  3. `GET /v1/auth/status` 返回预期 `authEnabled`；
  4. 非鉴权且预置演示数据时，`GET /v1/vault/tracks?limit=10` 返回 `total >= 1`。
- **记录与日志**：启动成功后在 `<data-dir>/verify-instance.json` 写入 `pid`、`url`、`port`、`dbPath`、`evidenceDir`、`authEnabled`、`seedTrackIds`；服务端输出写入 `<data-dir>/server.log`。detached 服务端 PID 另会在拉起后立即写入 `<data-dir>/server.pid`，以覆盖「进程已拉起但状态文件尚未写出」的窗口。

## Doctor

在驱动页面或排查异常前，先执行只读健康核查：

```bash
node .agents/skills/verify-music-pilot/scripts/doctor.mjs --data-dir "$DATA_DIR"
```

只读核查覆盖 5 项：
1. `process_alive`：记录的 `pid` 仍存活；
2. `health_endpoint`：`GET /health` 正常且 SQLite 已连接；
3. `web_index`：`GET /` 静态 Web 首页可达；
4. `auth_status`：`GET /v1/auth/status` 与启动模式一致；
5. `sqlite_migrations`：以只读模式打开 `dbPath`，确认 `__schema_migrations` 已包含 `0000_init.sql` 与 `0001_pr5_l1_web.sql`，并报告当前 `canonical_tracks` 数量。

全部通过时退出码为 `0`，任一项失败时退出码为 `1` 并输出 JSON 诊断。

## Drive

优先使用稳定语义句柄（ARIA role、`aria-label`、按钮文案、真实 HTTP 路由），不要依赖脆弱坐标。

### 1. 默认优先：`orca browser`（Orca 内置浏览器）

在 Orca 环境中（`orca browser tab list` 可正常执行时），**默认优先使用 `orca browser`**——可实时可视化操作、读取无障碍快照、交互、截屏，且完成后必须关闭自己新建的标签页：

```bash
INSTANCE_URL=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$DATA_DIR/verify-instance.json','utf8')).url)")

# 1) 打开新标签页并记录 browserPageId（并发安全）
TAB_JSON=$(orca browser tab create --url "$INSTANCE_URL" --json)
PAGE_ID=$(node -e "const d = JSON.parse(process.argv[1]); console.log(d.result?.browserPageId ?? d.browserPageId ?? '');" "$TAB_JSON")

# 2) 等待主界面就绪并抓取无障碍快照与截图
orca browser wait --page "$PAGE_ID" --text "音乐库" --timeout 10000
orca browser snapshot --page "$PAGE_ID" > "$EVIDENCE_DIR/orca-vault-snapshot.txt"
SHOT_JSON=$(orca browser screenshot --page "$PAGE_ID" --json)
SHOT_PATH=$(node -e "const d = JSON.parse(process.argv[1]); console.log(d.result?.path ?? d.path ?? '');" "$SHOT_JSON")
cp "$SHOT_PATH" "$EVIDENCE_DIR/orca-vault-desktop.png"

# 3) 交互示例（使用快照中的 @eN 引用）
# orca browser fill --page "$PAGE_ID" --element @e3 --value "夜曲"
# orca browser click --page "$PAGE_ID" --element @e5

# 4) 验证结束后务必关闭自己创建的标签页
orca browser tab close --page "$PAGE_ID"
```

- 切换移动端视口：`orca browser viewport --page "$PAGE_ID" --width 390 --height 844`（核对结束后可 `--reset` 或直接关闭标签页）。
- 完整截图：`orca browser full-screenshot --page "$PAGE_ID"`。

### 2. 回落方案：Playwright Chromium（脱离 Orca 或无头 CI 环境）

当 `orca browser` 不可用（脱离 Orca 或无头 CI）时，使用 `drive-vault.py` 驱动本机 Playwright Chromium：

```bash
/Users/tonry/.local/share/uv/tools/playwright/bin/python \
  .agents/skills/verify-music-pilot/scripts/drive-vault.py \
  --url "$INSTANCE_URL" \
  --evidence-dir "$EVIDENCE_DIR"
```

- 常用稳定句柄与视口：
  - 桌面视口：`1280×800`；移动视口：`390×844`（校验 `document.documentElement.scrollWidth <= window.innerWidth` 与 `aria-label="移动端主导航"`）。
  - 顶栏导航：`aria-label="主导航"` 下的按钮 `音乐库` / `同步动态` / `平台连接` / `立即同步`。
  - 音乐库检索：`aria-label="搜索音乐库"` 输入框、`清空` 按钮、`全部` / `需留意 (N)` 筛选胶囊。
  - 歌曲详情 Sheet：`role="dialog" aria-label="歌曲详情"`、`关闭`、`让 AI 重试`、`不对？挑一首替代`、`选这首`。
  - 同步偏好开关：`role="switch" aria-label="后台自动静默同步"`、`role="switch" aria-label="AI 智能版本识别"`。
  - 解锁浮层：`role="dialog"` 标题 `解锁音乐库控制台`、`aria-label="管理员口令"`、`解锁并进入`。

### 3. HTTP API 核查配方

```bash
curl -fsS "$INSTANCE_URL/health"
curl -fsS "$INSTANCE_URL/v1/auth/status"
curl -fsS "$INSTANCE_URL/v1/vault/tracks?limit=10"
curl -fsS "$INSTANCE_URL/v1/activity?limit=10"
curl -fsS "$INSTANCE_URL/v1/connections"
curl -fsS "$INSTANCE_URL/v1/settings"
```

完整用户视角功能地图见 [`features/README.md`](./features/README.md)。

## Evidence

所有证据统一写入启动时指定的 `--evidence-dir`（例如 `/tmp/verify-music-pilot-proof`），并满足以下证明标准：

1. **走真实用户路径**：通过浏览器点击/输入或公开 HTTP 路由操作，不调用内部测试 setter 或绕过 Seam。
2. **记录动作与结果**：保留操作前、操作中（筛选/弹窗/候选列表）和操作后的多张截图，而非只拍一张终态图。
3. **核对持久副作用**：同时核对 HTTP 响应状态码与 SQLite 只读查询结果（例如 `platform_items` 中是否写入目标记录、`sync_events` 是否追加事件、`user_settings` 开关是否落盘）。
4. **回环 Mock 边界**：仅在 `SourceAdapter` / `TargetAdapter` Seam 边界使用确定性本机 mock（`verify-server.mjs`），绝不触碰真实音乐账号或外网接口。

典型 SQLite 副作用核对命令：

```bash
node -e "
const Database = require('better-sqlite3');
const fs = require('node:fs');
const meta = JSON.parse(fs.readFileSync('$DATA_DIR/verify-instance.json','utf8'));
const db = new Database(meta.dbPath, { readonly: true, fileMustExist: true });
console.log(JSON.stringify({
  items: db.prepare('SELECT canonical_track_id, platform, role, platform_track_id, sync_status FROM platform_items WHERE canonical_track_id = ?').all('11111111-1111-4111-8111-111111111103'),
  events: db.prepare('SELECT resolution_stage, status, reason FROM sync_events WHERE canonical_track_id = ? ORDER BY created_at DESC LIMIT 3').all('11111111-1111-4111-8111-111111111103')
}, null, 2));
db.close();
"
```

## Cleanup

**仅按 `verify-instance.json` 记录的 PID 精准停止进程，严禁按进程名使用 `pkill` 或 `killall`。**
清理会删除临时 `--data-dir`（临时 SQLite、日志与状态文件），但**绝不删除 `--evidence-dir` 中的证据文件**：

```bash
node .agents/skills/verify-music-pilot/scripts/cleanup.mjs --data-dir "$DATA_DIR"
```

清理完成后脚本会输出 `stopResult`、`dataDirRemoved: true` 以及 `evidencePreserved`（包含保留下来的文件清单）。即使某次驱动失败，也必须执行 `cleanup.mjs` 避免残留进程与端口。

## Helpers

全部可执行脚本位于 `.agents/skills/verify-music-pilot/scripts/`：

| 脚本 | 作用 | 调用示例 |
| --- | --- | --- |
| `run-e2e.mjs` | **一条命令确定性 E2E 回归套件入口**（编排实例、驱动、清理与报告；含 runId 结果新鲜度校验、路径安全校验与信号安全停机） | `node .agents/skills/verify-music-pilot/scripts/run-e2e.mjs [--evidence-dir <dir>] [--keep-evidence] [--port 0] [--python <path>] [--chromium <path>] [--launch-timeout-ms <n>]` |
| `e2e-driver.py` | 由 `run-e2e.mjs` 调用的 Playwright 驱动（`main` / `persist` / `auth` / `v21` / `antiban` / `scan` 六阶段） | 由 `run-e2e.mjs` 自动调用，无需手动调用 |
| `launch.mjs` | 校验路径安全、迁移临时库、预置演示数据、后台启动并等待全链路就绪 | `node .agents/skills/verify-music-pilot/scripts/launch.mjs --port 0 --data-dir <dir> --evidence-dir <dir> [--with-auth] [--password <pw>] [--no-seed] [--reuse-data-dir] [--master-key-file <path>]` |
| `path-safety.mjs` | 规范化真实路径、拦截根目录/主目录/`~/.music-pilot`/重叠目录与托管标记校验 | 由 `launch.mjs` 与 `cleanup.mjs` 内部共用 |
| `verify-server.mjs` | 由 `launch.mjs` 托管运行的编译后服务端（挂载回环 mock adapter） | 由 `launch.mjs` 自动拉起，无需手动调用 |
| `doctor.mjs` | 只读健康检查（PID、`/health`、`/`、`/v1/auth/status`、SQLite 迁移） | `node .agents/skills/verify-music-pilot/scripts/doctor.mjs --data-dir <dir>` |
| `drive-vault.py` | 脱离 Orca / 无头 CI 时的 Playwright Chromium 回落驱动脚本（「音乐库浏览与一键替代」） | `/Users/tonry/.local/share/uv/tools/playwright/bin/python .agents/skills/verify-music-pilot/scripts/drive-vault.py --url <url> --evidence-dir <dir>` |
| `cleanup.mjs` | 按记录 PID 停止进程、删除临时目录并保留证据目录 | `node .agents/skills/verify-music-pilot/scripts/cleanup.mjs --data-dir <dir>` |
