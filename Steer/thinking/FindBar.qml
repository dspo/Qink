pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 会话内查找条：模型侧索引的视觉面。检索/命中 role 写入/虚拟定位跳转
// 都在 TranscriptView（模型持有方）完成，本组件只收查询、报计数、发意图。
Rectangle {
    id: root

    readonly property string query: input.text
    property int current: 0
    property int total: 0
    // 查询词回填（bench/程序化开查找用；赋值即触发重检索）
    property alias inputText: input.text

    signal searchRequested(string query)
    signal nextRequested()
    signal previousRequested()
    signal closed()

    implicitWidth: 340
    implicitHeight: 36
    radius: Theme.radiusControl
    color: Theme.popover
    border.width: 1
    border.color: Theme.borderColor

    function focusInput() {
        input.forceActiveFocus()
        input.selectAll()
    }

    Row {
        anchors.fill: parent
        anchors.margins: 6
        spacing: 6

        Text {
            text: "⌕"
            color: Theme.faint
            font.pixelSize: 14
            anchors.verticalCenter: parent.verticalCenter
        }

        Rectangle {
            width: findInputWidth.width
            height: 24
            radius: 6
            color: Theme.background
            border.width: 1
            border.color: input.activeFocus ? Theme.primary : Theme.borderColor
            anchors.verticalCenter: parent.verticalCenter

            TextMetrics {
                id: findInputWidth
                font: input.font
                text: "能装下一段像样的中文查询宽度再富余一点"
            }

            TextArea {
                id: input
                anchors.fill: parent
                anchors.leftMargin: 6
                anchors.rightMargin: 6
                verticalAlignment: TextInput.AlignVCenter
                placeholderText: qsTr("在会话内查找…")
                placeholderTextColor: Theme.faint
                color: Theme.foreground
                font.pixelSize: 12
                selectByMouse: true
                background: null
                activeFocusOnTab: true
                onTextChanged: root.searchRequested(root.query)
                Keys.onReturnPressed: (event) => {
                    root.nextRequested()
                    event.accepted = true
                }
                Keys.onEnterPressed: (event) => {
                    root.nextRequested()
                    event.accepted = true
                }
                Keys.onEscapePressed: (event) => {
                    root.closed()
                    event.accepted = true
                }

                Accessible.role: Accessible.EditableText
                Accessible.name: qsTr("会话内查找输入框")
            }
        }

        Text {
            text: root.total > 0
                ? qsTr("%1 / %2").arg(root.current + 1).arg(root.total)
                : (root.query === "" ? "" : qsTr("无命中"))
            color: root.total > 0 ? Theme.foreground : Theme.faint
            font.pixelSize: 11
            anchors.verticalCenter: parent.verticalCenter
        }

        Item {
            width: 20
            height: 24
            anchors.verticalCenter: parent.verticalCenter

            Text {
                anchors.centerIn: parent
                text: "↑"
                color: prevMouse.containsMouse ? Theme.primary : Theme.faint
                font.pixelSize: 13
            }
            MouseArea {
                id: prevMouse
                anchors.fill: parent
                anchors.margins: -3
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                enabled: root.total > 0
                onClicked: root.previousRequested()
            }
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("上一处命中")
        }

        Item {
            width: 20
            height: 24
            anchors.verticalCenter: parent.verticalCenter

            Text {
                anchors.centerIn: parent
                text: "↓"
                color: nextMouse.containsMouse ? Theme.primary : Theme.faint
                font.pixelSize: 13
            }
            MouseArea {
                id: nextMouse
                anchors.fill: parent
                anchors.margins: -3
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                enabled: root.total > 0
                onClicked: root.nextRequested()
            }
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("下一处命中")
        }

        Item {
            width: 20
            height: 24
            anchors.verticalCenter: parent.verticalCenter

            Text {
                anchors.centerIn: parent
                text: "×"
                color: closeMouse.containsMouse ? Theme.primary : Theme.faint
                font.pixelSize: 13
            }
            MouseArea {
                id: closeMouse
                anchors.fill: parent
                anchors.margins: -3
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.closed()
            }
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("关闭查找")
        }
    }
}
