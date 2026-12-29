// RowActions.qml —— assistant 行级操作面：复制回答 / 继续运行 / 分叉锚点。
// Phase 1（pi-durable 原词面）：会话级重试/回卷/编辑重发动作不存在；
// 「继续」= conversation.continueRun()（仅末条 assistant 行且不在运行中）；
// 分叉只上抛 forkRequested（sheet 侧 conversation.forkFrom → 开新 sheet，本件不调）。
// hovered 由转录 delegate 注入（行 hover 态经 opacity 显隐按钮面）。
// 高度恒定 24、不随 hover 变（hover 改高度会牵动转录内容高度 → 滚动
// 位置跳动，Piano 二期 #6 回归）；未 hover 时经 enabled 关交互与焦点链。
pragma ComponentBehavior: Bound
import QtQuick
import Steer

Item {
    id: root

    // 会话端点（转录装配注入）：「继续」直调 continueRun
    required property PianoConversation conversation
    // 分叉锚点（十进制条目 id 串）
    required property string entryId
    // 行文本（text 块拼接，复制面）
    required property string text
    // 仅末条 assistant 行可「继续」
    property bool isLast: false
    // 行 hover 态（转录 delegate 注入；hover 才显操作行）
    property bool hovered: false

    // 分叉（sheet：forkFrom → 开新 sheet）；rename 预留契约（Phase 1 无 UI 入口）
    signal forkRequested(string entryId)
    signal renameRequested(string title)

    property bool copied: false

    readonly property bool canContinue: root.isLast && root.conversation !== null
        && !root.conversation.busy

    implicitWidth: buttons.implicitWidth + 8
    implicitHeight: 24
    opacity: root.hovered ? 1 : 0

    Behavior on opacity {
        NumberAnimation { duration: 120 }
    }

    function copyRow(): void {
        if (root.text === "")
            return
        clipEdit.text = root.text
        clipEdit.selectAll()
        clipEdit.copy()
        root.copied = true
        copyReset.restart()
    }

    function requestFork(): void {
        if (root.entryId === "")
            return
        root.forkRequested(root.entryId)
    }

    function requestContinue(): void {
        if (!root.canContinue)
            return
        root.conversation.continueRun()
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
        // 未 hover 时随父 opacity 隐没，交互与焦点链一并关闭（可见性
        // 不回写高度——恒高约束是本件与转录布局的契约）
        enabled: root.hovered

        ActionIconButton {
            objectName: "rowActionCopy"
            visible: root.text !== ""
            enabled: root.text !== ""
            glyphName: root.copied ? "check" : "copy"
            accessibleName: root.copied ? qsTr("已复制")
                : qsTr("复制回答", "action: copy assistant reply")
            idleTint: root.copied ? Theme.up : Theme.mutedForeground
            hoverTint: root.copied ? Theme.up : Theme.foreground
            onClicked: root.copyRow()
        }
        ActionIconButton {
            objectName: "rowActionFork"
            visible: root.entryId !== ""
            enabled: root.entryId !== ""
            glyphName: "branch"
            accessibleName: qsTr("从此行分叉会话", "action: fork session at entry")
            onClicked: root.requestFork()
        }
        ActionIconButton {
            objectName: "rowActionContinue"
            visible: root.isLast
            enabled: root.canContinue
            glyphName: "reload"
            accessibleName: root.canContinue ? qsTr("继续运行", "action: continue run")
                : qsTr("运行中，不可继续", "action: continue unavailable while busy")
            idleTint: root.canContinue ? Theme.mutedForeground : Theme.faint
            onClicked: root.requestContinue()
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
}
