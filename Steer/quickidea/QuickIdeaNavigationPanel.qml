pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer

// 导航面板：引用 / 文档符号 / 工作区符号搜索 / 调用与类型层级。
Rectangle {
    id: root

    required property QuickIdeaController controller
    readonly property NavigationController nav: controller.navigation

    color: Theme.background

    function focusSymbolSearch() {
        if (!root.nav.symbolsMode) return
        symbolInput.focusInput()
    }

    function refreshActive() {
        if (root.nav.mode === "references") root.nav.findReferences()
        else if (root.nav.mode === "outline") root.nav.findDocumentSymbols()
        else if (root.nav.mode === "hierarchy") root.nav.requestHierarchy(root.nav.hierarchyIncoming)
    }

    onVisibleChanged: if (visible) Qt.callLater(root.focusSymbolSearch)

    Connections {
        target: root.nav
        function onModeChanged() { Qt.callLater(root.focusSymbolSearch) }
    }

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: Theme.space5
        spacing: Theme.space4

        RowLayout {
            Layout.fillWidth: true
            spacing: Theme.space3

            Text {
                Layout.fillWidth: true
                text: root.nav.title
                elide: Text.ElideRight
                font.pixelSize: Theme.uiSm
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            QuickIdeaSmallButton {
                visible: root.nav.mode === "hierarchy"
                label: root.nav.hierarchyKind === "type"
                    ? (root.nav.hierarchyIncoming ? qsTr("父类型") : qsTr("子类型"))
                    : (root.nav.hierarchyIncoming ? qsTr("调用者") : qsTr("被调用者"))
                onActivated: root.nav.requestHierarchy(!root.nav.hierarchyIncoming)
            }
            QuickIdeaSmallButton {
                label: qsTr("刷新")
                onActivated: root.refreshActive()
            }
            IconButton {
                Layout.preferredWidth: 22
                Layout.preferredHeight: 22
                baseSize: 22
                name: "close"
                iconSize: 10
                onActivated: root.nav.close()
            }
        }

        QuickIdeaTextField {
            id: symbolInput
            visible: root.nav.symbolsMode
            Layout.fillWidth: true
            placeholderText: qsTr("输入符号名搜索（回车）")
            text: root.nav.symbolQuery
            onEdited: function(text) {
                root.nav.symbolQuery = text
                searchTimer.restart()
            }
            onAccepted: root.nav.searchWorkspaceSymbols(symbolInput.currentText)
        }

        Timer {
            id: searchTimer
            interval: 220
            repeat: false
            onTriggered: root.nav.searchWorkspaceSymbols(symbolInput.currentText)
        }

        Text {
            Layout.fillWidth: true
            visible: root.nav.activeModel && root.nav.activeModel.count === 0
            text: root.nav.statusText.length > 0 ? root.nav.statusText : qsTr("暂无结果")
            font.pixelSize: Theme.uiXs
            color: Theme.faint
        }

        ListView {
            id: list

            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            model: root.nav.activeModel
            boundsBehavior: Flickable.StopAtBounds
            activeFocusOnTab: true
            currentIndex: -1
            focus: false

            function moveCurrent(delta) {
                const count = list.count
                if (count <= 0) return
                const current = list.currentIndex
                const next = current < 0
                    ? (delta > 0 ? 0 : count - 1)
                    : Math.max(0, Math.min(count - 1, current + delta))
                list.currentIndex = next
                list.positionViewAtIndex(next, ListView.Contain)
            }

            Keys.onUpPressed: function(event) {
                list.moveCurrent(-1)
                event.accepted = true
            }
            Keys.onDownPressed: function(event) {
                list.moveCurrent(1)
                event.accepted = true
            }
            Keys.onReturnPressed: {
                if (list.currentIndex >= 0)
                    root.nav.openActiveItem(list.currentIndex)
            }
            Keys.onEnterPressed: {
                if (list.currentIndex >= 0)
                    root.nav.openActiveItem(list.currentIndex)
            }
            Keys.onEscapePressed: root.nav.close()

            delegate: Rectangle {
                id: row

                required property string name
                required property string detail
                required property string kind
                required property string path
                required property string relPath
                required property int line
                required property int col
                required property int endLine
                required property int endCol
                required property int index

                width: list.width
                height: 30
                radius: Theme.radiusSmall
                color: row.index === list.currentIndex ? Theme.accent
                    : (rowMouse.containsMouse ? Theme.hover : Theme.hoverOff)

                Accessible.role: Accessible.ListItem
                Accessible.name: row.name + " "
                    + row.relPath + ":" + (row.line + 1) + ":" + (row.col + 1)

                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: Theme.space3
                    anchors.rightMargin: Theme.space3
                    spacing: Theme.space3

                    Text {
                        Layout.preferredWidth: 48
                        text: row.kind
                        elide: Text.ElideRight
                        font.pixelSize: Theme.ui2xs
                        color: Theme.faint
                    }
                    Text {
                        Layout.fillWidth: true
                        text: row.name
                        elide: Text.ElideRight
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.uiXs
                        font.weight: Theme.weightMedium
                        color: Theme.foreground
                    }
                    Text {
                        Layout.fillWidth: true
                        text: row.relPath + ":" + (row.line + 1) + ":" + (row.col + 1)
                        elide: Text.ElideMiddle
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.ui2xs
                        color: Theme.mutedForeground
                    }
                }

                MouseArea {
                    id: rowMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    onClicked: {
                        list.currentIndex = row.index
                        root.nav.openActiveItem(row.index)
                    }
                }
            }
        }
    }
}
