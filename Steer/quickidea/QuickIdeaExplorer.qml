pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import Steer

// QuickIdea 左侧项目文件浏览器：无「资源管理器」标题行；顶部是项目/worktree
// 组件（目录名 / 分支名 / worktree 胶囊 + 收起）；文件树绑定真实 FileTreeModel，
// 支持懒加载展开、选择/打开、右键上下文查找与文件操作、worktree 切换。
Rectangle {
    id: explorer

    required property QuickIdeaController controller
    property string selectedPath: ""
    property string selectedKind: "project"
    property int selectedIndex: -1
    property string treeRestorePath: ""
    property bool treeRestoring: false
    property string contextPath: ""
    property string contextKind: "project"
    property string fileOpMode: ""
    property string fileOpTitle: ""
    property string fileOpPrompt: ""
    property string fileOpPlaceholder: ""
    property string fileOpText: ""
    property string fileOpSource: ""

    signal focusContextRequested()
    signal replaceInputRequested()

    color: Theme.background

    readonly property string branchName: controller.git
        && controller.git.branchHead.length > 0
        ? controller.git.branchHead : controller.worktreeName
    readonly property string projectDir: {
        const path = controller.projectRoot
        const clean = path.endsWith("/") && path.length > 1 ? path.slice(0, -1) : path
        const slash = clean.lastIndexOf("/")
        return slash >= 0 ? clean.slice(slash + 1) : clean
    }
    readonly property string activeDocKey: controller.activePath

    function parentDir(path) {
        const slash = path.lastIndexOf("/")
        return slash > 0 ? path.slice(0, slash) : path
    }

    function statusColor(status) {
        if (status === "modified") return Theme.info
        if (status === "added") return Theme.up
        if (status === "untracked" || status === "conflicted") return Theme.destructive
        if (status === "ignored" || status === "deleted") return Theme.warn
        return Theme.foreground
    }

    function selectRow(index, path, kind) {
        if (index >= 0 && treeList.currentIndex !== index)
            treeList.currentIndex = index
        explorer.selectedIndex = index
        explorer.selectedPath = path
        explorer.selectedKind = kind
        explorer.focusContextRequested()
    }

    function selectProject() {
        if (treeList.currentIndex !== -1)
            treeList.currentIndex = -1
        explorer.selectedIndex = -1
        explorer.selectedPath = ""
        explorer.selectedKind = "project"
        explorer.focusContextRequested()
    }

    function scheduleTreeRestore() {
        if (explorer.selectedPath.length > 0) explorer.treeRestorePath = explorer.selectedPath
        if (explorer.treeRestorePath.length === 0) return
        explorer.treeRestoring = true
        Qt.callLater(explorer.restoreTreeSelection)
    }

    function restoreTreeSelection() {
        const want = explorer.treeRestorePath || explorer.selectedPath
        const row = explorer.controller.fileTree.rowForPath(want)
        explorer.treeRestorePath = ""
        if (row >= 0) {
            if (treeList.currentIndex !== row) treeList.currentIndex = row
            explorer.applyTreeSelection(row)
        } else if (explorer.selectedPath === want) explorer.selectProject()
        explorer.finishTreeRestore()
    }

    function applyTreeSelection(row) {
        explorer.selectedIndex = row
        explorer.selectedPath = explorer.controller.fileTree.pathAt(row)
        explorer.selectedKind =
            explorer.controller.fileTree.kindAt(row) === "dir" ? "dir" : "file"
    }

    function finishTreeRestore() {
        Qt.callLater(() => { explorer.treeRestoring = false })
    }

    function openSelected() {
        if (explorer.selectedSizeInvalid())
            return
        if (explorer.selectedKind === "dir") {
            explorer.controller.fileTree.toggle(explorer.selectedIndex)
        } else if (explorer.selectedKind === "file") {
            explorer.controller.openFile(explorer.selectedPath)
        }
    }

    function selectedSizeInvalid() {
        return explorer.selectedIndex < 0 || explorer.selectedKind === "project"
    }

    function requestContextSearch(replace) {
        explorer.focusContextRequested()
        const kind = explorer.selectedKind
        if (kind === "file") explorer.controller.searchInFile(explorer.selectedPath)
        else if (kind === "dir") explorer.controller.searchInDirectory(explorer.selectedPath)
        else explorer.controller.searchProject()
        if (replace) explorer.replaceInputRequested()
    }

    function showRowMenu(index, path, kind, x, y) {
        if (treeList.currentIndex !== index)
            treeList.currentIndex = index
        explorer.selectedIndex = index
        explorer.selectedPath = path
        explorer.selectedKind = kind
        explorer.contextPath = path
        explorer.contextKind = kind
        rowMenu.popup(explorer, x, y)
    }

    function showProjectMenu(x, y) {
        explorer.selectProject()
        explorer.contextPath = ""
        explorer.contextKind = "project"
        rowMenu.popup(explorer, x, y)
    }

    function fileOpDefault(mode, source) {
        if (mode === "createFile" || mode === "createDir") return source + "/"
        if (mode === "copy") return source + ".copy"
        return source
    }

    function fileOpTitleFor(mode) {
        if (mode === "delete") return qsTr("删除")
        if (mode === "rename") return qsTr("重命名")
        return mode === "copy" ? qsTr("复制到") : qsTr("新建")
    }

    function fileOpPromptFor(mode, source) {
        if (mode === "delete") return qsTr("确认删除 %1？").arg(source)
        return qsTr("目标路径")
    }

    function openFileOp(mode, source) {
        explorer.fileOpMode = mode
        explorer.fileOpSource = source
        explorer.fileOpText = explorer.fileOpDefault(mode, source)
        explorer.fileOpTitle = explorer.fileOpTitleFor(mode)
        explorer.fileOpPrompt = explorer.fileOpPromptFor(mode, source)
        explorer.fileOpPlaceholder = mode === "delete" ? "" : qsTr("输入完整路径")
        fileOpPopup.open()
    }

    function confirmFileOp() {
        const target = explorer.fileOpText.trim()
        if (explorer.fileOpMode === "delete") explorer.controller.deletePath(explorer.fileOpSource)
        else if (explorer.fileOpMode === "createFile") explorer.controller.createFile(target)
        else if (explorer.fileOpMode === "createDir") explorer.controller.createDir(target)
        else if (explorer.fileOpMode === "rename") explorer.controller.renamePath(explorer.fileOpSource, target)
        else if (explorer.fileOpMode === "copy") explorer.controller.copyPath(explorer.fileOpSource, target)
        fileOpPopup.close()
    }

    function contextDir() {
        if (explorer.contextKind === "dir") return explorer.contextPath
        if (explorer.contextKind === "file") return explorer.parentDir(explorer.contextPath)
        return explorer.controller.projectRoot
    }

    function searchLabel(kind) {
        if (kind === "file") return qsTr("在此文件中查找…")
        if (kind === "dir") return qsTr("在此目录中查找…")
        return qsTr("在项目中查找…")
    }

    function replaceLabel(kind) {
        if (kind === "file") return qsTr("在此文件中替换…")
        if (kind === "dir") return qsTr("在此目录中替换…")
        return qsTr("在项目中替换…")
    }

    // ---- 顶部项目/worktree 组件 ----
    Item {
        id: projectHeader

        anchors.top: parent.top
        anchors.left: parent.left
        anchors.right: parent.right
        height: 68

        MouseArea {
            anchors.fill: parent
            acceptedButtons: Qt.LeftButton | Qt.RightButton
            onClicked: function(mouse) {
                if (mouse.button === Qt.RightButton) {
                    const pt = projectHeader.mapToItem(explorer, mouse.x, mouse.y)
                    explorer.showProjectMenu(pt.x, pt.y)
                } else {
                    explorer.selectProject()
                }
            }
        }

        RowLayout {
            anchors.fill: parent
            anchors.leftMargin: Theme.space5
            anchors.rightMargin: Theme.space2
            spacing: Theme.space4

            QuickIdeaFileIcon {
                iconType: "folder-open"
                expanded: true
                size: 16
            }

            Column {
                Layout.fillWidth: true
                spacing: Theme.space2

                Text {
                    width: parent.width
                    text: explorer.projectDir
                    elide: Text.ElideRight
                    font.pixelSize: Theme.uiBase
                    font.weight: Theme.weightSemibold
                    color: Theme.foreground
                }

                RowLayout {
                    width: parent.width
                    spacing: Theme.space3

                    Glyph {
                        Layout.alignment: Qt.AlignVCenter
                        name: "branch"
                        size: 10
                        tint: Theme.mutedForeground
                    }
                    Text {
                        Layout.fillWidth: true
                        text: explorer.branchName
                        elide: Text.ElideRight
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.ui2xs
                        color: Theme.mutedForeground
                    }
                }

                Rectangle {
                    id: worktreeChip

                    width: worktreeChipRow.implicitWidth + 12
                    height: 20
                    radius: Theme.radiusSmall
                    color: worktreeMouse.containsMouse || worktreePopup.opened
                        ? Theme.hover : Theme.hoverOff
                    border.width: 1
                    border.color: worktreePopup.opened ? Theme.primary : Theme.line

                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("切换 worktree：%1").arg(explorer.branchName)
                    activeFocusOnTab: true
                    Keys.onReturnPressed: explorer.toggleWorktreePopup()
                    Keys.onEnterPressed: explorer.toggleWorktreePopup()
                    Keys.onSpacePressed: explorer.toggleWorktreePopup()

                    Row {
                        id: worktreeChipRow
                        anchors.centerIn: parent
                        spacing: Theme.space2

                        Glyph {
                            anchors.verticalCenter: parent.verticalCenter
                            name: "tree"
                            size: 10
                            tint: Theme.mutedForeground
                        }
                        Text {
                            anchors.verticalCenter: parent.verticalCenter
                            text: qsTr("worktree")
                            font.pixelSize: Theme.ui2xs
                            font.weight: Theme.weightMedium
                            color: Theme.foreground
                        }
                        Glyph {
                            anchors.verticalCenter: parent.verticalCenter
                            name: "caret-down"
                            size: 8
                            tint: Theme.faint
                        }
                    }

                    MouseArea {
                        id: worktreeMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: explorer.toggleWorktreePopup()
                    }
                }
            }

            IconButton {
                Layout.preferredWidth: 24
                Layout.preferredHeight: 24
                baseSize: 24
                name: "chevron-left"
                iconSize: 11
                onActivated: explorer.controller.explorerCollapsed = true
            }
        }
    }

    function toggleWorktreePopup() {
        if (worktreePopup.opened) {
            worktreePopup.close()
        } else {
            explorer.controller.refreshWorktrees()
            worktreePopup.open()
        }
    }

    // ---- 真实文件树 ----
    ListView {
        id: treeList

        anchors.top: projectHeader.bottom
        anchors.topMargin: Theme.space2
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.bottomMargin: Theme.space4
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        model: explorer.controller.fileTree
        activeFocusOnTab: true

        onCurrentIndexChanged: {
            if (explorer.treeRestoring) return
            if (currentIndex < 0) return
            const path = explorer.controller.fileTree.pathAt(currentIndex)
            if (path.length > 0) {
                explorer.selectedIndex = currentIndex
                explorer.selectedPath = path
                explorer.selectedKind =
                    explorer.controller.fileTree.kindAt(currentIndex) === "dir" ? "dir" : "file"
            }
        }
        onActiveFocusChanged: if (activeFocus) explorer.focusContextRequested()

        Connections {
            target: explorer.controller.fileTree
            function onModelReset() { explorer.scheduleTreeRestore() }
            function onRowsInserted() { explorer.scheduleTreeRestore() }
            function onRowsRemoved() { explorer.scheduleTreeRestore() }
        }

        Keys.onReturnPressed: explorer.openSelected()
        Keys.onEnterPressed: explorer.openSelected()
        Keys.onEscapePressed: explorer.selectProject()
        Keys.onLeftPressed: function(event) {
            if (explorer.selectedKind === "dir" && explorer.selectedIndex >= 0
                    && explorer.treeExpanded(explorer.selectedIndex)) {
                explorer.controller.fileTree.toggle(explorer.selectedIndex)
                event.accepted = true
            }
        }
        Keys.onRightPressed: function(event) {
            if (explorer.selectedKind === "dir" && explorer.selectedIndex >= 0
                    && !explorer.treeExpanded(explorer.selectedIndex)) {
                explorer.controller.fileTree.toggle(explorer.selectedIndex)
                event.accepted = true
            }
        }

        delegate: Rectangle {
            id: row

            required property int index
            required property string name
            required property string path
            required property string kind
            required property int depth
            required property bool expanded
            required property bool ignored
            required property bool hidden
            required property bool excluded

            readonly property bool isDir: kind === "dir"
            readonly property bool selected: explorer.selectedIndex === index
            readonly property bool activeDoc: !isDir && path === explorer.activeDocKey
            readonly property string status: explorer.controller.gitStatusRevision >= 0
                ? explorer.controller.gitStatusFor(path) : ""
            readonly property bool ignoredStyle: ignored || excluded

            width: ListView.view ? ListView.view.width : 0
            height: 24
            radius: Theme.radiusSmall
            color: selected ? Theme.accent
                 : (rowMouse.containsMouse ? Theme.hover
                    : (ignored ? Qt.alpha(Theme.warn, 0.08) : Theme.hoverOff))

            Accessible.role: isDir ? Accessible.TreeItem : Accessible.Button
            Accessible.name: name
            Accessible.selected: selected

            MouseArea {
                id: rowMouse
                anchors.fill: parent
                hoverEnabled: true
                acceptedButtons: Qt.LeftButton | Qt.RightButton
                onClicked: function(mouse) {
                    if (mouse.button === Qt.RightButton) {
                        const pt = rowMouse.mapToItem(explorer, mouse.x, mouse.y)
                        explorer.showRowMenu(row.index, row.path, row.isDir ? "dir" : "file", pt.x, pt.y)
                        return
                    }
                    treeList.forceActiveFocus()
                    explorer.selectRow(row.index, row.path, row.isDir ? "dir" : "file")
                    if (row.isDir && mouse.x < 14 + row.depth * 12 + 20) {
                        explorer.controller.fileTree.toggle(row.index)
                    }
                }
                onDoubleClicked: function(mouse) {
                    if (mouse.button !== Qt.LeftButton) return
                    if (row.isDir) explorer.controller.fileTree.toggle(row.index)
                    else explorer.controller.openFile(row.path)
                }
            }

            Rectangle {
                visible: row.activeDoc
                anchors.left: parent.left
                anchors.verticalCenter: parent.verticalCenter
                width: 2
                height: 14
                radius: 1
                color: Theme.primary
            }

            Row {
                anchors.verticalCenter: parent.verticalCenter
                x: 14 + row.depth * 12
                spacing: Theme.space2
                width: parent.width - x - 4

                Glyph {
                    visible: row.isDir
                    anchors.verticalCenter: parent.verticalCenter
                    name: row.expanded ? "chevron-down" : "chevron-right"
                    size: 9
                    tint: Theme.faint
                }
                Item { visible: !row.isDir; width: 9; height: 9 }

                QuickIdeaFileIcon {
                    anchors.verticalCenter: parent.verticalCenter
                    iconType: explorer.controller.iconTypeFor(row.name, row.isDir)
                    expanded: row.expanded
                    size: 14
                }
                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    width: parent.width - 50
                    text: row.name
                    elide: Text.ElideRight
                    font.pixelSize: Theme.uiSm
                    font.weight: row.activeDoc || row.selected
                        ? Theme.weightMedium : Theme.weightRegular
                    color: row.ignoredStyle ? Theme.faint
                         : explorer.statusColor(row.status)
                }
            }

            Rectangle {
                visible: row.selected || row.activeDoc
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.top: parent.top
                anchors.bottom: parent.bottom
                anchors.margins: -2
                radius: Theme.radiusSmall + 2
                color: "transparent"
                border.width: 2
                border.color: Theme.primary
                opacity: row.selected && treeList.activeFocus ? 1 : 0
            }
        }
    }

    function treeExpanded(row) {
        return explorer.controller.fileTreeExpanded(row)
    }

    // ---- worktree popover ----
    Popup {
        id: worktreePopup

        x: Math.max(8, Math.min(explorer.width - width - 8, Theme.space5))
        y: projectHeader.height - 4
        width: 320
        height: Math.min(330, 54 + Math.max(1, explorer.controller.worktrees.length) * 60)
        padding: 0
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        background: Rectangle {
            radius: Theme.radiusCard
            color: Theme.popover
            border.width: 1
            border.color: Theme.borderColor
        }

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: Theme.space5
            spacing: Theme.space3

            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space3

                Text {
                    Layout.fillWidth: true
                    text: qsTr("Git worktree")
                    font.pixelSize: Theme.uiSm
                    font.weight: Theme.weightSemibold
                    color: Theme.foreground
                }
                QuickIdeaSmallButton {
                    label: explorer.controller.worktreesLoading ? qsTr("刷新中") : qsTr("刷新")
                    onActivated: explorer.controller.refreshWorktrees()
                }
            }

            Text {
                visible: explorer.controller.worktrees.length === 0
                Layout.fillWidth: true
                text: qsTr("当前项目未检测到 git worktree")
                wrapMode: Text.WordWrap
                font.pixelSize: Theme.uiXs
                color: Theme.faint
            }

            ListView {
                Layout.fillWidth: true
                Layout.fillHeight: true
                clip: true
                boundsBehavior: Flickable.StopAtBounds
                model: explorer.controller.worktrees
                spacing: Theme.space2

                delegate: Rectangle {
                    id: worktreeRow
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    width: ListView.view ? ListView.view.width : 0
                    height: 54
                    radius: Theme.radiusControl
                    color: worktreeRow.modelData.current ? Theme.accent : Theme.hoverOff
                    border.width: 1
                    border.color: worktreeRow.modelData.current ? Theme.primary : Theme.line

                    Column {
                        anchors.left: parent.left
                        anchors.leftMargin: Theme.space4
                        anchors.right: actions.left
                        anchors.rightMargin: Theme.space3
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: 1

                        Text {
                            width: parent.width
                            text: worktreeRow.modelData.branch
                            elide: Text.ElideRight
                            font.pixelSize: Theme.uiSm
                            font.weight: Theme.weightMedium
                            color: Theme.foreground
                        }
                        Text {
                            width: parent.width
                            text: worktreeRow.modelData.dir
                            elide: Text.ElideRight
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.ui2xs
                            color: Theme.mutedForeground
                        }
                        Text {
                            width: parent.width
                            text: worktreeRow.modelData.path
                            elide: Text.ElideMiddle
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.ui2xs
                            color: Theme.faint
                        }
                    }

                    Row {
                        id: actions
                        anchors.right: parent.right
                        anchors.rightMargin: Theme.space3
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: Theme.space2

                        QuickIdeaSmallButton {
                            visible: !worktreeRow.modelData.current
                            label: qsTr("切换")
                            onActivated: {
                                explorer.controller.switchWorktree(worktreeRow.modelData.path)
                                worktreePopup.close()
                            }
                        }
                        Text {
                            visible: worktreeRow.modelData.current
                            text: qsTr("当前")
                            font.pixelSize: Theme.ui2xs
                            color: Theme.primary
                        }
                        QuickIdeaSmallButton {
                            label: qsTr("新 Sheet")
                            onActivated: {
                                explorer.controller.openWorktreeInNewSheet(worktreeRow.modelData.path)
                                worktreePopup.close()
                            }
                        }
                    }
                }
            }
        }
    }

    // ---- 右键菜单 ----
    StyledMenu {
        id: rowMenu

        StyledMenuItem {
            text: qsTr("打开")
            visible: explorer.contextKind === "file"
            onTriggered: explorer.controller.openFile(explorer.contextPath)
        }
        StyledMenuItem {
            text: explorer.searchLabel(explorer.contextKind)
            onTriggered: explorer.requestContextSearch(false)
        }
        StyledMenuItem {
            text: explorer.replaceLabel(explorer.contextKind)
            onTriggered: explorer.requestContextSearch(true)
        }
        StyledMenuSeparator {}
        StyledMenuItem {
            text: qsTr("新建文件…")
            visible: explorer.contextKind !== "file"
            onTriggered: explorer.openFileOp("createFile", explorer.contextDir())
        }
        StyledMenuItem {
            text: qsTr("新建目录…")
            visible: explorer.contextKind !== "file"
            onTriggered: explorer.openFileOp("createDir", explorer.contextDir())
        }
        StyledMenuItem {
            text: qsTr("重命名…")
            visible: explorer.contextKind !== "project"
            onTriggered: {
                if (explorer.contextKind === "file") {
                    explorer.controller.requestFileRename(explorer.contextPath)
                } else {
                    explorer.openFileOp("rename", explorer.contextPath)
                }
            }
        }
        StyledMenuItem {
            text: qsTr("复制到…")
            visible: explorer.contextKind !== "project"
            onTriggered: explorer.openFileOp("copy", explorer.contextPath)
        }
        StyledMenuItem {
            text: qsTr("删除")
            visible: explorer.contextKind !== "project"
            onTriggered: explorer.openFileOp("delete", explorer.contextPath)
        }
        StyledMenuItem {
            text: qsTr("在文件管理器中显示")
            onTriggered: explorer.controller.revealInFileManager(
                explorer.contextPath.length > 0 ? explorer.contextPath : explorer.controller.projectRoot)
        }
    }

    // ---- 文件操作输入/确认弹窗 ----
    Popup {
        id: fileOpPopup

        parent: Overlay.overlay
        anchors.centerIn: parent
        width: 460
        padding: 0
        modal: true
        closePolicy: Popup.CloseOnEscape
        background: Rectangle {
            radius: Theme.radiusCard
            color: Theme.popover
            border.width: 1
            border.color: Theme.borderColor
        }

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: Theme.space7
            spacing: Theme.space5

            Text {
                text: explorer.fileOpTitle
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            Text {
                Layout.fillWidth: true
                text: explorer.fileOpPrompt
                wrapMode: Text.WordWrap
                font.pixelSize: Theme.uiSm
                color: Theme.mutedForeground
            }
            Rectangle {
                visible: explorer.fileOpMode !== "delete"
                Layout.fillWidth: true
                Layout.preferredHeight: 30
                radius: Theme.radiusControl
                color: Theme.background
                border.width: 1
                border.color: fileOpInput.activeFocus ? Theme.primary : Theme.borderColor

                TextInput {
                    id: fileOpInput
                    anchors.fill: parent
                    anchors.leftMargin: Theme.space4
                    anchors.rightMargin: Theme.space4
                    verticalAlignment: TextInput.AlignVCenter
                    clip: true
                    text: explorer.fileOpText
                    color: Theme.foreground
                    font.family: Theme.monoFont
                    font.pixelSize: Theme.uiSm
                    selectByMouse: true
                    onTextChanged: if (text !== explorer.fileOpText) explorer.fileOpText = text
                    Keys.onReturnPressed: explorer.confirmFileOp()
                    Keys.onEscapePressed: fileOpPopup.close()

                    Accessible.role: Accessible.EditableText
                    Accessible.name: explorer.fileOpPrompt
                }
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space4

                Item { Layout.fillWidth: true }
                QuickIdeaSmallButton {
                    label: qsTr("取消")
                    onActivated: fileOpPopup.close()
                }
                QuickIdeaSmallButton {
                    label: explorer.fileOpMode === "delete" ? qsTr("删除") : qsTr("确定")
                    primary: true
                    enabled: explorer.fileOpMode === "delete" || explorer.fileOpText.trim().length > 0
                    onActivated: explorer.confirmFileOp()
                }
            }
        }
        onOpened: if (explorer.fileOpMode !== "delete") fileOpInput.forceActiveFocus()
    }
}
