pragma ComponentBehavior: Bound
import QtQuick

// Hello World sheet 占位：不接线任何真实面板功能
Item {
    id: root

    property string sheetId: ""
    property int taps: 0

    readonly property var info: ShellStore.sheetInfo(sheetId)

    Column {
        anchors.centerIn: parent
        spacing: 10

        Glyph {
            anchors.horizontalCenter: parent.horizontalCenter
            name: root.info.glyph
            size: 28
            tint: Theme.faint
        }

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: root.info.title
            font.pixelSize: 15
            font.weight: Font.DemiBold
            color: Theme.foreground
        }

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: qsTr("Hello World · 表面复刻，功能未接线")
            font.pixelSize: 12
            color: Theme.mutedForeground
        }

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: root.sheetId
            font.pixelSize: 11
            font.family: Theme.monoFont
            color: Theme.faint
        }

        ActionButton {
            anchors.horizontalCenter: parent.horizontalCenter
            primary: root.taps === 0
            label: root.taps === 0 ? qsTr("打一声招呼") : qsTr("已招呼 × %1").arg(root.taps)
            onActivated: root.taps++
        }
    }
}
