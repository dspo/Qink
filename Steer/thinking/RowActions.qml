// RowActions.qml —— 行级操作面（P3 泳道 I：用户行 edit / 轮 retry / 会话 fork /
// 文件 rewind，UI 篇 §4「edit/retry/fork/rewind」行）。由 ThinkingSheet 经
// TranscriptView.rowActionsComp 槽位注入渲染；本组件只交付 UI 态 + 命令面。
//
// 挂载契约（评审 D-101 mitigation 选项一，三挂载点）：user/userQuoted 门套
// （edit+fork）、turnHeader 门套（retry+rewind）、assistant 门套（fork）——
// 行快照由各 delegate 经 Loader onLoaded/onReused 注入 row 属性。
//
// 冻结跨泳道契约（泳道 I 交付面）：
//   property var row                    —— 行模型角色快照（TranscriptRowModel::makeRow
//                                          形状；kind 按挂载点三选一）
//   signal action(string cmd, var payload)
//       cmd ∈ "edit_user" | "retry_turn" | "fork_session" | "rewind_files"
//       payload：
//         edit_user    { rowId, newText }
//         retry_turn   { turnId }
//         fork_session { fromRowId }      （"" = 当前 leaf 全量副本）
//         rewind_files { turnId, paths }  （paths: null = 检查点全量恢复）
//
// 决策通路：ThinkingPort 冻结契约面无 edit 方法 → 四动作经 ThinkingLink 运维面
// 直调（editUserRow/retryTurn/forkFromRow/rewindFiles，P3 泳道 I 增补），回执经
// 既有 event 信号（branch_cut / session_forked{newSessionId} / files_rewound）。
// 本组件已直调运维面；宿主对 action() 只做观测/埋点，**不得重复分发**（避免双跑）。
// 运维面不可用（bench 无 C++ 单例语境）时仅发 action()，由宿主接线兜底。
pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import Steer

Item {
    id: root

    // ---- 冻结契约 ----
    // BND-1 豁免：行快照 JSON 对象（makeRow 形状子集，跨泳道冻结契约面）
    property var row: null

    // 行种类门控：铅笔只挂用户行；重试/回卷只挂轮头；分叉挂可定位行
    //（user/assistant 行的 rowId 可解析为会话 entry；轮头行 rowId 是 "turn:<id>"
    // 复合形状，不可作 fork 截断点）。
    readonly property bool isUserRow: row !== null && (row.kind === "user" || row.kind === "userQuoted")
    readonly property bool isTurnHead: row !== null && row.kind === "turnHeader"
    readonly property bool isForkable: row !== null && (isUserRow || row.kind === "assistant")
    readonly property string turnKey: row !== null && isTurnHead ? String(row.turnId ?? "") : ""

    // 编辑输入态（铅笔）：进入后命令按钮让位给内联编辑器。文本态收拢在 root
    //（Loader 每次激活新建编辑器，创建时从 editText 取初值，无陈旧绑定问题）。
    property bool editing: false
    property string editText: ""
    // 弹层宿主注入（embedder/bench 用；缺省 = Overlay.overlay，模态居中语义不变）。
    property Item overlayHost: null

    // 动作上抛（ORD-1：信号声明置于属性段之后）：
    //   cmd ∈ "edit_user" | "retry_turn" | "fork_session" | "rewind_files"
    //   payload：edit_user { rowId, newText } / retry_turn { turnId } /
    //            fork_session { fromRowId } / rewind_files { turnId, paths }
    signal action(string cmd, var payload)

    implicitWidth: 96
    // 内容驱动（评审 D-203）：命令排 28；行外无按钮（row 为 null 等零按钮
    // 形态）不占位不留空条；编辑态随内联编辑器高（编辑打开时整行撑开）
    implicitHeight: root.editing ? editField.height : (buttons.visible ? 28 : 0)

    onRowChanged: {
        root.editing = false;
        root.editText = root.row !== null ? String(root.row.text ?? "") : "";
    }

    function dispatchEdit(): void {
        if (root.row === null) return;
        const text = root.editText.trim();
        if (text.length === 0) return;
        const rowId = String(root.row.rowId ?? "");
        if (typeof ThinkingLink !== "undefined") ThinkingLink.editUserRow(rowId, text);
        root.action("edit_user", { rowId: rowId, newText: text });
        root.editing = false;
    }

    function requestRetry(): void {
        if (root.turnKey === "") return;
        if (typeof ThinkingLink !== "undefined") ThinkingLink.retryTurn(root.turnKey);
        root.action("retry_turn", { turnId: root.turnKey });
    }

    function requestFork(fromRowId: string): void {
        if (typeof ThinkingLink !== "undefined") ThinkingLink.forkFromRow(fromRowId);
        root.action("fork_session", { fromRowId: fromRowId });
    }

    function confirmRewind(): void {
        if (root.turnKey === "") return;
        if (typeof ThinkingLink !== "undefined") ThinkingLink.rewindFiles(root.turnKey, null);
        root.action("rewind_files", { turnId: root.turnKey, paths: null });
    }

    // 开启面（测试/bench 与 a11y 快捷路径共用；生产入口是按钮 onClicked）：
    // 分叉目标菜单锚在分叉按钮上；rewind 确认对话框模态居中。
    function openForkMenu(): void {
        if (root.overlayHost !== null) {
            // 注入宿主（embedder/bench）：菜单位于宿主坐标系内的按钮锚点。
            const where = forkButton.mapToItem(root.overlayHost, 0, forkButton.height);
            forkMenu.x = where.x;
            forkMenu.y = where.y + 2;
            forkMenu.open();
        } else {
            forkMenu.popup(forkButton);
        }
    }

    function openRewindConfirm(): void {
        rewindDialog.open();
    }

    // ---- 命令按钮排（按挂载 kind 显对应子集；无按钮形态整排隐没零占位）----
    Row {
        id: buttons
        objectName: "rowActionsButtons" // 测试/台架探针
        anchors.right: parent.right
        anchors.verticalCenter: parent.verticalCenter
        spacing: Theme.space1
        visible: !root.editing && (root.isUserRow || root.isTurnHead || root.isForkable)

        component ActionButton: ToolButton {
            id: toolBtn
            height: 24
            padding: 6
            font.pixelSize: Theme.uiSm
            activeFocusOnTab: true
            hoverEnabled: true
            // Basic 样式 ToolButton 仅 pressed 无 hover（issue_3）：补 hover wash，
            // 保留 visualFocus 键盘描边（a11y）与 pressed 态
            background: Rectangle {
                radius: Theme.radiusControl
                opacity: toolBtn.down ? 1.0 : 0.6
                color: toolBtn.down || toolBtn.checked ? Theme.muted
                     : toolBtn.hovered ? Theme.hover : Theme.hoverOff
                border.width: toolBtn.visualFocus ? 2 : 0
                border.color: Theme.primary
            }
        }

        ActionButton {
            objectName: "rowActionEdit"
            visible: root.isUserRow
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("编辑这条消息", "action: edit user row")
            text: qsTr("改")
            // 编辑器随 Loader 激活新建（Component.onCompleted 自取焦点），此处只翻态。
            onClicked: root.editing = true
        }
        ActionButton {
            objectName: "rowActionRetry"
            visible: root.isTurnHead
            enabled: root.turnKey !== ""
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("重试这一轮", "action: retry turn")
            text: qsTr("重试")
            onClicked: root.requestRetry()
        }
        ActionButton {
            id: forkButton
            objectName: "rowActionFork"
            visible: root.isForkable
            enabled: root.row !== null && String(root.row.rowId ?? "") !== ""
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("分叉会话", "action: fork session")
            text: qsTr("分叉")
            onClicked: root.openForkMenu()
        }
        ActionButton {
            objectName: "rowActionRewind"
            visible: root.isTurnHead
            enabled: root.turnKey !== ""
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("回卷这一轮的文件", "action: rewind files")
            text: qsTr("回卷")
            onClicked: rewindDialog.open()
        }
    }

    // ---- 分叉目标选择菜单（截断点：本行 / 全量副本）----
    Menu {
        id: forkMenu
        parent: root.overlayHost ?? Overlay.overlay
        MenuItem {
            Accessible.name: qsTr("从此行分叉会话")
            text: qsTr("从此行分叉")
            onTriggered: root.requestFork(root.row !== null ? String(root.row.rowId ?? "") : "")
        }
        MenuItem {
            Accessible.name: qsTr("分叉会话完整副本")
            text: qsTr("全量副本")
            onTriggered: root.requestFork("")
        }
    }

    // ---- rewind 确认对话框（最小正确面：整轮检查点恢复；paths 过滤归宿主扩展）----
    Dialog {
        id: rewindDialog
        parent: root.overlayHost ?? Overlay.overlay
        anchors.centerIn: parent
        modal: true
        title: qsTr("回卷文件")
        standardButtons: Dialog.Ok | Dialog.Cancel
        // ORD-1：信号处理器置于子件之前
        onAccepted: root.confirmRewind()
        Label {
            width: parent.width
            wrapMode: Text.WordWrap
            text: qsTr("把这一轮之前的文件改动恢复到轮前检查点状态？此操作不影响会话转录。")
        }
    }

    // ---- 用户行编辑输入态（铅笔）：提交 = edit_user；Escape/Ctrl+Enter 快捷 ----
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
                font.pixelSize: Theme.uiBase
                activeFocusOnTab: true
                Accessible.role: Accessible.EditableText
                Accessible.name: qsTr("编辑用户消息")
                onTextChanged: root.editText = text
                Keys.onEscapePressed: root.editing = false
                Keys.onPressed: (event) => {
                    if (event.modifiers & Qt.ControlModifier && event.key === Qt.Key_Return) {
                        root.dispatchEdit();
                        event.accepted = true;
                    }
                }
            }
            Row {
                spacing: Theme.space2
                Button {
                    id: submitBtn
                    Accessible.name: qsTr("提交编辑并重跑")
                    text: qsTr("提交重跑")
                    hoverEnabled: true
                    background: Rectangle {
                        radius: Theme.radiusControl
                        color: submitBtn.down ? Theme.muted : submitBtn.hovered ? Theme.hover : Theme.hoverOff
                        border.width: submitBtn.visualFocus ? 2 : 0
                        border.color: Theme.primary
                    }
                    onClicked: root.dispatchEdit()
                }
                Button {
                    id: cancelEditBtn
                    Accessible.name: qsTr("取消编辑")
                    text: qsTr("取消")
                    hoverEnabled: true
                    background: Rectangle {
                        radius: Theme.radiusControl
                        color: cancelEditBtn.down ? Theme.muted : cancelEditBtn.hovered ? Theme.hover : Theme.hoverOff
                        border.width: cancelEditBtn.visualFocus ? 2 : 0
                        border.color: Theme.primary
                    }
                    onClicked: root.editing = false
                }
            }
        }
    }
}
