pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
// as Labs：Menu/MenuItem 与 QtQuick.Controls 同名，限定命名空间避免类型歧义
import Qt.labs.platform as Labs

// Zu 外壳：全窗 sidebar 底色，顶栏与侧栏同材质，内容区是内嵌白色圆角卡片
ApplicationWindow {
    id: appWin

    width: 1200
    height: 800
    minimumWidth: 900
    minimumHeight: 600
    title: "Steer"
    color: Theme.sidebar
    flags: Qt.Window | Qt.FramelessWindowHint

    // macOS 判定。Qt 6.12 的 Qt.platform.os 在 macOS 上的值是 "osx"（实测 cocoa /
    // offscreen 均如此，bench 的 QuickMirror.Editor 垫片同用 "osx"）；曾写成 === "macos"
    // 恒假，原生应用菜单（About/设置）从未创建、mac 上全靠托盘兜底。两个拼写都认，
    // Qt 哪天改成 "macos" 也不受影响。开发菜单（STEER_DEV_MENU）要落原生菜单栏，
    // 必须先把这扇门修好
    readonly property bool isMac: Qt.platform.os === "osx" || Qt.platform.os === "macos"

    // JetBrains Mono faces behind Theme.monoFont, registered app-wide at
    // startup — shell code surfaces resolve the family before any terminal
    // exists (the native TerminalFont registration is lazy, terminal-scoped).
    FontLoader { source: "qrc:/steer/fonts/jetbrains-mono/JetBrainsMono-Regular.ttf" }
    FontLoader { source: "qrc:/steer/fonts/jetbrains-mono/JetBrainsMono-Bold.ttf" }
    // Piano 对话面字体与 pi-app 一致：Geist（无衬线）+ Geist Mono（等宽，PianoTokens.mono），
    // woff2 随 pi-app dist 入 qrc。QML 壳其余部分仍是 JetBrains Mono。
    FontLoader { source: "qrc:/steer/pi-app/geist-latin-wght-normal.woff2" }
    // Piano 等宽 Geist Mono（与 pi-app 同款；PianoTokens.mono）
    FontLoader { source: "qrc:/steer/pi-app/geist-mono-latin-wght-normal.woff2" }

    // 非 macOS 且托盘缺失（Linux 无 appindicator）时的兜底应用菜单栏：
    // File 菜单首项 About（manox 非 mac 菜单栏同形）。托盘在位时整行隐藏，
    // 主窗零额外 UI；macOS 走原生应用菜单 About 角色项，不双摆
    menuBar: MenuBar {
        visible: !appWin.isMac && !tray.available
        StyledMenu {
            title: qsTr("文件")
            StyledMenuItem {
                text: qsTr("关于 Steer")
                onTriggered: ShellStore.aboutOpen = true
            }
            StyledMenuItem {
                text: qsTr("设置…")
                onTriggered: ShellStore.settingsOpen = true
            }
            StyledMenuSeparator {}
            StyledMenuItem {
                text: qsTr("退出 Steer")
                onTriggered: appWin.close()
            }
        }
        // 开发菜单（非 mac 兜底形态；macOS 原生菜单栏见下方 Labs.MenuBar）：项为
        // AppRegistry.devSurfaces（manifest runtime.devOnly 的应用 surface），触发
        // 即开页签。Controls 的 Menu 收 Repeater 生成的条目，声明式即可
        StyledMenu {
            // 自检探针（与 mac 原生菜单的 objectName 区分：两者在本机可能同时存在）
            objectName: "devMenuControls"
            title: qsTr("开发")
            visible: appWin.devMenuShown
            Repeater {
                model: appWin.devSurfaces
                StyledMenuItem {
                    required property var modelData
                    text: modelData.title
                    onTriggered: appWin.openDevSurface(modelData.kind)
                }
            }
        }
    }

    // ---- 开发态入口（issues-1210 issue_2 §5「仅开发态」）----
    // 门：AppRegistry.devMenu（env STEER_DEV_MENU=1，release 用户不见）；项：
    // AppRegistry.devSurfaces（仅 devOnly 应用）。启动后静态，
    // 缓存一次供两处菜单绑定；无 devOnly 应用时菜单整体不现（空菜单是噪声）
    readonly property var devSurfaces: AppRegistry.devSurfaces()
    readonly property bool devMenuShown: AppRegistry.devMenu && devSurfaces.length > 0
    // 开页签的落点：有活动容器时在其活动组追加（与常规「新建」同路）；无活动
    // 容器（首次启动、全归档）先铸一个——instantiate 需要归属容器
    function openDevSurface(kind) {
        if (ShellStore.activeContainerId === "")
            ShellStore.createContainerWithPage("", kind)
        else
            ShellStore.instantiate(kind, ShellStore.activeNodeNid)
    }

    function toggleMaximize() {
        if (visibility === Window.Maximized)
            showNormal()
        else
            showMaximized()
    }

    // 关窗前先走 quit 终止 drain（在跑时询问用户），settled 后落盘并放行关窗。
    // Cmd+Q 与程序性退出由 main.cpp 的 aboutToQuit 直调 flushPersist 兜底，
    // 后端 stdin-EOF 的 disposeAll 亦优雅释放（宽限落在 2s 等待窗口内）
    property bool quitConfirmed: false
    onClosing: function(close) {
        if (quitConfirmed)
            return
        close.accepted = false
        ShellStore.prepareQuit(function() {
            appWin.quitConfirmed = true
            ShellStore.flushPersist()
            appWin.close()
        })
    }

    // ---- 首帧采样与 show 前预热（P2 收尾 F，真机数据驱动）----
    // 探针：`Steer firstframe-probe` 启用时记录前 40 个 frameSwapped 时间戳，
    // 输出 FIRSTFRAME JSON（首帧时延 ttf、帧间隔 max/p95）后自动退出——
    // prewarm 候选真机对照采样用；常规启动零开销（一次 indexOf）。静止窗口
    // 只 swap 落定的一两帧，探不完首显尖刺——0 尺寸矩形旋转动画强制前 ~1s
    // 持续出帧。
    // 预热候选 B'：窗口先以 opacity 0 显示（macOS alphaMask 0，用户不可见），
    // 完整真实渲染路径出首帧（创建 scenegraph、编译 RHI 管线、上传字形图集
    // ——把首显尖刺的渲染期工作前移到可见之前），首帧 swap 后恢复不透明。
    // grabWindow() 离屏预热候选被证伪：ApplicationWindow 未向 QML 暴露该方法
    // （TypeError: not a function）。基线对照以 `no-prewarm` 旁路。
    readonly property bool firstFrameProbe: Qt.application.arguments.indexOf("firstframe-probe") >= 0
    readonly property bool prewarmBeforeShow: Qt.application.arguments.indexOf("no-prewarm") < 0
    property bool warmed: false
    property real _probeT0: 0
    property var _frameTimes: []
    visible: warmed || prewarmBeforeShow
    // opacity 0 期间窗口完整渲染但不可见；首帧 swap 翻正。兜底：1.5s 无 swap
    // 也翻正（渲染管线异常时绝不吞启动）
    opacity: prewarmBeforeShow && !warmed ? 0 : 1
    Behavior on opacity { NumberAnimation { duration: 120 } }

    // 宿主外观权威（settings.json host.appearance → Theme.dark；system 档
    // 监听操作系统配色）——先于内容子件创建，首帧即落定深浅
    AppearanceController {
        id: appearance
    }

    // 主窗活跃态回写 store：宿主 toast 的「可见 + 活跃」聚焦页短路
    //（issues-1207 issue_7，与 WebAppSheet.visibleActive 同口径）
    Binding {
        target: ShellStore
        property: "windowActive"
        value: appWin.active
    }

    Rectangle {
        width: 0
        height: 0
        visible: appWin.firstFrameProbe
        RotationAnimation on rotation {
            from: 0
            to: 360
            duration: 1000
            loops: 1
            running: appWin.firstFrameProbe && appWin._frameTimes.length < 40
        }
    }

    Timer {
        id: prewarmGuard
        interval: 1500
        onTriggered: appWin.warmed = true
    }

    Component.onCompleted: {
        UpdateController.startAutoCheck()
        // Piano 预热：应用启动即拉起 piano sidecar 并刷新目录/会话列表（不等用户
        // 打开 Piano sheet 才懒启动，避免恢复 attach 与懒启动抢跑）
        PianoLink.warmUp()
        _probeT0 = Date.now()
        if (!prewarmBeforeShow) {
            console.log("PREWARM bypassed (baseline)")
            warmed = true
            return
        }
        console.log("PREWARM opacity-0 warm frame start", Date.now() - _probeT0, "ms")
        prewarmGuard.restart()
    }

    onFrameSwapped: {
        if (prewarmBeforeShow && !warmed) {
            console.log("PREWARM warm frame done", Date.now() - _probeT0, "ms")
            warmed = true
        }
        if (!firstFrameProbe)
            return
        const times = _frameTimes
        times.push(Date.now())
        if (times.length < 40)
            return
        const ttf = times[0] - _probeT0
        const deltas = []
        for (let i = 1; i < times.length; i++)
            deltas.push(times[i] - times[i - 1])
        const sorted = deltas.slice().sort(function(a, b) { return a - b })
        const max = sorted[sorted.length - 1]
        const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
        console.log("FIRSTFRAME " + JSON.stringify({
            ttf: ttf, maxDelta: max, p95Delta: p95, frames: times.length,
            prewarm: prewarmBeforeShow
        }))
        _frameTimes = []
        Qt.quit()
    }

    Shortcut {
        // Ctrl+N 是 shell emacs 模式 next-line：macOS 只留 ⌘N（物理 ⌃N 进终端）；
        // Linux/Win 终端聚焦时整条让路（Ctrl+N / Super+N 都是终端常用键），
        // 其余场合照旧开新建项目
        sequences: appWin.isMac ? ["Meta+N"] : ["Ctrl+N", "Meta+N"]
        enabled: appWin.isMac || !ShellStore.terminalInputFocused
        onActivated: ShellStore.projectDialogOpen = true
    }

    // ---- macOS 应用菜单「关于 Steer」 ----
    // 仅 macOS 创建。原生集成走 Qt.labs.platform（本项目托盘同款 import）：
    // AboutRole 项由系统合入应用菜单（标题自动取 bundle 名「About Steer」）。
    // 不用 Qt Quick Controls MenuBar——它自 Qt 6.8 起 macOS 上虽是原生渲染，
    // 但没有 role API，项进不了应用菜单。探针实证（QCocoaMenuBar 后端）：
    // AboutRole 项落应用菜单顶部，只含该顶的父菜单被系统整根隐藏，无空菜单残影。
    // MenuBar 继承 QtObject（无 visible 门控），条件创建用 Loader。
    Loader {
        active: appWin.isMac
        sourceComponent: Labs.MenuBar {
            Labs.Menu {
                title: qsTr("Steer")
                Labs.MenuItem {
                    role: Labs.MenuItem.AboutRole
                    text: qsTr("关于 Steer")
                    onTriggered: ShellStore.aboutOpen = true
                }
                // PreferencesRole 由系统合入应用菜单「设置…」位（macOS 惯例 ⌘,）
                Labs.MenuItem {
                    role: Labs.MenuItem.PreferencesRole
                    text: qsTr("设置…")
                    onTriggered: ShellStore.settingsOpen = true
                }
            }
            // 开发菜单（macOS 原生菜单栏形态）。Qt.labs.platform 的 Menu 是
            // QObject 系（items 只收 MenuItem，默认属性 data 只在完成时扫一遍），
            // 容不下 Repeater/Instantiator 声明式生成——devSurfaces 启动后静态，
            // 完成时按声明序铸条目 addItem 即可。条目模板作显式属性声明
            //（ContainerDrain.connComp 同款），不落进 Menu 的 data
            Labs.Menu {
                id: devMenu

                // 自检探针
                objectName: "devMenu"
                title: qsTr("开发")
                visible: appWin.devMenuShown

                property Component itemComp: Component {
                    Labs.MenuItem {
                        property string kind: ""
                        onTriggered: appWin.openDevSurface(kind)
                    }
                }

                Component.onCompleted: {
                    const surfaces = appWin.devSurfaces
                    for (let i = 0; i < surfaces.length; i++) {
                        const item = devMenu.itemComp.createObject(devMenu, {
                            text: surfaces[i].title, kind: surfaces[i].kind
                        })
                        devMenu.addItem(item)
                    }
                }
            }
        }
    }

    // ---- 品牌 tray（Qt.labs.platform）----
    // icon.mask 让 macOS 按 template image 处理（只用 alpha 通道、系统按浅色/深色
    // 菜单栏着色）。
    // 行为：macOS 单击图标弹菜单（Trigger 不发）；Win/Linux 左键
    // 唤起主窗（只 show/raise，绝不 hide）。菜单退出走 appWin.close()，与关窗
    // 按钮同一条 prepareQuit 优雅退出路径。
    // 无 tray 的平台（如自检的 offscreen）available=false 不显示，自检照旧。
    Labs.SystemTrayIcon {
        id: tray

        visible: available
        tooltip: "Steer"
        icon.mask: true
        icon.source: "qrc:/steer/brand/tray-icon.png"

        function showWindow() {
            appWin.show()
            appWin.raise()
            appWin.requestActivate()
        }

        onActivated: function(reason) {
            if (reason === Labs.SystemTrayIcon.Trigger)
                showWindow()
        }

        menu: Labs.Menu {
            Labs.MenuItem {
                text: qsTr("显示 Steer")
                onTriggered: tray.showWindow()
            }
            Labs.MenuSeparator {}
            // About 低频：只走系统级面（macOS 应用菜单 / 托盘菜单），不进主窗
            // 内容与侧栏；非 macOS 托盘缺失时由下方菜单栏兜底
            Labs.MenuItem {
                text: qsTr("关于 Steer")
                visible: !appWin.isMac
                onTriggered: ShellStore.aboutOpen = true
            }
            Labs.MenuItem {
                text: qsTr("设置…")
                visible: !appWin.isMac
                onTriggered: ShellStore.settingsOpen = true
            }
            Labs.MenuItem {
                text: qsTr("退出 Steer")
                onTriggered: appWin.close()
            }
        }

    }

    // 终端 OSC 9/777 桌面通知（TerminalSheet → ShellStore → 这里，
    // §4.7 parity）：品牌 tray 气泡，跨平台最小实现（macOS 原生通知中心
    // 接驳为已记录缺口）。无托盘平台（offscreen 自检）available=false
    // 直接跳过，showMessage 是 no-op 安全
    Connections {
        target: ShellStore
        function onTrayMessageRequested(title, body) {
            if (tray.available)
                tray.showMessage(title, body)
        }
    }

    // ---- 全窗底色（sidebar） ----
    Rectangle {
        anchors.fill: parent
        color: Theme.sidebar
    }

    TitleBar {
        id: titleBar
        anchors.top: parent.top
        anchors.left: parent.left
        anchors.right: parent.right
        win: appWin
    }

    Item {
        id: body

        anchors.top: titleBar.bottom
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom

        Sidebar {
            id: sidebar
            visible: ShellStore.sidebarVisible
            // 落点归整到设备网格：画布原点 = 边距 + 侧栏宽，分数 dpr 下
            // 任意整数宽会让整卡漂在半像素上（祖先链闭环）；拖拽期间保持
            // 原始整数跟手，松手归整——与分隔柄同款分工
            width: sidebarHandle.pressed ? ShellStore.sidebarWidth
                                         : PixelGrid.snap(ShellStore.sidebarWidth)
            anchors.top: parent.top
            anchors.bottom: parent.bottom
            anchors.left: parent.left
            // leftMargin 必须配套 anchors.left，否则整个被忽略（上轮即栽在这里）
            anchors.leftMargin: Theme.space5
            anchors.bottomMargin: Theme.space5
        }

        // 侧栏与卡片之间的 10pt 槽：拖拽手柄所在
        Item {
            id: gutter
            // 隐藏路径画布原点 = 柄宽：snap(10) 保设备网格（1.25/1.75 下
            // 12px，与右缘 10pt 差 2px 不可察）；显示路径 = 20 + 吸附侧栏宽
            width: sidebar.visible ? 10 : PixelGrid.snap(10)
            anchors.top: parent.top
            anchors.bottom: parent.bottom
            anchors.left: sidebar.visible ? sidebar.right : parent.left

            MouseArea {
                id: sidebarHandle
                visible: ShellStore.sidebarVisible
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.SizeHorCursor

                Rectangle {
                    anchors.centerIn: parent
                    width: 4
                    height: parent.height
                    radius: 2 // tuned: split-handle half-width
                    color: sidebarHandle.pressed ? Theme.primary : (sidebarHandle.containsMouse ? Theme.line : Theme.lineOff)
                    Behavior on color { ColorAnimation { duration: Theme.motionFast } }
                }

                property real startX
                property real startWidth

                onPressed: function(mouse) {
                    startX = mapToItem(body, mouse.x, 0).x
                    startWidth = ShellStore.sidebarWidth
                }
                onPositionChanged: function(mouse) {
                    if (!pressed)
                        return
                    const now = mapToItem(body, mouse.x, 0).x
                    let w = Math.round(startWidth + now - startX)
                    ShellStore.sidebarWidth = Math.max(ShellStore.sidebarMin, Math.min(ShellStore.sidebarMax, w))
                }
            }
        }

        ContentCard {
            anchors.top: parent.top
            anchors.topMargin: Theme.space4
            anchors.left: gutter.right
            anchors.right: parent.right
            anchors.rightMargin: Theme.space5
            anchors.bottom: parent.bottom
            anchors.bottomMargin: Theme.space5
        }
    }

    ProjectDialog {
        visible: ShellStore.projectDialogOpen
        onCreated: function(rec) {
            // roots 随行携带（[{path, primary}...]）；path 即主根——项目「+」建
            // 容器的 cwd 快照取它（createContainerWithPage）
            ShellStore.projectsModel.append(
                { id: rec.id, name: rec.name, path: rec.path, roots: rec.roots || [],
                  count: 0, deleted: false, deletedAt: 0 })
            ShellStore.updateCounts()
        }
    }

    // 项目移除确认：用户确认后才开始 drain（显示项目名与容器数）
    ConfirmDialog {
        objectName: "projectRemoveConfirmDialog"
        visible: ShellStore.pendingProjectRemoval !== null
        title: qsTr("移除项目“%1”？").arg(
            ShellStore.pendingProjectRemoval ? ShellStore.pendingProjectRemoval.name : "")
        message: ShellStore.pendingProjectRemoval
            ? qsTr("该项目下的 %1 个容器将归档，运行中的会话会先被安全终止。\n布局与会话记录会保留。")
                  .arg(ShellStore.pendingProjectRemoval.containerIds.length)
            : ""
        confirmText: qsTr("移除项目")
        onConfirmed: ShellStore.confirmProjectRemoval()
        onCancelled: ShellStore.cancelProjectRemoval()
    }

    // 项目移除失败：UI 原样保留，只报告后端/落盘错误
    ConfirmDialog {
        objectName: "projectRemovalErrorDialog"
        visible: ShellStore.projectRemovalError !== ""
        title: qsTr("无法移除项目")
        message: ShellStore.projectRemovalError
        confirmText: qsTr("知道了")
        cancelVisible: false
        onConfirmed: ShellStore.dismissProjectRemovalError()
        onCancelled: ShellStore.dismissProjectRemovalError()
    }

    // 关于 Steer 独立顶窗：macOS 应用菜单 / 侧栏入口（非 macOS）唤起；
    // 标题栏关闭 / Escape 在组件内写回 ShellStore.aboutOpen
    AboutWindow {
        objectName: "aboutWindow"
        visible: ShellStore.aboutOpen
    }

    // 设置独立顶窗（侧栏底部齿轮 / 应用菜单唤起）：宿主统一渲染子应用设置分区
    //（AppRegistry.settingsSections → SettingsField → SettingsStore 读写，
    // docs/subapp-framework.md §6.4/§10.2）；标题栏关闭 / Escape 写回 settingsOpen
    SettingsWindow {
        objectName: "settingsWindow"
        visible: ShellStore.settingsOpen
    }

    // 终止确认对话框：drain 进入 ADJUDICATE 相时挂载（宿主所有、批量渲染各 sheet
    // 上报的理由）；裁决回 drain.continueDrain/cancelDrain
    Loader {
        anchors.fill: parent
        active: ShellStore.drain.phase === "adjudicate"
        sourceComponent: Component {
            TerminationDialog {
                title: ShellStore.drain.dialogTitle
                reasons: ShellStore.drain.dialogReasons
                onContinueRequested: ShellStore.drain.continueDrain()
                onCancelRequested: ShellStore.drain.cancelDrain()
            }
        }
    }

    // 自动更新面板（更新状态/下载进度/重启以更新）：顶层单实例；启动后延迟
    // 自动检查（Packaged 构建），About 窗口也可手动触发检查。
    UpdatePanel {
        anchors.top: parent.top
        anchors.topMargin: 56
        anchors.right: parent.right
        anchors.rightMargin: Theme.space7
    }

    // 宿主级 toast 层（issues-1207 issue_7）：窗口级常驻、不依赖任何 sheet 页
    // 生命周期；压在面板/对话框之上（只卡片接鼠标，空白处不拦输入）
    HostToastLayer {
        anchors.fill: parent
        z: 600
    }

    // ---- 无边框窗口的边缘缩放（手动实现，光标屏幕坐标 = 窗口坐标 + 本地坐标）----
    component Edge: MouseArea {
        property int edges: 0
        property int thickness: 5
        z: 10

        property real pressWinX
        property real pressWinY
        property real pressW
        property real pressH
        property real pressX
        property real pressY

        onPressed: function(mouse) {
            pressWinX = appWin.x
            pressWinY = appWin.y
            pressW = appWin.width
            pressH = appWin.height
            pressX = mouse.x
            pressY = mouse.y
        }
        onPositionChanged: function(mouse) {
            if (!pressed)
                return
            const minW = 900, minH = 600
            // 光标屏幕坐标 = 窗口坐标 + 场景坐标；边缘区随窗口边缘移动，
            // 因此“窗口边缘 = 光标”可直接由本地坐标解出
            if (edges & Qt.RightEdge)
                appWin.width = Math.max(minW, appWin.width - thickness + mouse.x)
            if (edges & Qt.BottomEdge)
                appWin.height = Math.max(minH, appWin.height - thickness + mouse.y)
            if (edges & Qt.LeftEdge) {
                appWin.x = appWin.x + mouse.x - pressX
                let w = pressW + (pressWinX - appWin.x)
                if (w < minW) {
                    w = minW
                    appWin.x = pressWinX + pressW - minW
                }
                appWin.width = w
            }
            if (edges & Qt.TopEdge) {
                appWin.y = appWin.y + mouse.y - pressY
                let h = pressH + (pressWinY - appWin.y)
                if (h < minH) {
                    h = minH
                    appWin.y = pressWinY + pressH - minH
                }
                appWin.height = h
            }
        }
    }
    Edge { anchors.top: parent.top; anchors.left: parent.left; anchors.right: parent.right; height: 5; edges: Qt.TopEdge; cursorShape: Qt.SizeVerCursor }
    Edge { anchors.bottom: parent.bottom; anchors.left: parent.left; anchors.right: parent.right; height: 5; edges: Qt.BottomEdge; cursorShape: Qt.SizeVerCursor }
    Edge { anchors.left: parent.left; anchors.top: parent.top; anchors.bottom: parent.bottom; width: 5; edges: Qt.LeftEdge; cursorShape: Qt.SizeHorCursor }
    Edge { anchors.right: parent.right; anchors.top: parent.top; anchors.bottom: parent.bottom; width: 5; edges: Qt.RightEdge; cursorShape: Qt.SizeHorCursor }
    Edge { anchors.top: parent.top; anchors.left: parent.left; width: 12; height: 12; edges: Qt.TopEdge | Qt.LeftEdge; cursorShape: Qt.SizeFDiagCursor }
    Edge { anchors.top: parent.top; anchors.right: parent.right; width: 12; height: 12; edges: Qt.TopEdge | Qt.RightEdge; cursorShape: Qt.SizeBDiagCursor }
    Edge { anchors.bottom: parent.bottom; anchors.left: parent.left; width: 12; height: 12; edges: Qt.BottomEdge | Qt.LeftEdge; cursorShape: Qt.SizeBDiagCursor }
    Edge { anchors.bottom: parent.bottom; anchors.right: parent.right; width: 12; height: 12; edges: Qt.BottomEdge | Qt.RightEdge; cursorShape: Qt.SizeFDiagCursor }
}
