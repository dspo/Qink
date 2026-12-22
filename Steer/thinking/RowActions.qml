// RowActions.qml —— 行级操作面：左起 icon 行（无文字、无 hover tooltip）。
// 挂载：user/userQuoted（编辑、复制原始 Markdown、分叉）、assistant（复制回答、
// 分叉、重试本轮、回卷文件）；无按钮形态零占位。编辑/分叉/重试/回卷经 sheet 注入
// 的会话端点（ThinkingSession）运维面直调——动作投回本行所属会话；宿主对 action()
// 仅作观测，不重复分发。端点缺席（台架独跑）只发 action()。
pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import Steer

Item {
    id: root

    // BND-1 豁免：行快照 JSON 对象（TranscriptRowModel::makeRow 形状子集，冻结契约面）
    property var row: null
    // 会话端点（sheet 注入；null = 仅发 action()）
    property ThinkingSession session: null

    readonly property bool isUserRow: row !== null && (row.kind === "user" || row.kind === "userQuoted")
    readonly property bool isAssistantRow: row !== null && row.kind === "assistant"
    readonly property bool isTurnHead: row !== null && row.kind === "turnHeader"
    readonly property bool isForkable: row !== null && (isUserRow || isAssistantRow)
    readonly property bool hasText: row !== null && String(row.text ?? "") !== ""
    readonly property bool showCopy: (isUserRow || isAssistantRow) && hasText
    readonly property string turnKey: row !== null && (isAssistantRow || isTurnHead)
        ? String(row.turnId ?? "") : ""
    readonly property bool showRetry: (isAssistantRow || isTurnHead) && turnKey !== ""

    property bool editing: false
    property string editText: ""
    property bool copied: false
    // 弹层宿主注入（embedder/bench 用；缺省 = Overlay.overlay）。
    property Item overlayHost: null

    signal action(string cmd, var payload)

    implicitWidth: buttons.implicitWidth + 8
    implicitHeight: root.editing ? editField.height : (buttons.visible ? 24 : 0)

    onRowChanged: {
        root.editing = false
        root.copied = false
        root.editText = root.row !== null ? String(root.row.text ?? "") : ""
    }

    function dispatchEdit(): void {
        if (root.row === null) return
        const text = root.editText.trim()
        if (text.length === 0) return
        const rowId = String(root.row.rowId ?? "")
        if (root.session !== null) root.session.editUserRow(rowId, text)
        root.action("edit_user", { rowId: rowId, newText: text })
        root.editing = false
    }

    function copyRow(): void {
        if (root.row === null) return
        clipEdit.text = String(root.row.text ?? "")
        clipEdit.selectAll()
        clipEdit.copy()
        root.copied = true
        copyReset.restart()
    }

    function requestRetry(): void {
        if (root.turnKey === "") return
        if (root.session !== null) root.session.retryTurn(root.turnKey)
        root.action("retry_turn", { turnId: root.turnKey })
    }

    function requestFork(fromRowId: string): void {
        if (root.session !== null) root.session.forkFromRow(fromRowId)
        root.action("fork_session", { fromRowId: fromRowId })
    }

    function confirmRewind(): void {
        if (root.turnKey === "") return
        if (root.session !== null) root.session.rewindFiles(root.turnKey, null)
        root.action("rewind_files", { turnId: root.turnKey, paths: null })
    }

    function openForkMenu(): void {
        const host = root.overlayHost !== null ? root.overlayHost : Overlay.overlay
        const where = forkButton.mapToItem(host, 0, forkButton.height)
        forkMenu.parent = host
        forkMenu.x = where.x
        forkMenu.y = where.y + 2
        forkMenu.open()
    }

    function openRewindConfirm(): void {
        rewindDialog.open()
    }

    component ActionIconButton: Item {
        id: btn
        property string glyphName: ""
        property string accessibleName: ""
        property color idleTint: Theme.mutedForeground
        property color hoverTint: Theme.foreground
        signal clicked()

        width: 24
        height: 24
        opacity: enabled ? 1 : 0.38
        activeFocusOnTab: enabled

        Rectangle {
            anchors.fill: parent
            radius: Theme.radiusSmall
            color: btnMouse.pressed ? Theme.muted
                : (btnMouse.containsMouse || btn.activeFocus) ? Theme.hover
                : "transparent"
            border.width: btn.activeFocus ? 1 : 0
            border.color: Theme.ring
        }
        Glyph {
            anchors.centerIn: parent
            name: btn.glyphName
            size: 14
            tint: (btnMouse.containsMouse || btn.activeFocus) ? btn.hoverTint : btn.idleTint
        }
        MouseArea {
            id: btnMouse
            anchors.fill: parent
            hoverEnabled: true
            enabled: btn.enabled
            cursorShape: Qt.PointingHandCursor
            onClicked: {
                btn.forceActiveFocus()
                btn.clicked()
            }
        }
        Keys.onPressed: (event) => {
            if (event.key === Qt.Key_Space || event.key === Qt.Key_Return
                    || event.key === Qt.Key_Enter) {
                btn.clicked()
                event.accepted = true
            }
        }
        Accessible.role: Accessible.Button
        Accessible.name: btn.accessibleName
    }

    Row {
        id: buttons
        objectName: "rowActionsButtons"
        x: 4
        height: 24
        spacing: 2
        visible: !root.editing && (root.isUserRow || root.isAssistantRow || root.isTurnHead)

        ActionIconButton {
            objectName: "rowActionEdit"
            visible: root.isUserRow
            glyphName: "pencil"
            accessibleName: qsTr("编辑这条消息", "action: edit user row")
            onClicked: root.editing = true
        }
        ActionIconButton {
            objectName: "rowActionCopy"
            visible: root.showCopy
            glyphName: root.copied ? "check" : "copy"
            accessibleName: root.copied ? qsTr("已复制")
                : root.isUserRow ? qsTr("复制原始 Markdown", "action: copy raw markdown")
                : qsTr("复制回答", "action: copy assistant reply")
            idleTint: root.copied ? Theme.up : Theme.mutedForeground
            hoverTint: root.copied ? Theme.up : Theme.foreground
            onClicked: root.copyRow()
        }
        ActionIconButton {
            id: forkButton
            objectName: "rowActionFork"
            visible: root.isForkable
            enabled: root.row !== null && String(root.row.rowId ?? "") !== ""
            glyphName: "branch"
            accessibleName: qsTr("分叉会话", "action: fork session")
            onClicked: root.openForkMenu()
        }
        ActionIconButton {
            objectName: "rowActionRetry"
            visible: root.showRetry
            glyphName: "reload"
            accessibleName: qsTr("重试这一轮", "action: retry turn")
            onClicked: root.requestRetry()
        }
        ActionIconButton {
            objectName: "rowActionRewind"
            visible: root.showRetry
            glyphName: "archive"
            accessibleName: qsTr("回卷这一轮的文件", "action: rewind files")
            onClicked: rewindDialog.open()
        }
    }

    // 分叉目标选择菜单（截断点：本行 / 全量副本）：StyledMenu 宽度随内容自适应，
    // 点击菜单外任意位置或 Esc 即收起，行 hover 只换底色不画描边。
    StyledMenu {
        id: forkMenu
        objectName: "forkMenu"
        parent: root.overlayHost ?? Overlay.overlay
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        StyledMenuItem {
            text: qsTr("从此行分叉")
            Accessible.name: qsTr("从此行分叉会话")
            onTriggered: root.requestFork(root.row !== null ? String(root.row.rowId ?? "") : "")
        }
        StyledMenuItem {
            text: qsTr("全量副本")
            Accessible.name: qsTr("分叉会话完整副本")
            onTriggered: root.requestFork("")
        }
    }

    // 回卷确认对话框（最小正确面：整轮检查点恢复）
    Dialog {
        id: rewindDialog
        parent: root.overlayHost ?? Overlay.overlay
        anchors.centerIn: parent
        modal: true
        title: qsTr("回卷文件")
        standardButtons: Dialog.Ok | Dialog.Cancel
        onAccepted: root.confirmRewind()
        Label {
            width: parent.width
            wrapMode: Text.WordWrap
            text: qsTr("把这一轮之前的文件改动恢复到轮前检查点状态？此操作不影响会话转录。")
        }
    }

    // 剪贴板桥（隐藏）：QML 侧无独立剪贴板 API，借用 TextEdit 的复制通道
    TextEdit {
        id: clipEdit
        objectName: "rowActionClip"
        visible: false
        width: 0
        height: 0
    }

    Timer {
        id: copyReset
        interval: 900
        onTriggered: root.copied = false
    }

    // 用户行编辑输入态（铅笔）：提交 = edit_user；Escape/Ctrl+Enter 快捷
    Loader {
        id: editField
        anchors {
            left: parent.left
            right: parent.right
            verticalCenter: parent.verticalCenter
        }
        active: root.editing
        sourceComponent: Column {
            spacing: Theme.space1
            Component.onCompleted: input.forceActiveFocus()
            TextArea {
                id: input
                width: parent.width
                text: root.editText
                wrapMode: TextArea.Wrap
                font.family: ThinkTokens.sans
                font.pixelSize: Theme.uiLg
                activeFocusOnTab: true
                Accessible.role: Accessible.EditableText
                Accessible.name: qsTr("编辑用户消息")
                onTextChanged: root.editText = text
                Keys.onEscapePressed: root.editing = false
                Keys.onPressed: (event) => {
                    if (event.modifiers & Qt.ControlModifier && event.key === Qt.Key_Return) {
                        root.dispatchEdit()
                        event.accepted = true
                    }
                }
            }
            Row {
                spacing: Theme.space2
                Button {
                    id: submitBtn
                    Accessible.name: qsTr("提交编辑并重跑")
                    text: qsTr("提交重跑")
                    font.family: ThinkTokens.sans
                    font.pixelSize: Theme.uiSm
                    font.weight: Theme.weightMedium
                    hoverEnabled: true
                    background: Rectangle {
                        radius: Theme.radiusControl
                        color: submitBtn.down ? Theme.muted : submitBtn.hovered ? Theme.hover : Theme.hoverOff
                        border.width: submitBtn.visualFocus ? 2 : 0
                        border.color: Theme.ring
                    }
                    onClicked: root.dispatchEdit()
                }
                Button {
                    id: cancelEditBtn
                    Accessible.name: qsTr("取消编辑")
                    text: qsTr("取消")
                    font.family: ThinkTokens.sans
                    font.pixelSize: Theme.uiSm
                    font.weight: Theme.weightMedium
                    hoverEnabled: true
                    background: Rectangle {
                        radius: Theme.radiusControl
                        color: cancelEditBtn.down ? Theme.muted : cancelEditBtn.hovered ? Theme.hover : Theme.hoverOff
                        border.width: cancelEditBtn.visualFocus ? 2 : 0
                        border.color: Theme.ring
                    }
                    onClicked: root.editing = false
                }
            }
        }
    }
}
