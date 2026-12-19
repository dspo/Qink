pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Dialogs
import QtQuick.Window
import Steer

// QuickIdea 子应用 Sheet body（正式）：per-Sheet QuickIdeaController 驱动真实
// sidecar 多 window 后端；布局 = Explorer + 分屏编辑器 + 可选右侧面板 + 底部条；
// 无 QuickIdea 顶栏、无 Explorer 标题行、不侵入宿主 TitleBar。
Item {
    id: root

    objectName: "quickIdeaSheet"

    required property string sheetId
    property bool shown: true
    required property SheetHandle handle
    required property SheetLifecycle lifecycle
    property string initialRoot: ""
    property string initialWorktree: ""

    property string focusContext: "explorer"
    property string toastText: ""
    property string lifecyclePhase: "idle"
    property bool lifecycleFlushed: false
    property string lastPanelMode: ""
    readonly property Item activeFocusItem: root.Window.activeFocusItem
    readonly property bool isMac: Qt.platform.os === "osx" || Qt.platform.os === "macos"
    readonly property bool sheetShortcutsEnabled: root.shown && quickController.projectOpen
        && !quickController.conflictActive && root.focusInsideSheet(root.activeFocusItem)
    readonly property bool closeShortcutEnabled: root.shown && quickController.projectOpen
        && root.focusInsideSheet(root.activeFocusItem)
        && (quickController.conflictActive
            || (editorPane.editorFocused && quickController.activeIndex >= 0))

    function focusInsideSheet(item) {
        let cur = item
        while (cur !== null && cur !== undefined) {
            if (cur === root) return true
            cur = cur.parent
        }
        return false
    }

    clip: true

    QuickIdeaController {
        id: quickController
    }

    readonly property QuickIdeaController controller: quickController

    Binding {
        target: quickController
        property: "themeName"
        value: Theme.dark ? "dark" : "light"
    }

    Connections {
        target: quickController
        function onTitleHintChanged() { root.syncTitle() }
        function onErrorOccurred(message) { root.showToast(message) }
        function onStatusMessage(message) { root.showToast(message) }
        function onConflictChanged() {
            if (quickController.conflictActive)
                root.showToast(quickController.conflictMessage)
        }
        function onSheetStateChanged() { persistTimer.restart() }
        function onUiStateChanged() {
            const mode = quickController.panelMode
            if (mode !== root.lastPanelMode) {
                root.lastPanelMode = mode
                if (mode === "search" && root.shown) {
                    root.focusContext = "panel"
                    Qt.callLater(sidePanel.focusActiveMode)
                }
            }
        }
        function onFlushed(ok) { root.handleFlushed(ok) }
        function onOpenWorktreeSheetRequested(path, branch) {
            root.openWorktreeSheet(path, branch)
        }
    }

    Connections {
        target: root.lifecycle
        function onRequested(reason) { root.handleLifecycleRequested() }
        function onProceed(graceMs) { root.handleLifecycleProceed() }
        function onAborted() {
            root.lifecyclePhase = "idle"
            root.lifecycleFlushed = false
        }
    }

    Timer {
        id: persistTimer
        interval: 250
        repeat: false
        onTriggered: root.persistState()
    }

    Timer {
        id: toastTimer
        interval: 3200
        repeat: false
        onTriggered: root.toastText = ""
    }

    Component.onCompleted: root.initSheet()

    Rectangle {
        anchors.fill: parent
        color: Theme.background
    }

    // ---- 正式工作区 ----
    Item {
        anchors.fill: parent
        visible: quickController.projectOpen

        Item {
            id: mainArea

            anchors.top: parent.top
            anchors.left: parent.left
            anchors.right: parent.right
            anchors.bottom: statusBar.top

            // 子目录组件在 qmllint 6.12.1 多文件检查下的属性类型解析局限（运行时同一类型）。
            // qmllint disable missing-type
            QuickIdeaExplorer {
                id: explorer

                visible: !quickController.explorerCollapsed
                anchors.top: parent.top
                anchors.left: parent.left
                anchors.bottom: parent.bottom
                width: quickController.explorerWidth
                controller: quickController
                onFocusContextRequested: root.focusContext = "explorer"
                onReplaceInputRequested: {
                    root.focusContext = "panel"
                    Qt.callLater(sidePanel.focusReplaceMode)
                }
            }
            // qmllint enable missing-type

            // Explorer / 编辑器分隔柄：6px 命中区骑在边界上
            Item {
                id: splitter

                visible: !quickController.explorerCollapsed
                anchors.top: parent.top
                anchors.bottom: parent.bottom
                anchors.left: explorer.right
                anchors.leftMargin: -3
                width: 6
                z: 20

                Rectangle {
                    anchors.right: parent.right
                    anchors.rightMargin: 3
                    anchors.top: parent.top
                    anchors.bottom: parent.bottom
                    width: splitterMouse.containsMouse || splitterMouse.pressed ? 2 : 1
                    color: splitterMouse.pressed || splitterMouse.containsMouse
                        ? Theme.primary : Theme.line
                }

                MouseArea {
                    id: splitterMouse

                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.SplitHCursor

                    property real pressX: 0
                    property real startWidth: 0

                    onPressed: function(mouse) {
                        splitterMouse.pressX = splitterMouse.mapToItem(mainArea, mouse.x, 0).x
                        splitterMouse.startWidth = quickController.explorerWidth
                    }
                    onPositionChanged: function(mouse) {
                        if (!splitterMouse.pressed) return
                        const now = splitterMouse.mapToItem(mainArea, mouse.x, 0).x
                        quickController.explorerWidth =
                            Math.round(splitterMouse.startWidth + now - splitterMouse.pressX)
                    }
                }
            }

            // 文件浏览器收起后的 26px 展开条
            Item {
                id: collapsedRail

                visible: quickController.explorerCollapsed
                anchors.top: parent.top
                anchors.left: parent.left
                anchors.bottom: parent.bottom
                width: 26

                Rectangle {
                    anchors.fill: parent
                    color: Theme.background
                }
                Rectangle {
                    anchors.right: parent.right
                    anchors.top: parent.top
                    anchors.bottom: parent.bottom
                    width: 1
                    color: Theme.line
                }
                IconButton {
                    anchors.top: parent.top
                    anchors.topMargin: Theme.space3
                    anchors.horizontalCenter: parent.horizontalCenter
                    baseSize: 22
                    name: "chevron-right"
                    iconSize: 11
                    onActivated: quickController.explorerCollapsed = false
                }
            }

            // 子目录组件在 qmllint 6.12.1 多文件检查下的属性类型解析局限（运行时同一类型）。
            // qmllint disable missing-type
            QuickIdeaEditorPane {
                id: editorPane

                anchors.top: parent.top
                anchors.bottom: parent.bottom
                anchors.left: quickController.explorerCollapsed ? collapsedRail.right : explorer.right
                anchors.right: sidePanel.visible ? sidePanel.left : parent.right
                controller: quickController
                onContextActivated: root.focusContext = "editor"
            }

            QuickIdeaSidePanel {
                id: sidePanel

                anchors.top: parent.top
                anchors.right: parent.right
                anchors.bottom: parent.bottom
                width: quickController.panelWidth
                controller: quickController
                onFocusContextRequested: root.focusContext = "panel"
            }
            // qmllint enable missing-type
        }

        QuickIdeaStatusBar {
            id: statusBar

            anchors.left: parent.left
            anchors.right: parent.right
            anchors.bottom: parent.bottom
            height: 27
            controller: quickController
        }
    }

    // ---- 欢迎 / sidecar 不可用 / 加载态 ----
    Item {
        anchors.fill: parent
        visible: !quickController.projectOpen

        Column {
            anchors.centerIn: parent
            width: Math.min(parent.width - 80, 520)
            spacing: Theme.space6

            Glyph {
                anchors.horizontalCenter: parent.horizontalCenter
                name: "braces"
                size: 34
                tint: Theme.primary
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: "QuickIdea"
                font.pixelSize: Theme.readingLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }

            // sidecar 失败态
            Rectangle {
                visible: quickController.serverState === "failed"
                width: parent.width
                height: failureColumn.implicitHeight + Theme.space7 * 2
                radius: Theme.radiusCard
                color: Theme.card
                border.width: 1
                border.color: Theme.destructive

                Column {
                    id: failureColumn
                    anchors.fill: parent
                    anchors.margins: Theme.space7
                    spacing: Theme.space4

                    Text {
                        width: parent.width
                        text: qsTr("QuickIdea 后端不可用")
                        font.pixelSize: Theme.uiBase
                        font.weight: Theme.weightSemibold
                        color: Theme.destructive
                    }
                    Text {
                        width: parent.width
                        text: quickController.errorMessage.length > 0
                            ? quickController.errorMessage
                            : qsTr("sidecar 未就绪")
                        wrapMode: Text.Wrap
                        font.pixelSize: Theme.uiXs
                        color: Theme.mutedForeground
                    }
                    QuickIdeaSmallButton {
                        label: qsTr("重试启动 sidecar")
                        primary: true
                        onActivated: quickController.retryServer()
                    }
                }
            }

            // 加载态（有初始根但项目尚未打开）
            Text {
                visible: root.initialRoot.length > 0 && quickController.serverState !== "failed"
                    && quickController.errorMessage.length === 0
                anchors.horizontalCenter: parent.horizontalCenter
                text: qsTr("正在打开项目…")
                font.pixelSize: Theme.uiSm
                color: Theme.mutedForeground
            }

            // 欢迎 / 最近项目
            Rectangle {
                visible: root.initialRoot.length === 0
                    || quickController.errorMessage.length > 0
                    || quickController.serverState === "failed"
                width: parent.width
                height: welcomeColumn.implicitHeight + Theme.space7 * 2
                radius: Theme.radiusCard
                color: Theme.card
                border.width: 1
                border.color: Theme.borderColor

                Column {
                    id: welcomeColumn
                    anchors.fill: parent
                    anchors.margins: Theme.space7
                    spacing: Theme.space4

                    Text {
                        visible: quickController.errorMessage.length > 0
                            && quickController.serverState !== "failed"
                        width: parent.width
                        text: quickController.errorMessage
                        wrapMode: Text.Wrap
                        font.pixelSize: Theme.uiXs
                        color: Theme.destructive
                    }
                    QuickIdeaSmallButton {
                        label: qsTr("打开项目文件夹…")
                        primary: true
                        onActivated: folderDialog.open()
                    }
                    Text {
                        visible: quickController.recentProjects.length > 0
                        text: qsTr("最近项目")
                        font.pixelSize: Theme.uiXs
                        font.weight: Theme.weightSemibold
                        color: Theme.mutedForeground
                    }
                    Repeater {
                        model: quickController.recentProjects
                        delegate: Rectangle {
                            id: recentRow
                            // BND-1: Qt model delegate payload
                            required property var modelData
                            width: welcomeColumn.width
                            height: 28
                            radius: Theme.radiusSmall
                            color: recentMouse.containsMouse ? Theme.hover : Theme.hoverOff

                            Text {
                                anchors.left: parent.left
                                anchors.leftMargin: Theme.space3
                                anchors.right: parent.right
                                anchors.rightMargin: Theme.space3
                                anchors.verticalCenter: parent.verticalCenter
                                text: String(recentRow.modelData.path || "")
                                elide: Text.ElideMiddle
                                font.family: Theme.monoFont
                                font.pixelSize: Theme.uiXs
                                color: Theme.foreground
                            }
                            MouseArea {
                                id: recentMouse
                                anchors.fill: parent
                                hoverEnabled: true
                                onClicked: quickController.openProject(recentRow.modelData.path)
                            }
                        }
                    }
                }
            }
        }
    }

    // ---- 全局弹层 ----
    QuickIdeaRenameDialog {
        anchors.fill: parent
        controller: quickController
    }
    QuickIdeaRenamePreviewDialog {
        anchors.fill: parent
        controller: quickController
    }
    QuickIdeaRenameFileDialog {
        anchors.fill: parent
        controller: quickController
    }
    QuickIdeaConflictDialog {
        anchors.fill: parent
        controller: quickController
    }
    Rectangle {
        id: docConflictLayer
        objectName: "docConflictLayer"

        visible: quickController.projectOpen && quickController.conflictActive
        focus: visible
        z: 230
        anchors.fill: parent
        color: Theme.scrim

        function focusConflictAction() {
            docConflictKeepLocalButton.forceActiveFocus()
        }

        function cycleConflictFocus(delta) {
            const activeIndex = docConflictKeepLocalButton.activeFocus ? 1
                : docConflictReloadButton.activeFocus ? 0 : (delta < 0 ? 0 : 1)
            const next = (activeIndex + delta + 2) % 2 === 1
                ? docConflictKeepLocalButton : docConflictReloadButton
            next.forceActiveFocus()
        }

        onVisibleChanged: {
            if (visible) {
                Qt.callLater(docConflictLayer.focusConflictAction)
            } else if (quickController.activeEditor) {
                const editor = quickController.activeEditor
                Qt.callLater(() => { editor.forceActiveFocus() })
            }
        }
        Keys.onTabPressed: function(event) {
            docConflictLayer.cycleConflictFocus(1)
            event.accepted = true
        }
        Keys.onBacktabPressed: function(event) {
            docConflictLayer.cycleConflictFocus(-1)
            event.accepted = true
        }

        MouseArea {
            anchors.fill: parent
            acceptedButtons: Qt.AllButtons
            hoverEnabled: true
        }

        Rectangle {
            anchors.centerIn: parent
            width: Math.min(parent.width - 60, 520)
            height: docConflictColumn.implicitHeight + Theme.space7 * 2
            radius: Theme.radiusCard
            color: Theme.popover
            border.width: 1
            border.color: Theme.borderColor

            Column {
                id: docConflictColumn
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.verticalCenter: parent.verticalCenter
                anchors.margins: Theme.space7
                spacing: Theme.space4

                Text {
                    text: qsTr("文档冲突")
                    font.pixelSize: Theme.uiLg
                    font.weight: Theme.weightSemibold
                    color: Theme.foreground
                }
                Text {
                    width: parent.width
                    text: quickController.conflictMessage
                    wrapMode: Text.Wrap
                    font.pixelSize: Theme.uiSm
                    color: Theme.mutedForeground
                }
                Row {
                    anchors.right: parent.right
                    spacing: Theme.space3

                    QuickIdeaSmallButton {
                        id: docConflictReloadButton

                        label: qsTr("重新加载")
                        onActivated: quickController.resolveConflictReload()
                        Keys.onTabPressed: function(event) {
                            docConflictLayer.cycleConflictFocus(1)
                            event.accepted = true
                        }
                        Keys.onBacktabPressed: function(event) {
                            docConflictLayer.cycleConflictFocus(-1)
                            event.accepted = true
                        }
                    }
                    QuickIdeaSmallButton {
                        id: docConflictKeepLocalButton

                        label: qsTr("保留本地")
                        primary: true
                        onActivated: quickController.resolveConflictKeepLocal()
                        Keys.onTabPressed: function(event) {
                            docConflictLayer.cycleConflictFocus(1)
                            event.accepted = true
                        }
                        Keys.onBacktabPressed: function(event) {
                            docConflictLayer.cycleConflictFocus(-1)
                            event.accepted = true
                        }
                    }
                }
            }
        }
    }
    QuickIdeaSearchEverywhere {
        anchors.fill: parent
        controller: quickController
    }

    // ---- 轻量 toast ----
    Rectangle {
        visible: root.toastText.length > 0
        anchors.horizontalCenter: parent.horizontalCenter
        anchors.bottom: parent.bottom
        anchors.bottomMargin: quickController.projectOpen ? 36 : Theme.space7
        width: Math.min(parent.width - 48, toastLabel.implicitWidth + Theme.space7 * 2)
        height: 32
        radius: Theme.radiusControl
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor
        z: 320

        Text {
            id: toastLabel
            anchors.centerIn: parent
            width: Math.min(implicitWidth, parent.width - Theme.space7)
            text: root.toastText
            elide: Text.ElideMiddle
            font.pixelSize: Theme.uiXs
            color: Theme.foreground
        }
    }

    FolderDialog {
        id: folderDialog
        title: qsTr("打开项目文件夹")
        onAccepted: quickController.openProject(root.localPath(selectedFolder))
    }

    // ---- 快捷键（WindowShortcut + 焦点在本 Sheet 子树内才启用；Qt 6.12 QML 不支持
    //      WidgetWithChildrenShortcut 上下文匹配）----
    Shortcut {
        sequences: [StandardKey.Find]
        context: Qt.WindowShortcut
        enabled: root.sheetShortcutsEnabled
        onActivated: root.handleFindShortcut(false)
    }
    Shortcut {
        sequences: [root.isMac ? "Meta+Alt+F" : "Ctrl+Alt+F"]
        context: Qt.WindowShortcut
        enabled: root.sheetShortcutsEnabled
        onActivated: root.handleFindShortcut(true)
    }
    Shortcut {
        sequences: [StandardKey.Save]
        context: Qt.WindowShortcut
        enabled: root.sheetShortcutsEnabled
        onActivated: quickController.saveActive()
    }
    Shortcut {
        sequences: [StandardKey.Close]
        context: Qt.WindowShortcut
        enabled: root.closeShortcutEnabled
        onActivated: {
            if (quickController.conflictActive) {
                root.showToast(quickController.conflictMessage.length > 0
                    ? quickController.conflictMessage : qsTr("请先处理文档冲突"))
                docConflictLayer.focusConflictAction()
                return
            }
            quickController.closeActiveTab()
        }
    }
    Shortcut {
        sequences: [root.isMac ? "Meta+Shift+G" : "Ctrl+Shift+G"]
        context: Qt.WindowShortcut
        enabled: root.sheetShortcutsEnabled
        onActivated: root.togglePanel("git")
    }
    Shortcut {
        sequences: [root.isMac ? "Meta+Shift+M" : "Ctrl+Shift+M"]
        context: Qt.WindowShortcut
        enabled: root.sheetShortcutsEnabled
        onActivated: editorPane.toggleMarkdownPreview()
    }
    Shortcut {
        sequences: [root.isMac ? "Meta+Shift+F" : "Ctrl+Shift+F"]
        context: Qt.WindowShortcut
        enabled: root.sheetShortcutsEnabled
        onActivated: quickController.searchProject()
    }

    function initSheet() {
        const d = ShellStore.descriptorFor(root.sheetId)
        const params = d && d.params ? d.params : ({})
        root.lifecycle.forceHook = function() { root.forceRelease() }
        quickController.initialize(root.sheetId, root.initialRoot, root.initialWorktree, params)
        quickController.attachSettings()
        root.syncTitle()
        root.persistState()
    }

    function syncTitle() {
        if (quickController.titleHint.length > 0) {
            root.handle.title = quickController.titleHint
        }
    }

    function persistState() {
        if (root.sheetId.length > 0) {
            ShellStore.updateSheetParams(root.sheetId, quickController.sheetParams())
        }
    }

    function localPath(url) {
        let text = String(url)
        if (text.startsWith("file://")) {
            text = decodeURIComponent(text.slice(7))
        }
        return text
    }

    function showToast(message) {
        root.toastText = String(message)
        toastTimer.restart()
    }

    function togglePanel(mode) {
        quickController.panelMode = quickController.panelMode === mode ? "" : mode
    }

    function handleFindShortcut(replace) {
        if (root.focusContext === "explorer") return explorer.requestContextSearch(replace)
        if (root.focusContext === "panel" && quickController.panelMode === "search")
            return sidePanel.focusActiveMode()
        quickController.openFind(replace)
    }

    function openWorktreeSheet(path, branch) {
        ShellStore.focusOrInstantiate("quickidea",
            { root: path, worktree: String(branch || ""), worktreeName: String(branch || "") })
    }

    function handleLifecycleRequested() {
        root.lifecyclePhase = "declaring"
        root.lifecycleFlushed = false
        root.persistState()
        root.lifecycle.needsTime()
        quickController.flushAll()
    }

    function handleLifecycleProceed() {
        root.lifecyclePhase = "releasing"
        if (root.lifecycleFlushed) root.finishRelease()
        else quickController.flushAll()
    }

    function handleFlushed(ok) {
        root.lifecycleFlushed = ok
        if (!ok) {
            root.showToast(qsTr("保存失败，QuickIdea Sheet 未释放"))
            return
        }
        root.persistState()
        if (root.lifecyclePhase === "releasing") root.finishRelease()
    }

    function finishRelease() {
        if (root.lifecyclePhase !== "releasing") return
        root.lifecyclePhase = "released"
        root.lifecycle.done()
    }

    function forceRelease() {
        root.lifecyclePhase = "released"
        quickController.shutdown()
    }
}
