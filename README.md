# Music Pilot

Music Pilot 把汽水音乐、网易云音乐和 QQ 音乐之间的「我喜欢」增量同步起来，免去逐首搜索和重复收藏。可以先看两个平台的差异，再单向补齐目标收藏；也可以后台定时巡检。同步**只新增，不删除**目标收藏，不下载或播放歌曲。预览不写收藏；找不到可靠匹配或无法确认账号、列表完整性时，不会盲目写入。

## 使用前

- 安装 **Node.js ≥ 22.18** 和 npm（CI 用 Node 24）。TypeScript 只用于构建和开发；编译后的程序没有 npm 运行时依赖。
- 网易云、QQ 各自需要本机运行兼容桥：网易云 [api-enhanced](https://github.com/neteasecloudmusicapienhanced/api-enhanced)，QQ [simple-music](https://github.com/yyyangshenghao/simple-music)。本仓库不包含桥代码。两者默认地址均为 `http://127.0.0.1:3000`；如果服务分别占用不同端口，设置 `MUSICPILOT_NETEASE_BASE` 和 `MUSICPILOT_QQ_BASE` 指向各自端口。
- 汽水默认直连；没有签名服务时仍可读、预览并作为同步源。写入汽水的系统「我喜欢」默认要求 `QISHUI_SIGNER_URL` 指向可用签名服务，本项目不提供此服务。汽水二次验证（`error_code=2046`）未实现。
- 各平台由你本人扫码授权，无须手工填入 Cookie 或 Token。第三方接口、登录风控与桥的兼容性可能变化；离线测试通过不代表真实平台一定可用。仅使用你信任的本地桥。

在仓库根目录安装、构建和检查前置条件：

```bash
npm install && npm run build
npm run doctor
```

## 三种使用方式

### 1. 本地网页控制台

```bash
npm start
```

打开 <http://127.0.0.1:8730/>。控制台可扫码登录、查看连接与会话状态、确认汽水收藏来源、预览差异并确认单向同步。服务仅监听回环地址；不用时按 `Ctrl+C` 退出。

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

`watch` 在已登录平台间按方向同步，只写支持写入的平台；设 `--platforms netease,qq` 可缩小范围，设 `--interval <秒>` 可调整频率。用 `--once` 可交由 cron 或 systemd 调度。单平台过期或暂时不可用不会阻塞健康方向；通过 `npm run doctor` 检查并重新扫码。`npm run cli -- library` 可查看本地汇总的喜欢库。

## 开发

```text
src/
  cli.ts, server.ts   CLI 与本地控制台入口
  core/               同步引擎、匹配、写入账本、状态存储与 LLM 配置
  platforms/          平台适配、HTTP、扫码登录、保活与汽水选单
  watch/              巡检调度、统一喜欢库与方向游标
dist/                 仅编译 src/；保留上述目录层次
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
| `MUSICPILOT_NETEASE_BASE`、`MUSICPILOT_QQ_BASE` | 各为 `http://127.0.0.1:3000`；分别指定本地桥 |
| `MUSICPILOT_TRUST_BRIDGE` | `warn`；也可用 `enforce`（无法确认归属即拒绝发送凭证）或 `off` |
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
npm run verify  # Node 语法、类型检查、构建、离线回环、编译后 CLI 冒烟、仓库产物闸门
npm test        # 只运行离线回环，与 npm run selftest 等价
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
