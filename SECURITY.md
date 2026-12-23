# 安全说明

## 凭证与会话只存本机

- 扫码得到的会话（`cookie`、`bridgeCookie`、`accountId`、昵称）、汽水选单确认结果、写入账本与同步锁，**全部只落在本机状态目录** `MUSICPILOT_STATE`（默认 `<仓库目录>/state`）。
- 状态目录权限 `0700`、状态文件权限 `0600`；`state/` 已在 `.gitignore` 中，**不会进入 Git**。
- 本地网页只监听 `127.0.0.1`，拒绝非本机 `Host` 与跨站 `Origin`；`POST /api/sync` 必须带 `confirm=true`。

## 严禁提交或外发的内容

- 真实 Cookie / token / 会话文件 / 账号 ID / 昵称 / 歌单名称与曲目列表等私密数据，**一律不得**提交到 Git、写入 Issue / PR / 日志 / 截图。
- 报告问题时请先脱敏：用 `<redacted>`、`<account-a>` 之类占位符替换账号与歌单信息；日志中的 Cookie、签名参数请整段删除。
- 如果不慎提交了真实凭证：请立即在对应平台退出登录/吊销会话，并联系维护者处理历史记录。

## 自测与 CI

- `bash verify.sh` 与 GitHub Actions 全程只连 `127.0.0.1` 的离线仿真器，不碰任何真实账号、不写任何真实收藏。
- CI 只读取仓库源码，不携带任何本机状态；`selftest-report.json` 为运行时产物，已被忽略。

## 漏洞报告

请通过 GitHub 私有安全公告（Security → Report a vulnerability）提交，不要在公开 Issue 中描述可利用细节。
