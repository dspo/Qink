pragma ComponentBehavior: Bound
import QtQuick

// 占位页：尚未实现的 sheet kind 的通用占位
Item {
    id: root

    property string sheetId: ""

    // SheetHost 注入：属性上报协议句柄（docs/sheet-handle-protocol.md；body 不查表）
    required property SheetHandle handle

    Column {
        anchors.centerIn: parent
        spacing: Theme.space5

        Glyph {
            anchors.horizontalCenter: parent.horizontalCenter
            name: root.handle.glyph
            size: 28
            tint: Theme.faint
        }

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: root.handle.title
            font.pixelSize: Theme.uiLg
            font.weight: Theme.weightSemibold
            color: Theme.foreground
        }

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: qsTr("该类型的页面尚未实现")
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
        }

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: root.sheetId
            font.pixelSize: Theme.uiXs
            font.family: Theme.monoFont
            color: Theme.faint
        }
    }
}
