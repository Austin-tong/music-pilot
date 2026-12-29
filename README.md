<div align="center">

# 你喜欢的歌，不该散落在不同 App 里

**平台无关的个人音乐资产库**
在汽水、网易云、QQ 音乐随手点「喜欢」，后台自动同步进 Apple Music 与 Spotify。

[**产品官网 & Mac/iOS 客户端早鸟预约 →**](https://music-pilot-ak5.pages.dev) · [**3 分钟本机 / Docker 免费自部署**](#快速上手)

</div>

<!-- 可在 GitHub 网页编辑器直接拖入 music-pilot-launch-16x9.mp4 替换为原生内嵌视频 -->

<p align="center">
  <a href="https://music-pilot-ak5.pages.dev">
    <img src="docs/assets/hero-hub.png" alt="Music Pilot：汽水音乐、网易云音乐、QQ 音乐的红心收藏，汇入 Apple Music 与 Spotify。点击观看 26 秒演示视频" width="100%" />
  </a>
</p>

<p align="center"><sub>点击封面，观看 26 秒演示视频</sub></p>

---

## 为什么做这个

你在汽水音乐刷到一首神曲，点了个「喜欢」。三个月后想听，它不在 Apple Music 里，也不在 Spotify 里。

歌是同一首歌，只是被锁在了不同的 App 里。Music Pilot 就是那个把它们重新串起来的中间站：**你在哪儿点的「喜欢」，它就悄悄同步到你想听的地方。**

## 四个理由

### 1. 跨平台自动同步

每 2 分钟后台温和增量同步一次「我喜欢」，只补新歌，不重复搬运。

当前控制台已开箱支持 **汽水音乐 → Apple Music**。**网易云音乐、QQ 音乐与 Spotify** 的后端适配器已经就绪，控制台接线正在持续上线中。

### 2. 懂版本的智能匹配

同一首歌有几十个版本：官方 Live、正式翻唱、Remix、伴奏，还有乱七八糟的二次剪辑。

Music Pilot **同版优先**——你收藏的是官方 Live，它就去找同款 Live。只有在目标平台确实没有同版、或者标题被改得面目全非时，才会让可选的 AI 兜底去找正式原版。

AI 用你自己的密钥（BYOK），支持 DeepSeek、任意 OpenAI 兼容接口、本地 Ollama。不配也能跑，只是少了兜底那一层。

每首歌都能看到「为什么匹配到这一首」，不满意就一键换绑。

### 3. 零抓包快捷连接

- **汽水音乐**：手机扫码登录。扫码触发平台二次验证时，展开「高级」手动粘贴凭证兜底。
- **Apple Music**：点「一键打开网页登录」，登录完凭证自动捕获，窗口自己关掉。
- 网易云 / QQ 音乐的扫码与一键登录、Spotify 官方 OAuth2 正在接线。

不需要打开 F12 抄 Cookie。

### 4. 只增不删，本地私有

**绝不删改你原有的曲库**——只往里加新歌，不会把你自己整理好的歌单搞乱。

账号凭据加密后存在本机的单文件 SQLite 里，不上传任何第三方服务器。数据是你的，密钥也是你的。

## 快速上手

环境要求：**Node.js >= 22**。

```bash
npm install
npm run build
npm start
```

然后打开 <http://127.0.0.1:8730>，在「平台连接」里扫码连上汽水音乐，再点一下 Apple Music 登录。

`npm start` 默认只监听本机回环地址、免登录，数据放在 `~/.music-pilot/`。

### Docker 自托管

服务器或 NAS 上一个容器搞定：

```bash
cp .env.example .env
# 在 .env 里填入 MUSICPILOT_MASTER_KEY 与 MUSICPILOT_ADMIN_PASSWORD
docker compose up -d --build
```

<details>
<summary>进阶：不用 compose 的单条 <code>docker run</code>、环境变量清单与 AI 配置</summary>

单条命令启动：

```bash
docker build -t music-pilot .
docker run -d --name music-pilot \
  -p 8730:8730 \
  -e MUSICPILOT_MASTER_KEY="$(openssl rand -base64 32)" \
  -e MUSICPILOT_ADMIN_PASSWORD="$(openssl rand -base64 24)" \
  -v music-pilot-data:/data \
  music-pilot
```

常用环境变量（完整模板见 [.env.example](.env.example)）：

| 变量 | 说明 |
| --- | --- |
| `MUSICPILOT_MASTER_KEY` | 凭据加密主密钥，32 字节 Base64。**丢了就打不开已保存的平台凭据。** |
| `MUSICPILOT_ADMIN_PASSWORD` | 监听非回环地址时强制要求，否则服务拒绝启动。 |
| `MUSICPILOT_DATA_DIR` | 本机运行的数据目录，默认 `~/.music-pilot/`。 |
| `MUSICPILOT_DB_PATH` | SQLite 文件路径，Docker 里默认 `/data/music-pilot.sqlite`。 |
| `MUSICPILOT_COOKIE_SECURE` | 放在 HTTPS 反代后面时设为 `true`。 |
| `MUSICPILOT_LLM_PROVIDER` / `_MODEL` / `_BASE_URL` / `_API_KEY` | 可选的 BYOK AI 兜底匹配，不配就只用精确匹配。 |

备份、恢复、升级与反代安全说明见 [docs/docker-self-hosting.md](docs/docker-self-hosting.md)。

</details>

## 开发与贡献

<details>
<summary>项目结构、四项开发门禁与端到端验证</summary>

```text
packages/
  core/        Vault 领域模型、7 条 Seam、SQLite 存储（Drizzle）、三级解析与同步流水线
  server/      Fastify 服务端、鉴权门禁、REST API 与静态 Web 托管
  web/         React + Vite 暖光液态玻璃控制台（音乐库 / 同步动态 / 平台连接）
  adapters/
    qishui/       汽水音乐（只读来源）
    netease/      网易云音乐（只读来源）
    qq/           QQ 音乐（只读来源）
    apple-music/  Apple Music（目标库）
    spotify/      Spotify（目标库）
scripts/
  local-start.mjs   本机零配置启动入口（npm start）
docs/               架构文档、ADR 与 Docker 自托管指南
.agents/skills/verify-music-pilot/   端到端隔离验证 skill 与功能地图
```

提交前跑四项门禁：

```bash
npm run typecheck
npm run lint
npm run build
npm test
```

数据库手动迁移：`npm run db:migrate`。

端到端 UI 与 API 隔离验证（优先用 `orca browser`，无头环境回落 Playwright；独立临时数据库、随机端口与回环 mock，不碰真实音乐账号）见 [`.agents/skills/verify-music-pilot/SKILL.md`](.agents/skills/verify-music-pilot/SKILL.md) 与 [功能地图](.agents/skills/verify-music-pilot/features/README.md)。

延伸阅读：[架构文档](docs/architecture-v2.md) · [术语表](GLOSSARY.md) · [ADR 决策记录](docs/adr/)

</details>

## License

[MIT](LICENSE)
