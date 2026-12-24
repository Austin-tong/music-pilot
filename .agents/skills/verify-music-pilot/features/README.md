# verify-music-pilot 功能地图

Music Pilot（`musicpilot-cli`）的真机端到端验收地图。每个文件对应一项用户核心能力，写清用户可见行为、源码入口、前置条件、精确验证命令与观察点、证据落盘路径、复原步骤。

## 基线前置（每个 run 都要满足）

1. `bash .agents/skills/verify-music-pilot/bin/doctor.sh` 结论为 `可驱动只读` 或 `可驱动只读+写入`，输出存 `$RUN_DIR/doctor.txt`。
2. 桥与控制台按 `../SKILL.md` 的 Launch 启动，pid 记在 `$RUN_DIR/pids`。
3. `bash .agents/skills/verify-music-pilot/bin/state-backup.sh "$RUN_DIR"` 已完成，平台侧基线条数写进 `$RUN_DIR/baseline.md`。
4. 需要真实写入的功能已拿到明确授权（授权来源写进报告）。

## 驱动约定

- **首选 CLI**：`node cli.ts … --json`，输出可落证据；页面行为用控制台 HTTP 接口复核，确需看渲染再用真实浏览器截图。
- **环境变量固定**：`MUSICPILOT_NETEASE_BASE=http://127.0.0.1:3000`、`MUSICPILOT_QQ_BASE=http://127.0.0.1:3300`、`MUSICPILOT_TRUST_BRIDGE=enforce`；curl 打本机一律 `--noproxy '*'`。
- **只读优先**：先跑只读路径（`status --probe`、`preview`、`watch --dry-run`），确认判据成立后再决定要不要写入。
- **写入必授权、必复原**：写入前确认授权，写入后立刻按 `features/restore.md` 复原，并在报告里给出复原结果。
- **证据**：全部落 `$MUSICPILOT_VERIFY_EVIDENCE/<run-id>/`（仓库外），按 `<序号>-<步骤>.<ext>` 命名；不落 Cookie / token / API Key / 会话原文。
- **结论口径**：每个功能给 `clean` / `changed` / `blocked` 之一，附证据路径与复现命令。

## 证明与跳过

- **证明**：每条断言都要有证据文件（命令输出、JSON、回读结果、截图）+ 判据。判据优先用平台侧可回读事实（曲目在不在「我喜欢」、条数变化）和落盘状态（账本 `state`、`library.json` 摘要、游标），不用「日志看起来正常」。
- **跳过**：任何功能被跳过都要写明原因与解除条件（如「汽水写入：缺 `QISHUI_SIGNER_URL`，需签名服务」）。被跳过的功能结论是 `blocked`，不是 `clean`。
- **部分通过**：只读部分通过、写入部分被授权挡住的，写清两段结论，不要合并成一个 `clean`。

## Feature entry contract

每份功能文件固定四个 H2，按此顺序，不增删：

1. `## Sub-features` —— 该能力拆出的可独立验收点，每条给用户可见行为 + 源码入口（`文件.ts:函数`）。
2. `## How to get to it (user POV)` —— 用户从哪进入（命令 / 页面 / 接口），看到什么。
3. `## Driving it with Music Pilot CLI 与本地控制台接口` —— 以 `Preconditions:` 开头，依次给 `驱动命令`、`观察点`、`证据`、`复原`。
4. `## Gotchas` —— 会让人误判或误伤环境的坑。

新增功能时：在本 README 的表格里登记一行，按同样四节写文件，并在 `../SKILL.md` 的功能地图同步。

## 功能列表

| 功能 | 文件 | 主要判据 |
| --- | --- | --- |
| 三平台扫码登录与会话保活 | `login-session.md` | 扫码到 `confirmed` 后会话落盘 0600；保活只刷新网易云、QQ/汽水只探活；失效标 expired 不当空列表 |
| 控制台多 Provider LLM 配置与连通性 | `llm-config.md` | 配置落 `state/llm.json` 0600、接口只回掩码；`/api/llm/test` 成功 200 / 失败 502 且不泄露密钥 |
| 无 LLM vs 有 LLM 双向只读预览 | `preview.md` | 预览零写入、零落盘；无 LLM 同名多候选 → uncertain；有 LLM 选出真实候选 → ready；LLM 异常一律 uncertain |
| 单曲 `--only` 真实同步与幂等复测 | `sync-only.md` | 授权后写入且平台回读在库；二次执行 `written: []`、条目 `done`；`--only` 非法零写入 |
| 用户删歌 checking→suppressed 与重新喜欢自愈 | `suppression.md` | 删歌后先 checking 不补写，窗口后 suppressed 零写入；目标重新喜欢后恢复 confirmed 零写入 |
| watch 增量监听与统一喜欢库 library.json | `watch-library.md` | `--dry-run` 100% 只读；正式轮次幂等；单平台 401 只暂停该平台；`library.json` 摘要与状态分布正确 |
| 基线复原与账本还原 | `restore.md` | 平台条数回到基线、目标无本轮曲目、账本与 manifest 一致、无残留进程、证据完好 |
