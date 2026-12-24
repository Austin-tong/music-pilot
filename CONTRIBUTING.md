# 贡献指南

本仓库只接受「分支 + PR + CI 绿灯 + 独立验收」的改动，任何人都**禁止直推 `main`**。

## 流程

1. **开分支**：从 `main` 切特性分支，命名用 `feat/`、`fix/`、`chore/`、`docs/`、`refactor/` 等前缀。
   ```bash
   git checkout main && git pull
   git checkout -b fix/pending-resend
   ```
2. **本地开发**：Node.js ≥ 22.18，`npm ci` 安装构建和类型检查依赖。`npm run dev` 直接运行源码；`npm run build` 生成无 npm 运行时依赖的 `dist/`，供 `npm start` 和 `npm run cli -- ...` 使用。
3. **本地自测必须全绿**：
   ```bash
   npm ci
   npm run typecheck
   npm run verify      # 语法闸门 + 类型检查与构建 + 离线自测 + 编译产物冒烟 + 仓库自检
   ```
   改了 `formal/*.tla` 或核心状态机（`src/core/engine.ts` / `src/core/ledger.ts` / `src/core/store.ts` / `src/platforms/adapters.ts` / `src/platforms/soda-select.ts` / `src/platforms/httpc.ts`）时，另外用 `tla2tools.jar` 1.7.4 在 `formal/` 复跑 CI 的三条核心配置：
   ```bash
   java -cp /path/to/tla2tools.jar tlc2.TLC -workers 1 -config Sync-ci.cfg Sync.tla
   java -cp /path/to/tla2tools.jar tlc2.TLC -workers 1 -config Race-ci-web.cfg Race.tla
   java -cp /path/to/tla2tools.jar tlc2.TLC -workers 1 -config Race-ci-published.cfg Race.tla
   ```
4. **提 PR**：按 `.github/PULL_REQUEST_TEMPLATE.md` 填写变更目的、测试结果、是否触及核心状态机/TLA+ 对齐、影响范围。
5. **CI 绿灯**：`verify`（Node 24）与 `formal-tla`（TLC 核心配置）两个 job 必须全部通过。
6. **独立 QA / 实测验收**：涉及真实平台行为的改动，除离线自测外还需要独立复验（含 TLA+ 完整图复跑与真实回放），由验收方给出结论。
7. **合并**：验收通过后才合并到 `main`（由维护者执行）。
8. **发版**：在 `main` 上打 `v*` tag 推送，`.github/workflows/release.yml` 自动复跑校验并发布带 `SHA256SUMS` 的源码压缩包。

## 硬性约束

- 离线自测只连 `127.0.0.1` 仿真器；**禁止**在任何测试、脚本、日志中触碰真实音乐账号或真实收藏。
- 禁止提交真实 Cookie / 会话 / 账号 / 歌单私密数据（见 `SECURITY.md`）；`dist/`、`state/`、`selftest-report.json`、`*.jar` 已被 `.gitignore` 排除。
- 只增不删：同步方向永远只有 `target.add`，不得引入删除/取消收藏的调用路径。
- 判据不成立一律零写入并说明原因；「结果未知」绝不当作「未执行」。
- `verify.sh` 第 1 步要求 `src/` 和 `tests/` 下的 TypeScript 能被 Node 直接擦除类型运行：禁止 `enum`、参数属性等不被擦除支持的语法。
