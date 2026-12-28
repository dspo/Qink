pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls

// 浏览器上下文回显 sheet（demo，surface kind = browsercontext）：
// 只读消费宿主 BrowserContext 单例的 contextJson —— 浏览器页面里选中文本或
// 用元素拾取器点选元素后，这里显示有界、agent 可读的 JSON 快照（字段上限与
// 截断标记见 BrowserContext.h）。暂不接 agent；本 sheet 不持有浏览器引用。
Item {
    id: root

    objectName: "browserContextSheet"

    // SheetHost 注入：属性上报协议句柄（docs/sheet-handle-protocol.md）
    required property SheetHandle handle

    readonly property bool hasContext: BrowserContext.hasContext
    readonly property string kindLabel: BrowserContext.selectionKind === "element"
        ? qsTr("页面元素") : qsTr("文本选区")

    function copyContext() {
        HostClipboard.setText(BrowserContext.contextJson)
    }

    Item {
        id: header
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: parent.top
        anchors.leftMargin: Theme.space7
        anchors.rightMargin: Theme.space7
        anchors.topMargin: Theme.space7
        height: 28

        Row {
            anchors.left: parent.left
            anchors.verticalCenter: parent.verticalCenter
            spacing: Theme.space5

            Text {
                text: qsTr("浏览器上下文")
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }

            Rectangle {
                visible: root.hasContext
                width: kindLabelText.implicitWidth + Theme.space6
                height: 20
                radius: Theme.radiusSmall
                color: Theme.accent

                Text {
                    id: kindLabelText
                    anchors.centerIn: parent
                    text: root.kindLabel
                    font.pixelSize: Theme.uiXs
                    color: Theme.primary
                }
            }
        }

        ActionButton {
            visible: root.hasContext
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            label: qsTr("复制 JSON")
            onActivated: root.copyContext()
        }
    }

    // 空态：告诉用户怎么触发选区/元素点选
    Column {
        visible: !root.hasContext
        anchors.centerIn: parent
        spacing: Theme.space5

        Glyph {
            anchors.horizontalCenter: parent.horizontalCenter
            name: "file-text"
            size: 28
            tint: Theme.faint
        }

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            text: qsTr("还没有选中内容")
            font.pixelSize: Theme.uiLg
            font.weight: Theme.weightSemibold
            color: Theme.foreground
        }

        Text {
            anchors.horizontalCenter: parent.horizontalCenter
            width: Math.max(120, Math.min(root.width - Theme.space9 * 2, 440))
            horizontalAlignment: Text.AlignHCenter
            wrapMode: Text.Wrap
            text: qsTr("在浏览器页面中选中文本；或点击浏览器工具栏的搜索图标进入元素拾取，再点击页面中的元素。")
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
        }
    }

    // 有界 JSON 快照：只读可选可复制，滚动查看
    Rectangle {
        id: card
        visible: root.hasContext
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.top: header.bottom
        anchors.bottom: footer.top
        anchors.leftMargin: Theme.space7
        anchors.rightMargin: Theme.space7
        anchors.topMargin: Theme.space6
        anchors.bottomMargin: Theme.space5
        radius: Theme.radiusCard
        color: Theme.inset
        border.width: 1
        border.color: Theme.borderColor

        Flickable {
            id: scroll
            anchors.fill: parent
            anchors.margins: Theme.space5
            clip: true
            boundsBehavior: Flickable.StopAtBounds
            contentWidth: width
            contentHeight: Math.max(height, contextEdit.implicitHeight)
            ScrollBar.vertical: ScrollBar {
                policy: ScrollBar.AsNeeded
            }

            TextEdit {
                id: contextEdit
                objectName: "browserContextJsonText"
                width: scroll.width
                readOnly: true
                selectByMouse: true
                wrapMode: TextEdit.Wrap
                text: BrowserContext.contextJson
                textFormat: TextEdit.PlainText
                font.family: Theme.monoFont
                font.pixelSize: Theme.uiXs
                color: Theme.foreground
                selectedTextColor: Theme.primaryForeground
                selectionColor: Theme.primary
                Accessible.role: Accessible.StaticText
                Accessible.name: qsTr("浏览器上下文 JSON 快照")
                onTextChanged: scroll.contentY = 0
            }
        }
    }

    Item {
        id: footer
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        anchors.leftMargin: Theme.space7
        anchors.rightMargin: Theme.space7
        anchors.bottomMargin: Theme.space6
        height: 18

        Text {
            visible: root.hasContext
            anchors.left: parent.left
            anchors.verticalCenter: parent.verticalCenter
            text: qsTr("%1 字符 · 有界 JSON 快照，可直接交给 agent 阅读")
                .arg(BrowserContext.contextJson.length)
            font.pixelSize: Theme.uiXs
            color: Theme.faint
        }
    }
}
