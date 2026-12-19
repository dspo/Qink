pragma ComponentBehavior: Bound
import QtQuick
import QtQml.Models

// 侧栏：会话头部（新建/分组/搜索）+ 项目分组的容器列表 + 过滤。
// 行集构建/过滤/排序由 C++ SidebarLogic 产出，经 rebuildRows 先算后同步写入
// rowsModel（type 分节），ListView + DelegateChooser 分派；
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

    // 模型行快照适配：ListModel.get(i) 的惰性角色对象先转为纯对象数组，再交
    // C++ SidebarLogic 做分组/过滤/排序（业务逻辑不在 QML 内嵌 JS）。
    function modelRows(model, keys) {
        const out = []
        for (let i = 0; i < model.count; i++) {
            const src = model.get(i), row = {}
            for (const key of keys) row[key] = src[key]
            out.push(row)
        }
        return out
    }

    function buildRows() {
        return SidebarLogic.buildRows(
            modelRows(ShellStore.containersModel, ["id", "title", "cwd", "branch", "projectId",
                "sheetCount", "runningCount", "waitingCount", "unreadCount", "errorCount",
                "lastActiveAt", "updatedAt"]),
            modelRows(ShellStore.projectsModel, ["id", "name", "deleted"]),
            grouping, query, searchOpen, collapsed)
    }

    function rebuildRows() {
        // 先构建目标行集，再就地同步（避免整表 clear+append 造成委托全重建/闪烁）
        const next = buildRows()
        let i = 0
        while (i < next.length && i < rowsModel.count) {
            const cur = rowsModel.get(i)
            const n = next[i]
            if (!SidebarLogic.sameIdentity(cur, n))
                break
            for (const key in n) {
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
            objectName: "newSheetMenu.sidebar.quickidea"
            text: qsTr("QuickIdea")
            onTriggered: ShellStore.createContainerWithPage(
                sidebarRoot.headerPlusAnchorPath, "quickidea")
        }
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
