# Music Pilot

**跑在你自己电脑上的「跨平台红心搬运工」**——在汽水音乐、网易云音乐、QQ 音乐任意一个平台点下红心，自动同步到另外两个平台的「我喜欢」。

<p align="center">
  <img src="docs/assets/watch-demo.gif" alt="Music Pilot 实测演示：QQ 点红心 → watch 自动同步到网易云" width="820" />
</p>

## 为什么用 Music Pilot？

- **三平台红心自动同步**：支持 **汽水音乐 / 网易云音乐 / QQ 音乐** 双向或三向同步，并在本机生成一份统一曲库档案（`state/library.json`）。
- **手机扫码即用，不用抓包抄 Cookie**：打开本地网页直接扫码登录，账号凭据只保存在你本机（权限 `0600`），不上传任何第三方服务器。
- **只新增、不删歌，也不把你取消的歌强行加回来**：同步绝不删除任何已有收藏；你在目标平台手动取消喜欢的歌，后台监听会记住并跳过，不会反复“复活”。
- **可选大模型精准挑原版**：同名歌混着原版、Live、伴奏、翻唱时，默认安全跳过不乱写；在控制台填上任意 OpenAI 兼容接口（云端或本地 LM Studio 均可）即可自动挑选原专辑正式版。

<p align="center">
  <img src="docs/assets/console-overview.png" alt="Music Pilot 本地网页控制台" width="820" />
</p>

## 30 秒上手

前提：本机已安装 **Node.js ≥ 22.18**（以及首次安装本地音乐桥所需的 Git 与网络）。

```bash
git clone https://github.com/Austin-tong/music-pilot.git
cd music-pilot
npm install && npm run build
npm run setup:bridges   # 首次安装网易云与 QQ 本地桥（仅需一次）
npm start               # 自动拉起本地桥并启动控制台
```

启动后在浏览器打开 **`http://127.0.0.1:8730/`**：

1. 分别点各平台的 **扫码登录**，用手机 App 扫屏幕二维码；
2. （可选）在页面里的 **大模型选曲配置** 填入 API 地址和模型名，点一下连通测试即可开启多版本智能选曲；
3. 先点 **预览** 看差异（纯只读），确认无误后再点 **同步**。

> 下次直接运行 `npm start` 即可一键启动；按 `Ctrl+C` 会优雅关闭本次启动的控制台与托管桥。

## 日常三种用法

### 1. 后台挂机自动监听（推荐）

登录完成后，开着 `watch` 即可——平时听歌照常点红心，它会在后台定期巡检并把**新点的红心**同步到其他平台：

```bash
npm run watch -- --once --dry-run   # 先只读演练一轮，零写入
npm run watch                       # 常驻运行（默认每 5 分钟巡检一轮）
```

- **默认只同步新增红心**：首次运行只记录你现有的红心作为基线，**不会**把几百首历史老歌一股脑搬过去。
- **想把历史老歌也一并补齐**：显式加上 `--backfill`（建议先 `--dry-run` 预览）：
  ```bash
  npm run watch -- --once --backfill --dry-run
  npm run watch -- --once --backfill
  ```

### 2. 本地网页控制台

```bash
npm start                  # 一键启动桥 + 控制台 http://127.0.0.1:8730/
npm run serve              # 仅启动控制台（复用你自己运行的外部桥）
```

### 3. 命令行按需同步

支持 `soda`、`netease`、`qq` 三个平台名：

```bash
npm run cli -- doctor                    # 自检本地桥、会话与权限
npm run cli -- preview netease qq        # 只读预览：网易云 -> QQ 会新增哪些歌
npm run cli -- sync netease qq --yes     # 确认执行写入（可加 --only <曲目ID> 只试单曲）
npm run cli -- library                   # 查看本机汇总的统一喜欢库
```

## 当前边界说明

- **仅限本地运行**：控制台和托管桥都只监听 `127.0.0.1`，所有凭据保存在本地 `state/` 目录（`0700`/`0600`）。
- **网易云与 QQ 桥**：由 `npm run setup:bridges` 自动安装到独立的用户数据目录（默认 `~/.local/share/music-pilot-bridges/`），主仓库不包含第三方桥源码；可用 `npm run bridges:status / start / stop` 单独管理。
- **汽水音乐**：扫码登录和读取「我喜欢」直连即可使用（可直接作为同步源分发到网易云/QQ）；若要**往汽水写入**红心，需额外配置可选签名服务 `QISHUI_SIGNER_URL`（本仓库不提供该服务）。

---

想深入了解工程架构、完整环境变量清单、离线自测与 TLA+ 形式化验证？
请查阅 [**工程与验证文档 (`docs/ENGINEERING.md`)**](docs/ENGINEERING.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md) · [MIT License](LICENSE)
