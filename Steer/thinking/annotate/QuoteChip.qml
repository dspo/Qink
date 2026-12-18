pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 一条引用 chip：冻结的引用摘要 + 可编辑批注 + 删除。
// 引用文本在创建时固化（SelectionController 的 info.text 快照），
// 流式/滚动/复用不会回写这里——锚定稳定的承重面。
Rectangle {
    id: root

    required property string quoteText
    required property string comment
    required property string spansJson
    required property int index

    // 测试/台架探针（qmltest 按名定位批注输入框，评审 I-1/D-301 断言用）
    objectName: "quoteChip_" + index

    property bool startEditing: false

    signal commentEdited(string value)
    signal removeRequested()

    // 行身份（评审 I-1）：引用文本 + 锚点指纹唯一标定模型行——Repeater 移位
    // 复用（删前部 chip 后行上移）时 delegate 实例跨行迁挂，编辑草稿只许
    // 回写进草稿起笔时的那一行
    readonly property string rowKey: quoteText + "\u0001" + spansJson
    // 当前编辑草稿归属的行身份（起笔/重置时刷新）
    property string draftKey: root.rowKey

    implicitHeight: body.implicitHeight + 20
    radius: Theme.radiusControl
    color: Theme.inset
    border.width: 1
    border.color: editor.activeFocus ? Theme.primary : Theme.borderColor

    onStartEditingChanged: {
        if (startEditing)
            editor.forceActiveFocus()
    }

    // 创建即声明式聚焦（评审 D-301/D-2）：startEditing 在创建时已为 true 的
    // 场景不发 changed 信号（初值绑定不触发），changed 面在此补齐第二层
    Component.onCompleted: {
        if (startEditing)
            editor.forceActiveFocus()
    }

    onRowKeyChanged: {
        // delegate 已迁挂到另一行：旧草稿随旧行作废，编辑器从模型按新行
        // 身份重置——不把 A 行草稿串写进 B 行
        draftKey = root.rowKey
        editor.text = root.comment
    }

    Column {
        id: body
        x: 12
        y: 10
        width: root.width - 24
        spacing: Theme.space3

        Row {
            width: parent.width
            spacing: Theme.space3

            Text {
                text: "❝"
                color: Theme.primary
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                anchors.top: parent.top
                anchors.topMargin: 1 // tuned: optical quote-mark alignment
            }
            Text {
                width: parent.width - 40
                text: root.quoteText
                color: Theme.foreground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                wrapMode: Text.Wrap
                maximumLineCount: 3
                elide: Text.ElideRight
                lineHeight: 1.4
                lineHeightMode: Text.ProportionalHeight
            }
        }

        TextArea {
            id: editor
            objectName: "quoteChipEditor_" + root.index // 测试/台架探针（I-1/D-301）
            width: parent.width
            height: Math.min(72, Math.max(30, contentHeight + 12))
            text: root.comment
            placeholderText: qsTr("写批注（可留空，随引用一起发送）")
            placeholderTextColor: Theme.faint
            color: Theme.foreground
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.smSize
            wrapMode: TextEdit.Wrap
            selectByMouse: true
            topPadding: 6
            bottomPadding: 6
            leftPadding: 8
            rightPadding: 8
            background: Rectangle {
                radius: Theme.radiusSmall
                color: Theme.card
                border.width: 1
                border.color: editor.activeFocus ? Theme.primary : Theme.borderColor
            }
            onTextChanged: {
                // 回写前比对行身份（评审 I-1）：迁挂瞬间以模型为准（上面
                // onRowKeyChanged 已重置），旧草稿不越行
                if (root.rowKey !== root.draftKey)
                    return
                if (text !== root.comment)
                    root.commentEdited(text)
            }

            Accessible.role: Accessible.EditableText
            Accessible.name: qsTr("引用批注输入框")
        }
    }

    Glyph {
        anchors {
            right: parent.right
            top: parent.top
            margins: Theme.space3
        }
        name: "close"
        size: 14
        tint: removeMouse.containsMouse ? Theme.destructive : Theme.faint
        opacity: removeMouse.pressed ? 0.6 : 1
        Accessible.ignored: false

        MouseArea {
            id: removeMouse
            anchors.fill: parent
            anchors.margins: -4
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: root.removeRequested()
        }

        Accessible.role: Accessible.Button
        Accessible.name: qsTr("删除引用")
    }
}
