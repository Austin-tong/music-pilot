# Music Pilot Design System — Apple Liquid Glass

Music Pilot 本地控制台（`src/web/`）采用 **Apple Liquid Glass** 视觉语言，在零外部 CDN、零运行时框架、严格同源 CSP 约束下，为三平台音乐收藏同步提供清晰、克制、高辨识度的本地操作界面。

---

## 1. 设计理念（Design Philosophy）

- **通透层级（Translucent Depth）**：以柔和的环境流体光球（Ambient Liquid Orbs）作为背景画布，前景功能卡片通过高饱和度毛玻璃（`backdrop-filter: blur(28px) saturate(185%)`）与镜面高光内描边建立物理玻璃的层次感。
- **默亮可切暗（Light-First, Dark-Ready）**：默认浅色玻璃提供高对比度阅读体验；侧栏一键切换深色玻璃，并记住用户的选择（`musicpilot.theme`）。
- **浏览与操作在一起**：默认打开「同步记录」。检查差异不会修改收藏；勾选歌曲后还需要点选「确认同步」，同步只会新增收藏。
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
| `--lg-pill-active` | `rgba(255, 255, 255, 0.92)` | 胶囊筛选激活项 |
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
| AI 优选（`--lg-ai`） | `#6d28d9` | `#c4b5fd` | 大模型帮助选中的版本 |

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
- **字号层级**：
  - 工作区标题（`.workspace-header h1`）：`25px–34px`，随视口调整。
  - 平台曲目数（`.lg-pnum`）：`17px / 700 / font-variant-numeric: tabular-nums`
  - 卡片主标题（`.lg-h`）：`17px / 600 / letter-spacing: -0.3px`
  - 品牌标题（`.lg-brand-name`）：`14.5px / 600`
  - 正文与列表标题（`.lg-t-title`）：`13.5px–14px / 600`
  - 副标题与次级文案（`.lg-sub` / `.lg-t-sub`）：`12px–12.5px`
  - 状态徽章（`.lg-chip`）：`11.5px / 600`

---

## 5. 布局与间距（Layout & Spacing）

- **主舞台（`.lg-content`）**：`max-width: 1400px` 居中，桌面四周留 `24px`，双栏间距 `20px`。
- **左栏（`.sidebar`）**：固定宽度 `268px`，滚动时保持可见。品牌、三平台连接与曲目数、当前大模型、后台监听最近更新时间、深浅色开关从上到下排列。没有在线验证时显示「已登录」，不冒充实时「在线」；监听只显示最近记录，不冒充进程运行状态。
- **右栏（`.workspace`）**：`minmax(0, 1fr)`，标题和四项统计后直接展示工具栏与六列表格。下拉、胶囊、搜索叠加筛选；每页 50 条。曲库总数始终为全库，明确关联的源/目标版本只计一首；其余统计按当前方向计算。
- **窄屏**：`≤1080px` 时左栏移到顶部，平台卡片横排；`≤600px` 时进一步缩紧间距，保留表格的六列并允许在表格区域横向滚动。尊重系统的减少动态效果设置。

---

## 6. 核心组件规范（Core Components）

1. **状态筛选胶囊（`.status-filters`）**：
   - 「全部」「已同步」「待同步」「目标已有」「已跳过」「已忽略」；当前项有内高光，同时标记 `aria-pressed`。
   - 歌名和歌手输入即筛选；「全部方向」用于浏览，选定一个方向后才可检查差异。
2. **三平台玻璃卡（`.lg-pcard`）**：
   - 顺序：网易云音乐（红渐变角标）、QQ 音乐（绿渐变角标）、汽水音乐（青蓝渐变角标）。
   - 悬停轻微上浮；点击打开该平台的扫码弹窗，汽水还可确认用于同步的收藏歌单。
3. **毛玻璃弹窗（`.lg-modal-backdrop` + `.lg-modal`）**：
   - 遮罩使用 `rgba(15, 23, 42, 0.34)` + `blur(8px)`，弹窗主体复用 `.glass`（最大宽度 `680px`）。
   - 二维码容器固定纯白高对比底色（`#fff`）与 `210×210px` 尺寸，保证手机扫码识别率。
4. **状态徽章（`.lg-chip`）**：
   - 胶囊圆角 `999px`，用文字和颜色共同区分状态；平台徽章标明已收藏、其他状态或暂无记录。
5. **同步记录表（`.records-table`）**：
   - 六列：选择 / 歌曲与歌手 / 方向与平台收藏 / 目标匹配版本 / 状态 / 更新时间。专辑作为次级文字；旧记录缺少方向或版本时使用占位，不猜测。
   - 「检查差异」在同一张表加入本轮结果，仅找到可同步版本的歌曲能勾选。「同步已选」只提交所勾选歌曲，点击前需勾选「确认同步」。切换方向清空上次检查、勾选和确认；旧方向的迟到结果不进入表格。

---

## 7. 产品文案

- **按用户能理解的结果展示**：「已同步」「待同步」「AI 优选」「目标已有」「暂未匹配」「已忽略（你已取消喜欢）」「处理中」。尚未确定是否加入收藏的歌曲用「处理中」，不能写成「已同步」或再次勾选。
- **按动作命名**：「检查差异」「同步已选」「确认同步」「重新扫码」「大模型设置」。空态指出下一步：连接平台、选择方向，或调整筛选条件。
- **不展示实现细节**：不显示服务器地址、内部状态值、原始报表、本地文件名或权限。出错时告诉用户可尝试的下一步，而不是展示接口或排查日志。

---

## 8. Do / Don't 禁忌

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
