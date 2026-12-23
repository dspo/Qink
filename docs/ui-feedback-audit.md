# 全 app 点击反馈与 hover 揭示布局契约审计清单

> **历史文档（pi-app v1 基线）。** 这份审计的对象是 pi-app v1 的界面文件与 `ui/theme.css`，
> 它们已随 v2 重写删除；文中的 pi-app 路径、CSS 规则与回归测试
> `pi-app/src/ui/feedback-audit.test.tsx` 不复存在。契约条文（§1）本身不过时，v2 的
> 界面件按 shadcn/ui 的 hover / active / focus-visible 变体落实同一套要求。QML 部分与
> `tests/qml/tst_ClickFeedback.qml` 仍然有效。
>
> 以下为 v1 期原文。

> 验收回执：issues-1208 issue_3「全 app 按钮/控件点击反馈通盘复查」＋
> issues-1207 issue_6 残留「hover 揭示控件布局契约全量自查」。
> 审计基线：main @ f6c819b；审计方式：系统化枚举（pi-app 全部 `onPress`/`onClick`
> 开标签逐个核对 hover/active 反馈＋CSS 规则审查；QML 全部 MouseArea/TapHandler/
> HoverHandler/内建 Control 逐个核对 hover/pressed 反馈与揭示方式），非抽查。
> 回归测试：`pi-app/src/ui/feedback-audit.test.tsx`（CSS/源审查断言，先红后绿）＋
> `tests/qml/tst_ClickFeedback.qml`（qmltestrunner 注入级，先红后绿）。

## 1. 契约条文（复述定稿）

**点击反馈（issue_3）**：所有按钮、控件的点击都应当有点击反馈——hover 与
active（pressed）两态都应有视觉响应；响应只允许颜色/透明度/描边色等
**不影响布局**的属性。

**hover 揭示布局契约（issue_6，User 2026-12-04 拍板）**：hover 揭示的控件
（×、配置入口等）必须不引起布局突变：

- × 绝对定位浮现 chip/行右缘，visibility/opacity 切换显隐；
- 允许遮字，不占布局槽；
- 禁止 `display:none↔flex` 或任何尺寸/间距突变；
- chip/行宽度 hover 与非 hover 恒等，整行不抖；
- hover 反馈只允许颜色/透明度/描边色等不影响布局的属性。

**例外**：锁标等持久状态标识 inline 常显，不算 hover 揭示（状态差可接受）；
选中态常显底色（accent/brandTint）同理是状态标识，不是 hover 揭示。

**非按钮面不适用**：对话框遮罩（scrim 点击取消）、lightbox 舞台（拖拽/点空白
关闭）、窗口拖拽区与 resize 边（光标形状即 affordance）、纯文本输入、只读
展示件（ReadOnlyToggle、徽标、图标）无按钮语义，不在契约范围。

## 2. pi-app 面清单（SolidJS/TS，WebEngine 内）

枚举口径：`src/**` 全部 `onPress`（116 处）/`onClick`（9 处）开标签＋
CSS 可点规则（`cursor:pointer`）＋ Radix 菜单件。反馈列：H=hover 响应、
A=active/pressed 响应；「修复」列为本 PR 处置。

### 2.1 合规面（复核通过，不改）

| 面 | 文件:行 | 反馈/揭示方式 | 结论 |
|---|---|---|---|
| 会话重试钮（app 壳） | src/app.tsx:83 | hover:bg-hover + active:opacity-70 | 合规 |
| 会话重试钮×2、回底浮标 | src/session/chat-view.tsx:73,124,343 | 同上 | 合规 |
| 复制钮 | src/session/copy-button.tsx:47 | hover:bg-hover + active:opacity-70 | 合规 |
| 批注 chip 行 | src/session/selection-comments/chip-row.tsx:41 | hover:bg-hover＋hovered 同步底色（颜色 only） | 合规 |
| 批注 chip × 钮 | src/session/selection-comments/chip-row.tsx:83 | H+A；**常挂载非 hover 揭示** | 合规（契约） |
| 划词 tooltip 批注/复制 | src/session/selection-comments/tooltip.tsx:210,226 | H+A | 合规 |
| 正文编号气泡 | src/session/selection-comments/marks.tsx:108 | hover ring（颜色）＋press 开编辑卡；绝对定位不占布局 | 合规 |
| 批注编辑卡 | src/session/selection-comments/editor-card.tsx | 无按钮面（Enter/Escape 键盘道） | 不适用 |
| ComposerChip（模型/思考档等） | src/session/composer/input.tsx:232 | primary/neutral/danger 三态均 H+A | 合规 |
| 发送/停止圆钮 | src/session/composer/input.tsx:619 | hover:bg-* + active:opacity-80 | 合规 |
| input 其余 onPress（附件、语音等） | src/session/composer/input.tsx | 均 H+A（逐个核对） | 合规 |
| 队列清除/移除钮 | src/session/composer/bars/queue.tsx:100,190 | H+A | 合规 |
| 队列 DockButton 非 accent 态 | src/session/composer/bars/queue.tsx:50 | H+A | 合规 |
| agent-plan Mirror/Stop/PlanToggle/todo 行 | src/session/composer/bars/agent-plan.tsx:174,194,224 等 | H+A；Stop 在途禁用降 opacity | 合规 |
| 子代理结果打开钮 | src/session/composer/bars/subagent-results.tsx:101 | H+A | 合规 |
| 折叠节 caret | src/session/composer/section.tsx:60 | transform 旋转（不影响布局） | 合规（契约） |
| composer dock | src/session/composer/dock.tsx | 组合面，无独立可点件 | 不适用 |
| visualize 卡动作钮 | src/session/visualize-card.tsx:77 | H+A | 合规 |
| 消息导航 rail 刻度 | src/session/message-rail.tsx:184 | hover/focus→预览浓墨（颜色）；scaleX transform 不占布局 | 合规 |
| 横幅钳制 chip | src/session/banner-clamp.tsx:122 + banner-clamp.css:64 | CSS :hover 底色 + :active 透明度 | 合规 |
| lightbox 前后箭头 | src/session/image-lightbox.tsx:211(arrowClass),267,277 | H+A（类经变量，枚举脚本误报已人工复核） | 合规 |
| lightbox 舞台 | src/session/image-lightbox.tsx:225 | 拖拽/点空白关闭，cursor grab/default | 非按钮面 |
| toast 动作钮 | src/ui/toast.tsx:89 | H+A | 合规 |
| 下拉菜单项/子触发器 | src/ui/dropdown.tsx:145,166 | Radix pointermove→focus:bg-accent；勾占位恒在行不跳 | 合规（契约） |
| 对话框遮罩 | src/ui/dialog.tsx:124 | scrim 点击取消 | 非按钮面 |
| popover/list/input/scroll-more | src/ui/*.tsx | 无按钮面（浮层/虚拟列表/输入/渐隐） | 不适用 |
| loadout 行 hover 底色 | src/session/init-loadout.tsx:349 + theme.css:.loadout-row | 颜色 only | 合规 |
| loadout ops（×/⟲/⚙）揭示 | theme.css:.loadout-ops | **绝对定位右缘 + visibility/opacity**，不占布局槽 | 合规（契约样板） |
| loadout 锁标 | theme.css:.loadout-locki | inline 常显持久状态标识 | 例外（契约允许） |
| ask 卡选项钮/翻页 Chevron | src/session/composer/ask-card.tsx:454,472 | H+A | 合规 |
| 会话横幅分区头 | src/session/session-banner.tsx:92 | 经 CollapsibleSectionHead | 合规 |
| 只读 sub-plan 勾选圆 | src/session/composer/bars/agent-plan.tsx:284 | 不可点展示件 | 不适用 |

### 2.2 病症面（本 PR 修复，同病同治）

病症分两族：**F1 反馈缺失**（hover/active 之一或全无）；修复只加颜色/透明度
类，不碰布局、不改交互语义与 a11y。

| # | 面 | 文件:行 | 病症 | 修复 |
|---|---|---|---|---|
| 1 | loadout ×/⟲/⚙ 控件钮 | src/ui/theme.css `.loadout-op` | F1：无 hover/active | 加 `:hover{background:var(--hover)}` `:active{opacity:.7}` |
| 2 | loadout 目录 caret | src/ui/theme.css `.loadout-caret` | F1：无 active（hover 由整行底色覆盖） | 加 `:active{opacity:.6}` |
| 3 | loadout 模型选项 | src/ui/theme.css `.loadout-pop-opt` | F1：无 active | 加 `:active{opacity:.7}` |
| 4 | loadout 保存钮 | src/session/init-loadout.tsx:651 | F1：全无；且底色内联 style 会压过 hover 变体 | 底色改 `bg-primary` 类＋`hover:bg-primary/90 active:opacity-80` |
| 5 | loadout 重置/取消钮 | src/session/init-loadout.tsx:625,640 | F1：无 active | 加 `active:opacity-70` |
| 6 | chip 添加评论入口 | src/session/selection-comments/chip-row.tsx:54 | F1：无 active | 加 `active:opacity-60`（hover:opacity-80 既有） |
| 7 | 工具卡折叠 toggle | src/session/tool-block.tsx:97 | F1：仅 focus-visible | 加 `hover:bg-hover active:opacity-70` |
| 8 | 思考块折叠 toggle | src/session/thinking-block.tsx:112 | F1：仅 focus-visible | 同上 |
| 9 | ask 结果卡折叠 toggle | src/session/ask-result-card.tsx:362 | F1：仅 focus-visible | 同上 |
| 10 | 用户附图缩略图 | src/session/entry-row.tsx:265 | F1：全无（图片面底色不可见） | 加 `hover:opacity-80 active:opacity-70` |
| 11 | elicitation primary 钮 | src/session/elicitation.tsx:29 | F1：无 hover | 加 `hover:bg-primary/90` |
| 12 | elicitation 选项行 | src/session/elicitation.tsx:131 | F1：无 active（选中态 bg-accent 常显） | 两分支加 `active:opacity-70` |
| 13 | 会话横幅摘要 toggle | src/session/session-banner.tsx:162 | F1：无 active | 加 `active:opacity-70`（仅可展开分支） |
| 14 | 共用分区头 | src/session/collapsible-section-head.tsx:30 | F1：无 active | 加 `active:opacity-70` |
| 15 | 折叠节摘要行 | src/session/composer/section.tsx:50 | F1：无 active | 加 `active:opacity-70` |
| 16 | agent-plan 组头/组 caret | src/session/composer/bars/agent-plan.tsx:444,490 | F1：无 active | 加 `active:opacity-70` |
| 17 | 上下文面板类别行/再显示 | src/session/context-composition-panel.tsx:244,285 | F1：无 active | 加 `active:opacity-70` |
| 18 | 队列 DockButton accent 态 | src/session/composer/bars/queue.tsx:50 | F1：accent 分支无 hover/active | 加 `hover:bg-accent/80 active:opacity-70` |
| 19 | 队列条目文字编辑入口 | src/session/composer/bars/queue.tsx:125 | F1：无 active（hover:underline 不影响布局） | 加 `active:opacity-70` |
| 20 | markdown 正文链接 | markdown/src/markdown.css（跨包 @steer/markdown）`.md-root a` | F1：无 hover/active（下划线常显是持久 affordance） | 加 `:hover{opacity:.8}` `:active{opacity:.7}` |

### 2.3 登记不改（另分支在修键盘道，视觉面结论）

| 面 | 文件:行 | 视觉面结论 |
|---|---|---|
| ask 卡 Other 行 | src/session/composer/ask-card.tsx:307 | 点击聚焦输入行（cursor-text，role=checkbox/option）：无 hover 底色，选中 bg-brand-tint/键盘 ring 常显。属「点击聚焦」而非按钮按压，视觉面可接受；**另分支（feat/pr_ui_ux_batch）在修键盘道，本 PR 不改此文件** |
| nsh 原语 | src/ui/nsh.tsx | 原语层无自有视觉面；press 键盘道（Enter/Space）另分支在修，本 PR 不改 |

### 2.4 hover 揭示布局契约自查（issue_6）

- 全部交互面源文件（25 个，见 feedback-audit.test.tsx `INTERACTIVE_FILES`）
  无 `display:none` 尺寸切换、无「hovered 才挂载」条件渲染（回归测试断言）。
- chip-row ×、queue ×、agent-plan Mirror/Stop 均**常挂载**，非 hover 揭示。
- loadout ops 是唯一 hover 揭示组：绝对定位右缘 + visibility/opacity（契约
  样板，既有测试 init-loadout.test.tsx 守恒，本 PR 复断言）。
- markdown 链接下划线、queue hover:underline、caret transform 旋转、rail
  scaleX：均不影响布局。
- **结论：pi-app 面契约零违例**（2026-12-07 抽查结论经全量枚举复核成立）。

## 3. Steer QML 宿主面清单

枚举口径：`Steer/*.qml` 全部 MouseArea/TapHandler/HoverHandler（13 文件）＋
内建 Control（StyledMenuItem）＋共享控件复用面。

### 3.1 合规面（复核通过，不改）

| 面 | 文件 | 反馈/揭示方式 | 结论 |
|---|---|---|---|
| IconButton | Steer/IconButton.qml | hover 底色 + pressed opacity 0.6 | 合规 |
| StyledMenuItem | Steer/StyledMenuItem.qml:69 | hovered/highlighted/pressed 三态底色 | 合规 |
| 侧栏容器行 hover | Steer/SidebarContainerRow.qml:73 | hover 底色（选中态 card 常显） | 合规 |
| 容器行归档钮揭示 | Steer/SidebarContainerRow.qml:285（rebase f1d30b5 后为 ArmConfirmButton，原 IconButton） | **绝对定位右缘 + opacity 切换**，不占布局槽；上膛态宽度展开是点击驱动的状态差非 hover 抖动，且右锚定左扩不挤行 | 合规（契约） |
| 项目头「+」揭示 | Steer/SidebarProjectHeader.qml:79 | 同上 | 合规（契约） |
| 页签关闭钮揭示 | Steer/TabGroup.qml:308 | 同上（拖拽源不显） | 合规（契约） |
| 页签 hover wash | Steer/TabGroup.qml:122 | 未选中 hover 底色 | 合规 |
| 等待点/容器等待 ToolTip | Steer/TabGroup.qml:273、SidebarContainerRow.qml:200、WebSheet.qml:135 | ToolTip 浮层不占布局 | 合规（契约） |
| 分隔柄 | Steer/SplitHandles.qml:32 | hover/pressed 细线加粗＋变色；线 centerIn 锚在恒定 8px 命中区，邻块零位移 | 合规（契约：命中区/布局恒等） |
| 侧栏宽拖柄 | Steer/Main.qml:275 | hover/pressed 变色 | 合规 |
| 窗口 resize 边 | Steer/Main.qml:381 | 光标形状 affordance | 非按钮面 |
| 标题栏拖拽区 | Steer/TitleBar.qml:15 | 窗口拖拽 | 非按钮面 |
| 红绿灯 hover 符号揭示 | Steer/TitleBar.qml:64 | Canvas visible 切换，anchors.centerIn 绝对居中不占布局，灯尺寸恒等 | 合规（契约） |
| 对话框遮罩/阻断层 | ConfirmDialog/ProjectDialog/TerminationDialog | scrim 点击取消/阻断透传 | 非按钮面 |
| 侧栏搜索行 | Steer/SidebarSearchRow.qml | TextInput＋IconButton（复用合规件） | 合规 |
| Omnibox | src/backend/browser/Omnibox.cpp | 纯输入面 | 不适用 |
| SheetHandle | Steer/SheetHandle.qml | QtObject 元数据句柄，非交互面 | 不适用 |
| RestoreGateSheet/AboutContent | Steer/*.qml | 复用 ActionButton | 随共享件 |
| WebAppSheet/TerminalSheet/PlaceholderSheet | Steer/*.qml | 无独立 MouseArea，复用共享控件（CodespaceSheet/PiSessionSheet 已并入 WebAppSheet） | 随共享件 |
| SheetsIcon/CountBadge/Glyph/ContentCard/PixelGrid/PixelSpinner/Spinner | Steer/*.qml | 展示件 | 不适用 |
| CanvasDragOverlay | Steer/CanvasDragOverlay.qml | 拖拽幽灵展示 | 不适用 |
| ShellStore/SheetHost/SheetLifecycle/ContainerDrain/BrowserProfile/WebAppProfile/Theme | Steer/*.qml | 逻辑/组合/配置面 | 不适用 |

### 3.2 病症面（本 PR 修复）

病症族：**F1 反馈缺失**；**F2 死绑定**——`opacity: pressed ? … : 1` 写在
MouseArea 上（透明件不可见，按压反馈实际不生效），移到可见件上。

| # | 面 | 文件 | 病症 | 修复 |
|---|---|---|---|---|
| 21 | 侧栏容器行按压 | Steer/SidebarContainerRow.qml | **F2**：opacity 绑在 rowMouse（MouseArea）上，死绑定 | 移到 rowRoot（行根） |
| 22 | 侧栏「新建项目」药丸按压 | Steer/Sidebar.qml | **F2**：opacity 绑在 newMouse 上，死绑定 | 移到药丸 Rectangle（id: newPill） |
| 23 | 项目分组头按压 | Steer/SidebarProjectHeader.qml | F1：无 pressed | headerRoot 加 `opacity: headMouse.pressed ? 0.85 : 1` |
| 24 | 页签按压 | Steer/TabGroup.qml | F1：无 pressed | tabItem.opacity 合并 `tabMouse.pressed ? 0.85 : 1`（拖拽隐身优先） |
| 25 | ConfirmDialog 取消钮 | Steer/ConfirmDialog.qml | F1：无 pressed | 加 `opacity: cancelMouse.pressed ? 0.7 : 1` |
| 26 | ConfirmDialog 确认钮（实心） | Steer/ConfirmDialog.qml | F1：无 hover | 加 hover opacity 0.9（pressed 变深既有） |
| 27 | TerminationDialog 取消钮 | Steer/TerminationDialog.qml | F1：无 pressed | 同 #25 |
| 28 | TerminationDialog「仍要终止」（实心） | Steer/TerminationDialog.qml | F1：无 hover | 同 #26 |
| 29 | ProjectDialog 选择文件夹钮 | Steer/ProjectDialog.qml | F1：无 pressed | 加 pressed opacity 0.7 |
| 30 | ProjectDialog「设为主目录」 | Steer/ProjectDialog.qml | F1：全无（MouseArea 无 hoverEnabled） | hoverEnabled＋hover 文字变色＋pressed opacity 0.7 |
| 31 | ProjectDialog 取消钮 | Steer/ProjectDialog.qml | F1：无 pressed | 同 #25 |
| 32 | ProjectDialog 新建项目钮（实心） | Steer/ProjectDialog.qml | F1：无 hover | opacity 链补 hover 0.9（禁用 0.4/pressed 0.8 既有） |
| 33 | ActionButton primary | Steer/ActionButton.qml | F1：无 hover | opacity 链补 `primary && containsMouse ? 0.9`（outline hover 底色既有） |
| 34 | 红绿灯按压 | Steer/TitleBar.qml | F1：无 pressed | face 色 `mouse.pressed ? Qt.darker(face, 1.12)`（macOS 按压变深习语） |
| 35 | WebSheet AI 模式 chip | Steer/WebSheet.qml | F1：无 pressed | `opacity: chipTap.pressed ? 0.7 : 1`（TapHandler 加 id；选中态 brandTint 常显是状态标识，hover 由 tooltip 兜底） |

### 3.3 hover 揭示布局契约自查（issue_6）

QML 全部 hover 揭示件（容器行归档钮、项目头「+」、页签关闭钮、红绿灯符号）
均为**绝对定位（anchors）+ opacity/visible 切换**，不占布局槽、行宽恒等；
无 `visible` 绑定进 Row/Column 布局槽的揭示件（等待点/进度条是持久状态标识，
常显或按状态显隐，非 hover 揭示）。分隔柄细线加粗在恒定命中区内 centerIn，
邻块零位移。**结论：QML 面契约零违例。**

## 4. 回归测试与门禁

- `pi-app/src/ui/feedback-audit.test.tsx`：17 例（CSS 审查＋组件源审查＋契约
  守恒）。先红实证：修复前 13 fail / 4 pass（4 pass 即契约面本就合规）；
  修复后 17 pass。pi-app 全套 892 pass（基线 875＋新增 17；任务文案 854 为
  过时基线，f6c819b 实测 875）、typecheck 干净。
- `tests/qml/tst_ClickFeedback.qml`：6 例注入级（mouseMove/mousePress）——
  outline/primary ActionButton、IconButton、ConfirmDialog/TerminationDialog
  双钮、红绿灯 pressed＋符号揭示布局恒等。先红实证：原源码下 4 fail
  （primary hover、confirm/termination 按压与 hover、红绿灯 pressed）／
  2 pass（outline、icon 守恒）；修复后 6 pass。qmltestrunner 全套 166 pass
  （基线 160＋新增 6）。
- 依赖 ShellStore/Workspaces C++ 单例的 QML 修复面（#21–24、#29–32、#35）
  qmltestrunner 注不了类型，由构建门禁＋qmllint＋STEER_SELFTEST 不回归承跑，
  目视验收兜底（见 §5）。
- 改动 QML 文件 qmllint 零诊断（script/lint.sh 全量门禁，rc0）。
- STEER_SELFTEST=1 offscreen 全套 SELFTEST OK（exit 0），相关组不回归。

## 5. 目视验收

```sh
cd /Users/chenzhongrun/projects/dspo/Steer.app.worktrees/pr_feedback_audit
cmake --build build
./build/Steer.app/Contents/MacOS/Steer
```

看点（hover 扫过整行不抖、点击有反馈）：

1. **侧栏**：hover 容器行/项目头整行底色渐变、行宽不抖；归档钮/「+」右缘
   浮现不挤字；**按住**容器行/项目头/「新建项目」药丸整行/药丸变暗（此前
   按住无反应——死绑定修复）。
2. **页签**：按住未选中页签变暗；关闭钮 hover 浮现不占位。
3. **对话框**：新建项目/确认/终止对话框——取消钮按住变暗、实心钮 hover
   微降透明度、按住变深；「设为主目录」hover 文字变亮、按住变暗。
4. **红绿灯**：按住灯面变深（macOS 习语）。
5. **pi-app 会话页**：工具卡/思考块/ask 结果卡摘要行 hover 底色、按住变暗；
   loadout ×/⟲/⚙ hover 底色、按住变暗；保存钮 hover/按住；正文链接 hover
   变淡；附图缩略图 hover 变淡；队列/计划/上下文面板各行按住变暗。
6. **契约**：loadout 行 hover 扫过整行宽度恒等、ops 浮现允许遮字不挤行。
7. **thinking 会话页**（Steer/thinking）：引用 chip × hover 变红/按住变淡；思考卡/
   工具卡/轮头/子代理行 hover 底色、按住变暗；查找条 ↑/↓/× 按住变淡；队列 chip/
   编辑/删除/模式徽标按住变淡；行动作 改/重试/分叉/回卷 与代码卡 换行/复制 hover
   底色浮现（此前内建钮无 hover）；Composer 各钮按住变暗。
8. **codespace sheet**（codespace-app）：文件树行/变更行/搜索行/各按钮 hover 底色、
   **按住变淡**（此前全 app 无 :active）；保存钮/分段钮/diff 来源选择钮 hover 反馈。

## 6. 未覆盖面（如实标注）

- ~~`codespace-app/`~~ 与 ~~`Steer/thinking/**`~~：评审返工已补齐覆盖，见 §7（thinking
  子树）与 §8（codespace-app）。
- QML 修复面 #21–24、#29–32、#35 无注入级单测（C++ 单例依赖，qmltestrunner
  注不了），以构建＋lint＋selftest＋目视验收承跑（§4）。
- ask-card.tsx / nsh.tsx 键盘道：另分支在修，本 PR 只登记视觉面结论（§2.3）。

## 7. Steer/thinking/** 子树清单（评审返工补覆盖）

枚举口径：`Steer/thinking/**` 全部 44 个 QML 文件的 MouseArea/TapHandler/
HoverHandler + 内建 Controls（Button/ToolButton/MenuItem/ItemDelegate/TextArea）。

**样式前提（实证 Qt 6.12 Basic 样式源）**：`QQuickStyle::setStyle("Basic")`
（src/main.cpp）。Basic 样式 Button/ToolButton 的 background **只有 `down`
（pressed）项、无 `hovered` 项**；flat Button 背景仅 down/checked/highlighted
才可见；MenuItem/ItemDelegate 有 `highlighted`（hover）+down。故：
- 未定制内建 Button/ToolButton：pressed ✓、hover ✗ → 补 hover（本 PR）。
- MenuItem/ItemDelegate：hover+pressed ✓ → 合规。
- 项目自定义钮（Composer 6 钮）已显式补 hover（background 覆盖丢了 Basic
  down）→ pressed ✗ → 补 pressed（本 PR）。
- 自定义 Rectangle+MouseArea 件：沿用首轮「hover+active 双态」口径。

### 7.1 病症面（本 PR 修复，35 钮）

**F1-a 自定义件全无反馈（补 hover+pressed，10 钮）**

| # | 面 | 文件 | 修复 |
|---|---|---|---|
| T1 | 引用 chip × 删除 | annotate/QuoteChip.qml | × 文字 hover→destructive、pressed opacity 0.6；MouseArea 加 id+hoverEnabled |
| T2 | 思考卡开合 | TranscriptView.qml（thinkingHead delegate） | head Row pressed opacity 0.7；sparkles Glyph tint 与标题色 hover→foreground；MouseArea 点击与 Accessible.onPressAction（本 MR 补，键盘/读屏 toggle 入口）开合。ThinkingCard 已随 streamdown 退役，思考卡开合见 TranscriptView thinkingHead（回归：tst_TranscriptView `ThinkingBlockWiring`） |
| T3 | 队列收起 chip | QueuePanel.qml | chip hover 底色、pressed opacity 0.7 |
| T4 | 队列收起面部 | QueuePanel.qml | chipFace pressed opacity 0.7；▸ hover→primary |
| T5 | 队列列表头 | QueuePanel.qml | listHeader pressed opacity 0.7；▾ hover→primary |
| T6 | 选区浮动菜单 | annotate/SelectionMenu.qml | 根 hover 底色、pressed opacity 0.8（原 hoverEnabled 无响应绑定） |
| T7 | 轮头折叠 | TranscriptView.qml | turnHead hover 底色、pressed opacity 0.85 |
| T8 | 子代理下钻 | TranscriptView.qml | subDel hover 底色、pressed opacity 0.85 |
| T9 | 回到底部圆钮 | TranscriptView.qml | hover 底色、pressed opacity 0.7；↓ hover→primary |
| T10 | Composer 引用 chip × | Composer.qml | chip hover/pressed opacity（× 命中区加 id+hoverEnabled） |

**F1-b 自定义件 hover-only（补 pressed，14 钮）**

| # | 面 | 文件 | 修复 |
|---|---|---|---|
| T11–13 | 查找条 ↑/↓/× | FindBar.qml | 字形 pressed opacity 0.6（hover→primary 既有） |
| T14 | 队列模式徽标 | QueuePanel.qml | modeBadge pressed opacity 0.7（hover 描边既有） |
| T15–16 | 队列编辑/删除钮 | QueuePanel.qml | pressed opacity 0.6（hover 底色既有） |
| T17 | 工具卡摘要 | ToolCard.qml | 根 pressed opacity 0.85（hover 底色既有） |
| T18 | 轮导航刻度 | TurnNavigator.qml | tick pressed opacity 0.7（hover 气泡既有） |
| T19–24 | Composer 访问/发送模式/模式菜单/思考档/模型/发送 6 钮 | Composer.qml | 各补 `opacity: down ? 0.7/0.8 : 1`（hover 既有） |

**F1-c 未定制内建 Button/ToolButton pressed-only（补 hover，11 钮）**

| # | 面 | 文件 | 修复 |
|---|---|---|---|
| T25 | 行动作 改/重试/分叉/回卷 4 ToolButton | RowActions.qml | 内联组件 background 补 hover wash（保留 visualFocus 键盘描边 a11y + pressed） |
| T26–27 | 行编辑 提交重跑/取消 Button | RowActions.qml | background 补 hover wash |
| T28 | 引用 composer 清空 Button | annotate/QuoteComposer.qml | flat background 补 hover wash |
| T29 | 引用 composer 发送 Button | annotate/QuoteComposer.qml | `opacity: down?0.8:hovered?0.9:1`（保留 stock 实心样式） |
| T30 | ANSI 输出 展开/收起 Button | AnsiOutput.qml | flat background 补 hover wash |
| T31–32 | 代码卡 换行/复制 Button | CodeCard.qml | flat background 补 hover wash |

### 7.2 合规面（登记不改）

| 面 | 文件 | 结论 |
|---|---|---|
| 行动作分叉菜单 MenuItem×2、队列模式菜单 StyledMenuItem | RowActions/QueuePanel | Basic/StyledMenuItem hover(highlighted)+pressed ✓ |
| 模型选择 ItemDelegate | ModelPicker.qml | Basic hover(highlighted)+pressed；background visible: isCurrent\|\|hovered ✓ |
| 补全候选行 | suggest/SuggestWidget.qml | HoverHandler→cHover 高亮 + 选中 cSelected；TapHandler 点击即接受（列表项选择delegate，同 MenuItem 习语） ✓ |
| 各 TextArea/TextField 输入面 | QuoteChip/QuoteComposer/FindBar/QueuePanel/RowActions | 聚焦描边反馈，非按钮面 |
| EditorInput 编辑包装 | editor/EditorInput.qml | caret 即焦点指示，非按钮面 |
| MarkdownBlocks 拖选面 | MarkdownBlocks.qml | IBeamCursor 文本拖选（选区语义），非按钮面 |
| SubagentCard/UserBubble/PerfMeter/ThinkingSheet/ThinkingPort | thinking/*.qml | 无独立可点件（展示/组合/复用 ActionButton） |
| math/** mermaid/** 渲染件 + MathGrabTest/MathShots/MermaidShots/SuggestBench | thinking/math、mermaid、suggest | 数学/图表渲染与验收台架，非生产交互面 |

### 7.3 hover 揭示布局契约自查（issue_6）

thinking 子树 hover 揭示件（TurnNavigator hover 气泡、SelectionMenu 浮层）均
绝对定位浮层（气泡移根层负 x 渲进转录区、菜单贴选区包围盒），不占布局槽；
QueuePanel chip/row 宽度内容驱动恒定，hover 只切底色/描边/透明度。
**结论：thinking 子树契约零违例。**

## 8. codespace-app 清单（评审返工补覆盖）

枚举口径：`codespace-app/src` 全部 70 处 onClick 可点面（9 组件）＋ app.css
全部 `cursor:pointer`/`:hover` 规则。codespace 用 CSS 类（非 Tailwind 工具类），
反馈走 app.css 规则。

### 8.1 病症面（本 PR 修复，22 选择器）

**F1-a hover-only（补 `:active { opacity }`，19 选择器）**：app.css 原无任何
`:active` 规则。给全部可点 :hover 规则补 active 透明度（只切 opacity，不影响布局）：
`.crumb` `.tree-row` `.tree-retry` `.notice-button` `.side-tab` `.icon-button`
`.stage-button` `.tool-button` `.commit-submit` `.menu-item` `.change-row`
`.hunk-stage-button` `.blame-toggle` `.back-button` `.commit-button`
`.search-toggle` `.search-row` `.merge-resolve-button` `.merge-choice`
（`:hover:not(:disabled)` 者对应 `:active:not(:disabled)`；commit-submit/save-button
实心钮 active opacity 0.8，余 0.7）。

**F1-b 全无反馈（补 hover+active，3 选择器）**：

| 面 | 选择器 | 修复 |
|---|---|---|
| 保存钮（MergeView/Preview） | `.save-button` | `:hover:not(:disabled){filter:brightness(1.08)}` + `:active:not(:disabled){opacity:0.8}` |
| 变更文件选择钮（ChangesPanel） | `.change-select` | `:hover{background:var(--hover)}` + `:active{opacity:0.7}` |
| diff 来源分段钮（ChangesPanel） | `.segment` | `:hover:not(.active){background:var(--hover)}` + `:active{opacity:0.7}`（.active 选中态既有） |

### 8.2 合规面（登记不改）

| 面 | 位置 | 结论 |
|---|---|---|
| 原生 checkbox | `.diff-check input` / `.hidden-toggle input` / `.amend-toggle input` | 浏览器原生勾选态反馈，合规 |
| blame 占位 spacer | `.cm-blame-spacer` | `visibility:hidden` 恒占宽（min-width:2ch），非 hover 切换、不抽布局（契约正面样板） |
| blame tooltip | `.cm-blame-tooltip` | 绝对定位锚 .cm-editor，不抽布局 |
| 其余 onClick 面 | 9 组件 | 均经上述 CSS 类承载反馈，无内联 cursor:pointer 漏网 |

### 8.3 hover 揭示布局契约自查（issue_6）

codespace app.css 无 `display:none` 尺寸切换；blame 占位用 visibility:hidden
恒占宽（避免占位文本泄露且不抽布局）；tooltip 绝对定位。**结论：codespace
契约零违例。**

## 9. 返工门禁汇总

- codespace-app：`src/feedback-audit.test.ts` 4 例（CSS 审查），先红 2 fail／
  修复后全绿；全套 **401 pass**（基线 397＋新增 4）、typecheck 干净。
- thinking QML：`tests/qml/tst_ThinkingFeedback.qml` 5 例注入级（QuoteChip ×/
  ThinkingCard/SelectionMenu/FindBar ×/QuoteComposer 发送），先红 5 fail／修复后
  全绿（ThinkingCard 例已随组件退役迁 `tst_TranscriptView.qml` ThinkingBlockWiring）；qmltestrunner 全套 **173 pass**（含首轮 166＋新增 7 条目）。
- 依赖 C++ 单例的 thinking 修复面（TranscriptView/ToolCard/Composer/AnsiOutput/
  CodeCard/RowActions 运维面）qmltestrunner 注不了，由构建＋qmllint＋STEER_SELFTEST
  承跑（tst_ThinkingFeedback 覆盖可实例化件）。
- pi-app 全套 **892 pass** 不回归、typecheck 干净；QML 构建过、script/lint.sh
  qmllint 零诊断、STEER_SELFTEST offscreen SELFTEST OK。