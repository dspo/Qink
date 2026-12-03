pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 输入区：TextArea 原生（Enter 发送、Shift+Enter 换行）+ 引用 chips 槽。
// 引用（quotes）来源是 P2 的选区→引用链路；P1 槽位与 payload 通路就绪，
// chips 为空时槽收起。运行态路由（steer/followUp）由 ThinkingSheet 决定。
Rectangle {
    id: root

    // 引用 chips 槽：[{text, comment, source{...}}]，发送后清空
    property var quotes: []
    signal send(string text, var quotes)

    readonly property bool hasQuotes: quotes !== null && quotes !== undefined && quotes.length > 0

    implicitWidth: 400
    implicitHeight: chips.visible ? chips.height + inputWrap.height + 16 : inputWrap.height + 12
    color: Theme.card

    function fire() {
        const text = input.text.trim()
        if (text === "" && !hasQuotes)
            return
        root.send(text, root.quotes)
        input.clear()
        root.quotes = []
    }

    Column {
        id: col
        anchors.fill: parent
        anchors.margins: 6
        spacing: 6

        Flow {
            id: chips
            width: parent.width
            spacing: 6
            visible: root.hasQuotes

            Repeater {
                model: root.quotes

                Rectangle {
                    id: chip
                    required property var modelData
                    required property int index
                    readonly property string label: {
                        const snippet = String(modelData.text || "").replace(/\s+/g, " ").trim()
                        const head = snippet.length > 26 ? snippet.slice(0, 26) + "…" : snippet
                        const comment = String(modelData.comment || "").trim()
                        return comment ? "❝ " + head + " · " + comment : "❝ " + head
                    }
                    width: Math.min(chipText.implicitWidth + 34, chips.width)
                    height: 26
                    radius: 13
                    color: Theme.brandTint
                    border.width: 1
                    border.color: Theme.primary

                    Text {
                        id: chipText
                        x: 12
                        width: parent.width - 30
                        anchors.verticalCenter: parent.verticalCenter
                        text: chip.label
                        color: Theme.primary
                        font.pixelSize: 11
                        elide: Text.ElideRight
                    }
                    MouseArea {
                        // 点 chip 尾部 × 移除：命中区在 chip 右缘 18px
                        x: parent.width - 18
                        width: 18
                        height: parent.height
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                            const next = root.quotes.slice()
                            next.splice(chip.index, 1)
                            root.quotes = next
                        }
                    }
                }
            }
        }

        Rectangle {
            id: inputWrap
            width: parent.width
            height: Math.min(120, Math.max(44, input.implicitHeight + 16))
            radius: Theme.radiusControl
            color: Theme.card
            border.width: 1
            border.color: input.activeFocus ? Theme.primary : Theme.borderColor

            TextArea {
                id: input
                x: 8
                y: 8
                width: parent.width - 16
                height: parent.height - 16
                placeholderText: root.hasQuotes ? qsTr("就引用内容说点什么…") : qsTr("给会话发消息…")
                wrapMode: TextEdit.Wrap
                font.pixelSize: 14
                color: Theme.foreground
                placeholderTextColor: Theme.faint
                background: null
                activeFocusOnTab: true
                Keys.onReturnPressed: (event) => {
                    if (!(event.modifiers & Qt.ShiftModifier)) {
                        root.fire()
                        event.accepted = true
                    }
                }
                Keys.onEnterPressed: (event) => {
                    if (!(event.modifiers & Qt.ShiftModifier)) {
                        root.fire()
                        event.accepted = true
                    }
                }

                Accessible.role: Accessible.EditableText
                Accessible.name: qsTr("消息输入框")
            }

            Text {
                x: 8
                y: parent.height - 18
                text: qsTr("Enter 发送 · Shift+Enter 换行")
                color: Theme.faint
                font.pixelSize: 10
                opacity: input.activeFocus ? 0 : 1
            }
        }
    }
}
