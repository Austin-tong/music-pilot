# Music Pilot 工程与验证文档

本文档面向贡献者与希望深入了解架构、环境变量、离线自测、Lint 门禁及 TLA+ 形式化验证的开发者。日常使用请直接查看项目首页 [README.md](../README.md)。

## 目录结构

```text
music-pilot/
├── src/
│   ├── cli.ts                  # CLI 入口与子命令分发
│   ├── server.ts               # 本地网页控制台（127.0.0.1:8730）
│   ├── core/                   # 同步引擎、账本、锁、大模型选曲与配置
│   ├── platforms/              # 汽水 / 网易云 / QQ 适配、扫码登录与会话保活
│   └── watch/                  # 增量监听、统一喜欢库与方向游标
├── dist/                       # npm run build 编译产物（仅编译 src/，已忽略）
├── scripts/, patches/          # 本地桥托管脚本、启动器、架构 lint 与最小补丁
├── tests/                      # 离线回环自测、桥测试、仿真器与并发屏障
├── formal/                     # TLA+ 形式化模型与 TLC CI 配置
└── .agents/skills/             # 端到端 L3 验收地图与形式化验证指南
```

- `npm run dev`：通过 Node 22.18+ 原生类型擦除直接运行 `src/cli.ts`。
- `npm run build`：通过 `tsc -p tsconfig.json` 输出标准 ESM 到 `dist/`。
- `npm run typecheck`：基于 `tsconfig.typecheck.json` 覆盖 `src/` 与 `tests/`（`--noEmit`）。
- 两种运行方式共享同一个默认状态目录，不受当前工作目录影响。

## 本地桥管理细节

`npm run setup:bridges` 会在桥数据目录（默认 `~/.local/share/music-pilot-bridges/managed-v1/`）下按固定版本/提交安装 [api-enhanced](https://github.com/neteasecloudmusicapienhanced/api-enhanced) 与 [simple-music](https://github.com/yyyangshenghao/simple-music)，并幂等应用 `patches/` 中的最小兼容补丁（网易云代理兼容、QQ 搜索 Cookie 透传），不会覆盖你的手动安装。

- `npm run bridges:start` / `bridges:status` / `bridges:stop`：仅管理托管目录及指定回环端口的进程，停止前严格校验 `/proc/<pid>/environ` 的 `HOST`/`PORT`/nonce，绝不误停外部进程。
- `npm start -- --no-bridges`：跳过桥管理，仍自动补齐编译产物并注入回环地址与 `MUSICPILOT_TRUST_BRIDGE=enforce`。
- `npm start -- --auto-setup`：桥未安装时自动触发安装。
- `npm run serve`：纯跑已编译控制台，不探测、安装或启停桥。

## 环境变量完整清单

默认 `<仓库>/state/` 保存会话、汽水设备身份与选单、账本、锁、方向游标、喜欢库和 LLM 配置；持久状态按目录 `0700`、文件 `0600` 管理。严禁将 `state/` 或任何凭据提交至 Git。

| 变量 | 默认值 / 用途 |
| --- | --- |
| `MUSICPILOT_STATE` | `<仓库>/state`，覆盖本地状态目录 |
| `MUSICPILOT_NETEASE_BASE`、`MUSICPILOT_QQ_BASE` | 纯控制台/CLI 默认 `http://127.0.0.1:3000`；`npm start` 分别注入 `3000` / `3300` |
| `MUSICPILOT_BRIDGES_DIR` | `$XDG_DATA_HOME/music-pilot-bridges`，回退 `~/.local/share/music-pilot-bridges` |
| `MUSICPILOT_NETEASE_PORT`、`MUSICPILOT_QQ_PORT` | 托管桥回环端口，默认 `3000` / `3300` |
| `MUSICPILOT_BRIDGE_TIMEOUT_MS` | 托管桥就绪超时，默认 `60000` ms |
| `MUSICPILOT_BRIDGE_PROXY` | 可选，给网易云托管桥指定代理（也支持标准 `HTTPS_PROXY`） |
| `MUSICPILOT_TRUST_BRIDGE` | `warn`；支持 `enforce`（未通过归属校验拒绝发凭据）或 `off` |
| `MUSICPILOT_SODA_BASE`、`MUSICPILOT_SODA_SEARCH_BASE` | `https://api.qishui.com` |
| `MUSICPILOT_SODA_UA`、`MUSICPILOT_SODA_SEARCH_UA` | 内置 UA，见 [`src/platforms/platforms.ts`](../src/platforms/platforms.ts) |
| `MUSICPILOT_SODA_DURATION_UNIT` | `auto`（可显式指定 `ms` 或 `s`） |
| `MUSICPILOT_SODA_PASSPORT_BRIDGE` | 未设置；可选本地汽水扫码桥 |
| `SODA_DEVICE_ID`、`SODA_IID`、`SODA_FP` | 未设置；覆盖汽水读接口设备参数，不替代持久化扫码身份 |
| `QISHUI_SIGNER_URL`、`QISHUI_SIGNER_TOKEN` | 未设置；汽水写入签名服务与可选 Bearer Token |
| `MUSICPILOT_SODA_REQUIRE_SIGNER` | `1`；`0` 仅用于调试，`watch` 无签名服务时仍跳过写入汽水 |
| `MUSICPILOT_LLM_BASE_URL`、`MUSICPILOT_LLM_API_KEY`、`MUSICPILOT_LLM_MODEL` | 未设置；OpenAI-compatible Chat Completions 配置（控制台 `state/llm.json` 启用时优先，环境变量作回退） |
| `MUSICPILOT_LLM_TIMEOUT_MS`、`MUSICPILOT_LLM_MAX_RETRIES` | `20000` ms、`1` 次重试 |
| `MUSICPILOT_SEARCH_DELAY_MS`、`MUSICPILOT_SEARCH_RETRY_LIMIT` | `700` ms、`3` 次限流重试 |
| `MUSICPILOT_CHECKING_WINDOW_MS` | `120000` ms，写后读缓存观察窗口 |
| `MUSICPILOT_KEEPALIVE_INTERVAL_MS` | `21600000` ms（6 小时），会话保活间隔 |
| `MUSICPILOT_SELFTEST_REPORT`、`MUSICPILOT_SELFTEST_ONLY` | 自测报告路径（默认 `selftest-report.json`）、仅运行逗号分隔的指定场景 |

## 静态门禁、离线自测与写入契约

```bash
npm ci
npm run lint    # ESLint（含 no-floating-promises）+ 架构红线 scripts/arch-lint.mjs
npm run verify  # 完整 CI 门禁：lint + build + typecheck + 桥测试 + 引擎离线回环 + 隔离闸门
npm test        # 仅运行同步引擎离线回环（与 npm run selftest 等价）
```

- 离线自测只连 `127.0.0.1` 仿真器，使用独立临时状态目录，绝不读写真实账号收藏；整轮校验默认状态目录与外部状态目录中的 `soda-device.json` 均未被改写。
- 核心写入契约（见 [`src/core/ledger.ts`](../src/core/ledger.ts)）：
  - `attempts === 0` 表示尚未发出首次写入，重启后可靠回读确认未收藏才允许首写；
  - `attempts >= 1` 时仅明确未落库（`not_sent_rejected` / `lastOutcome === 'rejected'`）可在门禁通过后重发；
  - 写后结果未知（`sent_unknown`）冻结为 `pending`，永不盲目重发，并按目标平台/账号/曲目跨来源拦截重发与跨方向回灌。
- 仓库级强制约束规则对照表见 [AGENTS.md](../AGENTS.md)。

## TLA+ 形式化验证

使用 Java 21 和 [TLC v1.7.4](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4)，在 `formal/` 目录运行与 GitHub Actions CI 相同的三个核心配置：

```bash
cd formal
TLA_JAR=/absolute/path/to/tla2tools.jar
java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -workers 1 -config Sync-ci.cfg Sync.tla
java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -workers 1 -config Race-ci-web.cfg Race.tla
java -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -workers 1 -config Race-ci-published.cfg Race.tla
```

- `Sync-ci` 检验核心写入门禁、跨来源未知拦截与 `suppressed` 恢复可达性；
- `Race-ci-web` / `Race-ci-published` 检验网页单进程与文件锁并发不变量；
- 完整图配置（`Sync.cfg` / `Race.cfg`）包含已知基线反例，不作 CI 门禁；详见 [形式化验证指南](../.agents/skills/verify-music-pilot-formal/SKILL.md)。
