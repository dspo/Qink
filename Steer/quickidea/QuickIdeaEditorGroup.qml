pragma ComponentBehavior: Bound
import QtQuick
import Steer
import QuickMirror.Editor

// 单个编辑器 Group（pane）：Zed 风密铺直角 tab 条（横向滚动、无滚动条）、
// 面包屑、QuickMirror EditorView、当前文档 FindBar 与 LSP/重命名弹层。
Rectangle {
    id: root

    required property QuickIdeaController controller
    required property string paneId
    property int tabWidth: 164
    property int tabStripHeight: 28
    property real tabScrollX: 0
    property bool dragSessionActive: false
    property bool dropActive: false
    property string dropZone: ""
    property int dropTabIndex: -1
    // tab 按下起点（场景坐标），拖拽阈值判定用。
    property real pressOriginX: 0
    property real pressOriginY: 0
    // 链接态激活时指针为手形（对标 OpenIDEA cm-lsp-link 的 cursor: pointer）。
    readonly property bool linkHovered: controller.hover.linkVisible

    signal contextActivated()
    signal tabDragStarted(string docKey, int index, real sceneX, real sceneY)
    signal tabDragMoved(real sceneX, real sceneY)
    signal tabDragFinished()
    signal tabDragCancelled()
    signal toggleMarkdownRequested()
    signal tabScrollChanged(real value)
    signal editorFocusChanged(bool focused)

    onTabScrollXChanged: root.tabScrollChanged(tabScrollX)

    // BND-1: C++ Q_INVOKABLE 返回的 QVariantMap 动态结构
    readonly property var paneInfo: root.controller.layout.revision >= 0
        ? root.controller.layout.paneData(root.paneId) : ({})
    readonly property string activeDocKey: paneInfo.activeDocId || ""
    readonly property list<var> tabs: paneInfo.tabs || []
    readonly property point renameFromPoint: controller.renameInPlaceActive
        ? editorView.pointFromPosition(controller.renameFrom) : Qt.point(0, 0)
    readonly property point renameToPoint: controller.renameInPlaceActive
        ? editorView.pointFromPosition(controller.renameTo) : Qt.point(0, 0)
    property string tabMenuDocKey: ""

    color: Theme.background
    clip: true

    // ---- tab 条：裁剪视口 + 横向 WheelHandler，无滚动条 ----
    Rectangle {
        id: tabStrip

        anchors.top: parent.top
        anchors.left: parent.left
        anchors.right: parent.right
        height: root.tabStripHeight
        color: Theme.sidebar

        Item {
            id: tabViewport

            anchors.fill: parent
            clip: true
            readonly property real maxScroll: Math.max(0, tabRow.width - width)

            onWidthChanged: if (root.tabScrollX > maxScroll) root.tabScrollX = maxScroll

            WheelHandler {
                orientation: Qt.Horizontal
                acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
                onWheel: function(event) {
                    const raw = event.pixelDelta.x !== 0
                        ? event.pixelDelta.x : event.angleDelta.x * 0.5
                    if (raw === 0) return
                    root.tabScrollX = Math.max(0,
                        Math.min(tabViewport.maxScroll, root.tabScrollX - raw))
                    event.accepted = true
                }
            }

            Row {
                id: tabRow

                x: -root.tabScrollX
                y: 0
                width: implicitWidth
                height: tabViewport.height
                spacing: 0

                Repeater {
                    model: root.tabs

                    delegate: Item {
                        id: tabItem

                        required property string modelData
                        required property int index

                        readonly property bool active: modelData === root.activeDocKey
                        readonly property string docName: root.controller.documentInfo(modelData).name
                        readonly property string tabStatus: root.controller.gitStatusRevision >= 0
                            ? root.controller.gitStatusFor(modelData) : ""
                        property bool pressActive: false
                        property bool pressClose: false
                        readonly property bool closeHovered:
                            tabMouse.containsMouse && tabMouse.mouseX >= width - 28

                        width: root.tabWidth
                        height: tabViewport.height

                        Accessible.role: Accessible.Button
                        Accessible.name: tabItem.docName
                        activeFocusOnTab: true
                        Keys.onReturnPressed: {
                            root.controller.layout.activateTab(root.paneId, tabItem.modelData)
                            editorView.forceActiveFocus()
                        }
                        Keys.onEnterPressed: {
                            root.controller.layout.activateTab(root.paneId, tabItem.modelData)
                            editorView.forceActiveFocus()
                        }
                        Keys.onSpacePressed: {
                            root.controller.layout.activateTab(root.paneId, tabItem.modelData)
                            editorView.forceActiveFocus()
                        }

                        Rectangle {
                            anchors.fill: parent
                            color: tabItem.active ? Theme.background
                                : (tabMouse.containsMouse ? Theme.hover : Theme.sidebar)
                        }
                        Rectangle {
                            anchors.right: parent.right
                            anchors.top: parent.top
                            anchors.bottom: parent.bottom
                            width: 1
                            color: Theme.line
                        }
                        Row {
                            anchors.fill: parent
                            anchors.leftMargin: Theme.space5
                            anchors.rightMargin: 24
                            spacing: Theme.space3

                            QuickIdeaFileIcon {
                                anchors.verticalCenter: parent.verticalCenter
                                iconType: root.controller.iconTypeFor(tabItem.docName, false)
                                size: 12
                            }
                            Text {
                                anchors.verticalCenter: parent.verticalCenter
                                width: Math.min(implicitWidth, parent.width - 22)
                                text: tabItem.docName
                                elide: Text.ElideRight
                                font.pixelSize: Theme.uiSm
                                font.weight: tabItem.active
                                    ? Theme.weightMedium : Theme.weightRegular
                                color: tabItem.tabStatus === "modified" ? Theme.info
                                     : tabItem.tabStatus === "added" ? Theme.up
                                     : (tabItem.tabStatus === "untracked"
                                        || tabItem.tabStatus === "conflicted")
                                        ? Theme.destructive
                                     : (tabItem.tabStatus === "ignored"
                                        || tabItem.tabStatus === "deleted")
                                        ? Theme.warn
                                     : (tabItem.active ? Theme.foreground : Theme.mutedForeground)
                            }
                        }

                        Rectangle {
                            z: 2
                            anchors.right: parent.right
                            anchors.rightMargin: Theme.space2
                            anchors.verticalCenter: parent.verticalCenter
                            width: 16
                            height: 16
                            radius: Theme.radiusSmall
                            visible: tabItem.active || tabMouse.containsMouse
                            color: tabItem.closeHovered ? Theme.accent : Theme.hoverOff

                            Glyph {
                                anchors.centerIn: parent
                                name: "close"
                                size: 8
                                tint: tabItem.closeHovered
                                    ? Theme.foreground : Theme.mutedForeground
                            }
                        }

                        MouseArea {
                            id: tabMouse

                            anchors.fill: parent
                            hoverEnabled: true
                            acceptedButtons: Qt.LeftButton | Qt.RightButton | Qt.MiddleButton
                            cursorShape: Qt.PointingHandCursor

                            onPressed: function(mouse) {
                                if (mouse.button !== Qt.LeftButton) return
                                if (mouse.x >= tabItem.width - 28) {
                                    tabItem.pressClose = true
                                    tabItem.pressActive = false
                                    return
                                }
                                tabItem.pressActive = true
                                root.beginTabPress(tabMouse, mouse)
                            }
                            onPositionChanged: function(mouse) {
                                if (!tabItem.pressActive || !(mouse.buttons & Qt.LeftButton)) return
                                const scene = root.sceneOf(tabMouse, mouse)
                                if (!root.dragSessionActive && !root.pastDragThreshold(scene)) return
                                if (!root.dragSessionActive) {
                                    root.tabDragStarted(tabItem.modelData, tabItem.index, scene.x, scene.y)
                                }
                                root.tabDragMoved(scene.x, scene.y)
                            }
                            onReleased: function(mouse) {
                                if (mouse.button !== Qt.LeftButton) return
                                if (tabItem.pressClose) {
                                    tabItem.pressClose = false
                                    root.controller.closeTabInPane(root.paneId, tabItem.modelData)
                                } else if (tabItem.pressActive) {
                                    tabItem.pressActive = false
                                    root.endTabPress(tabItem.modelData)
                                }
                            }
                            onClicked: function(mouse) {
                                if (mouse.button === Qt.MiddleButton) {
                                    root.controller.closeTabInPane(root.paneId, tabItem.modelData)
                                } else if (mouse.button === Qt.RightButton) {
                                    root.tabMenuDocKey = tabItem.modelData
                                    root.popupTabMenu(tabMouse, mouse)
                                }
                            }
                            onCanceled: {
                                tabItem.pressActive = false
                                tabItem.pressClose = false
                                root.tabDragCancelled()
                            }
                        }
                    }
                }
            }
        }
    }

    // ---- 面包屑 ----
    Item {
        id: breadcrumb

        anchors.top: tabStrip.bottom
        anchors.left: parent.left
        anchors.right: parent.right
        height: 28

        Row {
            anchors.left: parent.left
            anchors.leftMargin: Theme.space5
            anchors.right: previewButton.left
            anchors.rightMargin: Theme.space4
            anchors.verticalCenter: parent.verticalCenter
            spacing: Theme.space2
            clip: true

            Glyph {
                anchors.verticalCenter: parent.verticalCenter
                name: "folder-open"
                size: 11
                tint: Theme.faint
            }

            Repeater {
                model: root.activeDocKey.length > 0
                    ? root.controller.relativePathFor(root.activeDocKey).split("/") : []

                delegate: Row {
                    id: crumbRow

                    required property string modelData
                    required property int index

                    spacing: Theme.space2

                    Glyph {
                        visible: crumbRow.index > 0
                        anchors.verticalCenter: parent.verticalCenter
                        name: "chevron-right"
                        size: 9
                        tint: Theme.faint
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: crumbRow.modelData
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.uiXs
                        color: Theme.mutedForeground
                    }
                }
            }
        }

        QuickIdeaSmallButton {
            id: previewButton

            anchors.right: parent.right
            anchors.rightMargin: Theme.space5
            anchors.verticalCenter: parent.verticalCenter
            visible: root.activeDocKey.endsWith(".md")
            label: qsTr("预览")
            onActivated: root.toggleMarkdownRequested()
        }

        Text {
            anchors.right: parent.right
            anchors.rightMargin: Theme.space5
            anchors.verticalCenter: parent.verticalCenter
            visible: !root.activeDocKey.endsWith(".md") && root.activeDocKey.length > 0
            text: root.controller.documentInfo(root.activeDocKey).language
            font.pixelSize: Theme.ui2xs
            font.weight: Theme.weightMedium
            color: Theme.mutedForeground
        }
    }

    // ---- 编辑画布 + 弹层 ----
    Rectangle {
        id: editorSurface

        anchors.top: breadcrumb.bottom
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        color: Theme.background
        clip: true

        EditorView {
            id: editorView
            objectName: "quickIdeaCodeEditor"

            anchors.fill: parent
            visible: root.activeDocKey.length > 0
            fontFamily: Theme.monoFont
            fontSize: root.controller.editorFontSize
            lineHeight: root.controller.editorLineHeight
            gutterVisible: root.controller.gutterVisible
            syntaxHighlightingEnabled: false
            autoCloseEnabled: true
            theme: Theme.dark ? "dark" : "light"

            Accessible.role: Accessible.EditableText
            Accessible.name: qsTr("QuickIdea 代码编辑器")
            Accessible.editable: true

            onActiveFocusChanged: {
                root.editorFocusChanged(activeFocus)
                if (activeFocus) {
                    root.controller.activatePane(root.paneId)
                    root.contextActivated()
                }
                // 失焦不复位修饰键：修饰键由 HoverController 的窗口级 eventFilter 跟踪
                // （焦点在 FindBar/侧栏时按 ⌘ 仍能进入链接态），窗口失活由 WindowDeactivate 复位。
            }

            // 鼠标导航（对标 OpenIDEA navigation.ts:517-539）：手势判定（中键 / 主修饰键+左键）
            // 与导航发起全部在 C++ NavigationController，QML 只透传事件字段并映射坐标。
            // 被消费的点击：先把光标移到点击位置（navigation.ts:524），再从该位置导航；
            // 编辑器焦点不变（mouseHandler 在 forceActiveFocus 之前拦截，不触发焦点切换）。
            mouseHandler: function(event) {
                const nav = root.controller.navigation
                if (!nav.shouldNavigateOnMousePress(event.button, event.modifiers)) return false
                const offset = editorView.positionFromPoint(Qt.point(event.x, event.y))
                if (offset < 0) return false
                editorView.cursorPosition = offset
                nav.gotoAt(offset)
                return true
            }

            // 悬浮触发与让位（对标 OpenIDEA hover.ts:206 hoverTime 500ms、hover.ts:143
            // hoverYields）：去抖计时与「主修饰键按住时文档弹窗让位给链接态」的状态机
            // 全部在 C++ HoverController。指针事件经 HoverHandler 透传（hovered 只反映指针
            // 进出，接受任意修饰键）；修饰键状态由键盘事件（QuickIdeaController::handleEditorKey
            // 的按下/释放分支 → modifiersChanged）显式推送——指针静止时按/松 ⌘ 不产生
            // point 事件，不能只靠指针事件。HoverHandler 不接受按键，不影响选区拖动。
            HoverHandler {
                id: editorHover

                cursorShape: root.linkHovered ? Qt.PointingHandCursor : Qt.ArrowCursor
                onHoveredChanged: {
                    if (!hovered) root.controller.hover.pointerLeft()
                }
                onPointChanged: root.controller.hover.pointerMoved(
                    editorView.positionFromPoint(editorHover.point.position))
            }
            // 链接态精简签名（OpenIDEA navigation.ts:340-355 showTooltip：锚定下划线起点上方；
            // 等宽多行，宽度封顶 560、超出省略，避免长签名溢出编辑区）。
            Rectangle {
                id: navInfoPopup

                visible: root.controller.hover.linkVisible
                         && root.controller.hover.linkInfo.length > 0
                z: 94
                width: Math.min(560, navInfoText.implicitWidth + 16)
                height: navInfoText.implicitHeight + 10
                x: Math.max(4, Math.min(parent.width - width - 8,
                    editorView.pointFromPosition(root.controller.hover.linkFrom).x))
                y: Math.max(4, editorView.pointFromPosition(root.controller.hover.linkFrom).y - height - 4)
                radius: Theme.radiusSmall
                color: Theme.popover
                border.width: 1
                border.color: Theme.borderColor

                Text {
                    id: navInfoText

                    anchors.fill: parent
                    anchors.margins: Theme.space2
                    text: root.controller.hover.linkInfo
                    wrapMode: Text.WrapAnywhere
                    elide: Text.ElideRight
                    maximumLineCount: 6
                    font.family: Theme.monoFont
                    font.pixelSize: Theme.uiXs
                    color: Theme.foreground
                }
            }

            Component.onCompleted: {
                root.applyTheme(editorView)
                root.controller.attachPaneEditor(root.paneId, editorView)
                if (editorView.activeFocus) root.editorFocusChanged(true)
            }
            Connections {
                target: Theme
                function onDarkChanged() { root.applyTheme(editorView) }
            }
        }

        Item {
            anchors.fill: parent
            visible: root.activeDocKey.length === 0

            Column {
                anchors.centerIn: parent
                spacing: Theme.space4

                Glyph {
                    anchors.horizontalCenter: parent.horizontalCenter
                    name: "file"
                    size: 28
                    tint: Theme.faint
                }
                Text {
                    anchors.horizontalCenter: parent.horizontalCenter
                    text: qsTr("打开文件以开始编辑")
                    font.pixelSize: Theme.uiSm
                    color: Theme.faint
                }
            }
        }

        MouseArea {
            anchors.fill: parent
            acceptedButtons: Qt.RightButton
            enabled: root.activeDocKey.length > 0
            onClicked: function(mouse) {
                root.controller.activatePane(root.paneId)
                root.contextActivated()
                const scene = mapToItem(null, mouse.x, mouse.y)
                const pt = root.mapFromItem(null, scene.x, scene.y)
                editorMenu.popup(root, pt.x, pt.y)
            }
        }

        // 仅活动 pane 承载当前文档 FindBar 与各类 LSP 弹层，避免重复渲染
        Item {
            id: activeOverlay

            anchors.fill: parent
            visible: root.paneId === root.controller.activePaneId

            QuickIdeaFindBar {
                id: findBar

                anchors.top: parent.top
                anchors.right: parent.right
                anchors.topMargin: Theme.space2
                anchors.rightMargin: Theme.space4
                visible: root.controller.findVisible
                         && root.controller.findPaneId === root.paneId
                query: root.controller.findQuery
                replacement: root.controller.findReplacement
                replaceMode: root.controller.findReplaceMode
                caseSensitive: root.controller.findCaseSensitive
                regexMode: root.controller.findRegex
                wholeWord: root.controller.findWholeWord
                matchCount: root.controller.findMatchCount
                currentMatch: root.controller.findCurrentMatch
                focusToken: root.controller.findFocusToken

                onQueryEdited: function(text) { root.controller.setFindQuery(text) }
                onReplacementEdited: function(text) { root.controller.setFindReplacement(text) }
                onNextRequested: root.controller.findNext()
                onPreviousRequested: root.controller.findPrevious()
                onReplaceRequested: root.controller.replaceCurrent()
                onReplaceAllRequested: root.controller.replaceAllInFind()
                onCaseToggled: root.controller.setFindCaseSensitive(!root.controller.findCaseSensitive)
                onRegexToggled: root.controller.setFindRegex(!root.controller.findRegex)
                onWholeWordToggled: root.controller.setFindWholeWord(!root.controller.findWholeWord)
                onCloseRequested: {
                    root.controller.closeFind()
                    editorView.forceActiveFocus()
                }
            }

            QuickIdeaCompletionPopup {
                id: completionPopup
                controller: root.controller
                visible: root.controller.completion.visible
                    && root.controller.completion.model.count > 0
                x: Math.max(4, Math.min(parent.width - width - 8, editorView.cursorRectangle.x + 8))
                y: Math.min(parent.height - height - 4, editorView.cursorRectangle.bottom + 4)
            }

            QuickIdeaHoverPopup {
                id: hoverPopup
                controller: root.controller
                x: Math.max(4, Math.min(parent.width - width - 8,
                    editorView.pointFromPosition(root.controller.hover.hoverOffset).x + 12))
                y: Math.max(4, Math.min(parent.height - height - 8,
                    editorView.pointFromPosition(root.controller.hover.hoverOffset).y + 22))
            }

            // 就地用法弹窗：锚定光标矩形右下，与补全弹层同口径。
            QuickIdeaUsagesPopup {
                id: usagesPopup
                controller: root.controller
                x: Math.max(4, Math.min(parent.width - width - 8, editorView.cursorRectangle.x + 8))
                y: Math.min(parent.height - height - 4, editorView.cursorRectangle.bottom + 4)
            }

            QuickIdeaSignaturePopup {
                id: signaturePopup
                controller: root.controller
                x: Math.max(4, Math.min(parent.width - width - 8, editorView.cursorRectangle.x))
                y: Math.min(parent.height - height - 4, editorView.cursorRectangle.bottom + 24)
            }

            QuickIdeaCodeActionPopup {
                id: codeActionPopup
                controller: root.controller
                x: Math.max(4, Math.min(parent.width - width - 8, editorView.cursorRectangle.x))
                y: Math.min(parent.height - height - 4, editorView.cursorRectangle.bottom + 26)
            }

            QuickIdeaInlineGhost {
                controller: root.controller
                editor: editorView
            }

            // 就地重命名提示与建议
            Item {
                visible: root.controller.renameInPlaceActive
                z: 110

                Rectangle {
                    x: root.renameFromPoint.x
                    y: root.renameFromPoint.y
                    width: Math.max(8, root.renameToPoint.x - root.renameFromPoint.x)
                    height: editorView.cursorRectangle.height
                    color: "transparent"
                    border.width: 1
                    border.color: Theme.primary
                }

                Rectangle {
                    visible: root.controller.renameHintText.length > 0
                    x: root.renameFromPoint.x
                    y: root.renameFromPoint.y + editorView.cursorRectangle.height + 6
                    width: renameHint.implicitWidth + 16
                    height: renameHint.implicitHeight + 8
                    radius: Theme.radiusSmall
                    color: Theme.popover
                    border.width: 1
                    border.color: Theme.borderColor

                    Text {
                        id: renameHint
                        anchors.centerIn: parent
                        text: root.controller.renameHintText
                        font.pixelSize: Theme.ui2xs
                        color: Theme.foreground
                    }
                }

                Rectangle {
                    visible: root.controller.renameSuggestions.length > 0
                    x: root.renameFromPoint.x
                    y: root.renameFromPoint.y + editorView.cursorRectangle.height + 34
                    width: suggestionColumn.implicitWidth + 12
                    height: suggestionColumn.implicitHeight + 8
                    radius: Theme.radiusSmall
                    color: Theme.popover
                    border.width: 1
                    border.color: Theme.borderColor

                    Column {
                        id: suggestionColumn
                        anchors.centerIn: parent
                        spacing: 1

                        Repeater {
                            model: root.controller.renameSuggestions

                            delegate: Rectangle {
                                id: suggestionRow
                                required property string modelData
                                width: implicitWidth + 12
                                height: 20
                                radius: 2
                                color: suggestionMouse.containsMouse ? Theme.hover : Theme.hoverOff

                                Text {
                                    anchors.centerIn: parent
                                    text: suggestionRow.modelData
                                    font.family: Theme.monoFont
                                    font.pixelSize: Theme.ui2xs
                                    color: Theme.foreground
                                }
                                MouseArea {
                                    id: suggestionMouse
                                    anchors.fill: parent
                                    hoverEnabled: true
                                    onClicked: root.controller.applyRenameSuggestion(suggestionRow.modelData)
                                }
                            }
                        }
                    }
                }
            }
        }

        // ---- 拖拽落点指示（四向按 25% 区域） ----
        Rectangle {
            anchors.fill: parent
            visible: root.dropActive
            color: "transparent"
            z: 50

            Rectangle {
                visible: root.dropZone === "left"
                x: 0
                y: 0
                width: parent.width * 0.5
                height: parent.height
                radius: Theme.radiusControl
                color: Theme.brandTint
                border.width: 2
                border.color: Theme.brand
            }
            Rectangle {
                visible: root.dropZone === "right"
                x: parent.width * 0.5
                y: 0
                width: parent.width * 0.5
                height: parent.height
                radius: Theme.radiusControl
                color: Theme.brandTint
                border.width: 2
                border.color: Theme.brand
            }
            Rectangle {
                visible: root.dropZone === "top"
                x: 0
                y: 0
                width: parent.width
                height: parent.height * 0.5
                radius: Theme.radiusControl
                color: Theme.brandTint
                border.width: 2
                border.color: Theme.brand
            }
            Rectangle {
                visible: root.dropZone === "bottom"
                x: 0
                y: parent.height * 0.5
                width: parent.width
                height: parent.height * 0.5
                radius: Theme.radiusControl
                color: Theme.brandTint
                border.width: 2
                border.color: Theme.brand
            }
            Rectangle {
                visible: root.dropZone === "center"
                x: 0
                y: 0
                width: parent.width
                height: parent.height
                radius: Theme.radiusControl
                color: Theme.brandTint
                border.width: 2
                border.color: Theme.brand
            }
        }
    }

    // tab 条插入指示线（覆盖在 tabStrip 上方）
    Rectangle {
        visible: root.dropActive && root.dropZone === "tabs"
        x: Math.max(0, Math.min(root.width - 2,
            root.dropTabIndex * root.tabWidth - root.tabScrollX))
        y: 0
        width: 2
        height: root.tabStripHeight
        color: Theme.brand
        z: 60
    }

    StyledMenu {
        id: editorMenu

        StyledMenuItem {
            text: qsTr("查找…")
            onTriggered: root.controller.openFind(false)
        }
        StyledMenuItem {
            text: qsTr("替换…")
            onTriggered: root.controller.openFind(true)
        }
        StyledMenuSeparator {}
        StyledMenuItem {
            text: qsTr("在包含此文件的目录中查找…")
            onTriggered: {
                const path = root.controller.activePath
                const slash = path.lastIndexOf("/")
                if (slash > 0) root.controller.searchInDirectory(path.slice(0, slash))
            }
        }
        StyledMenuItem {
            text: qsTr("重命名符号…")
            onTriggered: root.controller.requestRename()
        }
        StyledMenuItem {
            text: qsTr("格式化文档")
            onTriggered: root.controller.assist.formatDocument()
        }
        StyledMenuItem {
            text: qsTr("代码操作…")
            onTriggered: root.controller.assist.requestCodeActions()
        }
        StyledMenuSeparator {}
        StyledMenuItem {
            text: qsTr("向右拆分")
            onTriggered: root.controller.layout.duplicateOnEdge(
                root.activeDocKey, root.paneId, "right")
        }
        StyledMenuItem {
            text: qsTr("向下拆分")
            onTriggered: root.controller.layout.duplicateOnEdge(
                root.activeDocKey, root.paneId, "bottom")
        }
    }

    StyledMenu {
        id: tabMenu

        StyledMenuItem {
            text: qsTr("关闭")
            onTriggered: root.controller.closeTabInPane(root.paneId, root.tabMenuDocKey)
        }
        StyledMenuItem {
            text: qsTr("关闭其他")
            onTriggered: root.controller.closeOtherTabs(root.paneId, root.tabMenuDocKey)
        }
        StyledMenuItem {
            text: qsTr("关闭右侧全部")
            onTriggered: root.controller.closeTabsToRight(root.paneId, root.tabMenuDocKey)
        }
        StyledMenuItem {
            text: qsTr("关闭此组全部")
            onTriggered: root.controller.closeAllTabsInPane(root.paneId)
        }
        StyledMenuSeparator {}
        StyledMenuItem {
            text: qsTr("向右拆分")
            onTriggered: root.controller.layout.duplicateOnEdge(
                root.tabMenuDocKey, root.paneId, "right")
        }
        StyledMenuItem {
            text: qsTr("向下拆分")
            onTriggered: root.controller.layout.duplicateOnEdge(
                root.tabMenuDocKey, root.paneId, "bottom")
        }
    }

    function applyTheme(view) {
        view.applyThemeColors(Theme.background, Theme.foreground, Theme.accent, Theme.foreground)
    }


    // tab 条鼠标事件的场景坐标（拖拽落点判定用）。
    function sceneOf(item, mouse) {
        return item.mapToItem(null, mouse.x, mouse.y)
    }

    // tab 按下：记录起点场景坐标（存于 root），供拖拽阈值判定。
    function beginTabPress(item, mouse) {
        const scene = root.sceneOf(item, mouse)
        root.pressOriginX = scene.x
        root.pressOriginY = scene.y
    }

    // 拖拽阈值：位移超过 4px 才视为拖拽（避免点击抖动触发拖拽会话）。
    function pastDragThreshold(scene) {
        return Math.abs(scene.x - root.pressOriginX) >= 4
            || Math.abs(scene.y - root.pressOriginY) >= 4
    }

    // tab 左键释放（非关闭按钮）：拖拽会话中则结束拖拽，否则激活该 tab 并聚焦编辑器。
    function endTabPress(docKey) {
        if (root.dragSessionActive) {
            root.tabDragFinished()
            return
        }
        root.controller.layout.activateTab(root.paneId, docKey)
        root.controller.activatePane(root.paneId)
        editorView.forceActiveFocus()
    }

    // tab 右键菜单在鼠标场景坐标处弹出（tabMenuDocKey 由调用方按被点击的 tab 设置）。
    function popupTabMenu(item, mouse) {
        const scene = root.sceneOf(item, mouse)
        const pt = root.mapFromItem(null, scene.x, scene.y)
        tabMenu.popup(root, pt.x, pt.y)
    }
}
