# QuickIdea 鼠标语言服务交互 + 索引进度 详设

状态：**已实施**（分支 `fix/pr_quickidea_lsp_mouse_index`；回归测试 `quickidea_navigation` 66 项 + selftest QML 投递级 8 项）。
范围：对标 OpenIDEA（pin `2760c91`，`~/projects/github/openidea`）的鼠标语言服务交互与
状态栏索引进度；QuickMirror（`libs/quickmirror`，本仓自研编辑器底座）只做通用扩展点。

本文中的「上游行号」指 OpenIDEA pin `2760c91` 与 CM6 6.43.14
（`editor/node_modules/@codemirror/view/dist/index.js`）的固定行号；对本仓代码的引用一律用
符号名（文件行号会随改动漂移）。

## 0. 归属判定与配套修改

判据：**「编辑器任何宿主都可能需要」→ QuickMirror；「只有 IDE 语义才需要」→ QuickIdea。**
QML 只放布局/动画/简单绑定，手势判定、去抖计时、状态机与业务逻辑一律在 C++
（`AGENTS.instructions.md` §3.4）。

| 改动 | 归属 | 理由 | 上游出处 |
|---|---|---|---|
| `EditorView` 鼠标过滤器扩展点 | **QuickMirror** | 与已有 `keyHandler`（QM-004）对称的通用拦截点；宿主需要拦截任意鼠标手势而不破坏选区 | CM6 `InputState.runHandlers` / `ViewPlugin.eventHandlers` |
| 鼠标导航手势判定 `NavigationController::shouldNavigateOnMousePress` | QuickIdea（C++） | 平台主修饰键策略属 IDE 语义 | `navigation.ts:517-532`、`keymap.ts:55` |
| 导航发起 `NavigationController::gotoAt` + kind 分流 + self-target | QuickIdea（C++） | LSP 语义 | `navigation.ts:164-232`、`syntaxFallback.ts:177` |
| 就地用法弹窗 `QuickIdeaUsagesPopup.qml` + `NavigationController::{usages, usagesPopupVisible, ...}` | QuickIdea | IDE UI；数据/竞态在 C++，QML 只渲染 | `UsagesPopup.tsx`、`usages.ts:297-335` |
| 悬浮调度（去抖 + 让位）`HoverController::{pointerMoved, modifiersChanged, pointerLeft, modifiersReset, eventFilter}` + `navigation_modifiers.h` | QuickIdea（C++） | 正交状态机 pointerInside / modifierHeld，各有唯一写入者；修饰键由**窗口级** eventFilter 跟踪 | `hover.ts:143-147`、`hover.ts:206`、`navigationModifier.ts:17-37` |
| 链接态（下划线 + 精简签名）`HoverController::{requestLinkAt, linkVisible, linkFrom, linkTo, linkInfo}` | QuickIdea（C++） | 装饰经已有 `setMarkDecorations` 施加，**不改 QuickMirror** | `navigation.ts:372-383`、`markdown.ts:75-100` |
| 状态栏索引进度 | QuickIdea | 消费已有 `indexing/indexFiles/indexSymbols` | `tasks.ts:77-86`、`StatusBar.tsx:89-141` |

**配套修改（同 MR）**：

| 文件 | 内容 |
|---|---|
| `libs/quickmirror/src/view/editor_view.{h,cpp}` | 新增 `mouseHandler` 扩展点（`libs/quickmirror/README.md` 的 QML 集成面清单已登记） |
| `libs/quickmirror/README.md` | 集成附加面清单登记 `mouseHandler` |
| （已由 main `d0bd61fb` 落地）`script/lint-cpp.sh` | 显式传参路径（pre-commit）此前绕过 `libs/quickmirror/*` 的豁免，会把 QuickMirror 按本仓 `.clang-format` 误判；`filter_lintable` 统一两种模式（豁免理由见该脚本：QuickMirror 为本仓代码，因历史风格差异在格式化基线前暂豁免） |
| `script/check-qml-js-hygiene.py` | `FUNC_RE` 原只匹配具名 `function name(`，漏检匿名回调（如 18 行的 `mouseHandler: function(event) {…}`）。扩展为同时匹配匿名 `function (` 与箭头 `=> {`，同一长度门槛。自验：长匿名/长箭头函数各命中 1 处、短匿名不命中、QML 信号处理器块（`onX: {…}`）不误报 |
| `Steer/quickidea/QuickIdeaEditorGroup.qml` | 扩展守卫后暴露该文件 3 处存量匿名长函数（tab 拖拽手势 12/17/18 行），抽为 `sceneOf / beginTabPress / pastDragThreshold / endTabPress / popupTabMenu` 具名函数；拖拽语义不变（关闭按钮命中→关闭、拖拽中→结束拖拽、否则激活 tab 并聚焦） |
| `tests/quickidea/fake_server.py` | 新增 `FAKE_LSP_STATE_FILE`（JSON，按请求时读取）与 `FAKE_LSP_GOTO_KINDS`；self-target / 用法条数 / 延迟应答按请求文档路径返回 |
| `src/backend/quickidea/quickidea_navigation_test.cpp` | 新增（CMake `quickidea_navigation`） |

## 1. QuickMirror：`EditorView` 鼠标过滤器扩展点

### 1.1 CM6 出处

- **`InputState.runHandlers`（4590-4603）**：按注册顺序遍历 `handlers[type].handlers`，处理器返回
  `true` 则 `event.preventDefault()` 并 `break`——后续处理器与内置行为全部跳过；返回 `false` 继续。
- **`ViewPlugin.define(spec.eventHandlers)`（1461-1462）**：插件声明 `{ mousedown(view, event) → boolean }`。
- **内置 `handlers.mousedown`（4996-5030）**：CM6 自己的默认处理器对所有 `button` 都执行；只有
  `event.button == 0` 才构造选区样式（5006）。第三方处理器注册在它之前即可拦截。

QuickMirror 的 `EditorView` 不是 CM6，但 `keyHandler`（QM-004）已确立「过滤器先于内置、返回 true
消费」的口径；本扩展点与之一致。

### 1.2 设计

```cpp
// editor_view.h（与 KeyHandler 对称）
using MouseHandler = std::function<bool(QMouseEvent*)>;
void setMouseHandler(MouseHandler handler);
void clearMouseHandler();
[[nodiscard]] QJSValue mouseHandler() const;
void setQmlMouseHandler(const QJSValue& handler);
Q_PROPERTY(QJSValue mouseHandler READ mouseHandler WRITE setQmlMouseHandler
               NOTIFY mouseHandlerChanged FINAL)
```

```cpp
// editor_view.cpp
void EditorView::mousePressEvent(QMouseEvent* event) {
    // 鼠标过滤器先于一切内置鼠标处理，与 keyHandler 同口径。
    if ((m_mouseHandler && m_mouseHandler(event)) || invokeQmlMouseHandler(event)) {
        m_mouseSelecting = false;
        event->accept();          // 对应 CM6 handler 返回 true → preventDefault
        return;
    }
    forceActiveFocus(Qt::MouseFocusReason);   // 原有内置行为不变
    ...
}
```

**事件对象契约**：`{ button, modifiers, x, y }`（`x/y` 为 `EditorView` 本地坐标，与
`positionFromPoint()` 同一坐标系）。无 `accepted` 字段——消费与否由 handler 的返回值表达。

**焦点与光标**：过滤器先于 `forceActiveFocus`，被消费的按下**不触发焦点切换**（编辑器保持原有
焦点状态）。光标是否移动由宿主决定（见 §2.2）。

只在 `mousePressEvent` 接入；`mouseMove/mouseRelease` 不接入——导航手势只关心按下，选区拖动链路
（`m_mouseSelecting`）保持原样。

## 2. QuickIdea：鼠标导航（中键 / 主修饰键 + 左键）

### 2.1 OpenIDEA 出处

`navigation.ts:517-539`：

```ts
mousedown(e, view) {
  if (e.button !== 0 && e.button !== 1) return false;           // 只认左键、中键
  ...
  // IDEA parity: middle button navigates on a plain click, without the modifier.
  if (e.button === 1 ? e.metaKey || e.ctrlKey || e.altKey || e.shiftKey
                     : !isNavigationGesture(e)) return false;  // 中键不带修饰键；左键须带 ⌘/Ctrl
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
  ...
  view.dispatch({ selection: EditorSelection.cursor(pos), effects: setLink.of(null) });  // 524
  view.focus();                                                 // 525
  void gotoTargets(view, "definition", pos);                    // 以点击位置（非光标）导航
}
```

`keymap.ts:55-57`：`hasPrimaryModifier = isMacHost ? metaKey : ctrlKey`；
`navigationModifier.ts:12-14`：`isNavigationGesture = 主修饰键 ∧ ¬alt ∧ ¬shift ∧ ¬对侧修饰键`。

### 2.2 设计

**手势判定在 C++**（`NavigationController::shouldNavigateOnMousePress(button, modifiers)`，
`Q_INVOKABLE`）：

| 条件 | 结果 |
|---|---|
| 非左键/中键 | 不导航 |
| 中键 ∧ 无任何修饰键 | 导航 |
| 中键 ∧ 任一修饰键 | 不导航 |
| 左键 ∧ 仅主修饰键（macOS ⌘ / 其它 Ctrl，`Q_OS_MACOS` 编译期判定） | 导航 |
| 左键 ∧ 其它组合（含无修饰键、+Shift、+对侧修饰键） | 不导航 |

**QML 只透传**（`QuickIdeaEditorGroup.qml`，8 行）：

```qml
mouseHandler: function(event) {
    const nav = root.controller.navigation
    if (!nav.shouldNavigateOnMousePress(event.button, event.modifiers)) return false
    const offset = editorView.positionFromPoint(Qt.point(event.x, event.y))
    if (offset < 0) return false
    editorView.cursorPosition = offset          // navigation.ts:524
    nav.gotoAt(offset)
    return true
}
```

**光标与焦点（产品行为，对标 `navigation.ts:524-525`）**：被消费的导航点击**先把光标移到点击位置**
（后续弹窗以光标矩形为锚点），再从该位置发起 `lsp_goto`。编辑器焦点不变（过滤器在
`forceActiveFocus` 之前拦截；OpenIDEA 的 `view.focus()` 在此等价于「编辑器已有焦点则保持」）。
`cursorPosition = offset` 是有意的状态写点（点击即光标终点），不是绑定。

**平台判定**：C++ 用 `Q_OS_MACOS`；QML 侧 `HoverHandler.acceptedModifiers` 用的 `primaryModifier`
与 `QuickIdeaSheet.isMac` 同口径（`osx || macos`）。

## 3. QuickIdea：导航 kind 分流与 self-target → 用法

### 3.1 OpenIDEA 出处

- `navigation.ts:164-232` `gotoTargets(view, kind, at?)`：`kind` ∈ definition / declaration /
  implementation / typeDefinition 透传给 `lspGoto`；
- `navigation.ts:222-225`：
  ```ts
  // IDEA: ⌘B on a declaration shows its usages.
  if (kind === "definition" && isSelfTarget(locs, doc.path, pos)) {
    if (!(await executeAction("find.showUsages"))) showHint(view, "No usages found");
    return;
  }
  ```
- `syntaxFallback.ts:177-178`：`isSelfTarget = targets.length === 1 && targets[0].path === path
  && rangeContains(targets[0].range, pos)`；
- `usages.ts:297-335` `showUsagesPopup`：
  - `dismissUsagesPopup`（297-301）取消在途请求；
  - `total === 0` → 仅提示（316-320）；`total === 1` → **直接跳转**（321-327）；否则弹窗（328）。

### 3.2 设计（`NavigationController`）

```cpp
Q_INVOKABLE void gotoDefinition();        // 键盘 F12
Q_INVOKABLE void gotoDeclaration();       // primary+F12
Q_INVOKABLE void gotoImplementation();    // primary+Shift+F12
Q_INVOKABLE void gotoTypeDefinition();
Q_INVOKABLE void gotoAt(int offset);      // 鼠标导航入口（点击位置 ≠ 光标）
Q_INVOKABLE void dismissUsagesPopup();
Q_INVOKABLE void openUsageItem(int row);
Q_INVOKABLE int  moveUsageSelection(int delta);
Q_INVOKABLE void activateUsageItem();
Q_PROPERTY(LocationModel *usages ...)              // 弹窗独立模型
Q_PROPERTY(bool usagesPopupVisible ...) / QString usagesTitle / int usagesCurrentRow
private:
    void gotoActive(const QString &kind);          // 四种键盘导航共用，kind 原样透传
    void gotoPosition(int offset, const QString &kind);
    void handleGotoResult(const RpcResult &result, int offset, const QString &kind,
                          const TextPosition &position);
    static bool rangeContains(const LocationModel::Item &range, int line, int col);
    void showUsagesPopup(int offset);
    void closeUsagesPopup();
    void findReferencesAt(int offset, qint64 *requestIdOut, UsagesCallback callback);
```

- **kind 分流**：`gotoActive(kind)` → `gotoPosition(cursor, kind)` → `lsp_goto(kind)`；只有
  `handleGotoResult` 在 `kind == "definition"` 时才评估 self-target。declaration / implementation /
  typeDefinition 即使点在定义上也走普通跳转。
- **self-target**：`items.size() == 1 && items.first().path == m_path
  && rangeContains(items.first(), line, col)`；`rangeContains` 按 `(line, col)` 字典序比较起止，
  支持跨行声明范围。
- **用法数量分流**（`showUsagesPopup` 回调）：0 条 `setStatus("未找到用法")` 不弹窗；1 条
  `openItem` 直接跳转；多条 `m_usages->setItems` 并打开弹窗。**错误与空结果分流**：`result.ok`
  为假时 `emit errorOccurred` 并保留错误态，不折叠成「未找到」。
- **独立模型**：弹窗用 `m_usages`，不复用侧栏 `m_references`；键盘 Shift+F12 的 `findReferences()`
  与弹窗互不覆盖。
- **竞态与生命周期**：
  - `m_usagesGeneration` 独立代次，`dismissUsagesPopup()` 自增并 `cancelRequest(m_usagesRequestId)`；
    晚到的回调因代次不符被丢弃，不会重开弹窗；
  - `setContext`（切文档）/ `clearContext` 调 `dismissUsagesPopup()`，旧列表不残留；
  - `findReferencesAt` 把服务端请求 id 写回 `requestIdOut`（弹窗路径存 `m_usagesRequestId`，
    键盘路径传 `nullptr`）。
- **行文本**：`LocationModel::Item.lineText`，同文件（`path == m_path`）由当前文档按 `line` 切出，
  跨文件或越界行为空；`PreviewHtmlRole` 在 C++ 侧转义并 `<b>` 包裹匹配段（`escapeHtml` 提升到
  `location_model.h` 与签名帮助共用）。

## 4. QuickIdea：就地用法弹窗（QML）

### 4.1 OpenIDEA 能力与取舍

`UsagesPopup.tsx` 的能力清单及本次取舍：

| 上游能力 | 本次 | 理由 |
|---|---|---|
| 标题 `Usages of X · N found` | **采纳**（`用法（N）`） | — |
| 行：文件图标 + 路径:行号 + 代码预览 + 匹配高亮 | **采纳**（`previewHtml` + `<b>`） | — |
| ↑↓ / Enter / Esc | **采纳**（经编辑器键盘入口转交，见 §4.2） | — |
| 速度搜索（输入即过滤） | 不做 | 弹窗不抢焦点，输入应落在编辑器；需要时另开 issue |
| Show Preview 预览区 | 不做 | 侧栏导航面板已有列表视图 |
| Open in Find Window | 不做 | 无 Find 工具窗对应物 |
| UsageAccessFilter（读/写过滤） | 不做 | sidecar `lsp_references` 已返回 classified 但 UI 未消费 |
| 按文件分组 / note | 不做 | 就地弹窗以平铺为主，与 OpenIDEA 弹窗默认态一致 |

### 4.2 设计（`QuickIdeaUsagesPopup.qml`）

- **焦点策略**：弹窗**不抢编辑器焦点**（与补全/悬浮/CodeAction 弹层一致，
  `quickidea-acceptance.md` 的「弹层不抢焦点」约定）。
- **键位路由**：`QuickIdeaController::handleEditorKey` 在弹窗打开且无 Ctrl/Alt/Meta 时拦截：
  `↓` → `moveUsageSelection(+1)`、`↑` → `(-1)`、`Enter` → `activateUsageItem()`；`Esc` →
  `dismissUsagesPopup()`。其它按键不拦截（输入仍进编辑器）。
- **当前项与长列表**：`usagesCurrentRow` 由 C++ 持有并随 `usagesPopupChanged` 通知；QML 行以
  `row.index === nav.usagesCurrentRow` 高亮，`ListView.currentIndex` 同步并在变化时
  `positionViewAtIndex(currentIndex, Contain)`——键盘 ↑↓ 把选中项移出视口时自动滚动到可见。
  滚轮/拖动交互保留（`interactive` 默认 true）；弹窗高度封顶 344px（约 11 行），超出部分滚动浏览。
- **关闭路径**：Esc / 点击行（`openUsageItem`，先按值拷贝 Item 再 `dismiss`——模型清空后指针
  悬垂）/ 切文档均经 `dismissUsagesPopup()` 关闭并清空模型；1 条用法直接跳转、新查询返回错误
  或 0 条时，由 `showUsagesPopup` **入口处的 `closeUsagesPopup()`** 统一收起旧弹窗（键盘 F12
  命中 self-target 时旧列表不得残留）；打开时 `usagesCurrentRow` 复位为 0。
- **可见性**：`visible: nav.usagesPopupVisible && nav.usages.count > 0`——完全由 C++ 状态驱动
  （0/1 条时 C++ 不打开弹窗），QML 不反向通知关闭，避免自激。
- **空列表复位**：`closeUsagesPopup` 清空 `m_usages`，再次打开从第 0 行开始。

## 5. QuickIdea：悬浮触发 + 链接态

### 5.1 OpenIDEA 出处

- `hover.ts:206`：`hoverTooltip(hoverSource, { hoverTime: quickDocDelay })`（默认 500ms）；
- `hover.ts:143-147` `hoverYields`：主修饰键按住时普通文档弹窗让位给链接态；
- `hover.ts:227-247` `hoverYieldsToNavigation`：主修饰键按下时关闭已打开的文档弹窗；
- `navigation.ts:372-383` `probeNavigation`：以 `lsp_goto` 探测可导航性；
- `navigation.ts:329-357` `linkField`：下划线装饰 + `showTooltip`（`tr.docChanged → null`）；
- `markdown.ts:75-100` `declarationSummary`：首个 fenced code block（≤6 行，超出截断加 `…`），
  无围栏时回退首段（≤200 字符）。

### 5.2 设计

**调度在 C++**（`HoverController`，两个单发 `QTimer`：500ms / 150ms）。状态机维护两个
**正交状态**，各有明确的所有权：

| 状态 | 唯一写入者 | 含义 |
|---|---|---|
| `pointerInside` | `pointerMoved()` / `pointerLeft()` | 指针是否在编辑器内 |
| `modifierHeld` | `modifiersChanged(mods)`（键盘事件）/ `modifiersReset()`（窗口失活、显式 blur） | 主修饰键是否按住 |

`pointerLeft()`、`setContext`（切文档）、`clearContext`、`handleEdit` **只清可见态、pending
与计时器**，不碰 `modifierHeld`——按住 ⌘ 把指针移出再移回、切文档后按住 ⌘ 移动，都直接恢复
链接态，无需重按。

| 入口 | 来源 | 迁移 |
|---|---|---|
| `pointerMoved(offset)` | `HoverHandler.onPointChanged`（单 handler，接受任意修饰键） | `pointerInside=true`，更新 pending，按当前 `modifierHeld` 重启对应计时器 |
| `modifiersChanged(mods)` | **窗口级** `HoverController::eventFilter`（装在 `QQuickWindow` 上）捕获 `KeyPress`/`KeyRelease`；焦点在 FindBar/侧栏/菜单时同样收到 | `isNavigationGesture(mods)`（`navigation_modifiers.h`）→ `applyModifierHeld(held)`：进入链接态时停 500ms、清文档弹窗（`hover.ts:227`）、启 150ms；退出时停 150ms、清链接态、重启 500ms |
| `pointerLeft()` | `HoverHandler.onHoveredChanged(false)` | `pointerInside=false`，停两计时器，清悬浮与链接态可见部分；`modifierHeld` 保留 |
| `modifiersReset()` | `eventFilter` 的 `WindowDeactivate`；编辑器 `onActiveFocusChanged(false)` **不复位**（焦点切到侧栏时按 ⌘ 仍应生效） | `applyModifierHeld(false)` |

**修饰键必须由键盘事件显式推送**：Qt 的 `HoverHandler` 在指针静止、仅按/松修饰键时不产生
point 事件（Qt 6.12 qmltestrunner 实测）——这正是 OpenIDEA `navigationModifier.ts:17-37` 用
window 级 `keydown/keyup` 维护 `held`、`mousemove` 维护 `pointer` 的原因。本实现对齐该口径：
事件过滤器装在窗口上而非焦点 `EditorView` 的 `keyHandler` 上，覆盖焦点不在编辑器的场景；
窗口失活（Cmd+Tab / 切应用）时 `KeyRelease` 一定收不到，由 `WindowDeactivate` 复位。

**窗口失活语义**：`WindowDeactivate` 在 Cmd+Tab / 切应用时必然到达（Qt 窗口系统事件），
不依赖 QML `Window.active` 或 `activeFocusChanged`——后者在窗口失活时未必触发。

**Qt 修饰键事件语义修正**：Qt 对修饰键自身的 `KeyPress`，`event->modifiers()` **不含**该键；
对 `KeyRelease` 则**仍含**该键（与 JS `keyup.metaKey` 相反）。`eventFilter` 按被按下的键显式
`|= mask`（press）/ `&= ~mask`（release）后再推送。修饰键跟踪完全在窗口级过滤器内完成，
不依赖也不需要 QuickMirror 转发 `KeyRelease`。

**链接态**（`requestLinkAt(offset)`）：`lsp_goto(definition)` 非空即可导航 → 对
`wordStartOffset..wordEndOffset` 加下划线（`setMarkDecorations("nav-link", Underline)`，颜色与
`Theme.info` 同值：dark `#7ea8ff` / light `#3d63d1`），并行 `lsp_hover` 取 `declarationSummary`
作精简签名（≤6 行截断 + 首段 fallback）。

**失效规则**（对标 `linkField` `tr.docChanged → null`）：`setContext`（切文档）、`clearContext`、
`handleEdit`（文档编辑）、松开主修饰键、`pointerLeft`、`dismiss` 均 `clearLink()`；这些路径
清的是**可见态**，`modifierHeld` 保留（见上表所有权）。

**提示框 `navInfoPopup`**：锚定下划线起点上方；等宽字体，`WrapAnywhere` + `ElideRight`，
`maximumLineCount: 6`，宽度封顶 560，超出省略。

**普通悬浮弹窗**：`QuickIdeaHoverPopup` 保持 `Text.MarkdownText` 渲染完整原文（围栏代码块本身
即渲染为签名块，与 `renderMarkup` 一致）。`hoverSignature` 属性已删除（无 QML 消费方）。

## 6. QuickIdea：状态栏索引进度

### 6.1 OpenIDEA 出处

- `tasks.ts:77-86` `setIndexing`：索引作为后台任务，`message = "${files} files · ${symbols} symbols"`；
- `tasks.ts:30-32`：`SHOW_DELAY_MS = 500`（短任务不上状态栏）、`DONE_LINGER_MS = 600`；
- `StatusBar.tsx:89-141` `TaskStatus`：任务标题 + `ProgressBar` + 点击展开后台任务列表。

### 6.2 设计（`QuickIdeaStatusBar.qml` `indexChip`）

C++ 侧已有完整链路（`QuickIdeaController::handleEvent` 的 `indexState` 分支 → `m_indexing /
m_indexFiles / m_indexSymbols`；`refreshIndexStatus()`），**不改 C++**。

- **取舍**：不采用 `SHOW_DELAY_MS`/`DONE_LINGER_MS`——OpenIDEA 的索引是「结束后消失」的后台
  任务；QuickIdea 选择**完成后保留静态计数**（`N 文件 · N 符号`），因为索引完成后的规模本身是
  有用信息，且与独立仓库原型的状态栏行为一致。因此无需 500ms 延迟与 600ms 停留。
- `visible: width > 900 && projectOpen && (indexing || indexFiles > 0)`；
- **进度条**：48×3 轨道，索引中为 16px 滑块做 **ping-pong**（`SequentialAnimation on barX`：
  0→travel→0 各 900ms，`Easing.InOutQuad`）；`barX` 是独立属性，滑块 `x` 绑定
  `indexing ? barX : 0`，完成态 x 复位为 0 且宽度切到满格，不会停在中间偏移。动画 `running`
  绑定 `indexing && visible`，离屏不空转。
- 文案：索引中 `索引中 · N 文件 · N 符号`（`Theme.warn`）；完成 `N 文件 · N 符号`
  （`Theme.mutedForeground`）；点击 / Enter / Space → `refreshIndexStatus()`；`Accessible.name`
  随状态切换。

## 7. 验收

```sh
cd /Users/chenzhongrun/projects/dspo/Steer.app.worktrees/pr_quickidea_lsp_mouse_index
export QT_ROOT_DIR=/opt/homebrew/opt/qt          # 本机 Homebrew qt@6 6.12.1
cmake --preset macos && cmake --build build -j 8
QT_QPA_PLATFORM=offscreen ctest --test-dir build -R 'quickidea|quickmirror_editor'   # 4/4
QT_QPA_PLATFORM=offscreen STEER_SELFTEST=1 STEER_SELFTEST_QUICKIDEA=1 \
  QUICKIDEA_SIDECAR=<openidea-server 路径> ./build/Steer.app/Contents/MacOS/Steer    # 83 PASS
make lint                                                                          # 边界守卫 + qmllint + 卫生 + clang-format/tidy
```

自动化覆盖：`quickidea_navigation_test` 66 项 + QuickIdea selftest「悬浮状态机」QML 事件投递级 8 项。goto kind 分流（四种 kind 各发各的）、鼠标手势
判定（10 种按键/修饰组合）、self-target → 用法（含跨行 rangeContains、0/1/多条分流、declaration
不走此分支）、键盘 ↑↓ 回绕 / Enter / Esc、dismiss 后晚到响应不重开、切文档关闭、F12 覆盖旧
弹窗、references 错误不伪装成「未找到」、hover 链接态在编辑/切文档/松开修饰键后清除、松开修饰键
后普通悬浮自动重启、切文档后旧计时器不对新文档发起请求、非导航手势（⌘+Shift/Alt/对侧）不进入链接态。
selftest 的 QML 投递级用例（真 `QKeyEvent` 经 `QCoreApplication::sendEvent(window)` →
窗口级 `eventFilter`）证实：指针静止按主修饰键 → 文档弹窗让位且不再发悬浮请求；按住期间
500ms 计时器不触发；松开（`KeyRelease`）后 500ms 内重新发起悬浮请求；**焦点切到非编辑器控件**
后按/松主修饰键同样生效（窗口级跟踪）。该用例抓到了 C++ 单测覆盖不到的 Qt 修饰键事件语义
bug。C++ 单测另覆盖状态所有权：按住 ⌘ 移出再移回直接恢复链接态且不发普通悬浮请求、切文档后
按住 ⌘ 移动仍进入链接态、`modifiersReset` 退出链接态。

目视要点（打开一个 Rust 或 Go 项目，等待 LSP 就绪）：
1. 悬浮函数名 ≥500ms → 文档弹窗；按住 ⌘ 悬浮 → 下划线 + 精简签名（≤6 行）；松开 ⌘ 后文档弹窗自动恢复；编辑或切文件后下划线消失；
2. 中键点击调用处 → 光标移到点击处并跳到定义；中键点击定义本身 → 就地用法弹窗（↑↓ 高亮、
   Enter 跳转、Esc 关闭；唯一用法直接跳转）；
3. ⌘+左键与中键同效；中键 + 任意修饰键、左键无修饰键不导航；
4. 左键拖选、右键菜单、tab 拖拽、折叠标记、滚轮均不受影响；
5. 打开项目后状态栏出现「索引中 · N 文件 · N 符号」与往返滑块，完成后转为绿色满格条与静态计数。
