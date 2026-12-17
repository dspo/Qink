# QuickMirror（in-tree）

Qt Quick 编辑器底座，从 `~/projects/dspo/quickmirror`（Apache-2.0）commit
`f6fe78c` 拷入 Steer 树内，作为 Composer 输入区编辑引擎（原 Scintilla 引擎已从本项目移除）。

- 库目标：`QuickMirror::Core` / `QuickMirror::Syntax` / `QuickMirror::View` / `QuickMirror::Editor`
- QML 模块：`QuickMirror.Editor`，提供 `EditorView`（`QQuickItem`，QSGTextNode 场景图渲染）
- 依赖：Qt 6.12（Core/Gui/Quick/Qml）、tree-sitter 0.27.2 与 tree-sitter-cpp v0.23.4
  （复用 Steer 根 CMakeLists 的 FetchContent 目标 `tree-sitter` / `ts_grammar_cpp`）
- 集成附加面（相对母仓探入基线 f6fe78c）：`EditorView` 增加 QML 可注入 `keyHandler`、
  `autoCloseEnabled`、`syntaxHighlightingEnabled`、`inputMethodComposing` 的 Q_PROPERTY、
  `lineHeightPx`（NOTIFY 属性）、`applyThemeColors()`、`foregroundColor`、`wheelEvent` 与
  编辑族 Q_INVOKABLE（clear/insertAt/undo/redo/copy/cut/paste/selectAll），以及 setText
  后立即量测可见行使高度链信号闭环。
- 许可：Apache-2.0，全文见 `LICENSE`。第三方出处声明见 `src/core/NOTICE`
  （CodeMirror 6 状态包 MIT 移植）与 `src/syntax/NOTICE`（tree-sitter / tree-sitter-cpp MIT）。
  分发时随包携带 `LICENSE` 与 `NOTICE`。


## 维护归属

本目录源自 `~/projects/dspo/quickmirror`（Apache-2.0，拷入基线 commit `f6fe78c`），
后续**完全在 Steer.app 本仓内维护**，不再与母仓同步。第三方出处声明随源码保留，
分发时随包携带 `LICENSE` 与 `NOTICE`；`editor_view.h/.cpp` 头部的修改声明记录
相对拷贝基线的 Steer 集成改动范围。
