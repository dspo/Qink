# QuickMirror

Qt Quick 编辑器底座，Steer.app 本仓自研（原为隔离 spike，完成后搬回本仓；Composer 输入区编辑引擎，原 Scintilla 引擎已随其移除）。

- 库目标：`QuickMirror::Core` / `QuickMirror::Syntax` / `QuickMirror::View` / `QuickMirror::Editor`
- QML 模块：`QuickMirror.Editor`，提供 `EditorView`（`QQuickItem`，QSGTextNode 场景图渲染）
- 分层：Core（不可变状态/事务/历史）→ Syntax（tree-sitter 语法层）→ View（DisplayMap）→ Editor（`EditorView` QQuickItem + QML 模块）
- 依赖：Qt 6.12（Core/Gui/Quick/Qml）、tree-sitter 0.27.2 与 tree-sitter-cpp v0.23.4
  （复用 Steer 根 CMakeLists 的 FetchContent 目标 `tree-sitter` / `ts_grammar_cpp`）
- `EditorView` 的 QML 集成面：QML 可注入 `keyHandler`（键位过滤）、`mouseHandler`（鼠标按下过滤）、
  `autoCloseEnabled`、`syntaxHighlightingEnabled`、`inputMethodComposing` 的 Q_PROPERTY、
  `lineHeightPx`（NOTIFY 属性）、`applyThemeColors()`、`foregroundColor`、`wheelEvent` 与
  编辑族 Q_INVOKABLE（clear/insertAt/undo/redo/copy/cut/paste/selectAll），以及 setText
  后立即量测可见行使高度链信号闭环。

## 许可与第三方出处

- 本目录代码为 Steer.app 项目代码，许可随本仓（Apache-2.0，全文见 `LICENSE`）。
- `src/core/NOTICE`：`quickmirror/core/` 的 Text rope / ChangeSet / Selection / 扩展机制 /
  事务管线 / history 实现移植自 CodeMirror 6（MIT，作者 Marijn Haverbeke）——按 MIT 要求保留
  版权与许可声明，分发改动须同步该文件。
- `src/syntax/NOTICE`：tree-sitter / tree-sitter-cpp 依赖（MIT）的出处声明。
- 分发时随包携带 `LICENSE` 与两份 `NOTICE`。

## 维护归属

本目录是 Steer.app 本仓代码，受本仓工程规约（`AGENTS.instructions.md`）约束。
其中 Core 层移植自 CM6 的算法（见 `src/core/NOTICE`）在修改时须保持与 NOTICE 描述一致；
新增移植组件须在 NOTICE 登记出处、作者与许可。
