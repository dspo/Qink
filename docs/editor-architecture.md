# Composer 输入区编辑器架构（QuickMirror EditorView）

> 本文是 `Steer/piano/editor/EditorInput.qml` 与 `libs/quickmirror/` 集成面的
> 架构说明，与 [terminal-architecture.md](terminal-architecture.md) 同风格。

## 1. 一句话

Composer 输入区 = 本仓自研的 **QuickMirror** 编辑器底座（`libs/quickmirror/`，原隔离 spike 搬回本仓；`QuickMirror::Core /
Syntax / View / Editor` 静态库 + QML 模块 `QuickMirror.Editor` 的 `EditorView`
QQuickItem）+ QML 包装面 `EditorInput.qml`（视觉纪律与键道分派）。不再有
Scintilla、隐藏 QWidget 宿主或光栅代理。

## 2. 选型结论

| 层 | 选型 | 判定 | 依据 |
|---|---|---|---|
| 编辑引擎 | QuickMirror `EditorView`（in-tree `libs/quickmirror/`，Apache-2.0） | ✅ | 不可变状态/事务/历史 + DisplayMap 软换行 + IME + 选区剪贴板 + undo/redo + QAccessible 读屏 + 只追加场景图 `QSGTextNode` 渲染；C++23/Qt 6.12 与本体同代；本仓自研（原隔离 spike 搬回），LICENSE/NOTICE 随源码保留 |
| 语法层 | QuickMirror `Syntax`（tree-sitter + cpp grammar） | 复用既有 | 直接链接 Root CMakeLists 既有 `tree-sitter` v0.27.2 / `ts_grammar_cpp` v0.23.4，不新增网络/依赖；Composer 输入区关闭语法高亮与自动闭合（`syntaxHighlightingEnabled: false` / `autoCloseEnabled: false`） |
| QML 承载 | `EditorView`（QQuickItem）+ `QSGTextNode` | ✅ | 原生 Qt Quick 场景图，GUI 线程渲染；无隐藏 QWidget、无 `QApplication` 依赖、无跨线程 raster 交接/DPR 自校准 |
| QML 包装 | `Steer/piano/editor/EditorInput.qml` | ✅ | placeholder/单一 margins、主题令牌（`applyThemeColors`）、24px 行框反解、键道与鼠标过滤（suggest / Enter 发送 / IME 守卫）、`liveText` 双口径、FocusScope 焦点转发与宿主旧 TextArea 契约兼容 |
| QML TextEdit / TextArea | ❌ | 行高、软换行视觉行数、undo 粒度、IME 组合态、可访问性均由底座承担（与旧架构同判） | |

## 3. 分层与仓库布局

```mermaid
flowchart TB
    subgraph GUI["GUI 线程"]
        Input["EditorInput.qml<br/>（视觉纪律 / 键道 / a11y）"]
        View["QuickMirror EditorView : QQuickItem<br/>（QML 模块 QuickMirror.Editor）"]
        Core["QuickMirror Core / Syntax / View<br/>（EditorState / Transaction / History / DisplayMap）"]
        Input --> View --> Core
    end
    subgraph Render["渲染"]
        Scene["QSGTextNode + QSGGeometryNode<br/>场景图视口虚拟化"]
        View --> Scene
    end
```

```
libs/quickmirror/                     本仓自研编辑器底座（原隔离 spike，搬回本仓；Apache-2.0）
  src/core/                           Text / ChangeSet / Selection / EditorState / Transaction / Extension / history
  src/syntax/                         tree-sitter 增量语法层（复用根 FetchContent 目标）
  src/view/                           DisplayMap + EditorView（+ SharedEditorState / SyntaxTheme / QAccessible）
Steer/piano/editor/EditorInput.qml  QML 包装面（FocusScope，键道分派）
```

`EditorView` 的 QML 集成面（见 `libs/quickmirror/README.md`）：可设 `keyHandler`
（`function(event)->bool`，C++ 键位之前）、`mouseHandler`（鼠标按下过滤，内置处理之前）、
`syntaxHighlightingEnabled` / `autoCloseEnabled` / `inputMethodComposing` Q_PROPERTY、
`liveText`（含 preedit 的实时文档文本；`text` 仍剔 preedit 供读屏/兼容）、
`applyThemeColors()`、`foregroundColor`、`lineHeightPx`（NOTIFY 属性）与编辑族 Q_INVOKABLE
（`clear/insertAt/undo/redo/copy/cut/paste/selectAll/replaceRange`）。光标在
`activeFocus` 下按 `QGuiApplication::styleHints()->cursorFlashTime()` 闪烁（半周期翻相；
键入/移动光标重置相位为亮；失焦或 `cursorBlinkEnabled: false` 恒亮——EditorInput 按
`Theme.reduceMotion` 关闭）。
`replaceRange(from,to,text)` 复用事务管线（单步 undo、光标落替换尾），补全接受不再
整篇 `setText`；鼠标支持单击/拖选/双击选词/三击选行、Shift+点击与拖选择近视口沿自动
滚动；自绘内容由 `updatePaintNode` 里的 `QSGClipNode` 裁到 item 边界，光标完全在视口
外时不绘制；`wheelEvent` 兼容 `pixelDelta`，`setContentY`/`ensureCursorVisible` 量化为
整数逻辑像素，`geometryChange` 用 `newGeometry` 并在宽度变化（或高度变化且原光标可见/
有焦点）时保光标可见。

**选区底纹自绘**：`QSGTextNode::addTextLayout` 的 `selectionStart/selectionCount` 在
`lineStart > 0`（折行续行）上不绘制选区（Qt 6.12 实测，相对/绝对两种 `selectionStart`
口径均为空），因此选区不再交给文本节点：`collectDecorationRects()` 把每个选区 range
当作 `MarkStyle::Background` 走 `appendMarkRects()`——按视觉行裁剪、`cursorToX` 定 x、
矩形落对应视觉行——以 `"selection"` kind 的装饰几何画在文字之下（主选区与多光标的
额外 range 同路；`selectionDidChange` 置 `kPaintDecoration`；选中文字保持原前景色，
`applyThemeColors` 的 `selectionForeground` 当前不再有消费者）。回归：
`tests/editor/tst_editor_view.cpp`「选区几何」三例（续行/跨视觉行）。

Core 层的 rope / ChangeSet / Selection / 扩展机制 / history 移植自 CodeMirror 6
（MIT，Marijn Haverbeke），出处与许可见 `libs/quickmirror/src/core/NOTICE`；其余为本仓实现。

## 4. 键道与 IME

- **键位顺序**（`EditorView::keyPressEvent`）：C++ `setKeyHandler` → QML
  `keyHandler`（EditorInput 注入）→ 命令/键位注册 → 内置键位（IME 组合态
  Return 吞键、undo/redo、剪贴板、方向键、输入）；鼠标按下先过 `mouseHandler`
  （Composer 注入：suggest 开态点输入区先关弹层再放行落光标/拖选）。
  macOS 上 Qt 报物理 ⌘ 为 `ControlModifier`、物理 ⌃ 为 `MetaModifier`——停止
  快捷键/复制粘贴等统一按平台主修饰键（`ControlModifier`）判定。
- **EditorInput 的 keyHandler**：IME 组合态直接 return false 让引擎吃掉候选
  选择/提交按键；否则先喂外部过滤器（SuggestWidget.handleKey）；无 Shift
  Enter/Return 发射 `sendRequested()` 并消费，Shift+Enter 留给引擎换行。
- **IME**：`EditorView.inputMethodEvent/inputMethodQuery` 原生处理 preedit/
  commit（`composing` 单一真源；`inputMethodComposing` 为同源 QML 别名）；
  preedit 暂态不入对外 `text`（`text()` 剔除 preedit 区间），但即时进入 `liveText`
  （Composer 草稿/斜杠补全/发送判定与 `SuggestWidget` 都读它；组合态允许评估候选但
  禁止接受/发送）。`inputMethodQuery` 统一用 live 文档（含 preedit）与 doc 偏移坐标
  （`ImSurroundingText`/`ImAnchorPosition`/`ImCurrentSelection` 等同坐标系，焦点/光标/
  组合变化点触发 `updateInputMethod(Qt::ImQueryInput)`）；候选窗定位经
  `Qt::ImCursorRectangle` 查询返回 `cursorRectangle()`。

## 5. 视觉与主题

- margins 单一源：`EditorInput` 的 `hPad=8` / `vPad=0`（placeholder 与编辑器
  对齐）；`EditorView` 关闭 gutter 时自带 8px 水平内边距，贴 wrapper 左缘即
  与 placeholder 同起点。
- 行框：`EditorView.lineHeightPx` 属性（NOTIFY `lineHeightPxChanged`）返回
  `rowPitch = QFontMetricsF(font).height() × lineHeight`；`EditorInput.syncLineHeight()`
  以初始实测反解 factor，使行框落 24px（`Theme.uiLg` 单字号，`Theme.monoFont`）。
- 主题：`EditorInput.applyThemeNow()` 调 `EditorView.applyThemeColors(Theme.inset,
  Theme.foreground, Theme.accent, Theme.foreground)`，`Theme.dark` 变化时全量
  重发；`EditorView` 自绘背景铺满 item（与 Composer 平底 `Theme.inset` 同色）。
- placeholder：空文本且无 preedit 时显示（外层背景 Text，`Theme.faint`，等宽
  14px）。

## 6. 测试锚点

| 锚点 | 覆盖面 |
|---|---|
| `sh script/editor-shots.sh` | `editor_shots` 台架（真实 QuickMirror.Editor 静态链入，QGuiApplication + offscreen）：空态基线 / 等宽行距 24px / IME 组合态 / undo / 补全锚定 / 浅深主题 / 无焦点描边 / 软换行增高 / 主题像素真值 |
| `sh script/integrate-shots.sh` | `integrate_shots`：完整 Composer（工具条 + suggest + 外点收起 + IME）真装配截图与断言 |
| `sh script/composer-shots.sh` | qml 直跑台架（QuickMirror.Editor 同签名垫片）：Composer 视觉帧 |
| `sh script/run-qml-tests.sh` | QML 测例（编辑器垫片；ComposingGuards 等） |
| `QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_PIANO=1 ./build/Steer.app/Contents/MacOS/Steer` | Piano 子应用总装端到端（真实 piano-harness sidecar + PianoSheet；Composer 编辑器真引擎） |
| `STEER_SELFTEST_THINKING_SHEET=1` | thinking sheet 总装端到端 + 行高 24px 断言（`lineHeightPx` 真引擎实测） |

注：offscreen 平台的 Qt Quick 默认落 software 后端，只绘制文本等基础节点；
`EditorView` 的 `QSGGeometryNode` 光标/选区/自绘背景在真实窗口（cocoa / Metal /
OpenGL）呈现。自动化截图断言覆盖文本/几何/颜色属性，光标与选区目视请运行真实
应用（`make dev` 或 `./build/Steer.app/Contents/MacOS/Steer`）。

## 7. 许可与随包

- QuickMirror 为本仓代码（Apache-2.0），`libs/quickmirror/LICENSE` + `NOTICE`（含
  CodeMirror 6 MIT 移植与 tree-sitter MIT 出处声明）随源码保留；分发时随包
  携带 `quickmirror-LICENSE` / `quickmirror-NOTICE`（macOS Resources/licenses、
  Unix `share/doc/steer/licenses`、flatpak 审计清单）。
- tree-sitter / tree-sitter-cpp 沿既有 MIT 台账，不再引入 Scintilla/HPND 义务。
