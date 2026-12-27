# Music Pilot

Music Pilot 把汽水音乐、网易云音乐和 QQ 音乐之间的「我喜欢」增量同步起来，免去逐首搜索和重复收藏。可以先看两个平台的差异，再单向补齐目标收藏；也可以后台定时巡检。同步**只新增，不删除**目标收藏，不下载或播放歌曲。预览不写收藏；找不到可靠匹配或无法确认账号、列表完整性时，不会盲目写入。

## 使用前

- 安装 **Node.js ≥ 22.18** 和 npm（CI 用 Node 24）。TypeScript 只用于构建和开发；编译后的程序没有 npm 运行时依赖。
- 网易云、QQ 各自需要兼容桥：[api-enhanced](https://github.com/neteasecloudmusicapienhanced/api-enhanced) 与 [simple-music](https://github.com/yyyangshenghao/simple-music)。本仓库不包含桥代码。macOS 与 Linux 上均可用下方的一键启动（Linux 用 `/proc` 做进程归属和凭证保护，macOS 等无 `/proc` 平台用 `ps` 校验托管进程身份并放行本机回环桥）；首次安装还需要 Git 和访问 npm、GitHub。
- 汽水默认直连；没有签名服务时仍可读、预览并作为同步源。写入汽水的系统「我喜欢」默认要求 `QISHUI_SIGNER_URL` 指向可用签名服务，本项目不提供此服务。汽水二次验证（`error_code=2046`）未实现。
- 各平台由你本人扫码授权，无须手工填入 Cookie 或 Token。第三方接口、登录风控与桥的兼容性可能变化；离线测试通过不代表真实平台一定可用。仅使用你信任的本地桥。

## 三种使用方式

### 1. 一键启动本地网页控制台（macOS / Linux）

在仓库根目录执行：

```bash
npm install && npm run build && npm run setup:bridges && npm start
```

打开 <http://127.0.0.1:8730/>，扫码登录后即可预览收藏差异并确认单向同步。控制台和托管桥只监听回环地址；按 `Ctrl+C` 只关闭本次 `npm start` 启动的控制台与桥，不会停止原本就在运行的桥。

以后直接 `npm start` 即可：缺少编译产物时会先构建，然后复用健康的桥或启动已安装的桥并等待就绪。默认不自动下载第三方代码；需要时运行 `npm run setup:bridges`，或显式用 `npm start -- --auto-setup`。首次安装会在桥数据目录的 `managed-v1/` 下按固定版本/提交安装和打补丁，不覆盖手动安装。启动网易云桥仍需要能连上其上游；在需要代理的网络里可按常规配置 `HTTPS_PROXY`，或给网易云桥设置 `MUSICPILOT_BRIDGE_PROXY`。

- `npm run bridges:start`：独立启动桥，保留运行，供后续命令行、`watch` 或控制台复用。
- `npm run bridges:status` / `npm run bridges:stop`：检查状态 / 只停止本目录、所配端口的托管进程。启动失败时查看 `managed-v1/run/<平台>-<端口>/bridge.log`。
- `npm run serve`：只跑已编译的控制台，不探测、安装或启停桥。用它时可自行配置 `MUSICPILOT_*_BASE`。`npm start -- --no-bridges` 只跳过桥管理，仍会在缺产物时构建，并按下表注入回环地址与默认 `MUSICPILOT_TRUST_BRIDGE=enforce`（可通过环境变量覆盖）。CLI、`watch` 和 `doctor` 也不启停桥；若 QQ 桥监听 `3300`，单独运行这些命令时请设置 `MUSICPILOT_QQ_BASE=http://127.0.0.1:3300`。
- `npm start` 默认注入 `MUSICPILOT_TRUST_BRIDGE=enforce`（若已设置环境变量则保留原值）；Linux 上发送凭证前须通过 `/proc` 桥归属校验，macOS 等无 `/proc` 平台对本机回环桥默认放行。

### 2. 命令行单次同步

以下以汽水 → 网易云为例，使用 `soda`、`netease`、`qq` 作为平台名：

```bash
npm run cli -- login soda
npm run cli -- login netease
npm run cli -- directions
npm run cli -- preview soda netease
npm run cli -- sync soda netease --yes
```

先预览，核对后再加 `--yes` 写入。可以用 `--only <源曲目ID[,ID...]>` 限定曲目；先把同一个筛选条件用于预览。不确定的同名候选默认不写；可选的大模型分析可以在控制台配置，也可通过环境变量配置（启用后，候选信息会发给所配置的服务）。

汽水系统收藏无法唯一判定时，可用 `npm run cli -- select soda --list` 查看并人工确认来源；不要仅凭歌单名称判断。人工确认的歌单仅用于读取，目标写入始终面向系统「我喜欢」。

### 3. 后台常驻自动同步

```bash
npm run watch -- --once --dry-run   # 先只读演练一轮
npm run watch                      # 常驻运行，默认每 300 秒巡检一轮
```

`watch` 默认只同步新增喜欢。每个方向按源、目标平台和账号分别建基线：首个健康轮次只把现有喜欢记入本地喜欢库和方向游标，不搜索、不写平台；此后只同步基线之外尚未处理的新增曲目。已确认的同步副本和写入结果未知的疑似副本不会作为新增再转发，避免把用户手动取消的红心加回来；原方向仍可独立补齐或回读确认。换号会建立独立基线。若要同步历史喜欢，显式运行 `npm run watch -- --once --backfill`；先加 `--dry-run` 可预览，且不会改动喜欢库、游标或会话。

`watch` 只写支持写入的平台；`--platforms netease,qq` 可缩小范围，`--interval <秒>` 可调整频率，`--once` 可交由 cron 或 systemd 调度。单平台过期或暂时不可用不会阻塞健康方向；已建基线方向中因临时读取故障或搜索预算未处理的新增会留给后续轮次。已发出但结果未知的写入仍只回读，不会盲目重发。`--json` 每方向报告 `baselineInitialized`（是否已建基线）、`newTrackIds`（待处理源 ID；回填时为触发缺口的源 ID）和 `writtenTargetIds`（本轮确认写入的目标 ID）。登录异常可用 `npm run doctor` 检查；`npm run cli -- library` 可查看汇总的喜欢库。

## 开发

```text
src/
  cli.ts, server.ts   CLI 与本地控制台入口
  core/               同步引擎、匹配、写入账本、状态存储与 LLM 配置
  platforms/          平台适配、HTTP、扫码登录、保活与汽水选单
  watch/              巡检调度、统一喜欢库与方向游标
dist/                 仅编译 src/；保留上述目录层次
scripts/, patches/    本地桥管理、控制台启动器与最小兼容补丁
tests/                离线自测、仿真器与并发屏障
formal/               TLA+ 模型与 TLC 配置
.agents/skills/       验收地图与形式化验证指南
```

`npm run dev` 用 Node 原生类型擦除直接运行 `src/cli.ts`；`npm run build` 则将源码的相对 `.ts` 导入改写为 `.js`，以 ESM 输出到 `dist/`。两种模式共享同一个默认状态目录，不受当前工作目录影响。`npm run typecheck` 检查 `src/` 和 `tests/`，不生成文件。

### 本地状态与环境变量

默认 `<仓库>/state/` 保存会话、汽水设备身份与选单、账本、锁、方向游标、喜欢库和 LLM 配置；持久状态按目录 `0700`、文件 `0600` 管理。不应将凭据、配置或状态提交到 Git。

| 变量 | 默认值 / 用途 |
| --- | --- |
| `MUSICPILOT_STATE` | `<仓库>/state`，覆盖本地状态路径 |
| `MUSICPILOT_NETEASE_BASE`、`MUSICPILOT_QQ_BASE` | 纯控制台/CLI 各默认 `http://127.0.0.1:3000`；`npm start` 注入各自的端口（默认网易云 `3000`、QQ `3300`） |
| `MUSICPILOT_BRIDGES_DIR` | `$XDG_DATA_HOME/music-pilot-bridges`，回退 `~/.local/share/music-pilot-bridges` |
| `MUSICPILOT_NETEASE_PORT`、`MUSICPILOT_QQ_PORT` | 托管桥的回环端口，默认 `3000` / `3300`；启动、停止和状态查询须使用相同端口 |
| `MUSICPILOT_BRIDGE_TIMEOUT_MS` | 每个托管桥就绪等待时间，默认 `60000` 毫秒 |
| `MUSICPILOT_TRUST_BRIDGE` | `warn`；也可用 `enforce`（Linux 上无法通过 `/proc` 确认归属即拒绝发送凭证；macOS 等无 `/proc` 平台放行本机回环桥并输出一次提示）或 `off` |
| `MUSICPILOT_SODA_BASE`、`MUSICPILOT_SODA_SEARCH_BASE` | 各为 `https://api.qishui.com`；分别指定汽水常规和搜索接口 |
| `MUSICPILOT_SODA_UA`、`MUSICPILOT_SODA_SEARCH_UA` | 内置 UA，见 [`src/platforms/platforms.ts`](src/platforms/platforms.ts) |
| `MUSICPILOT_SODA_DURATION_UNIT` | `auto`，也可明确用 `ms` 或 `s` |
| `MUSICPILOT_SODA_PASSPORT_BRIDGE` | 未设置；可指定本地汽水扫码桥 |
| `SODA_DEVICE_ID`、`SODA_IID`、`SODA_FP` | 未设置；覆盖汽水读接口设备参数，不替代持久化扫码身份 |
| `QISHUI_SIGNER_URL`、`QISHUI_SIGNER_TOKEN` | 未设置；汽水写入签名服务和可选鉴权令牌 |
| `MUSICPILOT_SODA_REQUIRE_SIGNER` | `1`；`0` 仅用于调试，不保证上游接受无签名写入，`watch` 无签名服务时仍跳过写入汽水 |
| `MUSICPILOT_LLM_BASE_URL`、`MUSICPILOT_LLM_API_KEY`、`MUSICPILOT_LLM_MODEL` | 未设置；连接支持 OpenAI-compatible Chat Completions 的服务 |
| `MUSICPILOT_LLM_TIMEOUT_MS`、`MUSICPILOT_LLM_MAX_RETRIES` | `20000` 毫秒、`1` 次重试 |
| `MUSICPILOT_SEARCH_DELAY_MS`、`MUSICPILOT_SEARCH_RETRY_LIMIT` | `700` 毫秒、`3` 次限流重试 |
| `MUSICPILOT_CHECKING_WINDOW_MS` | `120000` 毫秒，写后读缓存观察窗口 |
| `MUSICPILOT_KEEPALIVE_INTERVAL_MS` | `21600000` 毫秒（6 小时），会话保活间隔 |
| `MUSICPILOT_SELFTEST_REPORT`、`MUSICPILOT_SELFTEST_ONLY` | 自测报告路径（默认 `selftest-report.json`）、仅运行指定的逗号分隔场景（默认全部） |

### 离线验证与安全约束

```bash
npm ci
npm run verify  # 也验证桥复用、自动启停与缺失提示，只用临时目录和回环假桥
npm test        # 只运行同步引擎的离线回环，与 npm run selftest 等价
```

自测只连 `127.0.0.1` 仿真器，使用独立临时状态，不读写真实账号的收藏；整轮检查默认状态目录和外部指定状态目录中的 `soda-device.json` 均未被改写。正式同步的写入契约见 [`src/core/ledger.ts`](src/core/ledger.ts)：`attempts === 0` 表示尚未发出首次写入，重启后可靠回读确认未收藏才允许首写；`attempts >= 1` 时仅 `lastOutcome === 'rejected'`（明确未落库）可在其余门禁通过后重发。结果未知时冻结 `pending`，永不盲目重发。更多强制规则见 [AGENTS.md](AGENTS.md) 和 [贡献指南](CONTRIBUTING.md)。

### TLA+ 形式化验证

使用 Java 21 和 [TLC v1.7.4](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4)，在 `formal/` 跑与 CI 同样的三个核心配置（把 `TLA_JAR` 指向下载的 `tla2tools.jar`）：

```bash
cd formal
TLA_JAR=/absolute/path/to/tla2tools.jar
java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -workers 1 -config Sync-ci.cfg Sync.tla
java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -workers 1 -config Race-ci-web.cfg Race.tla
java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -workers 1 -config Race-ci-published.cfg Race.tla
```

`Sync-ci` 检查核心写入门禁与账本不变量；两个 `Race` 配置检查网页单进程与文件锁发布后的并发场景。`Sync.cfg` / `Race.cfg` 的完整图包含已知基线反例，不是 CI 门禁；详见 [形式化验证指南](.agents/skills/verify-music-pilot-formal/SKILL.md)。
