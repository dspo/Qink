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
    visible: true
    title: "Steer"
    color: Theme.sidebar
    flags: Qt.Window | Qt.FramelessWindowHint

    function toggleMaximize() {
        if (visibility === Window.Maximized)
            showNormal()
        else
            showMaximized()
    }

    // 开发/联调钩子：STEER_OPENIDEA_AUTO_OPEN=<目录> 启动即开 OpenIDEA 窗口
    Component.onCompleted: {
        if (OpenIdeaLink.autoOpenPath !== "")
            OpenIdeaWindows.openProject(OpenIdeaLink.autoOpenPath)
    }

    // 关窗前先走 quit 终止 drain（在跑时询问用户），settled 后落盘并放行关窗。
    // Cmd+Q 与程序性退出由 main.cpp 的 aboutToQuit 直调 flushPersist 兜底，
    // 后端 stdin-EOF 的 disposeAll 亦优雅释放（宽限落在 2s 等待窗口内）
    property bool quitConfirmed: false
    onClosing: function(close) {
        if (quitConfirmed) {
            // S1：OpenIDEA 窗活着时关主窗不得变隐式常驻——一并优雅关闭后真退出
            OpenIdeaWindows.finishQuit()
            return
        }
        close.accepted = false
        ShellStore.prepareQuit(function() {
            appWin.quitConfirmed = true
            ShellStore.flushPersist()
            appWin.close()
        })
    }

    Shortcut {
        sequence: "Ctrl+N, Meta+N"
        onActivated: ShellStore.projectDialogOpen = true
    }

    // ---- 品牌 tray（Qt.labs.platform，托盘 icon 复用  同款）----
    // icon.mask 让 macOS 按 template image 处理（只用 alpha 通道、系统按浅色/深色
    // 菜单栏着色），与  的 with_icon_as_template(true) 行为一致。
    // 行为也对齐 ：macOS 单击图标弹菜单（Trigger 不发）；Win/Linux 左键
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
            Labs.MenuItem {
                text: qsTr("退出 Steer")
                onTriggered: appWin.close()
            }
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
            width: ShellStore.sidebarWidth
            anchors.top: parent.top
            anchors.bottom: parent.bottom
            anchors.left: parent.left
            // leftMargin 必须配套 anchors.left，否则整个被忽略（上轮即栽在这里）
            anchors.leftMargin: 10
            anchors.bottomMargin: 10
        }

        // 侧栏与卡片之间的 10pt 槽：拖拽手柄所在
        Item {
            id: gutter
            width: 10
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
                    radius: 2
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
            anchors.topMargin: 8
            anchors.left: gutter.right
            anchors.right: parent.right
            anchors.rightMargin: 10
            anchors.bottom: parent.bottom
            anchors.bottomMargin: 10
        }
    }

    ProjectDialog {
        visible: ShellStore.projectDialogOpen
        onCreated: function(rec) {
            ShellStore.projectsModel.append(
                { id: rec.id, name: rec.name, path: rec.path, count: 0,
                  deleted: false, deletedAt: 0 })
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
            ? qsTr("该项目下的 %1 个容器将归档，运行中的会话会先被安全终止。\n布局与会话记录会保留；该项目已打开的 OpenIDEA 窗口会一并关闭。")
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
