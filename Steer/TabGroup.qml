pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls

// 一组页签：胶囊轨道 + 浮起药丸 + 页签标签 + 关闭 + 加号菜单。
// 只画页签条；sheet body 由 SheetHost 持久层投影（body 不在此销毁/重建）。
Item {
    id: groupRoot

    required property var node
    required property var canvas

    readonly property bool isZoomed: ShellStore.zoomedNid === node.nid
    readonly property int active: ShellStore.activeFor(node.nid)
    readonly property var sheetIds: node.sheets
    readonly property int count: sheetIds.length
    readonly property real tabW: canvas.tabWidthFor(width - Theme.swMargin, count)

    // 活口重排：拖拽悬停本组页签条时，插入槽落在“摘走源页签后”的序号上
    readonly property int gapSlot: {
        if (!canvas.drag || !canvas.dropSpec)
            return -1
        if (canvas.dropSpec.mode !== "bar" || canvas.dropSpec.nid !== node.nid)
            return -1
        let g = canvas.dropSpec.index
        const d = canvas.drag
        if (d.fromNid === node.nid && g > d.fromIdx)
            g--
        return g
    }

    // 页签 i 的显示槽：源页签摘走后收紧，落点活口之后让位右移
    function slotFor(i) {
        let s = i
        const d = canvas.drag
        if (d && d.fromNid === node.nid && i > d.fromIdx)
            s--
        if (gapSlot >= 0 && s >= gapSlot)
            s++
        return s
    }

    // ---- 轨道 ----
    Rectangle {
        x: Theme.swMargin
        y: Theme.swLift
        width: parent.width - Theme.swMargin
        height: Theme.swHeight
        radius: 17 // tuned: track half-height (swHeight / 2)
        color: Theme.inset
        border.width: 1
        border.color: Theme.borderColor
    }

    // ---- 药丸 ----
    Rectangle {
        id: pill
        y: Theme.swLift + Theme.swContentInset
        x: groupRoot.canvas.tabBaseX + groupRoot.slotFor(groupRoot.active) * (groupRoot.tabW + Theme.swGap)
        width: groupRoot.tabW
        height: Theme.swPill
        radius: 13 // tuned: pill half-height (swPill / 2)
        color: Theme.card
        border.width: 1
        border.color: Theme.borderColor
        visible: groupRoot.count > 0

        // 拖拽期间停用补间：活口即时跟手；落子后的归位/滑动才走动画
        Behavior on x {
            enabled: !groupRoot.canvas.drag
            NumberAnimation {
                duration: Theme.motionSlide
                easing.type: Easing.OutCubic
            }
        }
    }

    // ---- 页签标签层 ----
    Repeater {
        model: groupRoot.sheetIds

        delegate: Item {
            id: tabItem
            objectName: "tab"
            required property int index
            required property string modelData
            readonly property bool isActive: index === groupRoot.active
            readonly property SheetHandle handle: ShellStore.handleFor(modelData)
            // 读屏（issue_14 a11y）：页签是可激活按钮，名字带待答态；装饰性
            // 子项（图标/点/进度条）各自 Accessible.ignored
            Accessible.role: Accessible.Button
            Accessible.name: tabItem.handle.waiting
                ? qsTr("%1，待你回答").arg(tabItem.handle.title)
                : tabItem.handle.title
            Accessible.onPressAction: ShellStore.activateTab(groupRoot.node.nid, tabItem.index)
            // 拖拽中的源页签（宽松判空：var 属性可能短暂为 undefined）
            readonly property bool isDragSource: groupRoot.canvas.drag != null
                && groupRoot.canvas.drag.sheetId === tabItem.modelData

            // HoverHandler 与子项 MouseArea 不抢 hover：移到关闭钮上时整页签仍视为悬浮
            HoverHandler { id: tabHover }

            x: groupRoot.canvas.tabBaseX + groupRoot.slotFor(tabItem.index) * (groupRoot.tabW + Theme.swGap)
            y: Theme.swLift + Theme.swContentInset
            width: groupRoot.tabW
            height: Theme.swPill
            // 源页签隐身（幽灵代表它），其余页签滑向活口；拖拽中即时跟手；
            // 按压降透明度是点击反馈（issue_3），拖拽隐身优先
            opacity: tabItem.isDragSource ? 0 : (tabMouse.pressed ? 0.85 : 1)
            Behavior on x {
                enabled: !groupRoot.canvas.drag
                NumberAnimation {
                    duration: Theme.motionFast
                    easing.type: Easing.OutCubic
                }
            }
            Behavior on opacity { NumberAnimation { duration: Theme.motionFast } }

            // 未选中 hover wash
            Rectangle {
                anchors.fill: parent
                radius: 13 // tuned: pill half-height
                color: !tabItem.isActive && tabHover.hovered && !tabItem.isDragSource
                    ? Theme.hover : Theme.hoverOff
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }
            }

            // 注意力脉冲（终端 BEL → handle.bellAt，§9 终端行）：短暂品牌色
            // wash 两次淡入淡出（OpacityAnimator 走渲染线程）。动画落在独立
            // overlay 的 opacity 上，不碰 tabItem.opacity（那里有拖拽隐身
            // binding，动画式写入会拆绑定）。不可见页签不重放——脉冲是瞬态
            // 提醒，不积压补放
            readonly property real bellAt: tabItem.handle.bellAt
            onBellAtChanged: {
                if (bellAt <= 0 || !tabItem.visible)
                    return
                bellFlash.visible = true
                bellPulse.restart()
            }
            Rectangle {
                id: bellFlash
                anchors.fill: parent
                radius: 13 // tuned: pill half-height
                color: Theme.primary
                opacity: 0
                visible: false
                Accessible.ignored: true
                SequentialAnimation {
                    id: bellPulse
                    loops: 2
                    alwaysRunToEnd: true
                    OpacityAnimator { target: bellFlash; from: 0; to: 0.3; duration: 110 }
                    OpacityAnimator { target: bellFlash; from: 0.3; to: 0; duration: 110 }
                    onStopped: bellFlash.visible = false
                }
            }

            MouseArea {
                id: tabMouse
                anchors.fill: parent
                hoverEnabled: true
                acceptedButtons: Qt.LeftButton | Qt.RightButton
                cursorShape: Qt.PointingHandCursor

                property point pressPos
                property bool dragging: false

                onPressed: function(mouse) {
                    pressPos = Qt.point(mouse.x, mouse.y)
                    dragging = false
                }

                onPositionChanged: function(mouse) {
                    if (!pressed)
                        return
                    if (!dragging) {
                        // move 事件里 button(单数) 恒为 NoButton，按下的键在 buttons(复数)
                        if (!(mouse.buttons & Qt.LeftButton))
                            return
                        if (Math.abs(mouse.x - pressPos.x) < 6 && Math.abs(mouse.y - pressPos.y) < 6)
                            return
                        dragging = true
                        // 不在拖拽启动时重置 zoomedNid：zoom 复位会重建委托并销毁
                        // 这个按住中的 MouseArea（丢抓取、拖拽中断）；zoom 在落子后清除
                        let p0 = tabMouse.mapToItem(groupRoot.canvas, tabItem.width / 2, tabItem.height / 2)
                        groupRoot.canvas.drag = {
                            sheetId: tabItem.modelData,
                            fromNid: groupRoot.node.nid,
                            fromIdx: tabItem.index
                        }
                        groupRoot.canvas.dragPos = p0
                        groupRoot.canvas.dropSpec = groupRoot.canvas.computeDrop(p0.x, p0.y)
                    }
                    const p = tabMouse.mapToItem(groupRoot.canvas, mouse.x, mouse.y)
                    groupRoot.canvas.dragPos = p
                    groupRoot.canvas.dropSpec = groupRoot.canvas.computeDrop(p.x, p.y)
                }

                onReleased: function(mouse) {
                    if (dragging) {
                        groupRoot.canvas.performDrop()
                    } else if (mouse.button === Qt.RightButton) {
                        tabMenu.popup(tabItem, 0, tabItem.height + 2)
                    } else if (mouse.button === Qt.LeftButton) {
                        if (ShellStore.zoomedNid !== "" && ShellStore.zoomedNid !== groupRoot.node.nid)
                            ShellStore.zoomedNid = ""
                        ShellStore.activateTab(groupRoot.node.nid, tabItem.index)
                    }
                    dragging = false
                }
                onDoubleClicked: ShellStore.toggleZoom(groupRoot.node.nid)
            }

            Row {
                anchors.centerIn: parent
                spacing: 5 // tuned: pill icon-label gap
                leftPadding: 9
                rightPadding: 9

                // 图标槽：有 favicon 显真彩 Image，否则线描 Glyph（Row 会给不可见
                // 子项占位，两者须叠放同一 12×12 槽内）
                Item {
                    width: 12
                    height: 12
                    anchors.verticalCenter: parent.verticalCenter

                    Image {
                        anchors.fill: parent
                        visible: tabItem.handle.icon !== ""
                        source: tabItem.handle.icon
                        sourceSize: Qt.size(12, 12)
                        fillMode: Image.PreserveAspectFit
                        asynchronous: true
                        // favicon 是品牌资产，不吃主题 tint（有意区别于 Glyph）
                        Accessible.ignored: true
                    }

                    Glyph {
                        anchors.centerIn: parent
                        visible: tabItem.handle.icon === ""
                        name: tabItem.handle.glyph
                        size: 12
                        tint: tabItem.isActive ? Theme.foreground : Theme.mutedForeground
                        Behavior on tint { ColorAnimation { duration: Theme.motionFast } }
                    }
                }

                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    // 待答点占位时标题让宽（点 6 + 间距 5），不挤关闭钮
                    width: Math.min(implicitWidth, groupRoot.tabW - 44 - (tabItem.handle.waiting ? 11 : 0))
                    text: tabItem.handle.title
                    font.pixelSize: Theme.uiBase
                    font.weight: Theme.weightMedium
                    color: tabItem.isActive ? Theme.foreground : Theme.mutedForeground
                    elide: Text.ElideRight
                    Behavior on color { ColorAnimation { duration: Theme.motionFast } }
                }

                // 待答琥珀点（issue_14）：warn 色，与未读蓝圈/错误红点区分——
                // 「现在等你」的持续态，应答/退休即灭（handle.waiting 驱动）；
                // hover 提示「待你回答」
                Rectangle {
                    id: waitingDot
                    objectName: "tabWaitingDot"
                    visible: tabItem.handle.waiting
                    anchors.verticalCenter: parent.verticalCenter
                    width: 6
                    height: 6
                    radius: 3 // tuned: waiting-dot half-width
                    color: Theme.warn
                    Accessible.ignored: true
                    HoverHandler { id: waitingDotHover }
                    ToolTip.visible: waitingDotHover.hovered
                    ToolTip.delay: 400
                    ToolTip.text: qsTr("待你回答")
                }
            }

            // OSC 9;4 进度指示（终端 body 写 handle.progressPercent/progressError，
            // §9 终端行）：底缘 2px 条——确定态按百分比铺宽（primary），错误态
            // 整条 destructive；无百分比的进行中（indeterminate/pause）不画条，
            // 由侧栏容器行 busy spinner 外显（§8 读侧分工）
            Rectangle {
                anchors.bottom: parent.bottom
                anchors.left: parent.left
                height: 2
                radius: 1 // tuned: progress-bar half-height
                visible: tabItem.handle.progressPercent >= 0
                    || tabItem.handle.progressError
                width: tabItem.handle.progressError
                    ? parent.width
                    : parent.width * tabItem.handle.progressPercent / 100
                color: tabItem.handle.progressError ? Theme.destructive : Theme.primary
                Behavior on width { NumberAnimation { duration: Theme.motionFast } }
                Accessible.ignored: true
            }

            // 关闭按钮：hover 显形
            IconButton {
                anchors.right: parent.right
                anchors.rightMargin: 2 // tuned: close-button pill inset
                anchors.verticalCenter: parent.verticalCenter
                width: 20
                baseSize: 20
                iconSize: 10
                name: "close"
                tint: Theme.mutedForeground
                opacity: tabHover.hovered && !tabItem.isDragSource ? 1 : 0
                Behavior on opacity { NumberAnimation { duration: Theme.motionFast } }
                onActivated: ShellStore.closeTab(groupRoot.node.nid, tabItem.index)
            }
        }
    }

    // ---- 页签右键菜单 ----
    StyledMenu {
        id: tabMenu

        StyledMenuItem {
            text: qsTr("向右拆分")
            onTriggered: ShellStore.splitWithNew(groupRoot.node.nid, "right", "web")
        }
        StyledMenuItem {
            text: groupRoot.isZoomed ? qsTr("取消缩放") : qsTr("缩放")
            onTriggered: ShellStore.toggleZoom(groupRoot.node.nid)
        }
        StyledMenuItem {
            text: qsTr("关闭其他")
            enabled: groupRoot.count > 1
            onTriggered: ShellStore.closeOtherTabs(groupRoot.node.nid, groupRoot.active)
        }
        StyledMenuSeparator {}
        StyledMenuItem {
            text: qsTr("关闭页签")
            onTriggered: ShellStore.closeTab(groupRoot.node.nid, groupRoot.active)
        }
    }

    // ---- 轨道右端「+」：可实例化页面菜单 ----
    IconButton {
        id: plusButton
        x: parent.width - 26
        y: Theme.swLift + 7
        width: 20
        baseSize: 20
        iconSize: 11
        name: "plus"
        visible: groupRoot.count > 0
        onActivated: plusMenu.popupBelowRightEdgeOf(plusButton, 6)
    }

    StyledMenu {
        id: plusMenu
        objectName: "newSheetMenu.tabGroup"

        StyledMenuItem {
            objectName: "newSheetMenu.tabGroup.quickidea"
            text: qsTr("QuickIdea")
            onTriggered: ShellStore.instantiate("quickidea", groupRoot.node.nid,
                { root: ShellStore.containerOf(ShellStore.activeContainerId).cwd })
        }
        StyledMenuItem {
            text: qsTr("Web 浏览器")
            onTriggered: ShellStore.instantiate("web", groupRoot.node.nid)
        }
        StyledMenuItem {
            // Pi harness 是品牌字面量，不翻译
            text: "Pi harness"
            onTriggered: ShellStore.instantiate("session", groupRoot.node.nid)
        }
        StyledMenuItem {
            objectName: "newSheetMenu.tabGroup.terminal"
            text: qsTr("终端")
            onTriggered: ShellStore.instantiate("terminal", groupRoot.node.nid)
        }
        StyledMenuItem {
            objectName: "newSheetMenu.tabGroup.codespace"
            text: qsTr("代码空间")
            onTriggered: ShellStore.instantiate("codespace", groupRoot.node.nid,
                { root: ShellStore.containerOf(ShellStore.activeContainerId).cwd })
        }
        StyledMenuItem {
            objectName: "newSheetMenu.tabGroup.thinking"
            text: qsTr("Thinking")
            // workspaceRoot 种进描述符（body 的 open 面；对齐 createContainerWithPage）
            onTriggered: ShellStore.instantiate("thinking", groupRoot.node.nid,
                { workspaceRoot: ShellStore.containerOf(ShellStore.activeContainerId).cwd })
        }
    }
}
