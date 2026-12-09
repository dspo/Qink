pragma ComponentBehavior: Bound
import QtQuick

// 恢复占位页：manual 恢复策略的 sheet 在容器装载后先落在这里——页签标题已是
// titleCache（handle 初值），真 body 不装载，等用户裁决：
//   重新打开 → ShellStore.liftGate：SheetHost 的 Loader 换成真 body
//             （web 从描述符 url 起航）
//   关闭     → ShellStore.closeSheetById：走产品路径摘页签并立即持久化
// 与 PlaceholderSheet（未实现 kind 的占位）是两回事：这里挡的是「有真实
// 内容物、但按策略不自动重载」的 sheet。
Item {
    id: root
    objectName: "restoreGateSheet"

    required property string sheetId

    // SheetHost 注入：属性上报协议句柄（docs/sheet-handle-protocol.md）
    required property SheetHandle handle

    Column {
        anchors.centerIn: parent
        spacing: Theme.space6

        Glyph {
            anchors.horizontalCenter: parent.horizontalCenter
            name: root.handle.glyph
            size: 32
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
            text: qsTr("上次会话遗留的页面，未自动重新加载。")
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
        }

        Row {
            anchors.horizontalCenter: parent.horizontalCenter
            spacing: Theme.space4

            ActionButton {
                label: qsTr("重新打开")
                primary: true
                onActivated: ShellStore.liftGate(root.sheetId)
            }
            ActionButton {
                label: qsTr("关闭")
                danger: true
                onActivated: ShellStore.closeSheetById(root.sheetId)
            }
        }
    }
}
