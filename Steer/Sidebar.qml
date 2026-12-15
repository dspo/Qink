pragma ComponentBehavior: Bound
import QtQuick
import QtQml.Models

// 侧栏：会话头部（新建/分组/搜索）+ 项目分组的容器列表 + 过滤。
// 行数据经 rebuildRows 写入 rowsModel（type 分节），ListView + DelegateChooser 分派；
// 两个大委托抽为 SidebarProjectHeader / SidebarContainerRow。
Rectangle {
    id: sidebarRoot
    objectName: "sidebar"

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
    // 容器行活态（busy/unread/failed/lastActiveAt）单独走 statusVersion：
    // 不借 dataVersion 触动画布几何重算
    readonly property int _statusVersion: ShellStore.statusVersion
    on_StatusVersionChanged: sidebarRoot.rebuildRows()
    // lastActiveAt 每秒在动，只以 ≥30s 的低频驱动「最近」分组的排序刷新
    readonly property int _activityVersion: ShellStore.activityVersion
    on_ActivityVersionChanged: {
        if (sidebarRoot.grouping === "recent")
            sidebarRoot.rebuildRows()
    }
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

    // 容器行角色：活态四列一并带上（SidebarContainerRow 的 required 属性）
    function containerRowExtra(c) {
        return {
            title: c.title, cwd: c.cwd, sheetCount: c.sheetCount, containerId: c.id,
            runningCount: c.runningCount || 0, waitingCount: c.waitingCount || 0,
            unreadCount: c.unreadCount || 0,
            errorCount: c.errorCount || 0, lastActiveAt: c.lastActiveAt || 0
        }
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
        let i, p
        for (i = 0; i < ShellStore.containersModel.count; i++)
            all.push(ShellStore.containersModel.get(i))

        if (sidebarRoot.searchOpen && q !== "") {
            let hits = all.filter(function(c) { return matches(c, sidebarRoot.projectNameOf(c.projectId)) })
            if (hits.length > 0) {
                out.push(sidebarRoot.row("section", { label: qsTr("容器"), count: hits.length }))
                hits.forEach(function(c) {
                    out.push(sidebarRoot.row("container", sidebarRoot.containerRowExtra(c)))
                })
            } else {
                out.push(sidebarRoot.row("noresult", {}))
            }
            return out
        }

        if (sidebarRoot.grouping === "recent") {
            let rec = all.slice().sort(function(a, b) {
                return (b.lastActiveAt || b.updatedAt) - (a.lastActiveAt || a.updatedAt)
            })
            let recHits = rec.filter(function(c) { return matches(c, sidebarRoot.projectNameOf(c.projectId)) })
            out.push(sidebarRoot.row("recenthead", { count: recHits.length }))
            recHits.forEach(function(c) {
                out.push(sidebarRoot.row("container", sidebarRoot.containerRowExtra(c)))
            })
            return out
        }

        for (i = 0; i < ShellStore.projectsModel.count; i++) {
            p = ShellStore.projectsModel.get(i)
            // 软删除的项目不渲染（归档数据仍在 archivedModel，留给设置页）
            if (p.deleted === true)
                continue
            let list = all.filter(function(c) { return c.projectId === p.id && matches(c, p.name) })
            if (q !== "" && list.length === 0)
                continue
            let isOpen = !sidebarRoot.collapsed[p.id]
            out.push(sidebarRoot.row("project",
                { name: p.name, count: list.length, open: isOpen, path: p.id,
                  topGap: out.length > 0 ? 12 : 0 }))
            if (isOpen) {
                if (list.length === 0)
                    out.push(sidebarRoot.row("empty", { detail: qsTr("这个项目还没有容器。") }))
                else
                    list.forEach(function(c, idx) {
                        out.push(sidebarRoot.row("container", Object.assign(
                            sidebarRoot.containerRowExtra(c),
                            { grouped: true, groupFirst: idx === 0,
                              groupLast: idx === list.length - 1 })))
                    })
            }
        }

        let chats = all.filter(function(c) { return c.projectId === "" && matches(c, qsTr("聊天")) })
        let chatsOpen = !sidebarRoot.collapsed["__chats__"]
        out.push(sidebarRoot.row("project",
            { name: qsTr("聊天"), count: chats.length, open: chatsOpen, path: "__chats__",
              topGap: out.length > 0 ? 12 : 0 }))
        if (chatsOpen) {
            if (chats.length === 0)
                out.push(sidebarRoot.row("empty", { detail: qsTr("这个项目还没有容器。") }))
            else
                chats.forEach(function(c, idx) {
                    out.push(sidebarRoot.row("container", Object.assign(
                        sidebarRoot.containerRowExtra(c),
                        { grouped: true, groupFirst: idx === 0,
                          groupLast: idx === chats.length - 1 })))
                })
        }

        // 已归档容器不再进侧栏（issue #9）：数据仍在 ShellStore.archivedModel，
        // 留给未来的设置页做归档资源查看/恢复/彻底删除
        return out
    }

    // 行构造：所有角色都填充，保证 ListModel 角色集稳定
    function row(type, extra) {
        return Object.assign({
            type: type,
            name: "", count: 0, open: false, path: "", topGap: 0,
            title: "", cwd: "", sheetCount: 0, containerId: "",
            label: "", detail: "", archived: false,
            grouped: false, groupFirst: false, groupLast: false,
            runningCount: 0, waitingCount: 0, unreadCount: 0, errorCount: 0, lastActiveAt: 0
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
            font.pixelSize: Theme.uiBase
            font.weight: Theme.weightSemibold
            color: Theme.foreground
        }

        Row {
            anchors.right: parent.right
            anchors.rightMargin: Theme.space5
            anchors.verticalCenter: parent.verticalCenter
            spacing: Theme.space3

            // 「新建」药丸按钮
            Rectangle {
                id: newPill
                width: newLabel.implicitWidth + 26
                height: 28
                radius: Theme.radiusControl
                color: newMouse.containsMouse ? Theme.hover : Theme.card
                border.width: 1
                border.color: Theme.line
                // 按压反馈落在可见矩形上（旧写法绑在 MouseArea 上是死绑定，issue_3）
                opacity: newMouse.pressed ? 0.7 : 1
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                Row {
                    id: newLabel
                    anchors.centerIn: parent
                    spacing: Theme.space2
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
                        font.pixelSize: Theme.uiXs
                        font.weight: Theme.weightMedium
                        color: Theme.foreground
                    }
                }
                MouseArea {
                    id: newMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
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
        anchors.leftMargin: Theme.space5
        anchors.rightMargin: Theme.space5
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
            // Pi harness 是品牌字面量，不翻译
            text: "Pi harness"
            onTriggered: ShellStore.createContainerWithPage(
                sidebarRoot.headerPlusAnchorPath, "session")
        }
        StyledMenuItem {
            objectName: "newSheetMenu.sidebar.terminal"
            text: qsTr("终端")
            onTriggered: ShellStore.createContainerWithPage(
                sidebarRoot.headerPlusAnchorPath, "terminal")
        }
        StyledMenuItem {
            objectName: "newSheetMenu.sidebar.codespace"
            text: qsTr("代码空间")
            onTriggered: ShellStore.createContainerWithPage(
                sidebarRoot.headerPlusAnchorPath, "codespace")
        }
        StyledMenuItem {
            objectName: "newSheetMenu.sidebar.thinking"
            text: qsTr("Thinking")
            onTriggered: ShellStore.createContainerWithPage(
                sidebarRoot.headerPlusAnchorPath, "thinking")
        }
    }

    // 项目头右键菜单；objectName 沿用 newSheetMenu.* 约定
    StyledMenu {
        id: projectActionsMenu
        objectName: "projectActionsMenu.sidebar"

        StyledMenuItem {
            objectName: "projectActionsMenu.sidebar.remove"
            text: qsTr("移除项目…")
            onTriggered: ShellStore.removeProject(sidebarRoot.projectActionsAnchorPath)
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
        anchors.bottom: sidebarFooter.top
        model: sidebarRoot.rowsModel
        boundsBehavior: Flickable.StopAtBounds
        reuseItems: true
        cacheBuffer: 320

        delegate: DelegateChooser {
            role: "type"

            DelegateChoice {
                roleValue: "project"

                // 项目包裹 Item 给分组头顶部留组间呼吸（topGap，首个分组为 0），
                // 头部自身 28 高 + 底部 2 间距（height = topGap + 30）
                Item {
                    id: projectWrap
                    required property string name
                    required property int count
                    required property bool open
                    required property string path
                    required property int topGap

                    width: ListView.view ? ListView.view.width : 0
                    height: projectWrap.topGap + 30

                    SidebarProjectHeader {
                        y: projectWrap.topGap
                        name: projectWrap.name
                        count: projectWrap.count
                        open: projectWrap.open
                        path: projectWrap.path
                        onMenuRequested: function(anchor, path) {
                            sidebarRoot.headerPlusAnchorPath = path
                            headerPlusMenu.popupBelowRightEdgeOf(anchor, 6)
                        }
                        onActionsRequested: function(anchor, path) {
                            if (path === "__chats__")
                                return   // 「聊天」不是真实项目：没有可动作项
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
                    spacing: Theme.space3

                    Glyph {
                        anchors.verticalCenter: parent.verticalCenter
                        name: "pulse"
                        size: 13
                        tint: Theme.mutedForeground
                    }
                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: qsTr("最近")
                        font.pixelSize: Theme.uiBase
                        font.weight: Theme.weightSemibold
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
                        anchors.leftMargin: Theme.space6
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: Theme.space3
                        Text {
                            anchors.verticalCenter: parent.verticalCenter
                            text: sectionRoot.label
                            font.pixelSize: Theme.uiXs
                            font.weight: Theme.weightSemibold
                            font.letterSpacing: 0.4
                            color: Theme.faint
                        }
                        Text {
                            anchors.verticalCenter: parent.verticalCenter
                            text: String(sectionRoot.count)
                            font.pixelSize: Theme.ui2xs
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
                    // 对齐缩进后的容器标题 x=36（8 行边距 + 16 缩进 + 12 卡内距）
                    leftPadding: Theme.space4 + Theme.space7 + Theme.space6
                    topPadding: 2
                    bottomPadding: 2
                    text: emptyRoot.detail
                    font.pixelSize: Theme.uiSm
                    color: Theme.faint
                }
            }

            DelegateChoice {
                roleValue: "noresult"

                Column {
                    width: ListView.view ? ListView.view.width : 0
                    leftPadding: 14
                    topPadding: 10
                    spacing: Theme.space1
                    Text {
                        text: qsTr("没有匹配结果。")
                        font.pixelSize: Theme.uiSm
                        color: Theme.mutedForeground
                    }
                    Text {
                        text: qsTr("试试容器标题、目录或项目名。")
                        font.pixelSize: Theme.uiXs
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

    // ---- 底部：设置入口（齿轮，docs/subapp-framework.md §6.4；应用菜单同款
    // 唤起 ShellStore.settingsOpen，SettingsWindow 独立顶窗渲染）----
    Item {
        id: sidebarFooter
        height: 40
        anchors.bottom: parent.bottom
        anchors.left: parent.left
        anchors.right: parent.right

        IconButton {
            objectName: "settingsEntry"
            anchors.left: parent.left
            anchors.leftMargin: Theme.space5
            anchors.verticalCenter: parent.verticalCenter
            baseSize: 26
            name: "gear"
            iconSize: 13
            onActivated: ShellStore.settingsOpen = true
        }
    }
}
