# Steer

基于 QML / Qt Quick / Qt WebEngine 的跨端桌面应用，目标平台：macOS、Linux、Windows 11。

## 技术栈与许可

- Qt 6（LGPL v3 开源授权，动态链接使用；禁止引入 GPL v3 传染性模块，如 GPL-only 的 Qt Charts / Qt Data Visualization 等）
- Qt WebEngine 内嵌 Chromium（LGPL v3 + Chromium 各自许可），分发时需按 LGPL 要求提供许可文本与重链接说明

## 开发环境（macOS）

```sh
brew install qt ninja cmake
```

## 构建

```sh
make dev        # 增量构建并直接运行开发态应用（首次会自动 configure）
```

或手动：

```sh
cmake -B build -G Ninja
cmake --build build
```

## 运行

```sh
open build/Steer.app        # macOS bundle
# 或
./build/Steer.app/Contents/MacOS/Steer
```

## 目录结构

```
CMakeLists.txt      构建入口
src/main.cpp        应用入口（QuickStyle Basic + QtWebEngineQuick 初始化）
src/backend/        C++ 后端：Workspaces 读取 ~/.steer 持久化业务数据
                    （registry.json 容器 + projects.json 项目/membership + layouts 布局）
Steer/              QML 模块（目录镜像 URI，qt_add_qml_module 规范）
Steer/Main.qml      无边框窗口外壳（红绿灯 / 手动拖动与边缘缩放 / 侧栏开关）
Steer/Theme.qml     语义 token（浅/深两套，来自 Zu 设计系统）
Steer/ShellStore.qml 工作台数据与布局操作（dock 树：tabs/split 递归节点；页签
                    拖拽重排与四向停靠；activeMap 分离保滑动动画）
Steer/SheetRegistry.qml  sheet 内容物注册表：qml 原生 / web / wasm 三类承载
Steer/SheetHost.qml   sheet body 持久层：body 按 sheetId 常驻、画布只是投影
                    （切容器/切页签不销毁 body——Web 页后台保活不重载）
Steer/HelloSheet.qml  Hello World 占位（原生）
Steer/WebSheet.qml    WebEngine 承载（web/wasm 通道）
Steer/TitleBar.qml    40pt 顶栏
Steer/Sidebar.qml     项目/容器侧栏（真实数据、分组、搜索、拖拽调宽）
Steer/Sidebar*.qml    侧栏委托：项目头 / 容器行 / 搜索行
Steer/CanvasView.qml  画布：dock 树扁平化渲染、分隔柄、四向落点、空态
Steer/LayoutNodeSplit.qml  split 节点的子节点与分隔柄渲染（已并入 CanvasView）
Steer/CanvasDragOverlay.qml  页签拖拽覆盖层（幽灵与落点指示）
Steer/TabGroup.qml    页签组：胶囊轨道 + 浮起药丸 + 关闭/加号/缩放/拖拽/右键菜单
Steer/StartPage.qml   起始页（tile 实例化 sheet）
script/lint.sh       qmllint 全量检查（make lint）
```

## 架构约定

- 业务逻辑（状态文件读取）在 C++（`src/backend`，QML_ELEMENT/QML_SINGLETON 注册）；
  QML 只负责状态编排与表现。侧栏项目/容器是 ~/.steer 里的业务模型对象
  （projects.json + registry.json + membership），不是「打开过的目录」；
  本次迭代只读，新建/归档容器的写回留待接线阶段。
- sheet 内容物经 `SheetRegistry` 抽象：`qml`（原生）、`web`（Qt WebEngine 页面）、
  `wasm`（WebEngine 承载 wasm 宿主，与 web 同通道）——后续接真实面板时只改注册表。
- sheet body 归注册表所有、按 sheetId 常驻于 SheetHost 扁平层（LRU 4 个搁置画布）；
  画布只是投影。Web 页 url 命令式管理，`newWindowRequested` 回本视图打开。
- 无边框窗口的拖动/缩放为手动实现（QQuickWindow 未暴露 startSystemMove/Resize，
  且 macOS frameless 下系统拖动不可靠）。
- 环境变量 `STEER_STATE_ROOT` 可指定状态根目录，缺省 `~/.steer`。
- QML 全量通过 `make lint`（qmllint 零告警；委托均用 `pragma ComponentBehavior: Bound`
  + required property，颜色/文案走 Theme token 与 qsTr）。
