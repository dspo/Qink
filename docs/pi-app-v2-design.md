# pi-app v2 设计规格

pi-app 会话页（React）的 v2 设计规格。目的：统一 UI 视觉、提升界面审美——界面层按
shadcn/ui 的设计语言重做，流式内容换 Streamdown，字体与排版以 v0（Vercel）的方案为
参照重新设计。界面与交互不复刻旧版，功能一项不丢。**W5 评审后定下几处保留 v1 的
交互**（§9）：user 气泡的表面样式、导航 rail、批注放在 composer、composer 的无边框
外观与选择器位置、暂存逐行可见。

随本次重写了结的两项：skill 调用只显示命令与参数（§6）；转录里的模型切换分隔行
（§7，issues-1209 #3 的呈现一半，另一半是 pi-harness 的回归测试）。

pi-app **豁免于全应用的视觉统一**（[design-language.md](design-language.md)）：令牌、字体、
图标自成一套，在这个文件里声明，不回写 `@steer/theme`。

## 0. 验证面

设计样板页仅开发可见，生产构建不含：

```sh
cd /Users/chenzhongrun/projects/dspo/Steer.app.worktrees/pr_pi_app_v2/pi-app && bun run dev --host 127.0.0.1 --port 5199 --strictPort
# 浏览器打开 http://127.0.0.1:5199/dev/gallery.html
```

样板页是设计评审面，也是长期的样式样板：会话页、刻度、正文对照、中英混排、组件、
模型选择器、Markdown、user 气泡各一节，右上角切浅深两套。**会话页那一节是可交互
的**（§13）：跑的就是 v2 的产品页面，数据来自页面进程内的脚本化后端，容器宽度可切
以模拟被挤窄的 sheet。

## 1. 选型

| 包 | 版本 | 许可 | 用途 |
|---|---|---|---|
| `@base-ui/react` | 1.9.0 | MIT | 无样式底座 |
| `shadcn`（CLI，dev） | 4.24.1 | MIT | 组件生成（`init -b base -p nova`） |
| `lucide-react` | 1.89.0 | ISC | 图标 |
| `@xterm/xterm`、`@xterm/addon-fit` | 6.0.0、0.11.0 | MIT | 后台任务输出的预览终端（懒加载，§9.11） |
| `class-variance-authority` / `cn` | 0.7.1 / 0.5.2 | Apache-2.0 / MIT | 变体与类名合并 |
| `tw-animate-css` | 1.4.0 | MIT | 进出场动效 |
| `streamdown` | 2.8.2 | Apache-2.0 | 流式 Markdown |
| `@streamdown/math` / `cjk` | 1.1.0 / 1.0.6 | Apache-2.0 | KaTeX 插件 / 中文强调与标点 |
| `shiki` | 4.6.1 | MIT | 代码高亮 |
| `katex` | 0.19.1 | MIT | 公式 |
| `mermaid` | 12.4.1 | MIT | 图 |
| `rehype-harden` | 1.1.9 | MIT | 链接与图片来源加固 |
| `remark-breaks` | 4.0.0 | MIT | 单换行即换行 |
| `@fontsource-variable/geist`、`geist-mono` | 5.3.1 | OFL-1.1 | 字体资产（可变字重 100–900，带真斜体） |

退役：`@radix-ui/react-dropdown-menu`、`@radix-ui/react-popover`，以及对 `@steer/ui`、
`@steer/icons`、`@steer/markdown`、`@steer/theme` 的依赖（已随 v2 入口切换移除；
`@steer/markdown` 包整个删除）。

### 与初版方案不同的四处决定（均有实测依据，见 §12）

1. **Shiki 不用 `@streamdown/code`，改自写 `CodeHighlighterPlugin`**。官方插件把全部
   361 种语言各拆一个懒加载模块：不干预时产物多出几百个 chunk，并成一个文件则是
   9.7MB。自写插件用 `shiki/core` 精选 53 种语言，装进固定的 `shiki.js`（3.18MB），
   首个代码块出现才加载，应用入口可在首屏之后预热。
2. **mermaid 不用 `@streamdown/mermaid`**（钉在 ^11.17），经自有的围栏渲染器接 12.4.1。
3. **公式用 KaTeX 的 HTML 输出并随包带字体**（v1 是纯 MathML、不带字体）。理由是三平台
   一致：MathML 的观感取决于系统有没有数学字体，Linux 上常常没有。字体只带 woff2。
4. **不引入 Geist 的 ss11 样式替代组**。v0 全局开着它，但在 fontsource 的 Geist 上是
   空操作：叠字对照（关的一层描红、开的一层描青、重合处 multiply 成黑）下 ss00–ss20
   对字母、数字、箭头、标点均无可见差异，同一方法下 `tnum`、`frac` 能看出差异。

## 2. 令牌与主题

令牌全部在 `pi-app/src/styles/globals.css` 声明，配色沿用 pi-app 既有的一套值：

| 令牌 | 浅 | 深 | 用途 |
|---|---|---|---|
| `background` / `foreground` | `#ffffff` / `#000000` | `#131316` / `#e8e8ea` | 页面底与正文墨色 |
| `card` / `popover` | `#ffffff` | `#1b1b1f` / `#1e1e23` | 卡片 / 弹层 |
| `primary` | `#6d5ae0` | `#8b7cf6` | 主操作、焦点环、user 气泡色条 |
| `secondary` / `muted` / `accent` | `#f6f6f8` / `#f2f2f4` / `#f1eefc` | `#202024` / `#232327` / `#2a2340` | 次级面 / 弱化面 / 悬停面 |
| `muted-foreground` | `#66666b` | `#a0a0a8` | 次级说明 |
| `border` / `input` / `line` | `#dedee3` / `#d7d7dc` / `#e4e4e8` | `#2d2d33` / `#34343a` / `#26262b` | 描边三档 |
| `inset` / `raised` / `sidebar` | `#f7f7f9` / `#f6f6f8` / `#f4f4f6` | `#101013` / `#202024` / `#17171b` | 凹面（代码块、提示框）/ 凸面（表头） |
| `destructive` / `success` / `warning` / `info` | `#d93848` / `#1a8f5f` / `#b26a00` / `#3d63d1` | `#ff6170` / `#45d49a` / `#ffb547` / `#7ea8ff` | 语义色 |
| `faint` | `#8b8b91` | `#6f6f78` | 微标签、占位 |

- **主题**由 `<html data-theme="dark">` 驱动，值来自桥的 `dark` 属性；不读
  `prefers-color-scheme`。shadcn 的 `dark:` 变体绑定到同一个选择器，Shiki 的双主题、
  mermaid 的主题、KaTeX 的错误色都跟着它走。
- **圆角**：`--radius: 0.625rem`（10px）为基准，`xs 4 / sm 6 / md 8 / lg 10 / xl 12 …`；
  user 气泡沿用 4px。
- **既有裁决延续**：不画滚动条（滚动能力完整保留）、尊重 `prefers-reduced-motion`。
- **动效的 keyframes 自给自足**：`globals.css` 自声明 `staging-flash`、`shimmer`、
  `breathe`（进行中的呼吸：计划节名册与 dispatch 卡的狐獴），不借 Tailwind 自带的
  名字。Tailwind 的 `@keyframes pulse` 等只随 `animate-*` 工具类被用到才输出，内联
  `animation` 写那些名字等于隐性依赖别的文件恰好用了那个工具类；`styles/chrome.test.ts`
  钉住——内联引用的 keyframes 都在 `globals.css` 有声明，且不与自带的撞名。

## 3. 字体与排版

### 字体

- **Geist Sans**（正文与标题）+ **Geist Mono**（代码、工具输出、输入框、度量数字），
  可变字重 100–900，带真斜体。只取 latin 与 latin-ext 两个字区——产物嵌 qrc，按字区
  按需下载没有意义。
- **中文回退**：Geist 没有汉字，中文落到各平台的系统字体（PingFang SC、Microsoft
  YaHei、Noto Sans CJK…），用 `ascent-override: 94.56%` / `descent-override: 27.76%`
  把行盒对齐到 Geist 的度量（与 v0 给 Geist 回退字体用的校正值同源），中英混排时
  行高不被系统字体撑开。
- **渲染**：抗锯齿、`optimizeLegibility`、`font-synthesis: none`、必需连字开、上下文
  替代关。
- **字重**：400 正文、500 强调（Markdown 的 `strong` 也是 500）、600 标题；不用 300。

### 刻度

不重映射 Tailwind 默认档位，shadcn 生成件保持设计原貌。另补两档微标签：
`text-2xs` 11/16、`text-3xs` 10/14。

| 用途 | 字号 / 行高 |
|---|---|
| 转录正文（Markdown） | 14 / 22（初版取 v0 的 14 / 24，实测一屏信息密度偏低，收紧为 22；块内比例可整体换档，见下） |
| 界面默认 | 14 / 20 |
| 次要说明 | 12 / 16 |
| 密集元信息、微标签 | 11 / 16、10 / 14 |
| 等宽（代码块、工具输出） | 13 / 20 |

标题工具类（一律 Geist Sans、semibold）：`text-heading-14` 14/20、`-16` 16/24、`-20`
20/26、`-24` 24/32；字距 −0.02em（24 起切到 v0 的 −0.04em）。

### Markdown 正文的节奏（v0 聊天正文的规则，整体收紧一档）

初版照搬 v0 的节奏（行高 24、段落上下 8），实测一屏的信息密度偏低：生成文字
与其后的思考、工具调用隔得太远。整体收紧为下面的数值，块间的层次不变。

- 段落上下 6（首段顶 0、末段底 4）；标题上 12 下 4。
- 列表与引用块上下 6，条目上下 2，嵌套在条目里的块上下 4，列表缩进 1.45em。
- 代码块、表格、图片上下 10，分割线上下 12；空段落不占位。
- 表格的框由表格自身承担（白底、描边、圆角，过宽时在框内横向滚动），外面不再
  套一圈底色。
- 转录内的标题：h1 比正文大一档（14 基调下是 16/24），h2 起与正文同字号。
- **墨色**：正文、标题、行内代码、粗体同一色，靠字重与字号分层；次级说明用
  `muted-foreground`；链接用正文色加下划线，悬停与键盘聚焦才转强调色。
- **换档**：Markdown 根上的字号全部由 `--md-size` / `--md-leading` / `--md-mono-size`
  三个变量推导（默认 14 / 22 / 13）。调用方在外层设变量即可整体换一档（16 基调、
  思考泳道的小一档），块内比例不散。
- **贴边挂载**：自带内边距的面（user 气泡）给 `Markdown` 传 `flush`，末段的底边距
  归零——气泡回到 8×12 的内边距，不与段落的留白叠加。

## 4. 组件层

shadcn/ui 的 base-nova 风格，生成件在 `src/components/ui/`，别名 `@/…`。按去向分三组：

- **产品代码在用**：button、button-group、input、input-group、textarea、badge、separator、
  spinner、popover、dropdown-menu、command、select、collapsible，加五件对话原语
  code-block、trace、prompt-card、terminal、toast。pi-app 没有对话框组件：要用户
  回应的请求是转录里的卡（§9.9），看图面是就地展开的查看器（§9.9）。
- **只在样板页展出**（长期样式样板，不进产品包）：accordion、alert、card、checkbox、item、
  kbd、progress、skeleton、switch、table、tabs、toggle、toggle-group、tooltip。
- **仅契约测试**：context-menu——Base UI 1.9 的右键菜单做不到非模态，留一件把这个事实
  钉成契约（见下）。

初版方案里的 field、sheet、combobox、empty、radio-group、scroll-area 与对话原语 bubble、
attachment 生成之后没有消费方，已删除（label 随 field 一起失去消费方）。各件的消费方
清单在 [pi-app/README.md](../pi-app/README.md)。

组件契约（测试钉死）：

- 菜单与弹层**非模态**（Base UI `modal={false}`）：打开时背景仍可交互、不盖蒙层。
  Base UI 1.9 的 Menu、Select 缺省是模态，组件层把 `modal={false}` 包成默认值。
  **例外是右键菜单**：Base UI 1.9 的 ContextMenu 在类型上就不接受 `modal`，始终带
  一层蒙层（点外面即关，与原生右键菜单同款）；滚动不锁、外部元素可聚焦。
- 弹层在视口内避让，内容再长也不画滚动条；宽度不写死——内容决定宽度，触发器宽
  与可用宽度做上下限（`components/ui/popup-width.ts`，Popover / DropdownMenu /
  ContextMenu 共用；Select 照触发器等宽）。
- Esc 关闭并把焦点还回触发器。pi-app **不设确认对话框**：要用户当场回应的请求
  都是对话里的卡（§9.9）。
- **应用入口不包 `StrictMode`**。Base UI 1.9 的弹层在 Vite dev 的双重挂载下嵌套
  计数会算错，Esc 随之失效（对话框上实测：去掉即恢复；对话框退役后弹层走同一套
  嵌套计数，纪律保留）；生产构建没有双重挂载。
- **表单类界面只有桌面版式**。shadcn 原件的 `sm:` 断点两侧是手机与桌面两套版式
  （竖排通栏按钮、居中标题、44px 触控目标）；pi-app 的视口是桌面 sheet，常见宽度
  360–560px，落在这条断点的手机侧。组件层删去手机分支，sheet 拖宽拖窄不换版式。
- 组件库里的标题用 `text-heading-16`，不残留与它打架的字号行高类。
- **待答的卡**（`prompt-card`）：与对话正文同刻度，不设对话框（§9.9）。

## 5. 流式内容（Markdown）

`src/components/markdown/`。管线：

```
Markdown（加固包装）
  remark：gfm → codeMeta → [breaks] → cjk 前置 → cjk 后置 → math 语法
  rehype：sanitize → undoubleClobberPrefix → harden → GFM alert 抬升 → KaTeX 渲染
  部件：a / img / code 三个带行为的部件由包装层接管，其余用 Streamdown 缺省
```

- **安全基线**：不装 `rehype-raw`（原始 HTML 落为文本）；`rehype-sanitize` 用
  Streamdown 的 schema，只追加图片的 `data:` 协议；其上再过收紧的 `rehype-harden`。
  `<style>` 永不放行。
- **图片**：位图 data URI（png/jpeg/gif/webp/bmp/avif）放行；http(s) 要显式打开
  `allowRemoteImages`（模型来源的内容不发网络请求）。被拦下的落替代文字。
- **链接**：`rehype-harden` 会给放行的链接写 `target="_blank"`，包装层把它丢掉——
  页面跑在 hash 路由上，从不自己导航；单击委托宿主的 `openLink`（集成浏览器或
  系统浏览器、危险 scheme 拒绝）。`#` 开头的脚注锚点在文档内跳转。
- **围栏**：注册表按语言分派。内置 `svg`（整份文档进 `<img>`，平台级沙箱）与
  `mermaid`（围栏闭合后延迟装载、串行画图、strict、主题跟随并换主题重画、画不出
  留代码块）；其余走染色代码块。`registerFence` 是扩展缝。
- **流式**：恒为块模式，追加文本只重渲染末块，前面块的 DOM 身份不变。半开语法由
  remend 补全；末尾围栏未闭合时，块内的染色与画图先欠着，闭合那一刻再做。
- **KaTeX**：行内 `$…$` 与块级 `$$…$$` 都认；`katex.min.css` 随 Markdown 引入。
- **GFM alert**（`> [!NOTE]` 等）抬成带色条的提示框。
- 代码块右上有复制钮（悬停或键盘聚焦才出现），走应用自己的剪贴板路径（带超时与
  `execCommand` 回退）。

## 6. skill 调用只显示命令与参数

根因：Pi SDK 在 `prompt()` 内把 `/skill:<name> args` 原地展开成
`<skill name="…" location="…">…全文…</skill>` 加参数，落盘与回放都是展开文本。

修法只改呈现，模型侧与落盘不动：

- `@steer/pi-contracts` 新增 `parseSkillInvocation(text)`；`store/transcript.ts` 在
  剥批注尾块的同一出口解析（先剥尾块再还原：尾块跟着参数走）：`UserEntry.text`
  只留参数，另带 `invocation: { name, args, body?, location? }`。实时 `message_end`
  与历史快照共用同一归约，旧会话立即生效。
- 乐观行在发送时按「已知技能」解析，认领前后显示一致。判据是 `get_commands` 里
  `source: "skill"`、`name: "skill:<name>"` 的广告——SDK 的命令广告与展开读同一份
  技能目录。清单缺席或没列上的名字按普通文本落；猜错无害，认领时整行按落盘
  文本重建。
- 识别从严：头三行（开标签、固定说明行、空行）、独占一行的闭合、闭合后的参数，
  任何一处不像就判不是 skill 调用、按普通消息显示——模型照样子仿写的文本不许
  被误认。
- **漂移防护**：pi-harness 过真 SDK 把依据钉住（`runtime-skill-expansion.test.ts`：
  展开后落盘的文本逐字还原、事件与快照同文、未知技能透传、命令广告）。手写的
  展开形样例暴露不了 SDK 改格式；升级时这条先红，先修解析再放行。
- 呈现：气泡顶部一行技能标签（样式同子代理来源签），正文是用户敲的参数；标签可
  临时展开 skill 全文，展开区不参与选区批注锚定。复制得到 `/skill:<name> <args>`，
  导航 rail 的摘要气泡同此口径——两处都取契约层的 `skillCommandText`
  （`parseSkillCommand` 的逆运算，口径只此一处）。

## 7. 模型切换分隔行

生效语义不动（下一步生效，由 SDK 的请求投影保证）；这里只补转录里的痕迹，让混合
模型的会话可追溯。

- **数据**：`model_change` 条目归约成一种轻量行 `ModelChangeEntry { kind: "model";
  provider; modelId }`，行 id 取条目 id。其余条目类型照旧不进转录。
- **不是见条目就画**。SDK 的 `setModel` 不做同值判断，重选当前模型、空会话上恢复
  上次的选择，都会落条目。分隔行只在「选择确实变了」且「切换之前有模型的产出」
  时出现：重选、选了又切回、会话开头的初始选择都不成行。
- **落点跟产出走，不跟落盘顺序走**。`setModel` 在切换当刻就落条目，而正在流式的
  那一步要到结束才落消息——照落盘顺序画，分隔行会压在旧模型正在写的那条回复
  上方。判据是时间：助手消息的时间戳是它**开始**的时刻（请求发出时写入，之后
  不改），条目的时间戳是切换当刻。分隔行永远紧贴「切换之后才开始的第一条助手
  回复」上方；那条还没来时排在转录末尾。按时间而不按模型名，路由型（虚拟）模型
  也对——它的回复记的是路由到的物理模型。
- **第一句回复流式中切换**：切换之前没有已落行的产出，与「会话开头的初始选择」
  在条目上无法区分。先挂起不画，等下一条助手行来定——它开始于切换之前就是在途
  产出（确认是切换），开始于切换之后就是初始选择（不成行）。
- **两路同归**：条目是唯一来源，实时与快照走同一条归约（同一串事实经事件流与
  经条目重放得到同一行序，重载合并按行 id 去重）。线上没有切换事件，所以页面
  切换成功后重取一次 `get_entries`（与既有的「重拉档位、重拉上下文组成」同一
  收尾）；这次重取只为补行，不跑选区批注的失锚剪除。SDK 若将来把 `model_change`
  送上事件线，同一条归约自动生效。
- **呈现**：居中的细线加一枚小标签 `→ provider/model`（等宽、次级墨色），可聚焦，
  悬停给完整名称；键盘聚焦时标签由次级墨色过渡到前景墨色（§9.5 的颜色过渡语言，
  不画描边），Tab 到这里看得见。不做可展开详情，档位变化不提示。导航 rail 不把它
  当跳转目标，选区批注不能锚在它上面。

## 8. user 气泡（表面保留）

整宽横幅、`muted` 底、4px 圆角、左侧 3px 色条（紫；子代理交付为绿）、内边距 8×12、
保留用户敲的换行。图片缩略与批注引用在正文上方；20 行钳制加展开 chip；右下复制钮。
气泡内文字随新排版（14/22、400）。

## 9. 界面方向（W5 评审定稿）

单列居中，**没有会话头**。会话页嵌在 sheet 里，sheet 常被挤得很窄（一个窗口并排
几张），竖向与横向都要省：页面自上而下只有转录与 composer 两块。

```
┌──────────────────────────────────────┐
│ rail │ 本次装载 技能 4 · 工具 12 · …  ⚠ › │ 对话开头的一块内容（§9.5）
│  ─   │ user 气泡                       │
│  ─   │ 助手回复 · 工具行 · …            │ 转录（虚拟化，随内容滚）
│  ─   │  待答的卡（提问卡 / 扩展请求卡）      │
│  ─   │ 页脚：等待光标 / 中断 / 错误 / 压缩中 │
├──────────────────────────────────────┤ composer 顶部发丝线
│ 计划节 · 子代理结果节（可折叠）          │
│ 暂存 · 3                      清空     │
│ ● 第一条暂存            引导 编辑 发送 移除 │ 逐行堆放，恒可见
│ ● 第二条暂存            引导 编辑 发送 移除 │
│ 批注 chip · 附件条                     │
│ 编辑器（无框）                         │
│ 装载（跳回）            上下文环 档位 模型 ↑ │
└──────────────────────────────────────┘
```

### 9.1 骨架与横幅信息的去向

v1 的会话横幅撤掉，它承载的信息逐项安放：

| v1 横幅上的信息 | v2 去向 |
|---|---|
| 模型、思考档位 | composer 页脚右侧（v1 已有，保留） |
| 装载清单六面（上下文、技能、工具、MCP、扩展、子代理） | 转录开头的一块内容「装载块」（§9.5）；页脚不设入口钮（回看是低频操作，滚到转录开头即可） |
| 技能警告、扩展错误、不受信 | 装载块展开后的警告段；有警告或错误时摘要行亮警告合计 |
| 首条消息前的待定编辑（issue_21） | 装载块在编辑窗口内可编辑，已移除项留在原位（faint + 删除线、可恢复）即是待定改动的呈现 |
| cwd、分支 | 不画（v1 也没有这个信息位） |

- 只读镜像页没有 composer：转录下方一行安静的页脚给「模型 · 档位」；装载块是对话
  内容，有装载事实或投影就随转录可读（只读）。
- 横向：转录区的列最宽 944px 居中（880px 内容加两侧 32px 内边距；本节初稿照 v1
  写的是 820px，W6 骨架起转录区放宽）。两侧内边距随容器宽度收放（容器查询）：
  16px，≥512px 起 24px，≥672px 起 32px。rail 启用时内容左侧多让 12px。
  停靠区（输入道、暂存行）与只读页脚的列仍是 820px，比转录区窄——两者不等是
  有意设计，不要统一。
- 竖向：转录行间距分两层——轮内（同一条用户消息之后的文字、思考、工具调用
  之间）8px，轮间 16px（一轮从用户消息或子代理交付的行开始，那一行自带 8px
  上内边距，与行距相加）；列表上下内边距 16px。

### 9.2 导航 rail（保留 v1 的交互）

W5 定稿：主流 agent 应用都是 v1 这个样子，不大改。v2 只换视觉，行为逐条照旧
（`session/message-rail.tsx` 是规格的出处）：

- 在转录左侧，一条 user 消息一个刻度；有至少一条 user 消息就显示。刻度很多时 rail
  自己滚，当前刻度保持可见。
- 悬停反馈：指针或键盘焦点靠近时刻度变长变实，按距离衰减，150ms 过渡；reduce-motion
  下不过渡。指针点击带来的焦点不算焦点源，否则点过一次山形钉死。
- 摘要气泡：悬停 120ms 后出现，用户的话两行加助手回复三行（skill 调用显示
  `/skill:<name> <args>`，§6）；开着时刻度间移动立即换内容，指针可以移进气泡；纵向
  钳在转录容器内。
- 点击跳到那条消息，落点按 DOM 实测贴齐（`List.rowScrollTop`）：行已挂载 smooth
  过去；没挂载先瞬跳落估高，行挂载后对齐，修正距离超过一屏的那次也瞬跳。贴齐后
  约 1.2 秒的看护里，目标行上方的内容变了（实测高度落表、代码高亮等异步行高）就
  重新贴齐，用户一有滚动输入立即收。滚动时高亮离视口顶最近的一条
  （`aria-current="location"`）。
- 流式中的最后一条带进行中态。

### 9.3 批注（保留 v1 的交互）

W5 定稿：批注文本不放在被批注处，放在 composer——集中管理，也看得清它随哪条消息、
走哪条发送道。v2 只换视觉，行为逐条照旧（`session/selection-comments/` 是规格的
出处）：

- 选中转录里同一条消息内的文字，浮出工具条（批注、拷贝）。跨行或超长只能拷贝。
  拷贝不受批注门禁限制，拷完工具条不撤。
- 批注卡：Enter 保存、Shift+Enter 换行、Esc 取消，输入法组合中的回车不保存；评论
  可空，空的就是纯引用；被限额拒绝时卡不关并给出原因。
- 被批注的文字带下划线与编号气泡；现批注是蓝色，已发送的是灰色（只读，悬停给全文）。
  锚点还原不上时隐藏标记，不画错位。
- composer 的批注 chip 行：「将随下一条消息发送 N 条批注」，每条 chip 带原文、评论
  （或「添加评论」）与移除钮；移除可撤销（toast）。悬停 chip 与正文气泡互相高亮。
- 发送语义不变：三条发送道（排队、引导、打断）都带走当前批注；暂存条目冻结批注，
  编辑移回时 chip 复现；发送失败不回作用域（内容留在乐观行上）；历史消息上的引用
  块只读。

### 9.4 composer（保留 v1 的外观与布局）

W5 定稿：仍然是无边框、只有上方一条发丝线的样子；模型与档位选择器在右侧。

- 发丝线正好是停靠区的列宽（820px 居中，见 §9.1），编辑器无框、无底色、无焦点环。
- 输入道自上而下：无模型行、等待行、图片提示、状态行、扩展 widget、批注
  chip 行、附件条、编辑器、widget、页脚。
- 页脚一行：右侧依次是上下文环、档位、模型、发送（或停止）；左侧不设钮——装载
  状态在转录开头，不设跳转入口。
- 发送三态与三条发送道照 v1：空闲时一个发送钮；流式中可提交时是分裂钮（主体是
  排队，右侧拉出排队 / 引导 / 打断，各带快捷键标注）；流式中不可提交时是停止钮
  （恒可点）。发送清框是同步的；粘贴与附件上限 8 张；斜杠与 `@` 文件补全只在输入
  上方弹出。
- **窗口重新获得焦点时输入框拿回焦点**：从别的应用或系统浮层切回来时，页面上
  别处的焦点若来自鼠标点击，或根本没有落点，焦点还给输入框；别的文本输入处与键盘
  导航落下的焦点不动（`session/composer/focus-return.ts`）。系统剪贴板历史（macOS
  Spotlight 的剪贴板面板）是重新激活应用后紧跟一次 ⌘V，靠这一条落进输入框。
- **暂存逐行堆放**（W5 定稿）：不折叠、没有摘要行开关。每条一行：道别圆点（队首高
  亮）、文本单行（点击即编辑移回）、图片缩略、冻结的批注；行尾动作依次是引导开关、
  编辑、立即发送、移除。暂存区上方一行安静的小标题：条数、手动停止后的「已暂停」、
  清空。对暂存的操作是高频的，没有一条藏在展开体里。入列回执（自动滚动到新行）、
  引导与排队互转、立即发送走打断接管、停止后暂停自动投递，语义全照 v1。
- 计划节与子代理结果节仍可折叠，排在暂存之上；至多一节展开（节外壳是停靠区
  自绘的折叠节，`plan/section.tsx`，两个节共用同一套语法）。
- **计划节是按 Agent 分组的两级视图**（agent → 它的 todos；仅主 Agent 时退化为平铺
  的待办）。不照搬 v1 的画法，要解决的是「todos 看不出属于哪个 agent」：
  - **节头常驻**：可操作会话（非只读镜像）无论有无待办、有无子代理、投影到没到，
    节头都在——派发子代理与追加待办没有别的大门。空会话缺省收起成一行（「+」与
    纸飞机就在节头上，点哪个开哪个），展开体里给一句诚实的空态话；只读镜像没有
    这些面，沿清单谓词不画；
  - **标题区的滚动播报是单向循环**：多个 agent 在干活时节头约 3 秒换一帧，始终从下
    往上——末帧之后从下方接进第一帧的克隆，过渡走完无过渡地跳回第一帧本体，再
    继续往上；不倒退、不跳变。hover 暂停、离开续播；reduceMotion 不自动播。
  - 分隔线只画在组与组之间，不夹在 agent 与它自己的 todos 之间；
  - 每个 agent 一条专属色竖线，从它的吉祥物正下方贯到最后一条待办的圆心，待办的
    勾选圆骑在线上——todos 挂在这条线上；caret 在左，待办文字与 agent 名同列；
  - 头行不挂 hover 提示（v1 那种悬停才出的提示词已退役）：状态是可见的文字，
    任务摘录随名折行、最多两行，全文去只读镜像页签看；
  - 有计划项的组才可展开；默认主组与在飞的子代理组展开、落定的收起，且开合一旦
    定下不随状态变化翻转；
  - **没有常驻表单**（v1 展开体底栏那一行退役）：追加待办是每个 agent 头行的「+」
    展开的内联编辑器（多行、每行一条，⌘/Ctrl+Enter 提交，Esc 收起），编辑器骑在该
    agent 的竖线上、像一个还没落盘的待办——往谁的计划里加，就在谁的头行上点；委派
    是节头纸飞机展开的面板（代理 / 模型 / 思考档位三个选择器 + 多行委托事项，画在
    节头正下方）。两者都是「至多一个开着」，草稿住 composer store，跨节开合与视图重载
    不丢；模型 / 档位是本次派发的覆写，缺省不覆盖，选择浮层与 composer 页脚的模型 /
    档位菜单是同一套共享件（§9.6，field 紧凑形——有框触发钮配代理下拉的观感）。

### 9.5 装载块（对话内容）

装载清单是**对话开头的一块内容**，与 pi TUI 的启动横幅、v1 的会话横幅同一语义。
评审定向：页脚弹层里切一次 tab 换一次高度，在窄 sheet 里是持续的跳动；放回对话里，
高度变化与展开一条工具行同性质，随内容滚走。GUI 的长处用在呈现与编辑上。它是转录
列表的 header：

- 收起是一行摘要：标题「本次装载」、各面生效数（只画有生效项的面，从不画假的
  「0 个技能」）、警告与错误合计、编辑窗口提示或定稿锁。整块可折叠。
- 展开是左侧一条发丝线下的两段：警告段（技能警告带出处、可折叠且缺省展开；扩展
  错误；不受信警示——各自只在场时画）与六面分区（上下文、技能、工具、MCP、扩展、
  子代理，**按键序堆叠、各自可折叠，没有 tab**）。
- 面内分组：除上下文外的五面按 **面 → 作用域 → 提供方 → 条目** 三级分组
  （contracts 的 `LoadoutOrigin`）——作用域回答「谁带来的」（项目/用户/内置），
  提供方回答「最外层的安装单元是什么」（约定目录如 `~/.agents/skills`、
  `.pi/extensions`、`mcp.json`；Pi 包即别家生态的 plugin；注册出工具或 MCP 的
  扩展文件；程序内置）。作用域按 项目→用户→内置 排、只画非空的，origins 缺条
  或形状不对的条目诚实归入末尾「其他」（不猜来源）；提供方在作用域内按条目首次
  出现的次序，条目保持目录序；一个作用域只有一个提供方时不单列提供方行——条目
  直接挂作用域行下，提供方作该行的说明文字、紧跟作用域标签（内置作用域省略
  内置提供方时说明与标签同文，不画）；工具面的内置作用域下 SDK 核心工具与宿主
  扩展并列时，核心工具那个提供方行标「内置工具」（避免「内置 → 内置」两级同文）；旧后端没有 origins 时整面平铺兜底。分组行（作用域/提供方）
  与 MCP 的 server 行缺省**全展开**——打开一个面就看得到全部条目，只是多了分组
  行；点容器行（作用域 / 提供方 / MCP server 行）上除勾选框以外的任何地方都
  可收起、展开（caret 仍在，是键盘与读屏的入口；拖选文本不触发）。首条消息受理
  前可编辑——每行左侧一个**常驻的三态勾选框**、锁定项、子代理的模型与档位配置；
  受理后定稿只读，不画勾选框，已移除项不画（被剪空的分组行随之消失）。
  **开关只有一处**：叶子管自己；作用域 / 提供方 / MCP server 行管它下面的全部
  ——全生效勾、部分移除横线、全移除不勾（hover 才出现的 ×/⟲ 与状态圆点已退役：
  开关散在行尾、要靠悬停去找）。批量语义：取消勾选一次移除整组生效叶子（跳过
  锁定），勾上一次恢复整组已移除叶子，都是一次 set；mcps 面的批量单位是 server
  而不是工具——分组行取消送「还有生效工具的 server 名」，勾上时整体移除的
  server 送 server 名、部分移除的只送已移除的工具键（`server/tool`），绝不把
  分组行 id 当载荷。**一行一条，任何宽度都不分栏**（按宽度自动分栏让人看不出
  一行有几条，行尾控件还会飘到行的中间）；后代叶子超过 12 条的分组行**缺省
  收起**（单列清单在技能很多时会把装载块拉到几千像素），点行展开，点过的开合位
  优先于这个缺省。**上下文面**一行是一条绝对路径、不分组（两三个文件的面里分组
  只是多一层点击，还得把目录和文件名拼起来才知道文件在哪）；放不下时从左端
  省略，行尾的文件名不丢。
- 开合：整块缺省随 editable——编辑态展开（首条消息前看得到、改得动），定稿态收起
  成摘要行；定稿转换在 store 清仓。面的缺省照 v1：编辑态全展开、定稿态全折叠。开合位
  per-session 存 `store/loadout-view`（List 的 header 会被窗口化，状态不放行里）。
- 折叠暗示不用尖角：可折叠的头行（摘要行、警告头、面头）右侧不放 chevron，暗示
  只有颜色语言——行文字静默时次要色，hover 与键盘聚焦过渡到前景色
  （`transition-colors` 纯颜色过渡，不带底色；reduce-motion 关过渡），开合状态由
  `aria-expanded` 表达。语义色不让位：警告头保持 warning 色相，同一语言的提亮走
  不透明度（静默 85% → 悬停/聚焦 100%）。
- 页脚不设装载钮（User 定案：回看装载状态是低频操作，要回看就滚到转录开头）。
  警告与待定改动都在装载块自己身上：摘要行的警告合计、原位 faint + 删除线的已
  移除项。
- 只画有事实的部分：装载事实（boot resources）与 loadout 投影任一在场才画；没有
  投影时六面不画，给一句诚实空态。
- 空转录不钉底：新会话从头看装载块，不从它的尾巴看起。

### 9.6 模型选择器（W5 定稿：点开即聚焦搜索）

共享件 `components/picker.tsx` 的 `PickerMenu`（`Popover` + `Command`，可过滤列表 +
provider 分组 + 键盘导航）：composer 页脚的模型与档位菜单、委派面板的模型与档位
浮层是同一个组件的同一套交互，只是触发钮两形——页脚是无框 ghost，面板是有框
field（与代理下拉的 Select trigger 同观感）。装载块子代理配置弹层（嵌在既有弹层
里的表单体）复用条目渲染 `PickerList`。三处的模型条目同出 `session/model-options.tsx`
（`modelPickerGroups`：组头、两行条目、搜索串同一份；`modelMenuLabel`：触发钮文案
同一个写法）。搜索框是缺省；档位这类几项的短列表不带（`searchable={false}`）——
点开即聚焦列表、当前项预高亮，方向键从当前值起移、Enter 确认。带搜索框的菜单
打开时光标直接落在搜索框里。

- 搜索匹配 provider 的显示名与 id、模型的 name 与 id；方向键移动，Enter 选中。
- 按 provider 分组，分组标题第一行显示名、第二行 id（等宽、淡墨），两者相同（自定义
  provider 没写 `name`）时只画一行。显示名不在 Pi 原生的模型目录里——由
  `_zu/providers/list` 给（协议 §4.3），store 落在分组的 `name` 上。
- 模型项两行：name，下面是 `id · 上下文`；当前模型带勾。
- 密度是密集档（规格刻度「次要说明」）：条目 12/16（模型 id 次行 11/16 等宽）、
  组头 12/16、搜索框 12/16——与触发钮（Button sm 的 text-xs）同档，菜单是控件
  浮层不是正文。
- 触发钮显示 `provider 显示名 · 模型 id`。状态：加载中、失败（原因与重试）、空目录
  （原因与重试）。打开即重拉目录；选中成功才合，失败留着让原因可读。委派面板的
  覆写是本地草稿，选中即合。

### 9.7 档位与上下文占用

- 档位：与模型菜单同一个组件（§9.6 的 PickerMenu，无 provider 分组的单列、不带
  搜索框），选项是会话当前的档位梯；没有档位控件时只是标签。委派面板的档位浮层
  同款（field 形，选项 = 「默认」项 + 所选模型支持档）。
- 上下文环：12px 的环，弧长是已用比例；桌面悬停或聚焦即开组成面板，离开缓关，
  开合都不抢焦点（v1 行为照旧）。面板：容量头条、分段进度条、分类行与下钻、缓存
  命中率。可下钻的分类行不放右侧尖角——折叠暗示是颜色过渡（行文字静默次要色，
  hover/聚焦提亮；只读行保持前景色，不参与暗示）。

### 9.8 其余功能区

| 功能区 | v2 组合 |
|---|---|
| 助手回复 | 全宽 + Markdown；复制钮只给每一轮的轮末回复——这一轮最后一条有字的回复，且它后面到下一轮开始之前没有工具调用（一轮从用户消息或子代理交付开始；通知与模型切换不打断一轮）——常驻并占位、悬停才上墨。一轮里夹在工具调用之间的中间文字不设，要拷贝就直接选中；以工具调用收尾的一轮没有轮末回复，不设；还在进行的一轮等结束才给（它最后一条文字后面可能还会跟上工具调用，不给复制钮先出现再消失的机会；流式中排队的用户消息不算一轮的开始）；模型切换处一条分隔行（§7） |
| thinking、工具调用 | `Trace` / `TraceCollapsible`，展开体用 `CodeBlock`；触发条右侧不放尖角——折叠暗示是颜色过渡（静默次要色，hover/聚焦提亮，与 §9.5 同一语言）。思考行的首行是触发条：收拢时截断，展开后首行折行显示完整，其余行在展开体里。pi 截断的工具输出两处点名：触发条尾部一枚紧凑计数（收拢态可扫描，与 diff 汇总同槽位），总行数与完整输出路径的完整事实行在展开正文里（正文的属性，不占行 chrome） |
| 待答的卡：提问卡、扩展的确认 / 选择 / 输入 / 编辑请求 | 对话原语 `PromptCard` 一族——画在转录末尾，不设对话框（§9.9） |
| 计划、子代理与结果 | 停靠区自绘折叠节外壳 + 按 Agent 分组的两级视图（§9.4）；结果节同外壳；暂存见 §9.4 |
| 后台 bash（`background_bash`） | 自带状态的后台命令行 + 懒加载的输出预览终端（§9.11） |
| 看图面 | 就地展开的 `ImageViewer`（对话的一部分）：缩放平移与多图切换，不盖住页面 |
| 加载页、各状态面、吐司 | 吉祥物与播报清单照 v1；吐司自绘（`components/ui/toast.tsx`） |

### 9.9 待答的卡（不设对话框）

pi-app 不设对话框。凡是要用户当场回应的请求都是对话的一部分，画在转录末尾
——本轮对话的最后一句，排在计划面板与输入区之上（`session-page` 的 `List`
footer，跟着列表钉底）。两类请求共用一组对话原语 `components/ui/prompt-card.tsx`：

- **提问卡**（`ask_user_question`，`session/elicitation/ask-card.tsx`）：分页、
  选项行、Other 自由输入行；键盘语法照 v1（↑↓/Tab 循环、Space 选中、Enter
  推进、Esc 回退，首题 Esc＝忽略）。
- **扩展请求卡**（`extension_ui_request` 的 confirm / select / input / editor，
  `session/elicitation/elicitation-card.tsx`）：confirm 是题干 + 说明 + 取消/确认
  （取消在 DOM 首位）；select 的选项行单击即应答（与提问卡的单选同一个语法，
  ↑↓/Tab 移高亮、Space/Enter 选高亮项）；input / editor 是输入行（input 的 Enter
  提交，多行的 editor 用 ⌘/Ctrl+Enter），Esc＝取消。

排版与对话正文同一刻度：题干 14/22、字重 500（与 Markdown 的强调同级，不走标题
刻度），选项行与输入行 14/22、400，说明文字次要色，请求标签与操作提示 12/16。
表面沿用 user 气泡的形——muted 底、圆角 4px、左侧 3px 色条——色条取警示色表示
「在等你」。待答期间不画「等待出词」的光标。新的待答卡出现时列表回到对话
末尾（提问与界面请求是阻塞式的，此刻最要紧的就是这一句——与流式内容不强行
跳底的纪律相反）；composer 等待行的「去回答」也把卡滚进视野并聚焦
（`use-prompt-jump.ts`）。只读形态不挂。应答即撤下，不在转录里留档。

看图面同样不设弹层：点一条消息里的缩略图，查看器（`session/transcript/
image-viewer.tsx`）就地展开在那条消息的缩略图行下方——滚轮缩放、拖拽平移、多图
切换都在对话里，其余对话与 composer 照常可用；✕ 或焦点在查看器里时按 Esc 收起，
焦点回到缩略图。键道只认查看器里的焦点（它不模态，别处的方向键不被截走）。
开合位按消息 id 记在模块 signal 里（行被虚拟化回收不丢）。`Dialog`、
`AlertDialog` 与 `Questionnaire`（`@shadcn/react`）一并退役，pi-app 没有对话框。

### 9.10 Dispatch 工具行

模型经 dispatch 工具派发/续派/注入/停止子代理；转录里它不再走通用扳手行（一整行
JSON 预览），而是一张自带状态的单行卡（`session/trace/dispatch-card.tsx`，装配期
`registerToolCard("dispatch", …, { always: true })` 自注册进 `session/tool-cards.ts`
——`always` 是注册表为它新开的声明：pending/in_progress、details 还没到时也走卡，
其余卡维持「有 details 才分派」不变）。

- **行的形态**（trace 泳道里的一行，与工具行同族但自成一张卡）：

  ```
  [狐獴 16px] 已派发 scout · 检查 src 下所有 clamp 调用点…（截断）        运行中  [↗]
  ```

  - 行首动词（次要色）按「动作 × 阶段」：

    | 动作 | 进行中 | 完成 | 失败 |
    |---|---|---|---|
    | spawn | 正在派发（shimmer） | 已派发 | 派发失败（destructive） |
    | resume | 正在续派 | 已续派 | 续派失败 |
    | inject | 正在注入 | 已注入 | 注入失败 |
    | abort | 正在停止 | 已停止 | 停止失败 |

    英文对照 Dispatching/Dispatched/Dispatch failed、Resuming/Resumed/Resume failed、
    Sending message/Message sent/Message failed、Stopping/Stopped/Stop failed。
  - 名字：agent 名，font-semibold、Agent 身份色——与计划节名册同一套索引
    （`subagentColorIndexOf`：主 0、子按 startedAt 升序，抽在 agent-colors.ts，
    名册与这张卡共用，同一个子代理两处同色）。还没关联到运行（abort/inject 只知
    runId、名册未到）时显示 runId，次要色、不加粗。
  - 摘录：task 的首个非空行，次要色截断；失败时摘录位放失败原因（output 首行）。
  - 行尾状态文字照名册 StatusText 的形（text-2xs tabular-nums、STATUS_TONE 同源，
    抽在 `session/plan/subagent-status.ts`），内容是该运行的名册状态文案
    （statusLabel）；「正在…」阶段没有状态文字。
  - ↗ 镜像钮：只在关联到名册运行时出现，形与动作照名册 MirrorButton，放在触发条
    **外面**（它不是开合的一部分）；开只读镜像页签
    （`openSheet(captainId || sessionId, runId, task)`，测试注记录器）。
  - 狐獴：mascotState 同名册映射（running→thinking、settled→happy、failed→dead、
    aborted/interrupted→sleepy、queued→default）；关联运行时着身份色、running 带
    同款呼吸（`breathe` 1600ms，reduce-motion 关；keyframes 由 `globals.css` 自声明，
    见 §2）；「正在…」未关联 → 次要色 default；
    失败 → dead + 次要色。
- **阶段推导**（`dispatchViewOf` 纯函数，单测钉死）：entry.status failed 恒为
  failed；关联到名册运行恒为 dispatched（wait=true 时工具调用还 in_progress，但
  `zu.dispatch` 条目已让名册先到——行上就该是「已派发 · 运行中」）；否则在飞是
  dispatching，已 completed 又关联不到（名册未到/旧会话）也是 dispatched（无状态
  文字、无 ↗）。关联的优先级：① `meta.details.run.runId`（结果已到）→ ②
  `rawInput.runId`（resume/inject/abort）→ ③ spawn/resume 且名册里有 agent 与
  task **完全相等**的运行，取 startedAt 最新。details 是模型可控数据：只读、验
  形状（runId 必须是非空 string），不插 HTML、不 eval（tool-cards.ts 文件头的纪律）。
- **开合**：开合位照 tool-row 的模块 signal 表（按 toolCallId，虚拟化回收不丢），
  拖选文本不触发开合（CompactTool 同款），默认收拢。**没有右侧尖角**——触发条
  自身的 hover 转前景色就是可展开的暗示（§9.5 同一语言）。**没有 footer**——
  状态已在行上，页脚只剩噪声。
- **展开正文**：「任务」小标签 + task 全文（自然语言，Geist Sans、pre-wrap、
  行高 20px 与工具行同度）；运行事实一行（`runId · 状态 · execution`，等宽小字，
  有关联才画）；结果泳道（output 非空时，CodeBlock wrap、max-h 360，与工具行
  同一面）。
- **假后端**：`script/scripted-pi-harness.mjs` 的 `dispatch:` 剧本一轮落四个调用
  看全四种落点；样板会话预设另有三条已落定的 dispatch 行（与名册种子同源）。

### 9.11 后台 bash 与输出预览

后端是 `background_bash` / `task_output` / `task_stop` 三个工具与 `_zu/tasks/*`
三条命令（决策 Q50；任务不跨 sidecar 进程存活、不计入会话的忙）。页面这边：

- **后台命令行**（`session/trace/background-card.tsx`，注册表声明 `always`：结果
  没到时也走卡）与工具行同一族——mono 13/20 的命令、同样的折叠暗示与开合位。
  状态活在行上：运行中是状态点 + 活时长 + 行尾的停止钮（在触发条外面）；结束
  后照工具页脚的写法画 `exit N`（0 绿、非零红），被停的画「已停止」并给出
  输出大小。任务记录以 store 的任务清单为准（会话装载时 `_zu/tasks/list`，
  起跑与结束各有一条 `zu.task` 条目到达即更新），结果里的 `details.task`
  只是兜底。
- **输出预览**是对话原语 `components/ui/terminal.tsx`：只读的 xterm.js 终端，
  第一次展开时才下载（`chunk-xterm2.js` 约 83 KB gzip 与它的样式表，不进
  首屏）。按固定间隔**拉** `_zu/tasks/read`（500ms，原始字节、base64，流式
  解码——多字节字符被偏移切断也不坏）；任务在跑时一直拉，结束后读到尾即停，
  并按内容的行数收高（短输出不留一大块空画面）。贴底时自动跟随，往上翻即
  暂停并出「最新输出」。ANSI 颜色与进度行（`\r`）原样渲染；底色与前景色取
  页面的 `--inset` / `--foreground`，不画滚动条与光标。
- 预览下面一行：任务 id、输出超出 16 MiB 上限被丢弃的提示、打开输出文件。
- 样板页：样板会话预置两条（一条开发服务器还在跑、输出实时增长；一条构建
  已结束），剧本菜单「后台任务」活跑 `bg:` 剧本看全四种落点。

## 10. 目录

- **保留**（路径不变）：`ui/list.tsx`（样式面换成 React 的 `CSSProperties`，不再依赖
  nsh）、`ui/i18n.ts` 与 locales、`ui/reactive.ts`、`ui/clipboard.ts`、`ui/mascot.tsx`、
  `ui/platform.ts`（桥判定平台）；`session/composer-editor.ts`；纯逻辑模块
  `session/attachments.ts`、`loadout-tree.ts`、`agent-colors.ts`、`slash.ts`、
  `tool-cards.ts`、`selection-comments/{anchor,gating,position}.ts`（`undo.ts` 留下，
  改接 v2 的吐司）；内核层 `bridge/`、`rpc/`、`store/`。
- **自给自足的替身**：`ui/scroll-fade.tsx`（`useScrollMore` / `ScrollFade`）——与
  `@steer/ui` 的 scroll-more 同源，List 与停靠区折叠节的展开体共用；那个包留给
  codespace-app。`ui/motion.ts` 同理：`prefers-reduced-motion` 的唯一信号，JS 驱动的
  动效（ticker / spinner / 呼吸 / 转轮帧 / smooth 滚动）都读它。
- **新增**（v2 界面层；v1 的界面文件在切换入口时删除，见下）：

| 目录 | 文件（导出） | v1 来源 |
|---|---|---|
| `session/page/` | `session-page.tsx`（`PiSessionPage`、`SessionSurface`、`Conversation`）、`loading.tsx`（`HistoryLoading`）、`status-lines.tsx`、`composer-dock.tsx`（`ComposerDock`） | `app.tsx`、`chat-view.tsx`、`history-loading.tsx`、`composer/dock.tsx`、`composer/section.tsx` |
| `session/transcript/` | `entry-row.tsx`（`EntryRow`）、`user-bubble.tsx`（`UserBanner`）、`assistant-row.tsx`（`AssistantRow`）、`note-row.tsx`（`NoteRow`）、`model-separator.tsx`（`ModelSeparator`）、`copy-button.tsx`、`image-viewer.tsx` | `entry-row.tsx`、`banner-clamp.tsx`、`copy-button.tsx`、`image-lightbox.tsx` |
| `session/trace/` | `tool-row.tsx`（`ToolBlock`）、`thinking.tsx`（`ThinkingBlock`）、`ask-result-card.tsx`、`visualize-card.tsx`、`dispatch-card.tsx`（`DispatchCard`，§9.10）、`background-card.tsx`（`BackgroundCard`，§9.11） | `tool-block.tsx`、`thinking-block.tsx`、`ask-result-card.tsx`、`visualize-card.tsx` |
| `session/rail/` | `message-rail.tsx`（`MessageRail`） | `message-rail.tsx` |
| `session/selection/` | `layer.tsx`（`SelectionCommentLayer`）、`marks.tsx`、`editor-card.tsx`、`number-badge.tsx`、`chips.tsx`（`SelectionCommentChipRow`） | `selection-comments/{tooltip,marks,editor-card,number-badge,chip-row}.tsx` |
| `session/composer/` | `composer.tsx`（`ChatComposer`）、`staging.tsx`（`StagingRows`）、`model-picker.tsx`（`ModelPicker`）、`thinking-picker.tsx`（`EffortControl`）、`context-usage.tsx`（`ContextUsageTrigger`、`ContextCompositionPanel`）、`attachments.tsx`（`AttachmentStrip`）、`status.tsx` | `composer/input.tsx`、`composer/bars/queue.tsx`、`context-composition-panel.tsx` |
| `session/plan/` | `plan-section.tsx`、`subagent-results.tsx`、`section.tsx`（折叠节外壳） | `composer/bars/agent-plan.tsx`、`subagent-results.tsx`、`composer/section.tsx` |
| `session/loadout/` | `loadout-block.tsx`、`loadout-faces.tsx`、`loadout-subagent-config.tsx` | `session-banner.tsx` 的明细、`init-loadout.tsx` |
| `session/elicitation/` | `ask-card.tsx`（`AskCard`）、`elicitation-card.tsx`（`ElicitationCard`）、`use-prompt-jump.ts` | `elicitation.tsx`、`composer/ask-card.tsx` |
| `components/ui/` | `toast.tsx`（`ToastHost`、`showToast`） | `@steer/ui` 的吐司门面 |
| `components/` | `picker.tsx`（`PickerMenu`、`PickerList`、`ProviderHeading`——模型 / 档位选择浮层的共享件，composer 页脚、委派面板、装载块子代理配置共用） | v2 新增 |

- **删除**（v2 入口切换时）：`ui/nsh.tsx`、`input.tsx`、`collapsible.tsx`、`dialog.tsx`、
  `dropdown.tsx`、`popover.tsx`、`scroll-more.tsx`、`toast.ts`、`glyphs.tsx`、`tokens.ts`、
  `fonts.ts`、`theme.css`，v1 的 `session/*.tsx` 界面文件与它们的测试和 CSS，对
  `@steer/ui`、`@steer/icons`、`@steer/theme`、`@steer/markdown` 的依赖，以及
  `react-router`（页面不依赖路由，桥才是地址；宿主用的 URL 形状不变）。`@steer/markdown`
  包整个删除（没有别的消费方）；`src/hooks/`、`src/lib/` 是 v1 遗留（高亮 hook 与 `cn`
  的再导出，无消费方）一并删除。滚动条隐藏的规则留在 `@layer` 之外（未分层作者样式
  才压得过第三方样式表），`styles/chrome.test.ts` 钉住。
- **`data-testid`**：表面没变的沿用 v1 的名字（C++ 自检与移植过来的测试少改）；新表面
  另起：`loadout-block`、`model-menu`、`model-search`、
  `model-separator`、`user-skill-tag` / `user-skill-toggle` / `user-skill-body`、
  `session-staging` 一族、`init-loadout-*`。契约在 `pi-app/README.md` 重新定义
  （C++ 自检的 SC 组依赖它）。

## 11. 产物契约

宿主把 `pi-app/dist` 逐文件嵌进 qrc，产物必须固定、可枚举（`script/check-dist.mjs`
对照 `script/dist-manifest.json`）：

| 文件 | 说明 |
|---|---|
| `index.html`、`app.js`、`app.css` | 页面壳与入口（宿主硬编码引用） |
| `katex.js`、`shiki.js`、`mermaid.js` | 固定名的重依赖 chunk（后两者懒加载） |
| `chunk-*.js` | rolldown 的拆分（含 mermaid 预拆图型的 facade） |
| `*.woff2` | 字体（Geist 八件、KaTeX 二十件），文件名含下划线 |

- `@font-face` 的 woff / ttf 回退来源一律摘掉（PostCSS 声明级改写）：WebEngine 只取
  woff2，另两份约 900KB 是无人消费的死重。
- 资源一律落文件，不做 base64 内联。
- `manualChunks` 只归并 JS 模块：CSS 模块被指到别的 chunk，样式会从入口的
  `app.css` 里分出去单成一个文件。

## 12. 实测记录（2026-12-10，样板页入口的生产构建）

量于 W1/W5 之间，当时产品页还没接进入口；产品页落地后的数字见
[pi-app/README.md](../pi-app/README.md) 的「构建与产物」（`app.js` 1.74 MB、
`app.css` 173 kB，其余同下表）。

| 项 | v2 | v1（对照） |
|---|---|---|
| `app.js` | 1.04 MB | 1.08 MB |
| `app.css` | 199 KB（含 Tailwind、shadcn、Streamdown 的类、KaTeX 样式） | 40 KB |
| `katex.js` | 519 KB | 521 KB |
| `shiki.js`（懒加载） | 3.18 MB，53 种语言 | 1.27 MB，17 种 |
| `mermaid.js`（懒加载） | 5.12 MB | 4.91 MB |
| 字体 | 28 个 woff2（Geist 八件约 175 KB、KaTeX 二十件约 260 KB） | 2 个 woff2（约 140 KB） |
| JS 文件 | 23 个（`chunk-*.js` 19 个） | 20 个（`chunk-*.js` 16 个） |

- Tailwind 的 `@source` 经 bun 隔离布局的符号链接能扫到 Streamdown 的类名。
- `bun test` + happy-dom 下 Streamdown、KaTeX、脚注、任务列表、alert、svg/mermaid
  围栏、流式未闭合围栏、块级 memo 全部渲染正确。
- 真实 Chromium（应用内浏览器）：Geist / Geist Mono / KaTeX 字体加载成功，Shiki
  染色出着色 token，mermaid 出图并随主题重画，浅深两套组件正常。

## 13. 交互式样板页（W5 评审后改版）

W5 定稿：样板页要带 mock 数据、可交互。做法是样板页直接承载**产品页面**，不另写一套
假页面。

- **mock 后端**：仓库的脚本化 Pi 测试后端（`script/scripted-pi-harness.mjs`）可在浏览
  器里 import，`createHarness(emitLine)` 在页面进程内起一份——剧本、线上形状、启动
  握手与 node 进程那种用法是同一份代码。握手次序照宿主：页面先绑定并订阅，再
  hello → 校验协议版本 → open → 进度两阶段 → open ok 放行排队的页面命令。样板页的
  桥在 `src/dev/gallery/mock-backend.ts`（测试假桥的子类，把页面发的行转给后端）。
- **好处**：页面侧（桥、RPC、store、组件）一行不改；剧本只有一份；每个标签页各有一
  个后端，互不干扰；打开样板页不需要另起服务。
- **样板页的会话页一节**：一张 iframe 承载会话文档（`dev/live.html`），容器宽度可切
  （420 / 560 / 820px，模拟 sheet 被挤窄），高度撑满剩余视口。**控制条在 iframe 外
  面**，sheet 的整幅高度留给页面本体：左边剧本（可搜索的菜单，打开即聚焦搜索框，按
  组列、行尾标选剧本的前缀）、重置、慢速附着（看加载页）；右边容器宽度、语言、单独
  打开。主题跟样板页右上角的切换。控制条的动作经 postMessage 递进 iframe（协议与剧本
  清单在 `src/dev/gallery/shared.ts`）；iframe 挂载后握手一次，把当前主题与语言补发
  过去；流式位回报给外层，流式中剧本菜单禁用。单独打开会话文档时自带一条同款的单行
  工具栏。剧本按钮不画在 iframe 里面：二十二个按钮在 420 宽下折成三行，占的是 sheet 的
  高度，页面也不像产品页。
- **评审时机**：页面壳先于内容组件落地。壳里的行还是接口桩时，这一节不放进样板页
  ——占位桩没有评审意义。
- **富转录预设**：会话 id 以 `gallery` 开头的会话，`get_entries` 返回一份覆盖全部行型
  的转录；装载六面、上下文组成、命令清单、模型目录也都给足数据（都在脚本化后端
  里）。C++ 自检可以用同一个会话断言各行的渲染。
- **脚本化后端不碰 node 专属 API**（`main()` 之外）：进程、环境变量、字节数都经与宿主
  无关的入口取，`node:url` 按需动态 import——静态 import 会让这份文件在浏览器里连
  求值都过不去。脚本测试里有源码契约钉住这一条。

