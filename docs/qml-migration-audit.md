# QML/JS 重构最终边界审计

日期：2026-12-19

## 结论

- Phase 1 / Phase 2a / Phase 2b：完成。
- Phase 3（thinking 控制器）：核心业务逻辑已迁 C++（`TranscriptStore`/`TranscriptRowModel`、`SelectionController`、`MockAgent`、`ThinkingPort`、`QuoteComposerLogic`、`ModelPickerLogic`、`Sidecar`/`Host` 相关控制器等）。
- Phase 4（宿主外壳）：`ShellStore.qml` 的树操作、布局装载/保存、持久化、计数/活态聚合、项目/容器/归档、通知/toast、事件/频道、子代理页签与实例化编排已迁 C++（`ShellDeriveLogic`、`LayoutLogic`、`CanvasGeometry`、`AttentionRegistry`、`HostNotifier`、`Drain`/`Lifecycle` 等）；`SidebarLogic`/`SheetLifecycle` 等已有 C++ 单例承接业务。
- Phase 5（math / mermaid）：解析、布局、路由、字体度量与渲染数据迁 C++（`MathMl`、`MathMetrics`、`MermaidParse`、`MermaidLayout`、`GlyphTable`）；仅保留第三方 KaTeX vendor 边界。
- 独立 `.js` 仅剩 `Steer/thinking/math/vendor/katex-qml.js`（第三方 vendor qrc 边界，不拷贝/不改写）。

## 当前审计指标

| 文件 | 行数 | QML 函数数 | >10 行函数 | 结论 |
| --- | ---: | ---: | ---: | --- |
| `Steer/ShellStore.qml` | 874 | 92 | 2 | `ensureSheet`（Component 工厂）与 `confirmProjectRemoval`（drain + qsTr 回调）保留为 QML 边界；其余为薄入口/属性/信号/Connections/Timer |
| `Steer/CanvasView.qml` | 202 | 8 | 0 | 全部为有意的 QML 依赖跟踪包装或交互薄包装 |
| `Steer/Main.qml` | 571 | 4 | 0 | 全部为窗口/托盘视图粘合 |
| `Steer/SelfTest.qml` | 645 | 120 | 7 | 仅测试夹具/探针，不属生产逻辑；7 个长函数为 JSON 状态探针构造 |

## 明确的 QML 边界

### 1. `Steer/ShellStore.qml`

- `ensureSheet` 保留在 QML：需要通过 `handleComp` / `lifecycleComp` 的 `Component.createObject` 创建 `SheetHandle` / `SheetLifecycle` 对象并把 JS 对象表写回属性；对象创建与属性所有权是 QML 视图边界。
- `confirmProjectRemoval` 保留在 QML：需要 `drain.start(...)` 接收 QML 回调闭包以及 `qsTr` 文案上下文；实际软删除/归档/状态清算在 `finalizeProjectRemovalState` C++。
- 其余函数均为 `ShellDeriveLogic` / `LayoutLogic` / `Workspaces` 单例的薄调用（含 `instantiate`、`openBrowserWithUrl`、`openSubsessionSheet`、`splitWithNew`、`createContainerWithPage`、`persistContainer`、`loadLayout`、`adoptLayout`、`openContainer`、`finalizeArchive`、`applyState`、`removeProject`、`focusSheet`、`syncOpenSheets`、`updateCounts`、`updateStatusCounts`、`showHostToast`、`dismissHostToast` 等）。
- `property var` 动态对象字典（`activeMap`、`sheets/layouts/sheetHandles/sheetContainer/parkedOrder/pendingNotices/channelSourceMap/hostToastActions/activityTouchAt/activityTouchStamp/pendingProjectRemoval` 等）是 QML 运行时 JS 契约边界，逐条理由见 `docs/qml-lint-exemptions.md`；业务计算已移至 C++。

### 2. `Steer/CanvasView.qml`

剩余 8 个函数全部是有意边界：

- 依赖跟踪包装：`nodeGeom`、`childGeom`、`sizesFor`、`tabWidthFor`、`computeDrop`、`projectionFor`。这些函数在 QML 侧显式读取 `root`、`sizeOverrides`、`width`、`height`、`sepDragging`、`dpr`、`snapUnit`、`Theme.*`、`ShellStore.*` 等，再委托 `CanvasGeometry`；C++ 属性读取不会注册 QML 绑定依赖，直接内联会丢失几何/投影绑定刷新。
- 交互薄包装：`performDrop`（委托 C++ 并清拖拽状态）与 `clearDrag`（重置 `drag`/`dropSpec`/`dragPos` 三个 QML 属性）。
- 已移除的旧包装：`snap`、`nodeX/nodeY/nodeW/nodeH`、`setOverride`/`overrideFor`/`commitSplitSizes`（改由 `CanvasGeometry` 提供或调用方直接使用 `nodeGeom`）。

### 3. `Steer/Main.qml`

剩余 4 个函数全部是窗口/托盘视图粘合，不含业务状态：

- `openDevSurface`：开发菜单触发后按是否有活动容器选择 `ShellStore.instantiate` / `createContainerWithPage`；
- `toggleMaximize`：窗口 `showNormal`/`showMaximized`；
- 托盘 `showWindow`、`onTrayMessageRequested`：系统托盘显示与消息气泡。

### 4. `Steer/SelfTest.qml`

- 仅自检夹具/探针桥，不参与生产逻辑，不属于待迁移产品代码。
- 120 个函数主要是对 `ShellStore` / `SelfTest` 的探针转发和夹具构造；7 个超过 10 行的函数是 `statusProbeJson`、`setupTerminalContainer`、`sheetChannelIdsJson`、`hostToastsJson`、`showHostToast`、`walk`、`containerStatusJson` 等测试快照构造，保留在 QML 以便自检直接驱动真实 QML 视图树。

### 5. 第三方 JS vendor

- `Steer/thinking/math/vendor/katex-qml.js` 为 KaTeX 第三方 vendor 边界，按 License/vendor 纪律保留，不纳入自研逻辑迁移。

## 最终验收命令

在最终提交对应的独立 worktree 中执行：

```sh
make lint
./build/Steer.app/Contents/MacOS/Steer   # STEER_SELFTEST=1，base / EVENTS / BADGE / NOTIFY / RESTORE 五组
sh script/run-qml-tests.sh
ctest --test-dir build --output-on-failure -R ime_guards_qmltest
```

验收结果：上述门禁全部通过；`script/run-qml-tests.sh` 为 `201 passed, 0 failed`；五组 selftest 均为 `SELFTEST OK`；`ime_guards_qmltest` 100% 通过。
