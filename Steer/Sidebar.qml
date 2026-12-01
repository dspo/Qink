pragma ComponentBehavior: Bound
import QtQuick
import QtQml.Models

// 侧栏：会话头部（新建/分组/搜索）+ 项目分组的容器列表 + 过滤。
// 行数据经 rebuildRows 写入 rowsModel（type 分节），ListView + DelegateChooser 分派；
// 两个大委托抽为 SidebarProjectHeader / SidebarContainerRow。
Rectangle {
    id: sidebarRoot

    color: "transparent"

    // 本地表面状态
    property string grouping: "project"   // project | recent
    property bool searchOpen: false
    property string query: ""
    property var collapsed: ({})
    property string headerPlusAnchorPath: ""
    property string projectActionsAnchorPath: ""

    property ListModel rowsModel: ListModel {}

    // 数据/状态变化 → 重建行模型
    readonly property int _dataVersion: ShellStore.dataVersion
    on_DataVersionChanged: sidebarRoot.rebuildRows()
    onGroupingChanged: sidebarRoot.rebuildRows()
    onQueryChanged: sidebarRoot.rebuildRows()
    onSearchOpenChanged: sidebarRoot.rebuildRows()
    onCollapsedChanged: sidebarRoot.rebuildRows()
    Component.onCompleted: sidebarRoot.rebuildRows()

    function projectNameOf(path) {
        if (!path)
            return qsTr("聊天")
        for (let i = 0; i < ShellStore.projectsModel.count; i++) {
            let p = ShellStore.projectsModel.get(i)
            if (p.id === path)
                return p.name
        }
        return ""
    }

    function rebuildRows() {
        // 先构建目标行集，再就地同步（避免整表 clear+append 造成委托全重建/闪烁）
        let next = buildRows()
        let i = 0
        while (i < next.length && i < rowsModel.count) {
            let cur = rowsModel.get(i)
            let n = next[i]
            if (!sameIdentity(cur, n))
                break
            for (let key in n) {
                if (cur[key] !== n[key])
                    rowsModel.setProperty(i, key, n[key])
            }
            i++
        }
        if (i < rowsModel.count || i < next.length) {
            if (rowsModel.count > i)
                rowsModel.remove(i, rowsModel.count - i)
            for (let j = i; j < next.length; j++)
                rowsModel.append(next[j])
        }
    }

    function sameIdentity(a, b) {
        if (a.type !== b.type)
            return false
        if (a.type === "container")
            return a.containerId === b.containerId
        if (a.type === "project")
            return a.path === b.path
        return true
    }

    function buildRows() {
        let out = []
        let q = query.toLowerCase()
        let matches = function(c, projectName) {
            if (!q)
                return true
            return ((c.title || "") + " " + (c.cwd || "") + " " + (c.branch || "") + " "
                    + (projectName || "")).toLowerCase().indexOf(q) >= 0
        }
        let all = []
        let i, c, p, k
        for (i = 0; i < ShellStore.containersModel.count; i++)
            all.push(ShellStore.containersModel.get(i))

        if (sidebarRoot.searchOpen && q !== "") {
            let hits = all.filter(function(c) { return matches(c, sidebarRoot.projectNameOf(c.projectId)) })
            if (hits.length > 0) {
                out.push(sidebarRoot.row("section", { label: qsTr("容器"), count: hits.length }))
                hits.forEach(function(c) {
                    out.push(sidebarRoot.row("container",
                        { title: c.title, cwd: c.cwd, sheetCount: c.sheetCount, containerId: c.id }))
                })
            } else {
                out.push(sidebarRoot.row("noresult", {}))
            }
            return out
        }

        if (sidebarRoot.grouping === "recent") {
            let rec = all.slice().sort(function(a, b) { return b.updatedAt - a.updatedAt })
            let recHits = rec.filter(function(c) { return matches(c, sidebarRoot.projectNameOf(c.projectId)) })
            out.push(sidebarRoot.row("recenthead", { count: recHits.length }))
            recHits.forEach(function(c) {
                out.push(sidebarRoot.row("container",
                    { title: c.title, cwd: c.cwd, sheetCount: c.sheetCount, containerId: c.id }))
            })
            return out
        }

        for (i = 0; i < ShellStore.projectsModel.count; i++) {
            p = ShellStore.projectsModel.get(i)
            let list = all.filter(function(c) { return c.projectId === p.id && matches(c, p.name) })
            if (q !== "" && list.length === 0)
                continue
            let isOpen = !sidebarRoot.collapsed[p.id]
            out.push(sidebarRoot.row("project",
                { name: p.name, count: list.length, open: isOpen, path: p.id }))
            if (isOpen) {
                if (list.length === 0)
                    out.push(sidebarRoot.row("empty", { detail: qsTr("这个项目还没有容器。") }))
                else
                    list.forEach(function(c) {
                        out.push(sidebarRoot.row("container",
                            { title: c.title, cwd: c.cwd, sheetCount: c.sheetCount, containerId: c.id }))
                    })
            }
        }

        let chats = all.filter(function(c) { return c.projectId === "" && matches(c, qsTr("聊天")) })
        let chatsOpen = !sidebarRoot.collapsed["__chats__"]
        out.push(sidebarRoot.row("project",
            { name: qsTr("聊天"), count: chats.length, open: chatsOpen, isChats: true, path: "__chats__" }))
        if (chatsOpen) {
            if (chats.length === 0)
                out.push(sidebarRoot.row("empty", { detail: qsTr("这个项目还没有容器。") }))
            else
                chats.forEach(function(c) {
                    out.push(sidebarRoot.row("container",
                        { title: c.title, cwd: c.cwd, sheetCount: c.sheetCount, containerId: c.id }))
                })
        }

        // 已归档分组（归档可逆的读侧）：点击/按钮恢复，原布局回来
        let archivedHits = []
        for (i = 0; i < ShellStore.archivedModel.count; i++) {
            c = ShellStore.archivedModel.get(i)
            if (matches(c, sidebarRoot.projectNameOf(c.projectId)))
                archivedHits.push(c)
        }
        if (archivedHits.length > 0) {
            out.push(sidebarRoot.row("section", { label: qsTr("已归档"), count: archivedHits.length }))
            archivedHits.forEach(function(c) {
                out.push(sidebarRoot.row("container",
                    { title: c.title, cwd: c.cwd, sheetCount: c.sheetCount, containerId: c.id, archived: true }))
            })
        }
        return out
    }

    // 行构造：所有角色都填充，保证 ListModel 角色集稳定
    function row(type, extra) {
        return Object.assign({
            type: type,
            name: "", count: 0, open: false, path: "", isChats: false,
            title: "", cwd: "", sheetCount: 0, containerId: "",
            label: "", detail: "", archived: false
        }, extra)
    }

    // ---- 头部 ----
    Item {
        id: sidebarHeader
        height: 36
        anchors.top: parent.top
        anchors.left: parent.left
        anchors.right: parent.right

        Text {
            x: 14
            anchors.verticalCenter: parent.verticalCenter
            text: qsTr("会话")
            font.pixelSize: 13
            font.weight: Font.Bold
            color: Theme.foreground
        }

        Row {
            anchors.right: parent.right
            anchors.rightMargin: 10
            anchors.verticalCenter: parent.verticalCenter
            spacing: 6

            // 「新建」药丸按钮
            Rectangle {
                width: newLabel.implicitWidth + 26
                height: 28
                radius: 8
                color: newMouse.containsMouse ? Theme.hover : Theme.card
                border.width: 1
                border.color: Theme.line
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                Row {
                    id: newLabel
                    anchors.centerIn: parent
                    spacing: 4
                    leftPadding: 8
                    Glyph {
                        anchors.verticalCenter: parent.verticalCenter
                        name: "plus"
                        size: 10
                        tint: Theme.foreground
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: qsTr("新建项目")
                        font.pixelSize: 11
                        font.weight: Font.Medium
                        color: Theme.foreground
                    }
                }
                MouseArea {
                    id: newMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    opacity: pressed ? 0.7 : 1
                    onClicked: ShellStore.projectDialogOpen = true
                }
            }

            IconButton {
                baseSize: 26
                name: "sort"
                iconSize: 13
                tint: sidebarRoot.grouping === "recent" ? Theme.brand : Theme.mutedForeground
                onActivated: sidebarRoot.grouping = sidebarRoot.grouping === "project" ? "recent" : "project"
            }

            IconButton {
                baseSize: 26
                name: "search"
                iconSize: 13
                tint: sidebarRoot.searchOpen ? Theme.brand : Theme.mutedForeground
                onActivated: {
                    sidebarRoot.searchOpen = !sidebarRoot.searchOpen
                    if (!sidebarRoot.searchOpen)
                        sidebarRoot.query = ""
                }
            }
        }
    }

    // ---- 搜索过滤行 ----
    SidebarSearchRow {
        id: searchRow
        visible: sidebarRoot.searchOpen
        anchors.top: sidebarHeader.bottom
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.leftMargin: 10
        anchors.rightMargin: 10
        onTextChanged: sidebarRoot.query = text
    }

    StyledMenu {
        id: headerPlusMenu
        // 能新建页面的菜单共三处，名字都以 newSheetMenu 开头，自检逐个查有没有漏掉某种
        objectName: "newSheetMenu.sidebar"

        StyledMenuItem {
            text: qsTr("Web 浏览器")
            onTriggered: ShellStore.createContainerWithPage(
                sidebarRoot.headerPlusAnchorPath, "web")
        }
        StyledMenuItem {
            text: qsTr("对话")
            onTriggered: ShellStore.createContainerWithPage(
                sidebarRoot.headerPlusAnchorPath, "session")
        }
        StyledMenuItem {
            objectName: "newSheetMenu.sidebar.terminal"
            text: qsTr("终端")
            onTriggered: ShellStore.createContainerWithPage(
                sidebarRoot.headerPlusAnchorPath, "terminal")
        }
    }

    // OpenIDEA 入口是开独立顶层窗口，不是新建 sheet——不进 newSheetMenu（S5），
    // 挂项目头右键菜单；objectName 同 newSheetMenu.* 约定供自检定位
    StyledMenu {
        id: projectActionsMenu
        objectName: "projectActionsMenu.sidebar"

        StyledMenuItem {
            objectName: "projectActionsMenu.sidebar.openidea"
            text: qsTr("在 OpenIDEA 中打开")
            visible: OpenIdeaWindows.available
            onTriggered: {
                const i = ShellStore.projectIndexOf(sidebarRoot.projectActionsAnchorPath)
                if (i >= 0)
                    OpenIdeaWindows.openProject(ShellStore.projectsModel.get(i).path)
            }
        }
    }

    // ---- 列表 ----
    ListView {
        id: list
        clip: true
        anchors.top: sidebarRoot.searchOpen ? searchRow.bottom : sidebarHeader.bottom
        anchors.topMargin: sidebarRoot.searchOpen ? 6 : 0
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        model: sidebarRoot.rowsModel
        boundsBehavior: Flickable.StopAtBounds
        reuseItems: true
        cacheBuffer: 320

        delegate: DelegateChooser {
            role: "type"

            DelegateChoice {
                roleValue: "project"

                SidebarProjectHeader {
                    onMenuRequested: function(anchor, path) {
                        sidebarRoot.headerPlusAnchorPath = path
                        headerPlusMenu.popupBelowRightEdgeOf(anchor, 6)
                    }
                    onActionsRequested: function(anchor, path) {
                        if (!OpenIdeaWindows.available)
                            return   // 无可动作时不弹空菜单
                        sidebarRoot.projectActionsAnchorPath = path
                        projectActionsMenu.popupBelowRightEdgeOf(anchor, 6)
                    }
                    onToggled: function(path, wasOpen) {
                        let c = Object.assign({}, sidebarRoot.collapsed)
                        c[path] = wasOpen
                        sidebarRoot.collapsed = c
                    }
                }
            }

            DelegateChoice {
                roleValue: "recenthead"

                Row {
                    id: recentRoot
                    required property int count

                    width: ListView.view ? ListView.view.width : 0
                    leftPadding: 14
                    rightPadding: 14
                    topPadding: 10
                    bottomPadding: 3
                    spacing: 6

                    Glyph {
                        anchors.verticalCenter: parent.verticalCenter
                        name: "pulse"
                        size: 13
                        tint: Theme.mutedForeground
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: qsTr("最近")
                        font.pixelSize: 13
                        font.weight: Font.DemiBold
                        color: Theme.foreground
                    }
                    CountBadge {
                        anchors.verticalCenter: parent.verticalCenter
                        count: recentRoot.count
                    }
                }
            }

            DelegateChoice {
                roleValue: "section"

                Item {
                    id: sectionRoot
                    required property string label
                    required property int count

                    width: ListView.view ? ListView.view.width : 0
                    height: 24

                    Row {
                        anchors.left: parent.left
                        anchors.leftMargin: 14
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: 6
                        Text {
                            anchors.verticalCenter: parent.verticalCenter
                            text: sectionRoot.label
                            font.pixelSize: 11
                            font.weight: Font.DemiBold
                            font.letterSpacing: 0.4
                            color: Theme.faint
                        }
                        Text {
                            anchors.verticalCenter: parent.verticalCenter
                            text: String(sectionRoot.count)
                            font.pixelSize: 10
                            color: Theme.faint
                        }
                    }
                }
            }

            DelegateChoice {
                roleValue: "empty"

                Text {
                    id: emptyRoot
                    required property string detail

                    width: ListView.view ? ListView.view.width : 0
                    leftPadding: 20
                    topPadding: 4
                    bottomPadding: 4
                    text: emptyRoot.detail
                    font.pixelSize: 11
                    color: Theme.faint
                }
            }

            DelegateChoice {
                roleValue: "noresult"

                Column {
                    width: ListView.view ? ListView.view.width : 0
                    leftPadding: 14
                    topPadding: 10
                    spacing: 2
                    Text {
                        text: qsTr("没有匹配结果。")
                        font.pixelSize: 12
                        color: Theme.mutedForeground
                    }
                    Text {
                        text: qsTr("试试容器标题、目录或项目名。")
                        font.pixelSize: 11
                        color: Theme.faint
                    }
                }
            }

            DelegateChoice {
                roleValue: "container"

                SidebarContainerRow {}
            }
        }
    }
}
