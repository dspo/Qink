pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 选区浮动动作菜单：贴选区包围盒上方（放不下翻下方），[引用并批注 | 拷贝]
// 两动作并排（文案仿 pi-app）。定位由宿主（TranscriptView）按
// SelectionController 的 info.rect 给出；拷贝经 copyRequested 上抛宿主
// 直调控制器 copyCurrent（写系统剪贴板，text/plain 必有、含格式化块时
// 附 text/markdown）；Esc/滚动/流式重排会经控制器 clearSelection 让菜单作废。
// commentEnabled=false（只读页签：没有可落的 QuoteComposer）时「引用并批注」
// 与其后的分隔线整组不出现，菜单只剩拷贝。
Rectangle {
    id: root

    property var info: null
    property bool commentEnabled: true

    signal commentRequested()
    signal copyRequested()

    readonly property string accessibleName:
        commentEnabled ? qsTr("引用并批注 / 拷贝") : qsTr("拷贝")

    width: menuRow.implicitWidth + 24
    height: 34
    radius: Theme.radiusControl
    color: menuRow.childHovered ? Theme.hover : Theme.popover
    opacity: menuRow.childPressed ? 0.8 : 1
    border.width: 1
    border.color: Theme.borderColor

    Row {
        id: menuRow
        anchors.centerIn: parent
        spacing: Theme.space4

        property bool childHovered: commentAction.hovered || copyAction.hovered
        property bool childPressed: commentAction.pressed || copyAction.pressed

        MenuAction {
            id: commentAction
            objectName: "selectionMenuComment" // qmltest 探针
            visible: root.commentEnabled
            glyph: "❝"
            label: qsTr("引用并批注")
            glyphTint: Theme.primary
            onActivated: root.commentRequested()
        }
        Rectangle {
            visible: root.commentEnabled
            width: 1
            height: 14
            color: Theme.borderColor
            anchors.verticalCenter: parent.verticalCenter
        }
        MenuAction {
            id: copyAction
            objectName: "selectionMenuCopy" // qmltest 探针
            label: qsTr("拷贝")
            onActivated: root.copyRequested()
        }
        Rectangle {
            width: 1
            height: 14
            color: Theme.borderColor
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            text: root.info ? qsTr("%1 块 · %2 字").arg(root.info.blockCount).arg(root.info.text.length) : ""
            color: Theme.faint
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiXs
            anchors.verticalCenter: parent.verticalCenter
        }
    }

    component MenuAction: Item {
        id: action

        property string label: ""
        property string glyph: ""
        property color glyphTint: Theme.foreground
        property bool hovered: actionMouse.containsMouse
        property bool pressed: actionMouse.pressed
        signal activated()

        width: actionRow.implicitWidth
        height: 20
        anchors.verticalCenter: parent.verticalCenter

        Row {
            id: actionRow
            anchors.verticalCenter: parent.verticalCenter
            spacing: 4

            Text {
                visible: action.glyph !== ""
                text: action.glyph
                color: action.glyphTint
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiSm
                anchors.verticalCenter: parent.verticalCenter
            }
            Text {
                text: action.label
                color: action.hovered ? Theme.foreground : Theme.mutedForeground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiSm
                anchors.verticalCenter: parent.verticalCenter
            }
        }

        MouseArea {
            id: actionMouse
            anchors.fill: parent
            cursorShape: Qt.PointingHandCursor
            hoverEnabled: true
            onClicked: action.activated()
        }

        Accessible.role: Accessible.Button
        Accessible.name: action.label
    }

    Accessible.role: Accessible.Button
    Accessible.name: root.accessibleName
}
