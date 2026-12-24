# 控制台多 Provider LLM 配置与连通性

用户在控制台里配置一个或多个 OpenAI 兼容的大模型 Provider（自定义、MiniMax、LM Studio、OpenAI 预设），选一个生效，点「测试连通性」确认能用；配置只落在本机，接口回显一律掩码，CLI 与页面共用同一份配置。

## Sub-features

- **读配置（只回掩码）**：`GET /api/llm/config` 走 `publicLlmConfig`，只返回掩码后的 apiKey 与 `hasKey`，不回明文。源码：`src/core/llm-config.ts:publicLlmConfig` / `maskLlmKey`、`src/server.ts`。
- **保存多 Provider**：`POST /api/llm/config`，body `{version:1, enabled, activeId, providers:[{id,name,protocol:'openai-compatible',baseUrl,apiKey,model,timeoutMs,maxRetries}]}`。校验：最多 20 套、Provider ID 不可重复、启用时必须选生效 Provider、apiKey 只允许可打印 ASCII、`timeoutMs` 1–120000、`maxRetries` 0–5、Base URL 归一化。落盘 `state/llm.json`：目录 0700，临时文件 `wx` 0600 + fsync + rename 原子替换。源码：`src/core/llm-config.ts:parseConfig` / `parseProvider` / `saveLlmConfig` / `loadLlmConfig`、`src/core/store.ts:statePath`。
- **连通性测试**：`POST /api/llm/test`；`body.provider` 省略时测当前生效配置（`resolveLlmConfig()`），给了就测这份未保存的 Provider（`llmProbeProvider`，密钥未改时复用已保存的）。成功 200，失败 502 `{ok:false,error}`；只发一条合成消息，不读用户歌单。源码：`src/core/llm-config.ts:llmProbeProvider` / `resolveLlmConfig`、`src/core/matcher.ts`、`src/server.ts`。
- **生效优先级**：本地启用的 Provider 优先；环境变量 `MUSICPILOT_LLM_BASE_URL` / `MUSICPILOT_LLM_API_KEY` / `MUSICPILOT_LLM_MODEL` 三项全齐才回退，缺一项等于没有 LLM。源码：`src/core/llm-config.ts:resolveLlmConfig`。
- **预设与默认值**：`LLM_PRESETS` = custom / minimax-cn（`https://api.minimaxi.com/v1`，`MiniMax-M2.7`）/ lm-studio（`http://127.0.0.1:1234/v1`）/ openai（`https://api.openai.com/v1`，`gpt-4o-mini`）；`LLM_DEFAULTS = { timeoutMs: 20000, maxRetries: 1 }`。源码：`src/core/llm-config.ts`。

## How to get to it (user POV)

- 页面：打开 `http://127.0.0.1:8730/` 的「大模型选曲」面板，添加 Provider（选预设或自定义）、填 Base URL / API Key / Model、点「测试连通性」看到成功或失败原因、选生效 Provider 后保存。
- 保存后立刻生效：CLI 的 `preview` / `sync` 与页面共用同一份 `state/llm.json`，不需要重启控制台。
- 不想用 LLM：把「启用大模型选曲」关掉即可，匹配退回纯规则。

## Driving it with Music Pilot CLI 与本地控制台接口

Preconditions:

- `bin/doctor.sh` 可驱动；控制台 8730 可达。
- 已跑 `bin/state-backup.sh "$RUN_DIR"`：保存会改写 `state/llm.json`。
- 响应一律先过 `redact` 再落盘；**带 `apiKey` 的请求体不要写进证据**，需要留档时只记字段名与类型。
- 准备两组测试目标：成功用例用本机 LM Studio（`http://127.0.0.1:1234/v1`，需先起服务并加载一个模型）；失败用例用必然连不上的地址（如 `http://127.0.0.1:1/v1`）。**不要把真实 API Key 写进证据或提交**。

驱动命令（`tee` 会吞退出码，统一用 `pre-check.md` 的 `run` / `save_json`；HTTP 状态码用 `-w '%{http_code}'` 一起落盘）：

```bash
save_json 01-llm-get.json curl -sS --noproxy '*' -w '\n%{http_code}\n' http://127.0.0.1:8730/api/llm/config
# 成功用例（本机 LM Studio）
save_json 02-llm-test-ok.json curl -sS --noproxy '*' -w '\n%{http_code}\n' -X POST http://127.0.0.1:8730/api/llm/test -H 'content-type: application/json' \
  -d '{"provider":{"id":"probe-ok","name":"本机 LM Studio","protocol":"openai-compatible","baseUrl":"http://127.0.0.1:1234/v1","apiKey":"lm-studio","model":"<已加载的模型 ID>","timeoutMs":20000,"maxRetries":1}}'
# 失败用例（端口无人监听）
save_json 03-llm-test-bad.json curl -sS --noproxy '*' -w '\n%{http_code}\n' -X POST http://127.0.0.1:8730/api/llm/test -H 'content-type: application/json' \
  -d '{"provider":{"id":"probe-bad","name":"必然失败","protocol":"openai-compatible","baseUrl":"http://127.0.0.1:1/v1","apiKey":"x","model":"none","timeoutMs":3000,"maxRetries":0}}'
# 校验错误用例（应 400）
save_json 04-llm-save-invalid.json curl -sS --noproxy '*' -w '\n%{http_code}\n' -X POST http://127.0.0.1:8730/api/llm/config -H 'content-type: application/json' \
  -d '{"version":1,"enabled":true,"activeId":null,"providers":[]}'
run 05-llm-file-perm.txt ls -l state/llm.json
run 06-llm-keys-shape.txt node -e 'const c=require("./state/llm.json");console.log(c.enabled,c.activeId,JSON.stringify(c.providers.map(p=>[p.id,p.baseUrl,p.model,typeof p.apiKey])))'
```

观察点：

- `GET /api/llm/config` 的响应里只有掩码密钥（形如 `sk-****abcd`）与 `hasKey`，全文搜不到明文。
- 测试成功：HTTP 200 且 `ok: true`；测试失败：HTTP 502 且 `{ok:false,error:"<原因>"}`，错误信息里不含 API Key。
- 超时生效：把 `timeoutMs` 设成 1 再测一个慢地址，应快速报超时而不是挂住整轮。
- 保存后：`state/llm.json` 为 `-rw-------`、所在目录 0700；`GET /api/llm/config` 与 CLI 行为立即一致；目录里没有残留 `llm.json.*.tmp`。
- 校验错误（400 + 中文原因）覆盖：`version` 非 1、Provider 超过 20、ID 重复、启用但没选生效 Provider、apiKey 含空格或控制字符、`timeoutMs` 越界。
- 优先级：本地启用 Provider 生效时，环境变量不参与；把 `enabled` 置 false 后回落到环境变量（三项不全则等于无 LLM，见 `preview.md`）。

证据：`$RUN_DIR/01-llm-get.json`、`02-llm-test-ok.json`、`03-llm-test-bad.json`、`04-llm-save-invalid.json`、`05-llm-file-perm.txt`、`06-llm-keys-shape.txt`（只打印字段类型，不打印密钥；请求体里的 `apiKey` 不落证据）。收尾顺序：证据全部落盘 → `bin/evidence.sh "$RUN_DIR"` 固化清单 → `bin/cleanup.sh "$RUN_DIR"`。

复原：

```bash
bash .agents/skills/verify-music-pilot/bin/state-restore.sh "$RUN_DIR" --yes   # 校验备份来源目录，权限强制收紧
save_json 07-llm-config-after.json curl -sS --noproxy '*' http://127.0.0.1:8730/api/llm/config   # 与基线逐字段一致
```

本功能不动任何平台数据，无需平台侧复原。

## Gotchas

- `POST /api/llm/test` 不带 `provider` 时测的是当前生效配置；没有配置时必然失败，别误判成接口坏了。
- 未保存的 Provider 也能测；密钥留空且该 `id` 已保存时会复用已存密钥——留空不等于「无密钥」。
- 本机 Provider（LM Studio `127.0.0.1:1234`）在挂代理的 shell 里要绕开 7897：`no_proxy` 已含 127.0.0.1，自写脚本请显式 `--noproxy '*'`。
- 密钥只接受可打印 ASCII，含空格直接被拒（不是静默裁剪）。
- 切换 `enabled` 时不要把 `providers` 置空来「关掉 LLM」——那会丢掉已保存的 Provider；用 `state-restore.sh` 复原，或只把 `enabled` 改成 false 并保留 `providers`。
- 控制台只监听 127.0.0.1 并拒绝非本机 Host / 跨站 Origin；用 `localhost` 之外的 Host 头会 403，那是防护不是故障。
- `curl … | tee` 会把退出码变成 0：400 / 502 这类判据要看落盘的 HTTP 状态码或真实退出码，别只看 `tee` 之后的 `$?`。
- `state-restore.sh` 会校验备份来源目录（`state-meta.json`）并把目录收紧到 700、`llm.json` 等敏感文件收紧到 600；还原后权限比备份更严是预期。
