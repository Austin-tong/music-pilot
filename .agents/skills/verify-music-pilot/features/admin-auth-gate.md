# 管理员口令解锁门禁

当服务端配置了 `MUSICPILOT_ADMIN_PASSWORD` 时，全部 `/v1/*` 业务接口会拒绝未认证请求（`401`），前端自动弹出暖光液态玻璃解锁浮层；输入正确口令后下发 `HttpOnly` 会话 Cookie，登出后原会话立即失效。

## Sub-features

- `auth-401-gate` 未登录访问业务接口返回 `401`，浏览器首屏自动弹出 `解锁音乐库控制台` 浮层。
- `auth-login-unlock` 提交正确口令后关闭浮层并自动加载音乐库数据。
- `auth-bad-password` 提交错误口令返回 `401` 并在浮层内展示错误提示，不关闭浮层。
- `auth-logout-revoke` 调用 `POST /v1/auth/logout` 吊销当前会话，后续请求重新返回 `401`。

## How to get to it (user POV)

- 以启用管理员口令的方式访问首页 `/` 时，首屏自动显示居中解锁对话框。
- 或使用 HTTP 客户端携带 / 不携带会话 Cookie 与 `Authorization: Bearer <token>` 请求 `/v1/*`。

## Driving it with verify-music-pilot

Preconditions:

- 使用 `--with-auth --password verify-pass-123` 启动独立实例：
  `node .agents/skills/verify-music-pilot/scripts/launch.mjs --port 0 --data-dir "$DATA_DIR" --evidence-dir "$EVIDENCE_DIR" --with-auth --password verify-pass-123`
- `doctor.mjs --data-dir "$DATA_DIR"` 报告 `auth_status` 通过且 `authEnabled: true`。

- **验证未认证拦截.** 运行 `curl -sS -o /dev/null -w "%{http_code}\n" "$INSTANCE_URL/v1/vault/tracks"`，输出必须为 `401`；而 `GET /health` 与 `GET /v1/auth/status` 仍返回 `200`。
- **浏览器浮层解锁.** 打开 `$INSTANCE_URL`，确认出现 `role="dialog"` 且标题为 `解锁音乐库控制台`。在 `aria-label="管理员口令"` 输入错误口令 `wrong` 并点击 `解锁并进入`，确认出现错误提示且对话框仍保持打开。
- **输入正确口令.** 清空并输入 `verify-pass-123`，点击 `解锁并进入`。浮层消失，页面加载出 `音乐库` 与演示曲目 `晴天`。
- **验证登出失效.** 使用 curl 登录拿到 token，确认携带 token 访问 `/v1/vault/tracks` 返回 `200`；随后调用 `POST /v1/auth/logout` 携带该 token，再次用同一 token 访问 `/v1/vault/tracks` 必须返回 `401`。

## Gotchas

- 同一来源 IP 在 60 秒内连续 5 次口令错误会触发 `429 RATE_LIMITED` 防爆破限流，测试错误口令时控制在 1-2 次内。
- 本机回环测试默认 `cookieSecure: false`；若在公网 HTTPS 反代后部署，请设置 `MUSICPILOT_COOKIE_SECURE=true`。
- 登出后不仅清除浏览器 Cookie，服务端还会吊销该会话 `sid`，因此重放旧 Bearer token 也必须返回 `401`。
