# QML JS / `property var` 模块迁移计划

本计划落实 [cpp-qml-engineering-spec.md](cpp-qml-engineering-spec.md) §3.4：

- QML 只保留布局、动画、简单属性绑定；业务逻辑进 C++ `Q_INVOKABLE` / 后端 controller 或独立 JS 模块（独立 JS 仅作迁移过渡）。
- QML 属性使用显式类型；`property var` 仅允许 Qt model delegate 的 `required property var modelData` 与动态 JSON 契约边界，且须在 `.qmllint.ini` / [qml-lint-exemptions.md](qml-lint-exemptions.md) 有据可查。
- 按模块逐个迁移，每个模块同时迁移其回归测试；不把新逻辑继续写进 QML JS。

## 基线盘点（2026-12-17，Phase 1 前）

- `Steer/**/*.qml`、`script/**/*.qml` 中 `property var` 约 230 处：除 29 处 `required property var modelData` 外，其余集中在 JSON 快照/注入契约（thinking 行模型、math/parse 树、动态菜单映射）与宿主 QML 控制器状态（`ShellStore`、`CanvasView`、`SelectionController` 等）。
- 约 200 个 QML 内嵌 JS 函数超过约 10 行，集中在宿主外壳、thinking 转录/选区、math/mermaid 解析。
- 独立 `.js` 模块 12 个：`GlyphTable.js`（生成数据）、`Highlight.js`、`MarkdownSplit.js`、`TranscriptStore.js`、`MockAgent.js`、`SuggestSources.js`、`mathml-parse.js`、`mermaid-parse.js`、`mermaid-layout.js`、`math/vendor/*`（KaTeX 包装/font metrics）。
- 当前进度（2026-12-18）：独立 `.js` 已迁 11 个（`MarkdownSplit.js`、`Highlight.js`、`SuggestSources.js`、`MockAgent.js`、`TranscriptStore.js`、`GlyphTable.js`→JSON、`math/vendor/metrics-lookup.js`、`math/vendor/fontMetrics.js`→JSON、`mathml-parse.js`、`mermaid-parse.js`、`mermaid-layout.js`），剩余 1 个（第三方 KaTeX vendor `katex-qml.js` 边界）。

## 分阶段推进

| 阶段 | 模块 / 文件 | 目标落点 | 验收 |
| --- | --- | --- | --- |
| Phase 1（已完成） | `Steer/BrowserUa.qml`、`Steer/Omnibox.qml`、`Steer/AttentionRegistry.qml`、`Steer/SheetRegistry.qml` | `src/backend/browser/BrowserUa.{h,cpp}`、`Omnibox.{h,cpp}`，`src/backend/host/AttentionRegistry.{h,cpp}`；`SheetRegistry.spec` 全部直连已有 C++ `AppRegistry.surfaceSpec` | ctest `browser` / `attention_registry`；原 `tests/qml/tst_BrowserUa.qml` / `tst_Omnibox.qml` 断言等义迁 C++；`selftest` EVENTS/STATUS 路径 |
| Phase 2a（独立 JS 纯逻辑，已完成） | `Steer/thinking/MarkdownSplit.js`、`Steer/thinking/Highlight.js`、`Steer/thinking/suggest/SuggestSources.js` | C++ QML 单例 `MarkdownSplit.{h,cpp}`、`hl/Highlight.{h,cpp}`、`suggest/SuggestSources.{h,cpp}`；已从 QML_FILES 与生产 QML import 删除 JS 入口 | ctest `markdown_split` / `suggest_sources` / `hl_test`（Highlight 断言并入）；`script/run-qml-tests.sh` 改用 `steer_qmltest_runner` 注册 C++ 单例；各 `script/*-shots.sh`（thinking/suggest/composer/annotate/fixa/fixc/editfork）默认 `QML_BIN=build/steer_qml_runner`（thinking/suggest 已实际跑通） |
| Phase 2b（浏览器壳收尾，已完成） | `Steer/WebSheet.qml`、`BrowserProfile.qml` | 导航目标归一到 `Omnibox.navigationTarget`；Chrome shim 名称/源码单一事实源迁 `BrowserUa.chromeShimName/Source`；WebEngine profile/script 对象装配留薄 QML | ctest `browser` 覆盖导航归一 + shim 参数；`qmllint` / `make lint` |
| Phase 3（thinking 控制器，进行中） | `TranscriptStore.js`、`ThinkingPort.qml`（mock）、`SelectionController.qml`、`annotate/*`、`ModelPicker.qml` | C++ 行模型/选区/补全 controller；动态行快照收敛为 Q_GADGET 或明确 JSON 契约边界。已完成子项：`ModelPicker.qml` 的 `formatTokens` 与 provider 分组/过滤迁 `ModelPickerLogic`；`MockAgent.js` 迁 `MockAgent` C++ 单例；`ThinkingPort.qml` mock 后端迁 `ThinkingPort` C++ 单例；`QuoteComposer.qml` 载荷构建/同步/发送守卫迁 `QuoteComposerLogic`；`TranscriptStore.js` 归约器迁 C++ `TranscriptStore` + `TranscriptRowModel`；`SelectionController.qml` 选区控制器整体迁 C++ `SelectionController`；`ContainerDrain.qml` 终止编排迁 C++ `ContainerDrain`；`HostNotifier.qml` 通知策略迁 C++ `HostNotifier`；`SheetLifecycle.qml` 终止契约迁 C++ `SheetLifecycle`；`Sidebar.qml` 行集构建/过滤/排序迁 C++ `SidebarLogic`；`CanvasView.qml` 几何/拖拽落点/sheet 投影迁 C++ `CanvasGeometry`；math 字体度量查找与数据迁 C++ `MathMetrics`（vendor 仅留 KaTeX JS）；MathML 解析/规范化/间距迁 C++ `MathMl`；mermaid flowchart 解析迁 C++ `MermaidParse`；mermaid 分层布局/路由/标签避碰迁 C++ `MermaidLayout`；`ShellStore.qml` 布局持久化投影/载荷构建迁 C++ `LayoutLogic`；`ShellStore.qml` 计数/容器活态聚合与 openSheets 目标集合规划迁 C++ `ShellDeriveLogic`；`ShellStore.qml` `adoptLayout` v1 装载/nid 重铸/描述符归一迁 C++ `LayoutLogic`；`sheetShownInActiveCanvas`/`attentionBadgeCount` 树可见性派生、toast 行归一/通知对账、频道事件解析/待投通知队列/焦点定位与 `splitNode`/`takeTab`/`appendSheet`/`insertSheetAt`/`removeEmptyGroupIn`/`retainTabOnly`/`setSplitSizes` 树结构变更与 `syncActiveNodeNid`/`markParked`/`projectContainerIds`/`subsessionSegmentOk`/框架事件分发/描述符归一合成登记规划/描述符表更新/树节点定位与 `walkTree` 查询/状态行规划/项目移除与归档清算/归档行构建/退出与项目 sheet 收集/活动心跳节流/注意力 toast 修剪/appendSheetOrRoot 落点/初始容器布局/布局快照与旧版 panels 装载/恢复门解除/非 session sheetId 序号铸号/容器 kind 计数/kind 元数据查询/`kindSpecs` manifest 聚合属性与 `collectSheetsOf` 复用容器收集/持久化输入裁决/布局内存快照/adoptLayout 结果落地/频道来源登记注销 map 更新/`performDrop` 落子编排/注意力 toast 计划与 host toast action 映射更新/状态计数写回与活动心跳触达计划/注意力与系统通知对账编排/句柄标题写回与描述符参数更新的归属解析纯 glue 迁 C++ `ShellDeriveLogic`；`CanvasView.qml` 移除未使用 `snap`、冗余 `nodeX/Y/W/H` 与 `setOverride`/`overrideFor`/`commitSplitSizes` 包装（迁 `CanvasGeometry`）；`CanvasView.qml` 几何/拖拽落点/sheet 投影迁 C++ `CanvasGeometry`；math 字体度量查找与数据迁 C++ `MathMetrics`（vendor 仅留 KaTeX JS）；MathML 解析/规范化/间距迁 C++ `MathMl`；mermaid flowchart 解析迁 C++ `MermaidParse`；mermaid 分层布局/路由/标签避碰迁 C++ `MermaidLayout`；`ShellStore.qml` 布局持久化投影/载荷构建迁 C++ `LayoutLogic`；`ShellStore.qml` 计数/容器活态聚合与 openSheets 目标集合规划迁 C++ `ShellDeriveLogic`；`ShellStore.qml` `adoptLayout` v1 装载/nid 重铸/描述符归一迁 C++ `LayoutLogic`；`sheetShownInActiveCanvas`/`attentionBadgeCount` 树可见性派生、toast 行归一/通知对账、频道事件解析/待投通知队列/焦点定位与 `splitNode`/`takeTab`/`appendSheet`/`insertSheetAt`/`removeEmptyGroupIn`/`retainTabOnly`/`setSplitSizes` 树结构变更与 `syncActiveNodeNid`/`markParked`/`projectContainerIds`/`subsessionSegmentOk`/框架事件分发/描述符归一合成登记规划/描述符表更新/树节点定位与 `walkTree` 查询/状态行规划/项目移除与归档清算/归档行构建/退出与项目 sheet 收集/活动心跳节流/注意力 toast 修剪/appendSheetOrRoot 落点/初始容器布局/布局快照与旧版 panels 装载/恢复门解除/非 session sheetId 序号铸号/容器 kind 计数/kind 元数据查询/`kindSpecs` manifest 聚合属性与 `collectSheetsOf` 复用容器收集/持久化输入裁决/布局内存快照/adoptLayout 结果落地/频道来源登记注销 map 更新/`performDrop` 落子编排/注意力 toast 计划与 host toast action 映射更新/状态计数写回与活动心跳触达计划/注意力与系统通知对账编排/句柄标题写回与描述符参数更新的归属解析纯 glue 迁 C++ `ShellDeriveLogic`；`CanvasView.qml` 移除未使用 `snap`、冗余 `nodeX/Y/W/H` 与 `setOverride`/`overrideFor`/`commitSplitSizes` 包装（迁 `CanvasGeometry`） | `model_picker_logic` / `mock_agent` / `thinking_port` / `quote_composer_logic` / `transcript_store` + `tst_TranscriptView`、`tst_AnnotateSelection`、`tst_Wave3H`、`tst_TurnNavigator` |
| Phase 4（宿主外壳） | `ShellStore.qml`、`Sidebar.qml`、`CanvasView.qml`、`ContainerDrain.qml`、`SheetLifecycle.qml`、`HostNotifier.qml`、`AttentionRegistry.qml` | `src/backend/host/` C++ 状态机/模型；QML 只留视图与简单绑定；动态字典改 `Q_PROPERTY` typed 类型 | `selftest` 全组 + `qmllint` + `tests/qml` |
| Phase 5（math / mermaid） | `Steer/thinking/math/*`、`mermaid/*`、`mathml-parse.js`、`mermaid-*.js`、vendor JS | 第三方 KaTeX vendor 保持 qrc/vendor 边界；自研 parser/layout 迁 C++ 或收口独立模块；math 节点与布局模型 typed | `math_doc`、`hl_test`、`mathvisual`/`render2` 台架、`qmllint` |

## 每个模块的交付清单

1. 删除对应 QML 内 JS 函数 / 独立 `.js` 引用（生产 QML 不再 `import "*.js"` 或内嵌业务函数）。
2. C++ 类型遵循 `QML_ELEMENT`/`QML_SINGLETON` 与 `boundary/qt_ownership.h`（`createQt`）纪律；仅暴露 typed `Q_PROPERTY` 与 `Q_INVOKABLE`。
3. 更新 `CMakeLists.txt` 的 `SOURCES` / `QML_FILES` / 相关 bench 目标；同步 `tests/qml` 或迁为 C++ ctest 用例。
4. `qmllint`（`script/lint.sh` / `.qmllint.ini` 不放松）、`make lint`、C++ `-Werror` 构建、相关 ctest/台架通过。
5. 若仍需保留动态 JSON 契约边界 `property var`，更新 `docs/qml-lint-exemptions.md` 的逐条理由与计数。
6. qmltestrunner / `qml` CLI 无法注册 C++ QML 类型时，用 `tests/support/steer_qmltest_runner_main.cpp` / `tests/support/steer_qml_runner_main.cpp`（`steer_qml_runner_types.h` 统一登记）承载，禁止复制生产逻辑做测试垫片。

## 验证命令

```sh
cmake --build build -j 8
ctest --test-dir build --output-on-failure -j 4
make lint
# 相关台架（按模块）：script/ts-shots.sh / script/thinking-shots.sh / script/render2-shots.sh 等
```


最终边界审计与全目标验收记录见 [`qml-migration-audit.md`](qml-migration-audit.md)。
