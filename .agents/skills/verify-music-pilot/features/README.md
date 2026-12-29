# music-pilot v2 verification map

本目录是 `music-pilot` v2 用户视角行为验证的维护索引。驱动应用前先阅读本页与 `../SKILL.md`，再按目标功能进入对应手册。

## Baseline preconditions

- 已执行 `npm run build`，存在 `dist/` 与 `packages/web/dist/index.html`。
- 通过 `node .agents/skills/verify-music-pilot/scripts/launch.mjs --port 0 --data-dir <dir> --evidence-dir <dir>` 启动隔离实例（默认预置 4 首演示曲目：`晴天`、`稻香`、`夜曲` 失败、`七里香` 暂无正版）。
- 执行 `doctor.mjs --data-dir <dir>` 确认退出码为 `0`（进程存活、`/health`、`GET /`、`/v1/auth/status` 与 SQLite 迁移全部通过）。
- 仅驱动当前验证运行自己启动的实例，绝不触碰真实 `~/.music-pilot/` 或真实音乐账号。

## Driving conventions

- 在 Orca 环境中（`orca browser tab list` 可用时）默认优先使用 `orca browser`（打开独立新标签页并在结束后关闭），脱离 Orca 或无头 CI 时回落到 `scripts/drive-vault.py`（Playwright Chromium）。
- 桌面视口默认 `1280×800`，移动端视口 `390×844`。
- 优先使用 ARIA role、`aria-label`、按钮文案与真实 HTTP 路由，不使用脆弱坐标。
- 每次验证后通过 `cleanup.mjs --data-dir <dir>` 按记录 PID 精准停止进程并清理临时数据，严禁删除 `--evidence-dir` 内的证据文件。

## Proof and skip reporting

- 截图需覆盖操作前、关键中间态与操作后终态。
- 写入类操作（换绑、重试、设置开关、登录/登出）必须同时核对 HTTP 状态码与 SQLite 只读查询结果或二次刷新结果。
- 如某入口因前置条件缺失无法验证，必须如实报告尝试的命令与缺失前置条件，不得用另一条路径冒充已通过。

## Features

- [音乐库浏览与一键替代](./vault-browse-and-rebind.md) 覆盖浏览、搜索、需留意筛选、详情 Sheet 与 Apple Music 相似候选一键替代。
- [同步动态与失败重试](./activity-and-retry.md) 覆盖同步动态人话阶段展示及失败/暂无正版曲目的内联重试与替代入口。
- [平台连接与同步偏好](./connections-and-settings.md) 覆盖汽水扫码与历史导入范围、Apple Music 连接引导及真实持久化双开关。
- [管理员口令解锁门禁](./admin-auth-gate.md) 覆盖可选管理员口令 `401` 暖光液态玻璃解锁浮层、登录态建立与登出失效。
