# @steer/ui

共享浮层组件包：dialog / dropdown / popover / toast 四件＋滚动渐隐提示
（scroll-more），视觉规格单源于 `src/ui.css`（全部走 `@steer/theme` 语义
token，无裸色值/裸字号）。抽自 pi-app v1 的 src/ui（设计语言统一 Phase 2）。

**消费方只有 codespace-app。** pi-app v2 豁免于全应用的视觉统一，界面层换成
自己的 shadcn/ui 组件层（docs/pi-app-v2-design.md），不再依赖本包；popover 与
toast 两个入口是为 pi-app v1 加的，现在没有消费方（见下）。

## 导出面（子路径 1:1）

| 子路径 | 内容 | 受众 |
|---|---|---|
| `./dialog` | `Dialog`（portal＋焦点圈定＋Esc/遮罩 onCancel 语义）、`ConfirmDialog`（destructive 确认闸门）、`DialogChangeReason` | codespace-app |
| `./dropdown` | Radix DropdownMenu 封装：`DropdownMenu`/`Trigger`/`Content`/`Item`/`Sub*`/`Separator`/`Label`/`Note`，一律非模态 | codespace-app |
| `./popover` | Radix Popover 封装：`Popover`/`PopoverTrigger`/`PopoverContent`，一律非模态，宽度由调用方定 | 无（pi-app v1 专用；v2 起不消费） |
| `./toast` | `showToast`/`dismissToast`/`ToastHost`：单横幅＋可选动作，模块级 signal，同 dedupeKey 重置计时 | 无（pi-app v1 专用；v2 起不消费） |
| `./scroll-more` | `useScrollMore`/`ScrollFade`：滚动条全隐藏契约下的可滚方向渐隐提示 | 包内（dropdown） |
| `./ui.css` | 视觉规格单源（steer-* 类）；组件模块自带 side-effect 导入，宿主无需手动接线 | 自动 |

## 宿主接线

- 宿主只需供 peer 依赖并导入 `@steer/theme/theme.css`（token 解析面）；
  组件模块自己 `import "./ui.css"`，消费即得样式。
- **按入口的 peer 矩阵**（package.json 的 peerDependencies 是全入口并集；
  宿主只供自己消费的入口所需，不预补未用依赖）：

  | 入口 | 额外 peer（react / react-dom 全入口必需） |
  |---|---|
  | `./dialog` | 无 |
  | `./dropdown` | `@radix-ui/react-dropdown-menu` |
  | `./scroll-more` | 无 |
  | `./toast` | `@preact/signals-react` |
  | `./popover` | `@radix-ui/react-popover` |

  codespace-app 只消费 dialog/dropdown/scroll-more，故其 package.json 不预补
  signals / radix-popover。popover / toast 两个入口目前没有消费方（为 pi-app v1
  而加）：包内测试仍钉着契约，去留随下一个消费方定——codespace 的 QML 原生重构
  不会复用它们。
- `ui.css` 规则落在 `@layer components`（文件头部显式声明
  `theme, base, components, utilities` 层序，与加载顺序无关）：宿主的 Tailwind
  utilities 与未分层样式仍可覆盖组件默认（如 `DropdownMenuNote
  className="text-destructive"`、`PopoverContent className="w-[320px]"`）。
- i18n 不在包内——文案一律 label props，由消费方传 `t()`。
- codespace-app：组操作/归类菜单走 `./dropdown`（Radix 非模态：外点/Esc 关闭、
  焦点归还触发器，手搓 `.row-menu`＋backdrop 退役）；destructive 动作
  （删除分组、应用 rebase、替换全部、amend 重写 HEAD）一律经 `ConfirmDialog`
  确认。codespace 别名层的 `--accent` 已归还 Zu 语义（淡紫选择面），legacy
  品牌色消费直引 `--primary`——两端组件渲染同规格的前提。

## 交互契约（测试钉死）

- Dialog：打开焦点移入、Tab 首尾回绕、关闭焦点归还；Esc/遮罩无论 closeOn*
  放不放行都先走 `onCancel`，放行才补 `onOpenChange`＋`onClose`；应用持
  `open`，报关后 open 未翻假期间保持关着。
- ConfirmDialog：alertdialog＋scrim；**取消钮在 DOM 序首位**——初始焦点落在
  安全动作上，Enter 不会默认确认 destructive 操作；busy 只禁确认钮。
- Dropdown/Popover：一律非模态（页面其余部分保持可点，点另一触发器一次完成
  关旧开新）；Esc 关闭且焦点归还触发器；菜单项漫游焦点即 hover 高亮
  （`--accent` 底色）＋active 透明度；勾选占位恒在（行不跳）；宽度内容驱动＋
  下限＋Radix 视口上限；滚动条隐藏、截断方向渐隐（data-scroll-more/fade）。
- 动效尊重 `prefers-reduced-motion`（ui.css 媒体查询关动画/过渡）。
- 回归测试：包内 `test/`（组件契约）＋ codespace-app
  `feedback-audit.test.ts`（消费面规格＋手搓菜单退役＋destructive 确认闸门）。

## 与 pi-app 的关系

pi-app v1 曾经门面消费本包（`src/ui/{dialog,dropdown,popover,toast,scroll-more}`），
v2 起不再依赖：界面件是它自己的 `src/components/ui/*`（shadcn/ui，Base UI 底座），
虚拟化列表与滚动渐隐自给自足（`src/ui/list.tsx`、`src/ui/scroll-fade.tsx`，
后者与本包的 scroll-more 同源）。

## 成员依赖台账（许可审计事实面）

| 依赖 | 版本（exact pin） | 许可 | 用途 |
|---|---|---|---|
| @radix-ui/react-dropdown-menu | 2.2.1 | MIT | 菜单行为（portal/碰撞避让/键盘漫游/焦点管理） |
| @radix-ui/react-popover | 1.3.1 | MIT | 弹层行为（同族） |
| @preact/signals-react | 3.12.0 | MIT | toast 模块级状态信号（useSignals 无 transform 订阅） |
| react / react-dom（peer） | 19.3.1 | MIT | 组件运行时与 createPortal（宿主供给） |
| @steer/icons | workspace | 内部包（字形许可台账见 icons/README.md） | check/chevron-right 菜单字形 |