pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 待答提问卡（docs/piano-protocol.md §13）：画在 Composer 上方、不是对话框。
// 头部 < / > 线性翻题（首题 < 禁用，末题 > 主色高亮 = 预览入口），预览页汇总
// 逐题答案、点击任意一项回题修改，底部主按钮提交。交互状态（草稿、分页、焦点
// 即意图、键盘）全在 C++ PianoAskController，本件只做布局与键道转发。
Rectangle {
    id: root
    objectName: "askCard"

    property PianoAskController ask: null
    readonly property bool open: root.ask !== null && root.ask.pending
    readonly property bool previewMode: root.ask !== null && root.ask.previewMode
    readonly property bool lastQuestion: root.ask !== null && root.ask.lastQuestion
    readonly property int padX: 16
    readonly property int padY: 12
    // 卡片最多占父容器 60% 高，题目/预览内容在 Flickable 内滚动，头尾恒可见。
    readonly property real maxBodyHeight: Math.max(120, Math.min(
        (root.parent !== null && root.parent.height > 0 ? root.parent.height : 480) * 0.6 - 100,
        480))

    visible: root.open
    implicitWidth: parent ? parent.width : 0
    implicitHeight: root.open ? col.implicitHeight + root.padY * 2 : 0
    height: implicitHeight
    radius: Theme.radiusSmall
    color: Theme.muted
    border.width: 0
    activeFocusOnTab: true
    Accessible.role: Accessible.Grouping
    Accessible.name: qsTr("向用户提问")

    Keys.onPressed: (event) => root.forwardKey(event, false, false)

    function forwardKey(event, inOther, atStart) {
        if (root.ask !== null && root.ask.handleKey(event.key, event.modifiers, inOther, atStart))
            event.accepted = true
    }

    function hintText() {
        if (root.previewMode)
            return qsTr("点击任意一项可修改 · Enter 提交 · Esc 返回")
        return root.lastQuestion
            ? qsTr("↑↓ 选行 · ← 返回 · → 预览")
            : qsTr("↑↓ 选行 · ← → 切题 · Enter 继续")
    }

    // 空白处点击只把焦点交给卡片（不在 pending 到达时主动抢 Composer 焦点）
    MouseArea {
        anchors.fill: parent
        onPressed: root.forceActiveFocus()
    }

    // 左缘 3px 警示色条：在等你回答
    Rectangle {
        x: 0
        y: 0
        width: 3
        height: root.height
        color: Theme.warn
        visible: root.visible
    }

    // 焦点环
    Rectangle {
        anchors.fill: parent
        radius: root.radius
        color: "transparent"
        border.width: 2
        border.color: Theme.ring
        visible: root.activeFocus
    }

    Connections {
        target: root.ask

        function onFocusCardRequested() { if (root.visible) root.forceActiveFocus() }
        function onOtherFocusRequested() {
            if (!otherEdit.visible) return
            otherEdit.forceActiveFocus()
            otherEdit.cursorPosition = otherEdit.length
        }
        function onOtherTextChanged() {
            if (root.ask !== null && otherEdit.text !== root.ask.otherText) {
                otherEdit.text = root.ask.otherText
                otherEdit.cursorPosition = otherEdit.length
            }
        }
        function onViewChanged() {
            if (bodyFlick.contentY !== 0) bodyFlick.contentY = 0
        }
    }

    Column {
        id: col
        x: root.padX + 3
        y: root.padY
        width: root.width - (root.padX + 3) - root.padX
        spacing: 10

        // ── 头部：问题标签 / 计数 / 进度条 / < > ───────────────────────────
        Item {
            id: headerRow
            width: parent.width
            height: 28

            Row {
                id: headLeft
                anchors.left: parent.left
                anchors.right: navRow.left
                anchors.rightMargin: 8
                anchors.verticalCenter: parent.verticalCenter
                spacing: 8

                Glyph {
                    id: headIcon
                    anchors.verticalCenter: parent.verticalCenter
                    name: root.previewMode ? "circle-check-big" : "message-circle-question"
                    size: 15
                    tint: root.previewMode ? Theme.up : Theme.warn
                }
                Text {
                    id: headerLabel
                    objectName: "askHeaderLabel"
                    anchors.verticalCenter: parent.verticalCenter
                    width: Math.max(0, Math.min(implicitWidth,
                        headLeft.width - headIcon.width - headerCount.implicitWidth
                            - (progressRow.visible ? progressRow.implicitWidth : 0)
                            - headLeft.spacing * (progressRow.visible ? 3 : 2)))
                    text: root.previewMode ? qsTr("确认答案")
                        : (root.ask !== null ? root.ask.header : "")
                    color: Theme.mutedForeground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    font.weight: Theme.weightMedium
                    textFormat: Text.PlainText
                    elide: Text.ElideRight
                    maximumLineCount: 1
                }
                Text {
                    id: headerCount
                    anchors.verticalCenter: parent.verticalCenter
                    text: root.previewMode
                        ? qsTr("%1 / %2 已回答").arg(root.ask !== null ? root.ask.answeredCount : 0)
                              .arg(root.ask !== null ? root.ask.total : 0)
                        : qsTr("%1 / %2").arg(root.ask !== null ? root.ask.page + 1 : 0)
                              .arg(root.ask !== null ? root.ask.total : 0)
                    color: Theme.faint
                    font.family: PianoTokens.mono
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                }
                Row {
                    id: progressRow
                    visible: !root.previewMode
                    anchors.verticalCenter: parent.verticalCenter
                    spacing: 3

                    Repeater {
                        model: root.ask !== null && !root.previewMode ? root.ask.total : 0

                        Rectangle {
                            id: progressBar
                            required property int index
                            width: 16
                            height: 2
                            radius: 1
                            color: root.ask !== null && progressBar.index === root.ask.page
                                ? Theme.foreground
                                : progressBar.index < (root.ask !== null ? root.ask.page : 0)
                                    ? Theme.mutedForeground : Theme.borderColor
                            opacity: root.ask !== null && progressBar.index === root.ask.page ? 0.9 : 0.55
                        }
                    }
                }
            }

            Row {
                id: navRow
                anchors.right: parent.right
                anchors.verticalCenter: parent.verticalCenter
                spacing: 4

                AskNavButton {
                    objectName: "askPrevButton"
                    glyph: "chevron-left"
                    accessibleName: qsTr("上一题")
                    enabled: root.ask !== null && root.ask.canPrev
                    onActivated: if (root.ask !== null) root.ask.prev()
                }
                AskNavButton {
                    objectName: "askNextButton"
                    visible: !root.previewMode
                    glyph: "chevron-right"
                    highlight: root.lastQuestion
                    accessibleName: root.lastQuestion ? qsTr("预览答案") : qsTr("下一题")
                    onActivated: if (root.ask !== null) root.ask.next()
                }
            }
        }

        // ── 滚动区：题目页 / 预览页（头尾固定；长内容在卡内滚动）────────────
        Flickable {
            id: bodyFlick
            objectName: "askBodyFlick"
            width: parent.width
            height: Math.min(bodyColumn.implicitHeight, root.maxBodyHeight)
            contentHeight: bodyColumn.implicitHeight
            interactive: contentHeight > height
            boundsBehavior: Flickable.StopAtBounds
            clip: true

            Column {
                id: bodyColumn
                width: bodyFlick.width
                spacing: 8

        // ── 题目页 ─────────────────────────────────────────────────────────
        Column {
            id: questionBody
            visible: root.ask !== null && root.open && !root.previewMode
            width: parent.width
            spacing: 8

            Text {
                objectName: "askQuestionText"
                width: parent.width
                text: root.ask !== null ? root.ask.questionText : ""
                color: Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightMedium
                textFormat: Text.PlainText
                wrapMode: Text.Wrap
            }

            Column {
                width: parent.width
                spacing: 2

                Repeater {
                    id: optionRepeater
                    model: root.ask !== null && root.open && !root.previewMode ? root.ask.options : []

                    Rectangle {
                        id: optionRow
                        objectName: "askOptionRow_" + optionRow.index
                        required property var modelData
                        required property int index
                        readonly property bool selected: root.ask !== null
                            && !root.ask.previewMode && root.ask.selectionRevision >= 0
                            && root.ask.selectedAt(optionRow.index)
                        readonly property bool active: root.ask !== null
                            && root.ask.activeRow === optionRow.index
                        readonly property string recommendedReason:
                            String(optionRow.modelData.recommendedReason || "")

                        width: parent ? parent.width : 0
                        height: optionContent.implicitHeight + 14
                        radius: Theme.radiusSmall
                        color: optionRow.selected ? Theme.accent
                            : optionHover.hovered ? Theme.hover : "transparent"

                        HoverHandler { id: optionHover }

                        Rectangle {
                            anchors.fill: parent
                            radius: parent.radius
                            color: "transparent"
                            border.width: 2
                            border.color: Theme.ring
                            visible: optionRow.active
                            z: 2
                        }

                        Row {
                            id: optionContent
                            x: 8
                            y: 7
                            width: parent.width - 16
                            spacing: 10

                            Item {
                                width: 16
                                height: 22

                                Rectangle {
                                    anchors.verticalCenter: parent.verticalCenter
                                    width: 16
                                    height: 16
                                    radius: root.ask !== null && root.ask.multiSelect ? 4 : Theme.radiusFull
                                    border.width: 1.5
                                    border.color: optionRow.selected ? Theme.primary : Theme.faint
                                    color: optionRow.selected && root.ask !== null && root.ask.multiSelect
                                        ? Theme.primary : "transparent"

                                    Glyph {
                                        anchors.centerIn: parent
                                        visible: optionRow.selected && root.ask !== null && root.ask.multiSelect
                                        name: "check"
                                        size: 11
                                        tint: Theme.primaryForeground
                                    }
                                    Rectangle {
                                        anchors.centerIn: parent
                                        visible: optionRow.selected && root.ask !== null
                                            && !root.ask.multiSelect
                                        width: 8
                                        height: 8
                                        radius: Theme.radiusFull
                                        color: Theme.primary
                                    }
                                }
                            }

                            Column {
                                width: parent.width - 26
                                spacing: 2

                                Row {
                                    spacing: 6

                                    Text {
                                        width: Math.min(implicitWidth,
                                            Math.max(40, parent.width - (badge.visible ? badge.width + 6 : 0)))
                                        text: String(optionRow.modelData.label || "")
                                        color: Theme.foreground
                                        font.family: PianoTokens.sans
                                        font.pixelSize: Theme.uiLg
                                        textFormat: Text.PlainText
                                        elide: Text.ElideRight
                                        maximumLineCount: 1
                                    }
                                    Rectangle {
                                        id: badge
                                        visible: optionRow.recommendedReason !== ""
                                        width: badgeText.implicitWidth + 12
                                        height: 20
                                        radius: Theme.radiusFull
                                        color: "transparent"
                                        border.width: 1
                                        border.color: Qt.alpha(Theme.primary, 0.45)

                                        Text {
                                            id: badgeText
                                            anchors.centerIn: parent
                                            text: qsTr("推荐")
                                            color: Theme.primary
                                            font.family: PianoTokens.sans
                                            font.pixelSize: Theme.uiLg
                                            font.weight: Theme.weightMedium
                                            textFormat: Text.PlainText
                                        }
                                        HoverHandler { id: badgeHover }
                                        ToolTip.visible: badgeHover.hovered && optionRow.recommendedReason !== ""
                                        ToolTip.delay: 400
                                        ToolTip.text: optionRow.recommendedReason
                                    }
                                }
                                Text {
                                    visible: String(optionRow.modelData.description || "") !== ""
                                    width: parent.width
                                    text: String(optionRow.modelData.description || "")
                                    color: Theme.mutedForeground
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.uiLg
                                    textFormat: Text.PlainText
                                    wrapMode: Text.Wrap
                                }
                            }
                        }

                        MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: if (root.ask !== null) root.ask.pickOption(optionRow.index)
                        }

                        Accessible.role: root.ask !== null && root.ask.multiSelect
                            ? Accessible.CheckBox : Accessible.RadioButton
                        Accessible.name: String(optionRow.modelData.label || "")
                        Accessible.checked: optionRow.selected
                        Accessible.onPressAction: if (root.ask !== null) root.ask.pickOption(optionRow.index)
                    }
                }

                // Other 行：单选与选项互斥，多选与勾选项并存为补充文字
                Rectangle {
                    id: otherRow
                    objectName: "askOtherRow"
                    readonly property bool active: root.ask !== null
                        && root.ask.activeRow === root.ask.options.length
                    readonly property bool selected: root.ask !== null
                        && !root.ask.previewMode && root.ask.selectionRevision >= 0
                        && root.ask.otherOn

                    width: parent ? parent.width : 0
                    height: Math.max(22, otherEdit.height) + 14
                    radius: Theme.radiusSmall
                    color: otherRow.selected ? Theme.accent
                        : otherEdit.activeFocus ? Qt.alpha(Theme.accent, 0.35)
                        : otherHover.hovered ? Theme.hover : "transparent"

                    HoverHandler { id: otherHover }

                    Rectangle {
                        anchors.fill: parent
                        radius: parent.radius
                        color: "transparent"
                        border.width: 2
                        border.color: Theme.ring
                        visible: otherRow.active || otherEdit.activeFocus
                        z: 2
                    }

                    MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.IBeamCursor
                        onClicked: if (root.ask !== null) root.ask.focusOther()
                    }

                    Accessible.role: Accessible.CheckBox
                    Accessible.name: qsTr("其他回答")
                    Accessible.checked: otherRow.selected
                    Accessible.onPressAction: if (root.ask !== null) root.ask.focusOther()

                    Row {
                        x: 8
                        y: 7
                        width: parent.width - 16
                        spacing: 10

                        Item {
                            width: 16
                            height: 22

                            Rectangle {
                                anchors.verticalCenter: parent.verticalCenter
                                width: 16
                                height: 16
                                radius: root.ask !== null && root.ask.multiSelect ? 4 : Theme.radiusFull
                                border.width: 1.5
                                border.color: otherRow.selected ? Theme.primary : Theme.faint
                                color: otherRow.selected && root.ask !== null && root.ask.multiSelect
                                    ? Theme.primary : "transparent"

                                Glyph {
                                    anchors.centerIn: parent
                                    visible: otherRow.selected && root.ask !== null && root.ask.multiSelect
                                    name: "check"
                                    size: 11
                                    tint: Theme.primaryForeground
                                }
                                Rectangle {
                                    anchors.centerIn: parent
                                    visible: otherRow.selected && root.ask !== null
                                        && !root.ask.multiSelect
                                    width: 8
                                    height: 8
                                    radius: Theme.radiusFull
                                    color: Theme.primary
                                }
                            }
                        }

                        TextArea {
                            id: otherEdit
                            objectName: "askOtherInput"
                            width: parent.width - 26
                            height: Math.min(92, Math.max(22, contentHeight))
                            padding: 0
                            topPadding: 0
                            bottomPadding: 0
                            leftPadding: 0
                            rightPadding: 0
                            textFormat: TextEdit.PlainText
                            wrapMode: TextEdit.Wrap
                            selectByMouse: true
                            placeholderText: qsTr("其他：输入你自己的回答…")
                            placeholderTextColor: Theme.faint
                            color: Theme.foreground
                            font.family: PianoTokens.sans
                            font.pixelSize: Theme.uiLg
                            background: null
                            activeFocusOnTab: true
                            Accessible.role: Accessible.EditableText
                            Accessible.name: qsTr("其他回答")

                            onTextChanged: {
                                if (root.ask !== null && text !== root.ask.otherText)
                                    root.ask.setOtherText(text)
                            }
                            Keys.onPressed: (event) => {
                                if (otherEdit.inputMethodComposing)
                                    return
                                root.forwardKey(event, true,
                                    otherEdit.cursorPosition === 0
                                        && otherEdit.selectionStart === 0
                                        && otherEdit.selectionEnd === 0)
                            }
                        }
                    }
                }
            }
        }

        // ── 预览页 ─────────────────────────────────────────────────────────
        Column {
            id: previewBody
            visible: root.ask !== null && root.open && root.previewMode
            width: parent.width
            spacing: 2

            Repeater {
                model: root.ask !== null && root.open && root.previewMode ? root.ask.previewItems : []

                Rectangle {
                    id: previewRow
                    objectName: "askPreviewRow_" + previewRow.index
                    required property var modelData
                    required property int index

                    width: parent ? parent.width : 0
                    height: previewContent.implicitHeight + 16
                    radius: Theme.radiusSmall
                    color: previewHover.hovered ? Theme.hover : "transparent"

                    HoverHandler { id: previewHover }

                    MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: if (root.ask !== null) root.ask.editQuestion(previewRow.index)
                    }

                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("修改第 %1 题：%2").arg(previewRow.index + 1)
                        .arg(String(previewRow.modelData.question || ""))
                    Accessible.onPressAction: if (root.ask !== null) root.ask.editQuestion(previewRow.index)

                    Item {
                        id: previewContent
                        x: 8
                        y: 8
                        width: parent.width - 16
                        height: previewCol.implicitHeight

                        Column {
                            id: previewCol
                            width: parent.width - 22
                            spacing: 4

                            Row {
                                id: previewQuestionLine
                                spacing: 8
                                width: parent.width

                                Text {
                                    id: previewIndex
                                    text: previewRow.modelData.indexText
                                    color: Theme.faint
                                    font.family: PianoTokens.mono
                                    font.pixelSize: Theme.uiLg
                                    textFormat: Text.PlainText
                                }
                                Text {
                                    id: previewHeader
                                    text: String(previewRow.modelData.header || "")
                                    color: Theme.foreground
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.uiLg
                                    font.weight: Theme.weightMedium
                                    textFormat: Text.PlainText
                                }
                                Text {
                                    width: Math.max(0, previewQuestionLine.width - previewIndex.width
                                        - previewHeader.width - 24)
                                    text: String(previewRow.modelData.question || "")
                                    color: Theme.mutedForeground
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.uiLg
                                    textFormat: Text.PlainText
                                    elide: Text.ElideRight
                                    maximumLineCount: 1
                                }
                            }

                            Item {
                                width: parent.width
                                height: answerCol.implicitHeight

                                Column {
                                    id: answerCol
                                    x: 26
                                    width: parent.width - 26
                                    spacing: 4

                                    Flow {
                                        visible: labelsRepeater.count > 0
                                        width: parent.width
                                        spacing: 6

                                        Repeater {
                                            id: labelsRepeater
                                            model: previewRow.modelData.labels || []

                                            Rectangle {
                                                id: previewChip
                                                required property var modelData

                                                width: chipRow.implicitWidth + 12
                                                height: 24
                                                radius: Theme.radiusSmall
                                                color: Qt.alpha(Theme.primary, 0.12)
                                                border.width: 1
                                                border.color: Qt.alpha(Theme.primary, 0.36)

                                                Row {
                                                    id: chipRow
                                                    anchors.centerIn: parent
                                                    spacing: 4

                                                    Glyph {
                                                        anchors.verticalCenter: parent.verticalCenter
                                                        name: "check"
                                                        size: 11
                                                        tint: Theme.up
                                                    }
                                                    Text {
                                                        anchors.verticalCenter: parent.verticalCenter
                                                        text: String(previewChip.modelData)
                                                        color: Theme.foreground
                                                        font.family: PianoTokens.sans
                                                        font.pixelSize: Theme.uiLg
                                                        textFormat: Text.PlainText
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    Text {
                                        visible: String(previewRow.modelData.kind) === "custom"
                                        width: parent.width
                                        text: String(previewRow.modelData.text || "")
                                        color: Theme.foreground
                                        font.family: PianoTokens.sans
                                        font.pixelSize: Theme.uiLg
                                        textFormat: Text.PlainText
                                        wrapMode: Text.Wrap
                                    }
                                    Text {
                                        visible: String(previewRow.modelData.kind) === "option"
                                            && String(previewRow.modelData.text || "") !== ""
                                        width: parent.width
                                        text: qsTr("补充：%1").arg(String(previewRow.modelData.text || ""))
                                        color: Theme.mutedForeground
                                        font.family: PianoTokens.sans
                                        font.pixelSize: Theme.uiLg
                                        textFormat: Text.PlainText
                                        wrapMode: Text.Wrap
                                    }
                                    Text {
                                        visible: String(previewRow.modelData.kind) === "discuss"
                                            && String(previewRow.modelData.text || "") !== ""
                                        width: parent.width
                                        text: String(previewRow.modelData.text || "")
                                        color: Theme.mutedForeground
                                        font.family: PianoTokens.sans
                                        font.pixelSize: Theme.uiLg
                                        textFormat: Text.PlainText
                                        wrapMode: Text.Wrap
                                    }
                                    Text {
                                        visible: !previewRow.modelData.answered
                                        text: qsTr("未回答 · 将跳过")
                                        color: Theme.faint
                                        font.family: PianoTokens.sans
                                        font.pixelSize: Theme.uiLg
                                        textFormat: Text.PlainText
                                    }
                                }
                            }
                        }

                        Glyph {
                            anchors.right: parent.right
                            anchors.verticalCenter: parent.verticalCenter
                            name: "pencil"
                            size: 14
                            tint: previewHover.hovered ? Theme.mutedForeground : Theme.faint
                        }
                    }
                }
            }
        }

            }
        }

        // ── 底栏：忽略 / 提示 / 预览提交 ───────────────────────────────────
        Item {
            width: parent.width
            height: 28

            ActionButton {
                objectName: "askIgnoreButton"
                anchors.left: parent.left
                anchors.verticalCenter: parent.verticalCenter
                label: qsTr("忽略提问")
                labelFontFamily: PianoTokens.sans
                labelFontSize: Theme.uiLg
                opacity: root.ask !== null && root.ask.submitting ? 0.5 : 1
                onActivated: if (root.ask !== null) root.ask.ignore()
            }

            Row {
                anchors.right: parent.right
                anchors.verticalCenter: parent.verticalCenter
                spacing: 10

                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: root.hintText()
                    color: Theme.faint
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                }
                ActionButton {
                    objectName: "askSubmitButton"
                    visible: root.previewMode
                    primary: true
                    enabled: root.ask !== null && !root.ask.submitting
                    label: root.ask !== null && root.ask.submitting ? qsTr("提交中…")
                        : qsTr("提交答案")
                    labelFontFamily: PianoTokens.sans
                    labelFontSize: Theme.uiLg
                    onActivated: if (root.ask !== null) root.ask.submit()
                }
            }
        }
    }
}
