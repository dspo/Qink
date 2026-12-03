pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 工具卡：单行摘要（种类 glyph + 状态色与文本双 cue）默认收起；开合状态存行模型
// （复用池安全）。展开泳道按种类：edit→diff 泳道，其余→ANSI 泳道（P1 过渡实现）。
Rectangle {
    id: root

    required property int index
    required property string text
    required property string toolName
    required property string toolKind
    required property string toolStatus
    required property string output
    required property string diffText
    required property string metaJson
    required property bool open
    required property bool streaming

    readonly property color statusColor: toolStatus === "failed" ? Theme.destructive
        : toolStatus === "completed" ? Theme.up
        : toolStatus === "in_progress" ? Theme.info : Theme.faint
    readonly property string statusLabel: toolStatus === "failed" ? qsTr("失败")
        : toolStatus === "completed" ? qsTr("完成")
        : toolStatus === "in_progress" ? qsTr("运行中") : qsTr("等待")
    readonly property string kindGlyph: toolKind === "execute" ? "❯"
        : toolKind === "read" ? "≡"
        : toolKind === "edit" ? "±"
        : toolKind === "write" ? "✎"
        : toolKind === "search" ? "⌕" : "⚙"
    // edit 泳道 = diff（P1 逐行着色过渡）+ 尾随文本输出；其余 = ANSI 输出
    readonly property bool editLane: toolKind === "edit" && diffText !== ""

    implicitWidth: 400
    implicitHeight: summary.height + (bodyLoader.active ? bodyLoader.height + 12 : 0)
    radius: Theme.radiusRow
    color: summaryHover.hovered ? Theme.hover : Theme.card
    border.width: 1
    border.color: Theme.borderColor

    HoverHandler { id: summaryHover }

    Row {
        id: summary
        x: 12
        y: 0
        height: 38
        width: parent.width - 24
        spacing: 8

        Text {
            text: root.kindGlyph
            color: root.statusColor
            font.pixelSize: 13
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            text: root.text
            color: Theme.foreground
            font.pixelSize: 13
            elide: Text.ElideRight
            width: parent.width - 170
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            text: root.statusLabel
            color: root.statusColor
            font.pixelSize: 11
            anchors.verticalCenter: parent.verticalCenter
        }
        Text {
            text: root.open ? "▾" : "▸"
            color: Theme.faint
            font.pixelSize: 11
            anchors.verticalCenter: parent.verticalCenter
        }
    }

    // 摘要命中区：盖在 Row 上（Row 子项不能用 anchors，故作兄弟层）
    MouseArea {
        anchors.fill: summary
        cursorShape: Qt.PointingHandCursor
        onClicked: root.ListView.view.model.setProperty(root.index, "open", !root.open)
    }

    Loader {
        id: bodyLoader
        x: 12
        y: summary.height + 6
        width: parent.width - 24
        active: root.open
        // 高度不写绑定：Loader 未显式设高时自动取 item 的 implicitHeight
        sourceComponent: root.editLane ? editBody : outputBody
    }

    Component {
        id: outputBody

        AnsiBlock {
            width: bodyLoader.width
            output: root.output !== "" ? root.output : qsTr("（无输出）")
            streaming: root.streaming
        }
    }

    Component {
        id: editBody

        Column {
            spacing: 8

            Text {
                width: bodyLoader.width
                height: implicitHeight
                // P3a 前无审批通道：围栏内自动放行，明示不假装人工审批（接线篇 §3.3）
                text: qsTr("sandbox 自动放行（P3a 前无审批通道）")
                color: Theme.faint
                font.pixelSize: 11
            }
            // diff 泳道（P1 过渡）：unified 文本逐行着色（+绿 -红 @@蓝），P2 换
            // clean-room unified 解析的红绿双行号 renderer
            Text {
                id: diffView
                width: bodyLoader.width
                height: implicitHeight
                text: diffHtml()
                textFormat: Text.RichText
                color: Theme.code
                font.family: Theme.monoFont
                font.pixelSize: 12
                wrapMode: Text.NoWrap
                lineHeight: 1.35
                lineHeightMode: Text.ProportionalHeight

                function diffHtml() {
                    const esc = (s) => root.escapeRich(s)
                    const out = []
                    const rows = root.diffText.split("\n")
                    for (let i = 0; i < rows.length; i++) {
                        const line = rows[i]
                        let color = ""
                        if (line.indexOf("---") === 0 || line.indexOf("+++") === 0)
                            color = Theme.faint
                        else if (line.indexOf("@@") === 0)
                            color = Theme.info
                        else if (line.indexOf("-") === 0)
                            color = Theme.destructive
                        else if (line.indexOf("+") === 0)
                            color = Theme.up
                        const safe = esc(line).replace(/ /g, "&nbsp;").replace(/\t/g, "    ")
                        out.push(color !== "" ? '<span style="color:' + color + '">' + safe + "</span>" : safe)
                    }
                    return out.join("<br/>")
                }
            }
        }
    }

    function escapeRich(s) {
        return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    }
}
