pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 会话内查找条：模型侧索引的视觉面。检索/命中 role 写入/虚拟定位跳转
// 都在 TranscriptView（模型持有方）完成，本组件只收查询、报计数、发意图。
//
// 宽度纪律（I-107）：输入框弹性宽（行剩余空间，下限 100），根宽随内容
// 生长（计数态「1234 / 5678」撑开根宽不溢边框），帽 = 宿主可视宽 - 16；
// 计数文本极端宽度下 elide 兜底。查询 250ms 防抖（I-108）：逐键不扫模型，
// 停顿落定才发行 searchRequested。
Rectangle {
    id: root

    readonly property string query: input.text
    property int current: 0
    property int total: 0
    // 查询词回填（bench/程序化开查找用；赋值即触发防抖检索）
    property alias inputText: input.text

    signal searchRequested(string query)
    signal nextRequested()
    signal previousRequested()
    signal closed()

    // 验收探针（I-107 宽度断言；ORD-1：赋值置于属性段之后）
    objectName: "findBar"

    // 定宽件合计：margins 12 + 缝 5×6 + glyph + 计数 + 上/下/关 3×20
    readonly property real fixedParts: searchGlyph.implicitWidth
        + countText.implicitWidth + 60 + barRow.spacing * 5 + 12
    // 输入框弹性地板（根宽下限 = 定宽件 + 100）
    implicitWidth: fixedParts + 100
    implicitHeight: 36
    width: Math.min(parent !== null ? parent.width - 16 : implicitWidth,
        Math.max(implicitWidth, fixedParts + countText.implicitWidth))
    radius: Theme.radiusControl
    color: Theme.popover
    border.width: 1
    border.color: Theme.borderColor

    function focusInput() {
        input.forceActiveFocus()
        input.selectAll()
    }

    // 查询防抖（I-108）：每次输入重置 250ms 窗，停顿落定才扫模型
    Timer {
        id: searchDebounce
        interval: 250
        // M-1 开态守卫取全关闭路径：Esc/× 钮/宿主 closeFind/clearAll 都只置
        // findOpen=false（visible 随绑），250ms 窗内到点的防抖不得再扫模型
        // +跳转——守卫挂 visible 单点收口，不在各关闭路径分散 stop()
        onTriggered: if (root.visible) root.searchRequested(root.query)
    }

    Row {
        id: barRow
        anchors.fill: parent
        anchors.margins: Theme.space3
        spacing: Theme.space3

        Glyph {
            id: searchGlyph
            name: "search"
            size: 14
            tint: Theme.faint
            anchors.verticalCenter: parent.verticalCenter
        }

        Rectangle {
            width: Math.max(100, barRow.width - searchGlyph.implicitWidth
                - countText.implicitWidth - 60 - barRow.spacing * 5)
            height: 24
            radius: Theme.radiusSmall
            color: Theme.background
            border.width: 1
            border.color: input.activeFocus ? Theme.primary : Theme.borderColor
            anchors.verticalCenter: parent.verticalCenter

            TextArea {
                id: input
                anchors {
                    fill: parent
                    leftMargin: Theme.space3
                    rightMargin: Theme.space3
                }
                verticalAlignment: TextInput.AlignVCenter
                placeholderText: qsTr("在会话内查找…")
                placeholderTextColor: Theme.faint
                color: Theme.foreground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                selectByMouse: true
                background: null
                activeFocusOnTab: true
                onTextChanged: searchDebounce.restart()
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
            id: countText
            // 极端计数宽度兜底 elide（根宽已随内容生长，此处只防宿主帽压界）
            width: Math.min(implicitWidth, 120)
            text: root.total > 0
                ? qsTr("%1 / %2").arg(root.current + 1).arg(root.total)
                : (root.query === "" ? "" : qsTr("无命中"))
            color: root.total > 0 ? Theme.foreground : Theme.faint
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xsSize
            textFormat: Text.PlainText
            elide: Text.ElideRight
            anchors.verticalCenter: parent.verticalCenter
        }

        Item {
            width: 20
            height: 24
            anchors.verticalCenter: parent.verticalCenter

            Glyph {
                anchors.centerIn: parent
                name: "arrow-up"
                size: 13
                tint: prevMouse.containsMouse ? Theme.primary : Theme.faint
                opacity: prevMouse.pressed ? 0.6 : 1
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

            Glyph {
                anchors.centerIn: parent
                name: "arrow-down"
                size: 13
                tint: nextMouse.containsMouse ? Theme.primary : Theme.faint
                opacity: nextMouse.pressed ? 0.6 : 1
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

            Glyph {
                anchors.centerIn: parent
                name: "close"
                size: 13
                tint: closeMouse.containsMouse ? Theme.primary : Theme.faint
                opacity: closeMouse.pressed ? 0.6 : 1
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
