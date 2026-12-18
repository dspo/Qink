# pi-app：Pi 会话页前端

会话 sheet 的 React 应用。界面是 v2：React 19 + Tailwind CSS 4 + shadcn/ui（Base UI
底座），流式内容走 Streamdown + Shiki，字体与排版以 Geist 为基。设计规格、选型依据
与实测记录在 [docs/pi-app-v2-design.md](../docs/pi-app-v2-design.md)；本文只写
「代码怎么组织、怎么改、怎么验」。

内核层（桥适配、RPC 客户端、Store）与界面层分开：Store 把 Pi 的事件流和会话记录
归约成视图模型，界面组件直接读 Store 的 signals。Store 是投影，权威在后端和会话文件。

## 分层

```text
宿主桥（@steer/plugin-shell 频道 + @steer/web-sdk 信纸桥，桥即地址）  src/bridge/
  ↓ 纯 Pi JSON 行
RPC 客户端（命令 id 配对、按形状分流）          src/rpc/
  ↓ response / extension_ui_request / 事件
Store（signals；归约成视图模型）                src/store/
  ↓ views / sessionModels / pendingUi / extensionEvents / dark
会话页（页面壳 → 对话面 → 转录 + 停靠区）       src/session/
  ↑ 组件层（shadcn/ui 生成件与对话原语）        src/components/ui/
  ↑ Markdown（Streamdown 的加固包装）           src/components/markdown/
设计系统（字体、令牌、刻度）                    src/styles/globals.css
```

## 目录结构

```text
pi-app/
├─ index.html                 页面壳（内联 data: favicon，离线确定）
├─ vite.config.ts             构建与产物命名约定（见「构建与产物」）
├─ components.json            shadcn CLI 配置（base-nova 风格，别名 @/…）
├─ tsconfig.json、package.json、bunfig.toml
├─ licenses/                  随包字体的许可文本与台账（OFL-1.1）
├─ dev/
│  ├─ gallery.html            设计样板页（仅开发可见，生产构建不含）
│  ├─ live.html               样板页里的会话文档：产品页面 + 页面进程内的脚本化后端
│  ├─ harness-server.mjs      浏览器开发夹具：WS 服务扮演宿主，驱动脚本化后端
│  └─ all.mjs                 bun run dev:all：夹具与 Vite 并行
├─ script/
│  ├─ check-dist.mjs          产物清单校验（门禁；--write 重新生成）
│  └─ dist-manifest.json      产物清单（校验基线）
└─ src/
   ├─ main.tsx                入口：语言、Markdown 宿主配置、高亮预热、挂 PiSessionPage
   ├─ test-preload.ts         组件测试的 DOM 预载（bunfig 的 [test] preload）
   ├─ licenses.test.ts        随包字体的许可文本与安装的包逐字节一致
   ├─ styles/
   │  ├─ globals.css          设计系统：字体、令牌、刻度、标题工具类、滚动条规则
   │  ├─ base.css             应用文档的地基（高度链锁到视口，文档级滚动关掉）
   │  └─ chrome.test.ts       滚动条规则的形状契约
   ├─ bridge/                 SessionBridge 接口、宿主桥适配（host：频道 + 信纸桥 → Pi 的桥面）、
   │                          外壳通道（shell）、链接打开语义（open-link）、测试假桥（fake）、开发桥（dev）
   ├─ rpc/client.ts           RpcClient：命令补 id、应答配对、按形状分流
   ├─ store/                  sessions、transcript、composer、staging、loadout、
   │                          loadout-view、ask-drafts、selection-comments
   ├─ components/
   │  ├─ ui/                  shadcn/ui 生成件 + 对话原语（code-block、trace、
   │  │                       prompt-card、terminal、toast）+ 契约测试
   │  ├─ picker.tsx           可过滤下拉浮层的共享件（PickerMenu / PickerList）：
   │  │                       composer 模型 / 档位菜单、委派面板、装载块子代理配置共用
   │  │                       （档位这类几项的短列表 searchable={false}：无搜索框，
   │  │                       点开即聚焦列表、当前项预高亮）
   │  └─ markdown/            Markdown 组件、围栏渲染器、代码高亮、mermaid、KaTeX、排版
   ├─ session/                会话页（见下表）
   ├─ ui/                     list（虚拟化列表）、scroll-fade、motion（减少动效的
   │                          偏好信号）、i18n 与 locales、reactive、clipboard、
   │                          platform
   └─ dev/                    样板页与 live 会话文档的入口（不在生产入口的模块图里）
```

会话页 `src/session/`：

| 目录 | 文件 | 职责 |
|---|---|---|
| `page/` | `session-page.tsx`（`PiSessionPage` / `SessionSurface` / `Conversation`）、`loading.tsx`、`status-lines.tsx`、`composer-dock.tsx` | 页面壳与状态分派、加载页与播报清单、页脚安静话、停靠区（列宽的唯一持有者） |
| `transcript/` | `entry-row.tsx`、`user-bubble.tsx`、`assistant-row.tsx`、`note-row.tsx`、`model-separator.tsx`、`copy-button.tsx`、`image-viewer.tsx`、`banner-clamp.css` | 转录行分派与各行型 |
| `trace/` | `tool-row.tsx`、`thinking.tsx`、`ask-result-card.tsx`、`visualize-card.tsx`、`dispatch-card.tsx`、`background-card.tsx` | 工具行、思考泳道、工具结果卡、派发卡与后台命令行 |
| `rail/` | `message-rail.tsx` | 用户消息导航 rail |
| `selection/`、`selection-comments/` | `layer.tsx`、`marks.tsx`、`editor-card.tsx`、`number-badge.tsx`、`chips.tsx`；`anchor.ts`、`gating.ts`、`position.ts`、`undo.ts` | 选区批注的编排层与纯逻辑 |
| `composer/` | `composer.tsx`、`staging.tsx`、`model-picker.tsx`、`thinking-picker.tsx`、`context-usage.tsx`、`attachments.tsx`、`status.tsx` | 输入道、暂存行、页脚三件、附件条、安静小行 |
| `plan/` | `plan-section.tsx`、`subagent-results.tsx`、`section.tsx` | 计划节、子代理结果节、停靠区折叠节外壳 |
| `loadout/` | `loadout-block.tsx`、`loadout-faces.tsx`、`loadout-subagent-config.tsx`、`subagent-options.ts`（子代理的档位与覆写规则，本对话配置与委派面板共用；模型目录的条目与初值同出 `model-options.tsx`） | 装载块（对话开头的内容） |
| `elicitation/` | `ask-card.tsx`、`elicitation-card.tsx`、`use-prompt-jump.ts` | 待答的卡（提问卡、扩展的确认 / 选择 / 输入 / 编辑请求卡），挂在转录末尾 |
| （顶层） | `composer-editor.ts`（CM6 内核）、`attachments.ts`、`slash.ts`、`tool-cards.ts`、`loadout-tree.ts`、`extension-names.ts`、`token-format.ts`、`model-options.tsx`（模型选择浮层的条目形状：composer 模型菜单、委派面板、装载块子代理配置同一份组头 / 条目 / 搜索串与触发钮文案）、`agent-icon.tsx`（lucide Bot / BotCheck，计划节名册与 dispatch 卡共用） | 纯逻辑与内核工厂 |

## 设计系统（styles/globals.css）

pi-app **豁免于全应用的视觉统一**（[design-language.md](../docs/design-language.md)）：
令牌、字体、图标自成一套，全部在 `globals.css` 声明，不取 `@steer/theme`、`@steer/icons`。

- **令牌**：shadcn 的语义变量集（`background`、`foreground`、`card`、`popover`、
  `primary`、`muted`、`accent`、`border`、`input`、`ring`、`destructive`、`success`、
  `warning`、`info`…）加本页专用的 `line`、`inset`、`raised`、`hover`、`faint`、
  `brand`、`code`，经 `@theme inline` 暴露成 Tailwind 的 `--color-*`——写类名就是
  `bg-background`、`text-muted-foreground`、`border-line`。值见规格 §2。
- **主题**：`<html data-theme="dark">` 由 Store 的 `dark` signal 决定（绑桥时取
  `bridge.dark`，`onDarkChanged` 跟随）。shadcn 的 `dark:` 变体绑定到同一个选择器，
  Shiki 的双主题、mermaid 的主题、KaTeX 的错误色都跟着它走。**不读
  `prefers-color-scheme`**（它反映系统，不反映应用主题）。
- **字体**：Geist Sans（正文与标题）与 Geist Mono（代码、工具输出、输入框、度量
  数字），资产取自 npm 包 `@fontsource-variable/geist` 与 `geist-mono`，只取 latin
  与 latin-ext 两个字区。中文落到各平台的系统字体，`Steer CJK Fallback` 这条
  `@font-face` 用 `ascent-override` / `descent-override` 把行盒对齐到 Geist 的度量。
  许可文本随应用走，见 [licenses/README.md](licenses/README.md)。
- **刻度**：不重映射 Tailwind 默认档位（shadcn 生成件保持设计原貌）；另补
  `text-2xs`（11/16）与 `text-3xs`（10/14）。标题一律用工具类 `text-heading-14/16/20/24`
  （Geist Sans、semibold、字距随字号分两段），不自己拼字号行高。
- **Markdown 正文的换档**：根上的字号全部由 `--md-size` / `--md-leading` /
  `--md-mono-size` 推导（默认 14 / 22 / 13），调用方在外层设变量即可整体换一档。
- **不画滚动条**：全局 `scrollbar-width: none`（滚动能力完整保留）。这条规则必须
  留在 `@layer` 之外——未分层的作者样式才压得过第三方样式表；`styles/chrome.test.ts`
  钉住。内容被裁时的「还有更多」提示用 `ui/scroll-fade.tsx`。
- **动效的 keyframes 自给自足**：`globals.css` 自声明 `staging-flash`（暂存入列的
  闪光）、`shimmer`（进行中的微光）、`breathe`（进行中的呼吸：计划节名册与 dispatch
  卡的 agent 图标）。内联 `animation` 不引用 Tailwind 自带的 keyframes 名（`pulse` 等）——
  那些只随 `animate-*` 工具类被用到才输出，引用它们等于隐性依赖别的文件；
  `styles/chrome.test.ts` 钉住内联引用的 keyframes 都在 `globals.css` 有声明、且不与
  自带的撞名。
- **文档地基**（`styles/base.css`）：页面恒等于 sheet 的尺寸——高度链锁到视口，
  `body overflow: hidden`，滚动只属于页内的列表。gallery.html 是一张可滚动的长页，
  不引这一份。
- **应用入口不包 `StrictMode`**：Base UI 1.9 的弹层在开发模式的双重挂载下会把
  嵌套计数算错，Esc 随之失效（对话框上实测，对话框退役后弹层走同一套嵌套计数，
  纪律保留）；生产构建没有双重挂载。

## 组件层（components/ui/）

shadcn/ui 的生成件（base-nova 风格，配置在 `components.json`）加四件对话原语。
样式全走上面的令牌，类名合并用 `cn`（shadcn 官方的 `cn` 包）。

| 去向 | 件 |
|---|---|
| 产品代码在用 | button、button-group、input、input-group、textarea、badge、separator、spinner、popover、dropdown-menu、command（`cmdk`）、select、collapsible、code-block、trace、prompt-card、terminal、toast（pi-app 没有对话框组件：待答的卡画在转录里，看图面是就地展开的查看器） |
| 只在样板页展出（长期样式样板，不进产品包） | accordion、alert、card、checkbox、item、kbd、progress、skeleton、switch、table、tabs、toggle、toggle-group、tooltip |
| 仅契约测试 | context-menu（见下） |

对话原语四件不是 shadcn 的标准件：`code-block`（带行号与复制钮的代码块，工具行
展开体用）、`trace`（`Trace` / `TraceCollapsible`，thinking 与工具调用用；触发条
右侧不放尖角，折叠暗示是颜色过渡——静默次要色，hover / 键盘聚焦提亮到前景色）、
`prompt-card`（待答的卡：提问卡与扩展请求卡共用，画在转录末尾；pi-app 不设对话框）、`terminal`（只读的输出预览终端，xterm.js 懒加载）、`toast`（单横幅吐司
`ToastHost` / `showToast`，与 v1 同一接口）。

生成件一律经过校准，重新生成后要逐条对齐（四份契约测试钉住）：

- **非模态**：菜单、选择器、弹层打开时背景仍可交互、不盖蒙层、不锁滚动。Base UI
  1.9 的 Menu 与 Select 缺省是模态，组件层把 `modal={false}` 包成默认值
  （`non-modal.test.tsx`）。**例外是右键菜单**：Base UI 1.9 的 ContextMenu 在类型上
  就不接受 `modal`，始终带一层蒙层——所以产品代码不用它，只留一件把「它做不到
  非模态」钉成契约。
- **关闭与焦点**：Esc 关闭并把焦点还回触发器（`esc-focus.test.tsx`）。pi-app 不设
  确认对话框：要用户当场回应的请求都是对话里的卡（`prompt-card`，设计规格 §9.9）。
- **标题用 `text-heading-16`**，且不残留与它打架的字号行高类（`headings.test.tsx`）。
- **只有桌面版式**：shadcn 原件的 `sm:` 断点两侧是手机与桌面两套版式，pi-app 的
  视口是桌面 sheet（常见 360–560px），落在断点的手机侧。组件层删去手机分支：页脚
  横排靠右、标题左对齐，sheet 拖宽拖窄不换版式。
- **文案走 i18n**：生成件里不允许硬编码英文，可见字符串经 `t(K.ui.*)` 取
  （`i18n.test.tsx`）；复制钮走应用自己的 `copyText`（Qt WebEngine 里
  `navigator.clipboard` 会挂起，`copyText` 有超时与 `execCommand` 回退）。
- 弹层在视口内避让，内容再长也不画滚动条。

## Markdown（components/markdown/）

`Markdown` 是 Streamdown 的加固包装，会话页的全部 Markdown 挂载面（助手回复、
user 气泡、思考泳道）共用。属性面：

| 属性 | 说明 |
|---|---|
| `markdown` | 文档本身（CommonMark + GFM）；空值渲染空根 |
| `options.streaming` / `options.breaks` | 流式时补全半开语法；单换行即换行（用户的话与思考泳道用，助手正文默认软换行） |
| `selectable`、`streamingCaret` | 文本可选可复制；流式光标内联在最后一块后面 |
| `onLinkPress({ url, modifiers })` | 链接被按下时只上报，不打开任何东西（覆盖宿主配置的缺省打开） |
| `allowRemoteImages` | 放行远程图片。默认关：模型来源的内容不发网络请求 |
| `flush` | 贴边挂载（自带内边距的面，如 user 气泡）：末段的底边距归零 |
| `className`、`style`、`testID` | 根容器 |

- **管线**（规格 §5）：remark 走 gfm → codeMeta → breaks → cjk → math 语法；rehype 走
  sanitize → harden → GFM alert 抬升 → KaTeX 渲染。`a`、`img`、`code` 三个带行为的
  部件由包装层接管。
- **安全基线**：不装 `rehype-raw`（原始 HTML 落为文本）；`rehype-sanitize` 用
  Streamdown 的 schema，只追加图片的 `data:` 协议；其上再过收紧的 `rehype-harden`。
  `<style>` 永不放行。位图 data URI（png/jpeg/gif/webp/bmp/avif）放行，其余来源的
  图片落替代文字。链接从不自己导航：单击委托宿主的 `openLink`（集成浏览器或系统
  浏览器，危险 scheme 拒绝），`#` 开头的脚注锚点在文档内跳转。
- **流式**：恒为块模式，追加文本只重渲染末块，前面块的 DOM 身份不变；半开语法由
  remend 补全。末尾围栏没闭合时，块内的染色与画图先欠着，闭合那一刻再做。
- **围栏注册表**（扩展缝）：

  ```ts
  import { registerFence } from "@/components/markdown";
  const off = registerFence("mylang", MyFence); // React 组件，收 { code, language, meta, incomplete }
  ```

  渲染器是 React 组件，产物直接是受信的 React 子树，不经过消毒字符串。应用注册的
  同名渲染器优先于内置，`off()` 注销后回到内置；应用渲染器什么都没画时外层退回
  普通代码块。内置两个：`svg`（整份文档进 `<img>`，平台级沙箱）与 `mermaid`（围栏
  闭合后延迟装载、串行画图、strict、主题跟随并换主题重画、画不出留代码块）。
- **代码高亮**：自写的 `CodeHighlighterPlugin`，用 `shiki/core` 精选 53 种语言装进
  固定的 `shiki.js`，不阻塞首屏——就绪前代码块先落普通 `<pre>`，就绪后自动重渲染。
  不用官方的 `@streamdown/code`（它把 361 种语言各拆一个懒加载模块，规格 §12）。
- **KaTeX**：行内 `$…$` 与块级 `$$…$$`，HTML 输出并随包带字体（三平台一致：MathML
  的观感取决于系统有没有数学字体）。
- **宿主配置**：`configureMarkdownHost({ openLink, theme })` 在入口调一次，全挂载面
  生效；`theme` 是 get + subscribe 形状，mermaid 跟着换主题重画。未配置时诚实降级
  （链接点击 warn 一次、不导航）。
- **GFM alert**（`> [!NOTE]` 等）抬成带色条的提示框；代码块右上有复制钮（悬停或
  键盘聚焦才出现）。

## 会话页

结构：转录在上、停靠区在下，**没有会话头**（规格 §9）。页面自上而下只有这两块，
装载清单是转录开头的一块内容。三层导出：

- `Conversation`：一个会话的对话面——转录（虚拟化列表、开头的装载块、导航 rail、
  批注编排层、回底浮标、页脚的安静话）加停靠区。
- `SessionSurface`：按加载状态分派——快照飞行中画加载页，快照都没拿到画失败面，
  之后是对话（待答的卡在转录末尾）。样板页直接挂它。
- `PiSessionPage`：生产入口——绑定桥、主题绑定、跨 sheet 注意力、桥失败面。

页面没有路由：桥才是地址——会话身份是频道的 address（`channel.address`），cwd 与
只读形态读后端 `get_state` 快照；宿主装载页面用的是不带 hash 路由的入口 URL。页面
不感知 WebChannel：频道经 `@steer/plugin-shell`、信纸桥（主题 / 标题 / 宿主通知）经
`@steer/web-sdk` 消费，`bridge/host.ts` 把两者适配成 `SessionBridge`（attach 后
establish 让后端重放在途一轮）。绑定只在页面装载时发生一次（`useBindOnce` →
`bindBridgeFromHost()`；测试与样板页直接 `bindBridge(桥)`）。

### 几条关键行为

- **贴底**（`ui/list.tsx` 的 `stickToBottom`）：虚拟化列表的 scrollHeight 一开始按
  估算行高算，行挂出来、实测到位后还会长，所以「滚一次到底」会落在估算的底上。
  钉底不是一个滚动命令，而是每次布局可能变化之后（行数、实测行高、视口与
  header/footer 的高度、调用方翻开跟随位）都把滚动位置重按到底；跟随时关掉浏览器
  的滚动锚定。跟随位归调用方，按滚动事件与用户输入维护。空转录不钉底：新会话从头
  看装载块。
- **rail 跳转按 DOM 实测贴齐**：`List.rowScrollTop(index)` 给出「行顶贴齐滚动容器
  顶」的裸 scrollTop，与 `scrollToIndex` 的 align-start 同一落点，不经偏移表（行
  没挂载或容器没有布局可量时返回 `null`）。目标行已挂载就 smooth 过去；没挂载先
  瞬跳落估高，行挂载后对齐，修正距离超过一屏的那次也瞬跳。贴齐后约 1.2 秒的看护
  里，目标行上方的内容变了（实测高度落表、代码高亮这类异步行高）就重新贴齐，
  用户一有滚动输入立即收（`session/rail/message-rail.tsx`）。
- **装载块**：转录列表的 header。收起是一行摘要（标题、各面生效数、警告与错误
  合计、编辑窗口提示或定稿锁），展开是警告段加六面分区（上下文、技能、工具、MCP、
  扩展、子代理，按键序堆叠、各自可折叠，没有 tab）。除上下文外的五面按
  「面 → 作用域 → 提供方 → 条目」三级分组（contracts 的 `LoadoutOrigin`；单提供方
  作用域省略提供方行，旧后端没有 origins 时平铺兜底；`session/loadout-tree.ts` 是
  分组/计数的纯函数），分组行与 MCP 的 server 行缺省全展开、caret 可收起。首条消息
  受理前可编辑，受理后定稿只读。可折叠的头行（摘要行、警告头、面头）右侧不放
  尖角：折叠暗示是颜色过渡——行文字静默次要色，hover / 键盘聚焦提亮到前景色
  （警告头保语义色，按不透明度 85% → 100% 提亮）。开合位 per-session 存
  `store/loadout-view`——List 的
  header 会被窗口化，状态不放行里。页脚不设装载钮——回看是低频操作，滚到转录开头
  即可（`session/loadout/`，规格 §9.5）。
- **skill 调用只显示命令与参数**：Pi SDK 在 `prompt()` 内把 `/skill:<name> args`
  原地展开成 `<skill …>…全文…</skill>` 加参数，落盘与回放都是展开文本。修法只改
  呈现：`@steer/pi-contracts` 的 `parseSkillInvocation(text)` 在 `store/transcript.ts`
  剥批注尾块的同一出口解析，`UserEntry.text` 只留参数，另带
  `invocation: { name, args, body?, location? }`。实时 `message_end` 与历史快照共用
  同一归约，旧会话立即生效。呈现是气泡顶部一行技能标签，标签可临时展开全文
  （`user-skill-tag` / `user-skill-toggle` / `user-skill-body`）；复制与导航 rail 的
  摘要气泡都给 `/skill:<name> <args>`（契约层的 `skillCommandText`，口径只此一处）。
  依据由 pi-harness 过真 SDK 钉住
  （`runtime-skill-expansion.test.ts`），SDK 升级改了展开形时那条先红。
- **模型切换分隔行**：`model_change` 条目归约成轻量行 `ModelChangeEntry`。不是见
  条目就画——重选当前模型、会话开头的初始选择都不成行；分隔行永远紧贴「切换之后
  才开始的第一条助手回复」上方（按时间判，不按落盘顺序，规格 §7）。可聚焦，键盘
  聚焦时标签由次要色提亮到前景色。页面切换成功后
  重取一次 `get_entries`（线上没有切换事件，条目是唯一来源）。
- **选区批注**：批注文本不放被批注处，放 composer 的 chip 行（W5 定稿：集中管理，
  也看得清它随哪条消息、走哪条发送道）。三条发送道都带走当前批注，暂存条目冻结
  批注，编辑移回时 chip 复现；行为规格在 `session/selection-comments/`。
- **暂存逐行堆放**：不折叠、没有摘要行开关——对暂存的操作是高频的，没有一行藏在
  展开体里。每条一行：道别圆点、单行文本（点击即编辑移回）、图片缩略、冻结的批注，
  行尾四个动作钮恒可见。入列回执是新行滚入可视盒并闪光一拍（`session/composer/staging.tsx`）。
- **只读形态**（子代理转录页签，判据是快照 `get_state` 的 `readOnly`，落在视图的
  `readOnly` 上；拿快照前为 false）：composer 那一整块不渲染
  （不是 disabled、不留假输入框），批注编排层、elicitation 弹层与 pane 级图片 drop
  一并退场；转录侧全留，下方给一行安静的页脚（模型 · 档位）。

### data-testid 契约

C++ 自检的 SC 组（`src/selftest_pi.cpp`）与移植过来的组件测试靠这些名字定位。
表面没变的沿用 v1 的名字；新表面另起。带 `${…}` 的是动态后缀。

| 区域 | testID |
|---|---|
| 页面壳 | `session-page`（页面根）、`session-pane`（对话面容器）、`transcript`（转录区）、`session-transcript`（转录滚动容器）、`composer`（停靠区根）、`session-composer`（输入道）、`session-back-to-bottom`、`session-image-drop`、`session-readonly-footer`、`session-interrupted`、`session-compacting` |
| 加载与失败 | `session-loading`、`boot-checklist`、`boot-phase-{starting,models,context,skills,subagents,tools,mcps,extensions}`、`bridge-error`、`bridge-retry`、`session-error`、`session-retry` |
| 转录行 | `entry-${kind}`（行根；kind 为 user / assistant / tool / note / subagent / model）、`assistant-markdown`、`streaming-caret`、`entry-capped`、`entry-show-all`、`entry-error`、`entry-copy`（只在轮末回复上：每一轮最后一条有字的助手文字、且其后没有工具调用；进行中的一轮不设）、`model-separator`、`session-note`、`note-compaction-label`、`subagent-source` |
| user 气泡 | `user-skill-tag`、`user-skill-toggle`、`user-skill-body`、`user-images`、`user-image-${i}`、`user-quotes`、`user-quote-${n}`、`user-quotes-title`、`banner-clamp`、`banner-clamp-box`、`banner-clamp-chip`、`banner-clamp-fade` |
| 工具行 | `tool-call`、`tool-card`、`tool-body`、`tool-command`、`tool-params`、`tool-diff`、`tool-diff-summary`、`tool-output`、`tool-full-output`、`tool-full-output-path`、`tool-exit`、`tool-duration`、`tool-total-lines`、`tool-open-file`、`tool-running`、`tool-footer`、`tool-preview`、`tool-error`、`tool-fallback` |
| 思考泳道 | `thinking`、`thinking-toggle-${entryId}`、`thinking-body` |
| 工具结果卡 | `ask-result-card` 及 `ask-result-*`（body、toggle、count、title、summary、state、answer、notes、supplement、chips、lean、collapsible、empty、custom-${i}、discuss-${i}、unanswered-${i}）；`visualize-card` 及 `visualize-*`（open、open-before、path、filename、diff-note、scripts-note）；`dispatch-card` 及 `dispatch-*`（toggle、verb、agent、task、status、mirror、body、task-full、output——`agent` 名册未到时显示 runId、次要色；`status` 只在关联到名册运行且非「正在…」阶段画；`mirror` 在触发条外面） |
| 后台命令行 | `bg-card`、`bg-toggle`、`bg-command`、`bg-status`（带 `data-status`：running / exited / killed）、`bg-elapsed`、`bg-exit`、`bg-size`、`bg-stop`、`bg-body`、`bg-terminal`（`-loading` / `-failed` / `-jump`）、`bg-task-id`、`bg-truncated`、`bg-open-log` |
| 看图面（就地展开） | `image-viewer`（舞台与根是同一个元素，可聚焦）、`image-viewer-image`（`data-zoom` 标缩放倍数）、`image-viewer-close`、`image-viewer-counter`、`image-viewer-previous`、`image-viewer-next` |
| 导航 rail | `message-rail`、`message-rail-list`、`message-rail-tick-${i}`、`message-rail-popover`、`message-rail-popover-assistant` |
| 选区批注 | `transcript-root`、`transcript-rows`、`selection-toolbar`、`selection-annotate`、`selection-copy`、`selection-toolbar-warning`、`selection-marks`、`selection-mark-${n}`、`selection-comment-card`、`selection-comment-input`、`selection-comment-error`、`selection-comment-quote`、`selection-chip-row`、`selection-chip-header`、`selection-chip-${n}`、`selection-chip-comment-${n}`、`selection-chip-add-comment-${n}`、`selection-chip-remove-${n}` |
| 输入道 | `session-editor-host`、`session-send`、`session-send-caret`、`session-stop`、`session-attachments`、`session-attachment-${id}`、`session-attachment-remove-${id}`、`session-attachment-retry-${id}`、`session-image-notice`、`session-status`、`session-widget`（多块时 `session-widget-${key}`）、`session-no-model`、`session-no-model-retry`、`session-waiting`、`session-waiting-count`、`session-waiting-jump` |
| 模型与档位 | `model-picker`、`model-menu`、`model-search`、`model-provider-${providerId}`、`model-${provider}-${modelId}`、`model-reason`、`model-retry`、`effort-picker`、`effort-menu`、`effort-${level}`（模型 / 档位菜单是 `components/picker.tsx` 的同一个浮层，档位不带搜索框；委派面板的模型与档位浮层见「计划与子代理」行） |
| 上下文占用 | `session-context-trigger`、`session-context-ring-arc`、`context-bar`、`context-estimated`、`context-phase`、`context-segment`、`context-composition`、`context-composition-popover`、`context-composition-empty`、`context-category-${rowId}`、`context-items-${rowId}`、`context-more-${rowId}`、`context-cache-hit` |
| 暂存 | `session-staging`、`session-staging-head`、`session-staging-paused`、`session-staging-clear`、`session-staging-entry-${id}`、`session-staging-text-${id}`、`session-staging-images-${id}`、`session-staging-quotes-${id}` |
| 计划与子代理 | `agent-plan`（节根；**可操作会话常驻**——非只读镜像则无论有无待办/子代理、投影到没到，节头都在）、`agent-groups`（按 Agent 分组的容器）、`agent-plan-*`（`banner` / `spinner` / `ticker` / `ticker-col` / `static` / `done` / `empty`（空态一句话：无待办也无 runs 且无内联编辑器开着时画） / `run-chip` / `main-chip` / `agg`（单 Agent 态聚合 n/m，计划空着不画））、`agent-group-${groupKey}`（在飞/主组在 `agent-groups`；已完成的组在 `agent-finished-groups`，默认收纳不在 DOM）、`agent-finished-toggle`（「查看更多已完成的子代理」开关，`aria-expanded`）、`agent-finished-count`（已收纳计数）、`agent-head-${groupKey}`（有计划项且未交付时是开合钮）、`agent-caret-${groupKey}`（仅可展开的组才有；已交付 sub 无）、`agent-pulse-${groupKey}`、`agent-chip-main` / `subagent-chip-${runId}`（头行的可见状态文字，`data-status` 标六态）、`agent-prog-${groupKey}`（无计划项或已交付 sub 不画）、`agent-frame-${key}`（多帧时节尾另有第一帧的克隆 `agent-frame-${key}-loop`，滚动播报靠它单向循环）、`agent-tree-main`（主组的 todos 挂接容器）、`agent-add-${groupKey}`（头行的「+」：主组与在飞 sub 才有）、`plan-flat`（单 Agent 平铺容器）、`plan-group-${id}`、`plan-item-${id}`、`plan-toggle-${id}`、`plan-promote-${id}`、`plan-remove-${id}`、`plan-add-toggle`（平铺形态的「+」，在节头；节收着时点它先展开节）、`plan-add-input` / `plan-add` / `plan-add-cancel`（主组的追加编辑器：多行 textarea、提交、收起；平铺与分组形态同名）、`subplan-add-input-${runId}` / `subplan-add-${runId}` / `subplan-add-cancel-${runId}`（在飞 sub 的追加编辑器，经 runId 写该运行的计划）、`plan-op-failed`、`plan-banner-disabled`、`agent-dispatch-toggle`（节头纸飞机，`aria-expanded`）、`subagent-dispatch`（委派面板）、`subagent-dispatch-agent`（代理下拉的 trigger；无 loadout 投影时是手输 input）、`subagent-dispatch-agent-${name}`、`subagent-dispatch-model` / `subagent-dispatch-model-menu` / `subagent-dispatch-model-search` / `subagent-dispatch-model-default` / `subagent-dispatch-model-${provider/id}`（模型是 composer 同款浮层，field 紧凑形）、`subagent-dispatch-thinking` / `subagent-dispatch-thinking-menu` / `subagent-dispatch-thinking-default` / `subagent-dispatch-thinking-${level}`（档位是同一个组件的不带搜索框形）、`subagent-dispatch-task`（多行 textarea）、`subagent-dispatch-send`、`subagent-dispatch-cancel`、`subagent-abort-${groupKey}`、`subagent-mirror-${groupKey}`、`subagent-op-failed`、`subplan-tree-${runId}`、`subplan-group-${runId}-${id}`、`subplan-toggle-${runId}-${todoId}`、`subplan-item-${runId}-${todoId}`、`session-subagent-results`、`session-subagent-results-mirror-${runId}`、`session-subagent-results-row-${runId}` |
| 装载块 | `loadout-block`、`loadout-block-title`、`loadout-block-summary`、`loadout-block-toggle`、`loadout-block-body`、`loadout-block-editable`、`loadout-block-finalized`、`loadout-block-trouble`、`loadout-warnings`、`loadout-faces`、`banner-warnings-head`、`banner-warnings-body`、`loadout-extension-errors-head`、`loadout-extension-errors-body`、`loadout-untrusted`、`loadout-unavailable` |
| 装载块六面树 | `init-loadout-face-${face}`、`init-loadout-face-head-${face}`、`init-loadout-face-title-${face}`、`init-loadout-tree-${face}`、`init-loadout-row-${face}`、`init-loadout-name-${face}`、`init-loadout-caret-${face}`、`init-loadout-badge-${face}`、`init-loadout-cnt-${face}`、`init-loadout-cfg-${face}`、`init-loadout-lock-${face}`、`init-loadout-readonly-${face}`；节点级 `init-loadout-pop-${nodeId}`、`init-loadout-check-${face}-${nodeId}`（行首的三态勾选框，role=checkbox，aria-checked 取 true/false/mixed；编辑态才有）、`init-loadout-tag-${face}-${nodeId}`（提供方行小标签）、`init-loadout-caption-${face}-${nodeId}`（作用域行被省略提供方的说明文字）；行节点的 nodeId：叶子 = 编辑载荷原始名字，分组行 = `scope:<scope>`（`project`/`user`/`builtin`/`other`）与 `provider:<scope>:<originId>`，MCP server 行 = server 名；子代理配置弹层 `init-loadout-model-${name}`、`init-loadout-model-filter-${name}`、`init-loadout-model-opt-${name}`、`init-loadout-effort-${name}`、`init-loadout-save-${name}`、`init-loadout-cancel-${name}`、`init-loadout-reset-${name}` |
| 提问卡（转录末尾） | `ask-card`、`ask-header`、`ask-progress`、`ask-prev`、`ask-next`、`ask-option-${i}`、`ask-recommended-${i}`、`ask-other`、`ask-other-row`、`ask-submit`、`ask-ignore` |
| 扩展请求卡（转录末尾） | `session-elicitation`（带 `data-method`）、`elicit-kind`、`elicit-accept`、`elicit-decline`、`elicit-input`、`elicit-input-row`、`elicit-yes`、`elicit-no`、`elicit-option-${value}` |

改名字前先搜 `src/selftest_pi.cpp`：那里按字面量引用了其中一部分。

## 启动顺序（docs/pi-harness-protocol.md §5）

`bindBridge(bridge)`：接上桥的信号 → 发 `get_state` 与 `get_entries` 取快照 →
`get_entries` 的条目按「根到 leafId 的当前分支」重放（`visibleBranch`，压缩处按 Pi
自己的 buildContextEntries 规则截断）→ `loaded` 置位、`sessionState` 就绪。之后实时
内容靠 agent 事件流（**常规消息落盘不发 `entry_appended`**，见下）；页面重载时自己
重新 `establish`（`connectHostBridge` 里 attach → establish → 快照），再走一遍快照。

### 线上事件时序（对照 Pi SDK 1.10.0 源码核实，归约按它设计）

一次带工具调用的 prompt：

```text
agent_start → turn_start
→ message_start（用户消息）→ message_end
→ message_start（助手消息，content 为空）→ 若干 message_update → message_end
→ tool_execution_start / update / end
→ message_start（工具结果，role toolResult）→ message_end
→ turn_end（message 与 toolResults）→（还有下一轮则 turn_start 重复）
→ agent_end → agent_settled
```

三条要点（transcript.test.ts 的「线上时序」组与 sessions.test.ts 的中止测试各有一条
针对性测试）：

1. `message_start`/`message_end` 不只用于助手消息——用户消息与工具结果消息也有，
   按 `message.role` 区分。用户消息的事件认领乐观行（重键为 `user:<timestamp>`）；
   助手消息在 `message_end` 用完整消息定稿（`assistant:<timestamp>`）；工具结果
   消息定稿工具卡。
2. **这条序列里没有 `entry_appended`。**【源码】Pi 1.10.0 的 `_handleAgentEvent` 在
   `message_end` 时发事件、落盘，到此为止；`entry_appended` 只对特殊条目发出
   （扩展自定义条目、压缩边界草稿、上下文编辑、虚拟模型状态、缓存预热）。早先按
   「每条消息后跟一条 `entry_appended`」设计，用户的首条消息等不到认领、被助手
   回复挤到后面——测试桩也照错误前提写，单测与自检全绿却对着虚构的协议。
3. 被中止时：助手消息以 `stopReason: "aborted"` 结束，`turn_end` 的 `toolResults`
   为空数组，然后 `agent_end`、`agent_settled(aborted: true)`——部分文本照常落行，
   不产生工具卡，会话回 `"ready"`（用户自己按的停，不是 `"interrupted"`）。

## Store（src/store/）

Store 按关注点拆成几个模块，`sessions.ts` 是入口（它反向 import 其余模块，单向
依赖）。会话级的 UI 态（草稿、附件、停靠节开合、装载块开合）都在独立的信号根里，
**不落 `views`**——`patchView` 换 `views.value` 身份，草稿落进去的话每次按键都会
失效整棵对话树。

| 读 | 说明 |
|---|---|
| `views` / `viewFor(id)` | 会话投影，按 pi 会话 id |
| `boundId` | 当前绑定的会话 id（频道地址即视图的键） |
| `sessionReadOnly` | 只读形态：当前绑定视图 `readOnly` 的派生（快照 `get_state` 的 `readOnly`） |
| `sessionModels` | 模型选择器的目录：`{ status, data?, error? }` |
| `pendingUi` | 等待应答的界面请求：`{ sessionId, request, toolCallId? }` |
| `extensionEvents`、`customEntries(id, customType?)` | 扩展缝（见下「A2UI 预留缝」） |
| `bootPhases` / `bootFacts` | 装载进度：本次绑定后活到的阶段（加载页播报）/ 最近一次装载的事实（装载块的数据源） |
| `staging` / `stagingFor(id)` | 暂存条目 |
| `sessionPlans` / `planFor(id)`、`sessionSubagents` / `subagentsFor(id)` | 计划与子代理名册的投影 |
| `sessionContextComposition`、`sessionUsage` / `usageFor(id)` | 上下文组成、用量专线 |
| `bridgeError`、`dark` | 桥本身失败的原因；外壳主题 |

| 动作 | 说明 |
|---|---|
| `bindBridgeFromHost()` / `bindBridge(桥)` / `unbind()` / `retrySession(id)` | 绑定与重试 |
| `send` | 发 prompt（运行中由 Pi 自己决定排队还是立即注入）；三个发送动作都收 `(text, images, quotes)`，乐观行 + 收领已处理 |
| `queueMessage`、`steerMessage`、`interruptMessage` | 三条发送道：排队（运行中落暂存，空闲直发）、引导（`steer`）、打断（`_zu/interrupt` 原子接管） |
| `sendEntryNow`、`fastTrackFirst`、`toggleEntrySteer`、`removeEntry`、`takeEntryForEdit`、`clearStaging` | 暂存条目的操作：立即发送、空草稿 Enter 发队首、引导⇄排队互转、移除、编辑移回（冻结的批注随之回到 composer）、清空 |
| `stop()` | abort |
| `answerAsk(id, toolCallId, response)` / `respondUi(requestId, build)` / `answerSelect` / `cancelUi` | 应答提问与界面请求 |
| `loadSessionModels` / `chooseSessionModel` / `setThinkingLevel` / `loadCommands` / `suggestSessionFiles` | 模型、档位、命令与文件补全 |
| `loadContextComposition`、`writeTodo(id, op, run?)`（`run` = `{ runId, execution? }` 时写那条在飞运行的计划，只收 add）、`renameSession`、`noteSession`、`abortSubagentRun`、`dispatchSubagentRun(id, agent, task, override?)`（`override.model` / `override.thinking` 是本次派发的覆写）、`compactSession(id, customInstructions?)` | 上下文组成、计划、会话名、子代理、压缩 |
| `takeEditorText(id)` | 取走 `set_editor_text` 带来的预填（取走即清） |

两条超时都在页面侧结算：

- **界面请求**：`select`/`confirm`/`input` 带 `timeout`（毫秒）时，到点把该请求
  从 `pendingUi` 撤下、重算会话态（挂起请求等阻塞位解除），**不发应答**——Pi
  侧的 runtime 自己到点按取消结算，页面再回 `cancelled` 反而与它的结算相撞。
- **快照**：`get_state`/`get_entries` 在 15 秒内没回来按失败处理
  （`sessionState` 落 `"interrupted"` + 原因），失败面与页脚错误行都能重试。

### 视图模型

转录行模型（store/transcript.ts）：六种内建行 `UserEntry`、`AssistantEntry`、
`ToolEntry`、`NoteEntry`、`SubagentEntry`（子代理交付）、`ModelChangeEntry`（模型
切换），加一层流式草稿（`TranscriptDraft`）与 `TranscriptState`（含 `appendAt` 的
摆放语义、`pending:` 乐观行、settle 认领）。`PiMeta`、`ToolMeta`、`ToolStatus`、
`DiffBlock` 另见各类型注释。填充差异：

- `PiMeta.model`：来自消息本身的 provider/model。
- `ToolEntry.title`：这条线上没有 distro 生成的标题，恒为工具名；界面层想更好看
  可以在渲染时从 `rawInput` 派生。
- 工具卡事实（`toolKind`、`diffs`、`locations`、`meta.exitCode/truncated/totalLines/
  fullOutputPath`）由 Store 从 Pi 原生数据派生（`deriveToolFacts`，实时与快照同一出口）。
- 工具卡的到达时机：`toolcall_start`（模型开始吐调用）不动行；卡由
  `tool_execution_start` 落。
- 行的定稿：助手行以 `message_end` 定稿（不是条目到达）；落盘条目只在快照里出现，
  按消息 `timestamp` 对回实时行（Pi 的常规消息不发 `entry_appended`）。

会话视图（SessionView）的字段：`id`、`path`、`cwd`、`name`、`transcript`、
`streaming`、`compacting`、`interrupted`、`loaded`、`loading`、`model`（SessionModelInfo）、
`thinkingLevel`、`configOptions`、`commands`、`queued`、`sessionState`（六值枚举一致）、
`error`。例外：`usage`（pi-ai Usage 原样）与 `contextUsage`（SessionContextUsage，
tokens 按 Pi 自己的 calculateContextTokens 同式）不进 SessionView——它们走**用量专线**
`sessionUsage`（`usageFor(id)` 读）：流式期间 message_update 的高频 usage patch 只换
这条 signal，不整体替换 views，订阅 views 的界面不随 token 读数抖动。

**本包自定的字段与差异**：

| 字段 | 说明 |
|---|---|
| `customEntries` | type 为 "custom" 的会话条目原样保留（分支顺序，按条目 id 去重、与快照合并）；A2UI 声明式界面消息大概率落在这 |
| `editorText` | `set_editor_text` 带来的 composer 预填：一次性信箱，composer 经 `takeEditorText(id)` 取走即清（命令语义：每到达一次应用一次，组件重挂不会重现过期的预填）；应用时写入输入框并聚焦 |
| `status` | `setStatus` 请求的状态文字，按 statusKey；输入道一行安静状态文字（`session-status`），多键以「 · 」连接 |
| `widgets` | `setWidget` 请求的只读文本行（`session-widget`）：默认在输入框上方，`placement: "belowEditor"` 时在输入框与页脚之间，按 widgetKey |
| `configOptions` | 这条线路没有 ACP 选择器，用 Pi 自己的数据合成：快照就绪后发 `get_available_thinking_levels`，产出 id 为 `"thought_level"` 的一项；`set_thinking_level` 成功与 `thinking_level_changed` 事件刷新现值，换模型后重新拉取。模型选择不走 configOptions（读 `model` 与 `sessionModels`） |
| `sessionState` | 不产生 `"dead"`（本链路按需拉起进程，失败用 `"interrupted"` 表达）；快照失败也是 `"interrupted"` |
| `compacting` | 压缩进行中（issue_10）：`compaction_start` 置位，`compaction_end` 或 compaction 条目到达清（boundary-draft 路径不发 end，双清幂等）；快照 `get_state` 的 `isCompacting` 种初值。页脚画安静的进行中行（`session-compacting`）。压缩摘要落 note 泳道但带来源标识（`NoteEntry.source: "compaction"`，「压缩摘要」标签）；`/compact [instructions]` 的自定义指令经 RPC `customInstructions` 透传（Pi TUI parity） |

### 重载时序

页面接上通道后先 `sheet.attach()` 再 `channel.establish()`（= 宿主的 `channel.open`，
不带参数 = 复用 sheet 开频道时的 cwd；宿主不在加载成功时替页面 open——那会抢在
通道就绪之前，重放的行会丢），open 会先重放在途一轮的全部事件行
（页面据此建实时行），页面自己发的 `get_entries` 快照应答在其后才到。Store 按
`mergeSnapshot` 合并：快照从分支重建，按（role, timestamp）与 `toolCallId` 对回
实时行——沿用实时行的 id、补 `entryId`；对不上的实时层（草稿、未消化的乐观行、
执行中的卡）带回来——界面无需关心这个先后。

### A2UI 预留缝（User 定的扩展要求）

三处接缝，接入时对齐 remark / rehype 的大版本（管线基座是 Streamdown，没有
markdown-it）：

1. **Markdown 的围栏注册表**：`registerFence(language, 组件)`，见上。
2. **custom 条目与扩展事件流**：`entry_appended`/快照里 type 为 `"custom"` 的条目
   不进转录但不丢，原样存在 `viewFor(id).customEntries`；`extensionEvents` signal
   收两种线上不认识的负载——method 不在已知界面请求之列的 `extension_ui_request`
   （kind `"uiRequest"`），以及 type 不在已知事件之列的行（kind `"line"`）。不报错，
   保留最近 500 条（环上限，防长寿命 sheet 无界增长）。没有 `type` 字段的行视为
   畸形帧，按 transport.md §3.2 丢弃。
3. **行种类**：新增转录行用 declaration merging 并入 `EntryKinds`（store/transcript.ts，
   与 Pi SDK 的 `CustomAgentMessages` 同一模式）：
   `declare module "<路径>/transcript" { interface EntryKinds { surface: { kind: "surface"; id: string; … } } }`。
   约定 kind 用字面量、id 必带；六种内建行与通用逻辑（摆放/渲染/搜索）不用改。

## 测试

```sh
bun install                       # 仓库根
bun run test:pi-app               # = cd pi-app && bun test（DOM 组件测试）
./node_modules/.bin/tsc --noEmit  # cd pi-app；类型检查
bun test                          # 仓库根：全部包（test:pi-app 是其中一段）
```

- 组件测试文件 `*.test.tsx` 与源码同目录；`pi-app/bunfig.toml` 的 `[test] preload`
  指到 `src/test-preload.ts`——先登记 happy-dom 的全局，再动态加载其余模块。
  **次序要紧**：`@floating-ui/react-dom` 在求值时用 `typeof document` 定死 isClient，
  DOM 还没登记就加载，它永远按服务端走，Base UI 的弹层在测试里再也打不开。
- 预载里关掉了延迟装载的重依赖（`setLazyLibsEnabled(false)`：shiki、mermaid）——
  测试断言结构，不拉大库；Markdown 的宿主接线与生产入口同款。
- happy-dom 没有布局：`WheelEvent` 认 `deltaY` 不认 `ctrlKey`，`requestAnimationFrame`
  由定时器驱动。窗口化与贴底判定在 `ui/list.tsx` 里是导出的纯函数，List 留了
  `testHooks` 注入视口高度与测量值；跳转对齐用假的 List 句柄测
  （`message-rail.test.tsx`）。
- 组件里读 signal 之前先调 `useReactive()`（`ui/reactive.ts`）：signals-react 3.x 的
  自动订阅依赖 Babel transform，`bun test` 与构建管线都没挂，两边一致的做法是显式
  订阅。
- 三处手工同步的面各有兜底：文案表一致性（`ui/i18n.test.ts`：`K` 的每个键两份文案
  表都有、键集相同、`%{参数}` 两边一致）、随包字体的许可文本（`licenses.test.ts`）、
  产物清单（`check-dist.mjs`）。

## 构建与产物

宿主扫 `pi-app/dist` 目录嵌进 qrc（CMake `file(GLOB_RECURSE …
CONFIGURE_DEPENDS)`）；产物清单是**校验基线**，不是宿主的读取源——入口恒为
`app.js`、CSS 恒为 `app.css`、路径相对（`base: "./"`）。重依赖独立 chunk、文件名
固定：`manualChunks` 命名 + `chunkFileNames` 函数（mermaid 包内部预拆的图型 facade
剥掉内容哈希）。`bun run build` 末尾接 `node script/check-dist.mjs` 守这道门禁
（清单 `script/dist-manifest.json`，内容变化时 `--write` 重新生成后 review）：vite
哪天吐个带哈希的 chunk，构建当场失败，不会让宿主少嵌一个文件。

两处构建期改写：`@font-face` 的 woff / ttf 回退来源一律摘掉（PostCSS 声明级改写，
WebEngine 只取 woff2，另两份约 900KB 是死重）；资源一律落文件，不做 base64 内联
（清单以文件为单位校验）。

CMake configure 期就会构建前端（`build:pi-app`），缺 bun/vite 即 `FATAL_ERROR`——
纯 C++/QML 改动也需要整套 JS 工具链在场（产物与宿主同构建，不留「忘了重构建
前端」的缝）。进 dist 的 workspace 源码（本包、`contracts/src`、`editor/src`、
`framework/plugin-shell/src`、`framework/web-sdk/src`）都在 stamp 的依赖集合里。

实测清单（体积为 2026-12-11 的实测；文件数以 `script/dist-manifest.json` 现数为准，
共 56 个文件；量级参考）：

| 文件 | 体积 | 说明 |
|---|---|---|
| `index.html` | 1 kB | 页面壳（内联 data: favicon） |
| `app.js` | 1.74 MB | 入口（React、Store、组件层、Streamdown、KaTeX 插件） |
| `app.css` | 173 kB | Tailwind + 令牌 + Markdown 排版 + KaTeX 样式 + `@font-face` |
| `chunk-xterm.css` | 未实测 | 输出预览终端（xterm）的样式，随它的 JS 懒加载 |
| `katex.js` | 519 kB | 数学（HTML 输出，随主包加载） |
| `shiki.js` | 3.18 MB | 高亮（动态 import，首个代码块出现才加载；53 种语言） |
| `mermaid.js` | 5.12 MB | 图（动态 import；含全部图型与 langium） |
| `chunk-*.js` ×21 | 几十字节到数百 kB | rolldown 运行时、高亮胶水、mermaid 图型 facade；另两个是输出预览终端的 xterm.js 本体（`chunk-xterm2.js`，展开时才加载）与 `chunk-addon-fit.js`，体积未实测 |
| `*.woff2` ×28 | 约 425 kB | 字体：Geist 与 Geist Mono 八件（约 171 kB）、KaTeX 二十件（约 254 kB） |

```sh
bun install            # 仓库根
cd pi-app && bun run typecheck && bun run build && bun run check:dist
```

## 端到端自检（SC 组）与浏览器开发夹具

- **自检 SC 组**（`STEER_SELFTEST_SCRIPTED_HARNESS=1`，已入 `make selftest-all`；
  Pi 原生对接 qink-plugin-shell 的 MR 里暂为 SKIP + `TODO(selftest-migration)`，归自检
  迁移任务按频道面重做，以下是迁移后的探针面）：
  脚本化后端驱动真实页面——桥层断言事件序列、中止、界面请求的重发与重放、隐藏
  再切回的重放；DOM 层断言 composer 打字 + 真实鼠标发送、装载块开合、模型菜单
  （`model-search` 聚焦、provider 行两行文案）、暂存行、skill 调用、模型分隔线、
  导航 rail 贴齐、高装载块下的死带、剪贴板写入、全程 JS 控制台无错误。真实鼠标
  命中虚拟化列表由具体的行内控件断言；复制按钮用 DOM click 触发（行高沉降期的
  瞬态重叠会让真实点击落空），权限放行与 writeText 仍走真实路径。真窗跑法与
  offscreen 跑同样的检查，但要求测试窗口真的上屏（日志开头 `[SC 环境]` 行里
  `exposed` 为 true；否则页面视口是 0×0 且不出帧，见
  [docs/pi-harness-frontend.md](../docs/pi-harness-frontend.md) §9.3）。不弹窗的跑法：

  ```sh
  cmake --build build
  QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_SCRIPTED_HARNESS=1 ./build/Steer.app/Contents/MacOS/Steer
  ```

- **设计样板页**（目视验收的入口，不需要另起服务）：

  ```sh
  cd pi-app && bun run dev --host 127.0.0.1 --port 5199 --strictPort
  # 浏览器打开 http://127.0.0.1:5199/dev/gallery.html
  ```

  首节就是**可交互的会话页**：跑的是产品页面（`SessionSurface`），数据来自页面
  进程内的脚本化后端（`src/dev/gallery/mock-backend.ts`）。可以发消息、从剧本菜单
  挑一段、选模型与档位、开合装载块、选中正文做批注、流式里排队、回答提问卡；容器
  宽度可切 420 / 560 / 820，模拟 sheet 被挤窄。往下是刻度、正文 14 与 16 对照、
  中英混排、组件、Markdown、user 气泡各一节，右上角切浅深。会话 id 以 `gallery`
  开头的会话拿到一份覆盖全部行型的转录预设（C++ 自检也用它）。
- **开发夹具**：`bun run dev:all`（仓库根 `bun run dev:pi-app`）并行起
  `dev/harness-server.mjs`（WS 服务扮演宿主：懒启动、hello 握手、`channel.open` /
  `channel.close` 应答、`channel.state` 转发、地址信封（线协议 v3）、open 前到达的
  命令排队、重载重放）与 Vite dev server；此时 `/` 上的生产页面经开发桥
  （`bridge/dev.ts`，只在 `import.meta.env.DEV` 分支动态 import，生产构建整棵摇掉）
  连 node 进程里的脚本化后端。URL 参数 `?session=`、`?cwd=`、`?dark=1|0`、`?reset=1`、
  `?harness=<port>`（夹具用 `STEER_DEV_HARNESS_PORT` 换了端口时把页面指到它——并行开发时
  每个 worktree 各起一套夹具与 Vite，互不抢端口）。
- **剧本**按 prompt 的前缀选，文本确定、载荷逐字段照 Pi 1.10.0 的源码（清单在
  `script/scripted-pi-harness.mjs` 的文件头注释）：`tools:`、`bash-fail:`、
  `bash-truncated:`、`bash-stream:`、`bash-chain:`、`bash-heredoc:`、`read:`、`edit:`、
  `write:`、`confirm:`、`input:`、
  `custom:`、`ask:`、`todos:`、`title:`、`visualize:`、`subagents:`、`subagent-fail:`、
  `dispatch:`（模型经 dispatch 工具落四个调用，看全派发卡的四种落点：正在派发 →
  已派发·运行中、wait=true 的已完成、abort 的已停止、未知 agent 的失败）、
  `fail:`、`long:`、`bulk:`、`mermaid:`、`thinking:`，`/skill:<name> …` 是 skill 调用，
  其余落 `text`。端到端自检与手工验证用同一套。

## 依赖

版本范围声明在 `pi-app/package.json`（运行时依赖 exact pin），具体版本锁在仓库根
的 `bun.lock`；传递依赖的许可以锁文件为准。选型依据见规格 §1 与决策记录 Q48。

| 包 | 版本 | 许可 | 用途 |
|---|---|---|---|
| react / react-dom | 19.3.1 | MIT | UI |
| @base-ui/react | 1.9.0 | MIT | 无样式的行为底座（菜单、弹层、选择器） |
| shadcn（dev） | 4.24.1 | MIT | 组件生成 CLI |
| cn | 0.5.2 | MIT | 类名合并（shadcn 官方，clsx + tailwind-merge 的替代） |
| class-variance-authority | 0.7.1 | Apache-2.0 | 变体 |
| cmdk | 1.1.1 | MIT | Command（模型选择器、剧本菜单的搜索） |
| lucide-react | 1.89.0 | ISC | 图标（整库依赖，按需导入） |
| @xterm/xterm、@xterm/addon-fit | 6.0.0、0.11.0 | MIT | 后台任务输出的预览终端（动态 import，展开时才加载；样式表单独成 `chunk-xterm.css`） |
| tw-animate-css | 1.4.0 | MIT | 进出场动效 |
| tailwindcss（dev） / @tailwindcss/vite | 4.3.5 | MIT | 样式 |
| @preact/signals-core / @preact/signals-react | 1.14.5 / 3.12.0 | MIT | signals 与组件订阅 |
| streamdown、@streamdown/math、@streamdown/cjk | 2.8.2 / 1.1.0 / 1.0.6 | Apache-2.0 | 流式 Markdown 与两个插件 |
| shiki | 4.6.1 | MIT | 代码高亮 |
| katex | 0.19.1 | MIT | 公式（字体的 OFL 文本见 licenses/） |
| mermaid | 12.4.1 | MIT | 图 |
| rehype-harden / remark-breaks | 1.1.9 / 4.0.0 | MIT | 链接与图片来源加固 / 单换行即换行 |
| @fontsource-variable/geist、geist-mono | 5.3.1 | OFL-1.1 | 字体资产 |
| @steer/pi-contracts、@steer/editor、@steer/plugin-shell、@steer/web-sdk | workspace | 私有（第一方） | 线上行与 RPC 形状；CM6 唯一声明点（经子路径 1:1 透传，本包不直接解析 `@codemirror/*`）；频道客户端（qink-plugin-shell 的页面侧绑定）；信纸桥 / 外壳桥客户端与 dev 降级 |
| vite（dev） / @vitejs/plugin-react | 8.4.0 / 6.3.0 | MIT | 构建 |
| typescript（dev） | 7.0.2 | Apache-2.0 | 类型检查 |
| happy-dom / @happy-dom/global-registrator（dev） | 21.0.4 | MIT | 组件测试的 DOM |
| @testing-library/react（dev） | 16.3.3 | MIT | 组件测试 |
