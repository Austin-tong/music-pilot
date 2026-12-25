# Music Pilot Design System — Apple Liquid Glass

Music Pilot 本地控制台（`src/web/`）采用 **Apple Liquid Glass** 视觉语言，在零外部 CDN、零运行时框架、严格同源 CSP 约束下，为三平台音乐收藏同步提供清晰、克制、高辨识度的本地操作界面。

---

## 1. 设计理念（Design Philosophy）

- **通透层级（Translucent Depth）**：以柔和的环境流体光球（Ambient Liquid Orbs）作为背景画布，前景功能卡片通过高饱和度毛玻璃（`backdrop-filter: blur(28px) saturate(185%)`）与镜面高光内描边建立物理玻璃的层次感。
- **默亮可切暗（Light-First, Dark-Ready）**：默认浅色玻璃提供高对比度阅读体验；右上角一键切换深色玻璃并持久化至 `localStorage`（`musicpilot.theme`）。
- **只读与写入边界显性化**：只读预览、单曲勾选、二次确认整向同步与跨源安全拦截在视觉上严格区分，不通过模糊隐喻掩盖写入风险。
- **零外部依赖（Self-Contained）**：全部样式、交互与系统字体栈内聚于 `src/web/index.html`、`src/web/styles.css`、`src/web/app.js`，不请求任何外网 CDN。

---

## 2. 色彩系统（Light / Dark Color Tokens）

### 浅色玻璃（默认 `:root`）

| Token | Value | 用途 |
| --- | --- | --- |
| `--lg-bg-grad` | `linear-gradient(135deg, #edf2fb 0%, #f5eef8 46%, #e7f6f2 100%)` | 页面底层渐变画布 |
| `--lg-text` | `#1d1d1f` | 主标题与正文 |
| `--lg-text-2` | `rgba(29, 29, 31, 0.64)` | 次级说明、副标题 |
| `--lg-text-3` | `rgba(29, 29, 31, 0.44)` | 辅助元信息、时间戳 |
| `--lg-glass-bg` | `rgba(255, 255, 255, 0.56)` | 标准玻璃面板底色 |
| `--lg-glass-strong` | `rgba(255, 255, 255, 0.78)` | 悬停态、聚焦输入框 |
| `--lg-glass-subtle` | `rgba(255, 255, 255, 0.40)` | 列表行、工具条底色 |
| `--lg-border` | `rgba(255, 255, 255, 0.78)` | 玻璃外边框 |
| `--lg-pill-active` | `rgba(255, 255, 255, 0.92)` | 胶囊导航激活项 |
| `--lg-accent` | `#0071e3` | 主强调色（Apple Blue） |
| `--lg-accent-grad` | `linear-gradient(180deg, #1b8bff 0%, #0071e3 100%)` | 主行动按钮渐变 |
| `--lg-divider` | `rgba(29, 29, 31, 0.08)` | 卡片分割线、表格行线 |

### 深色玻璃（`body.dark`）

| Token | Value | 用途 |
| --- | --- | --- |
| `--lg-bg-grad` | `linear-gradient(135deg, #0d111a 0%, #161124 48%, #0b1b1c 100%)` | 深色环境画布 |
| `--lg-text` | `#f5f5f7` | 主标题与正文 |
| `--lg-text-2` | `rgba(245, 245, 247, 0.68)` | 次级说明 |
| `--lg-text-3` | `rgba(245, 245, 247, 0.44)` | 辅助元信息 |
| `--lg-glass-bg` | `rgba(30, 32, 42, 0.52)` | 深色标准玻璃底色 |
| `--lg-glass-strong` | `rgba(42, 45, 58, 0.72)` | 深色悬停与聚焦态 |
| `--lg-glass-subtle` | `rgba(255, 255, 255, 0.06)` | 深色列表行底色 |
| `--lg-border` | `rgba(255, 255, 255, 0.18)` | 深色玻璃边框 |
| `--lg-pill-active` | `rgba(255, 255, 255, 0.18)` | 深色胶囊激活态 |
| `--lg-accent` | `#2997ff` | 深色模式强调色 |
| `--lg-accent-grad` | `linear-gradient(180deg, #3ba1ff 0%, #0a84ff 100%)` | 深色主按钮渐变 |

### 语义状态色

| 语义 | Light | Dark | 适用场景 |
| --- | --- | --- | --- |
| 成功 / 在线 / 可同步（`--lg-ok`） | `#15803d` | `#4ade80` | 账号在线、精确匹配可写入、已同步 |
| 警告 / 待确认 / 拦截（`--lg-warn`） | `#b45309` | `#fbbf24` | 会话过期、pending、跨源拦截 |
| 错误 / 存疑 / 未登录（`--lg-bad`） | `#b91c1c` | `#f87171` | 鉴权失败、存疑跳过、未登录 |
| LLM 优选（`--lg-ai`） | `#6d28d9` | `#c4b5fd` | 大模型辅助消歧命中 |

---

## 3. Liquid Glass 材质参数（Material & Surface Parameters）

- **标准玻璃面板（`.glass`）**
  - `backdrop-filter: blur(28px) saturate(185%)`（含 `-webkit-backdrop-filter`）
  - `border: 1px solid var(--lg-border)`
  - `border-radius: 20px`
  - **镜面高光内描边（`--lg-inset`）**：
    - Light: `inset 0 1.5px 0 rgba(255, 255, 255, 0.92), inset 0 -1px 0 rgba(255, 255, 255, 0.28)`
    - Dark: `inset 0 1px 0 rgba(255, 255, 255, 0.24), inset 0 -1px 0 rgba(255, 255, 255, 0.05)`
  - **环境投影（`--lg-shadow`）**：
    - Light: `0 20px 50px rgba(15, 23, 42, 0.09), 0 2px 8px rgba(15, 23, 42, 0.04)`
    - Dark: `0 24px 60px rgba(0, 0, 0, 0.44), 0 2px 10px rgba(0, 0, 0, 0.25)`
- **悬浮胶囊（`.glass-pill`）**
  - `backdrop-filter: blur(26px) saturate(180%)`
  - `border-radius: 999px`
- **环境光球（`.lg-orb`）**
  - 3 个 `fixed` 圆形径向渐变层（`filter: blur(68px)`，`pointer-events: none`，`z-index: 0`），浅色不透明度 `0.72`，深色收敛至 `0.46`，确保前景文字对比度不受背景干扰。

---

## 4. 字体与层级（Typography & Hierarchy）

- **主字体栈**：`-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif`
- **等宽字体栈（账号 ID、曲目 ID、JSON 输出、倒计时）**：`ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
- **字号层级**：
  - 平台计数大数字（`.lg-pnum`）：`20px / 700 / letter-spacing: -0.5px / font-variant-numeric: tabular-nums`
  - 卡片主标题（`.lg-h`）：`17px / 600 / letter-spacing: -0.3px`
  - 品牌标题（`.lg-brand-name`）：`14.5px / 600`
  - 正文与列表标题（`.lg-t-title`）：`13.5px–14px / 600`
  - 副标题与次级文案（`.lg-sub` / `.lg-t-sub`）：`12px–12.5px`
  - 状态徽章（`.lg-chip`）：`11.5px / 600`

---

## 5. 布局与间距（Layout & Spacing）

- **主舞台（`.lg-content`）**：居中定宽 `max-width: 1120px`，外边距 `20px`（移动端 `≤780px` 收敛为 `12px`）。
- **顶部悬浮导航栏（`.lg-topbar`）**：Flex 响应式三段式（品牌胶囊 + 分段三页签胶囊 + 右侧动作胶囊），间距 `12px`。
- **三平台卡片坞（`.lg-platforms`）**：桌面端 `grid-template-columns: repeat(3, 1fr)`，间距 `12px`；移动端 `≤780px` 堆叠为单列 `1fr`。
- **间距基准**：4px（内联微距）、8px（按钮组间隙）、12px（网格与行间距）、16px–20px（玻璃卡片内边距）。

---

## 6. 核心组件规范（Core Components）

1. **悬浮胶囊分段导航（`.lg-seg` / `.lg-seg-btn`）**：
   - 三页签固定顺序：「总览与监听」「同步工作台」「统一喜欢库」。
   - 激活态使用 `--lg-pill-active` + 顶部内高光，切换动画 `0.2s cubic-bezier(0.22, 1, 0.36, 1)`。
2. **三平台玻璃卡（`.lg-pcard`）**：
   - 顺序：网易云音乐（红渐变角标）、QQ 音乐（绿渐变角标）、汽水音乐（青蓝渐变角标）。
   - 悬停上浮 `translateY(-2px)` 并切换 `--lg-glass-strong`；点击触发对应平台扫码授权弹窗（汽水额外展示歌单判据与人工确认表）。
3. **毛玻璃弹窗（`.lg-modal-backdrop` + `.lg-modal`）**：
   - 遮罩使用 `rgba(15, 23, 42, 0.34)` + `blur(8px)`，弹窗主体复用 `.glass`（最大宽度 `680px`）。
   - 二维码容器固定纯白高对比底色（`#fff`）与 `210×210px` 尺寸，保证手机扫码识别率。
4. **状态徽章（`.lg-chip`）**：
   - 胶囊圆角 `999px`，半透明语义底色 + 同色系 30% 描边：`.chip-ok`、`.chip-ai`、`.chip-skip`、`.chip-warn`、`.chip-bad`。
5. **曲目行（`.lg-row`）**：
   - 默认 4 列栅格 `38px 1fr auto auto`；单向预览可勾选时切换为 `.has-check`（`22px 38px 1fr auto auto`）。

---

## 7. Do / Don't 禁忌

### Do（必须遵守）
- **使用纯文本 DOM 构建**：所有来自平台接口或本地账本的歌名、艺人、账号 ID 一律通过 `textContent` 与 `createElement` 渲染，防止 XSS。
- **遵守 CSP `script-src 'self'`**：所有交互事件在 `src/web/app.js` 中通过 `addEventListener` 绑定，HTML 中不写任何内联脚本或 `onclick`。
- **同步动作双门禁**：前端必须勾选二次确认且后端校验 `confirm === true` 与同源 `Origin`；单曲同步必须校验 `only` 为非空字符串数组。
- **构建产物同步**：修改 `src/web/` 后执行 `npm run build`（经 `scripts/copy-web.mjs` 同步至 `dist/web/`）。

### Don't（严禁）
- **禁止引入外部资源**：禁止 `<script src="https://...">`、外链字体或第三方 CSS 框架。
- **禁止在前端代码中调用 `console.*`**：`eslint.config.mjs` 对 `src/**/*.{ts,js}` 启用了 `no-console: error`。
- **禁止在 DOM 或响应中暴露明文密钥**：大模型 API Key 输入框保持 `type="password"`，接口仅返回脱敏掩码。
- **禁止降级深浅色对比度**：不得移除背景光球的低透明约束或玻璃卡片的 `1px` 边框，以免在浅色/深色切换时文字不可读。
