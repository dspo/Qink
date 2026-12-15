pragma ComponentBehavior: Bound
import QtQuick

// 宿主级 toast 层（issues-1207 issue_7）：窗口级常驻、不依赖任何 sheet 页
// 生命周期（隐藏即卸载的架构不变）；状态单源在 ShellStore.hostToasts，这里只
// 画。内容区底部居中、逐条堆叠（按 key 去重与撤下由 ShellStore 裁决）。
Item {
    id: root
    objectName: "hostToastLayer"

    // 不拦截整窗输入：只有 toast 卡片自己接鼠标；z 由 Main.qml 声明序/层级定
    Column {
        id: stack
        anchors.horizontalCenter: parent.horizontalCenter
        anchors.bottom: parent.bottom
        anchors.bottomMargin: Theme.space8
        width: Math.min(420, Math.max(0, root.width - 32))
        spacing: Theme.space4

        // 模型是 ShellStore 的 ListModel（不是 JS 数组）：行增删/改行走 Repeater
        // 原生增量更新，其余卡片 delegate 不重建（不重放入场动画、不重置计时）；
        // 角色经 required property 进 delegate，聚成 toast 对象交 HostToast。
        Repeater {
            model: ShellStore.hostToasts

            delegate: Item {
                id: slot
                required property string key
                required property int seq
                required property string message
                required property string actionLabel
                required property string severity
                required property bool sticky
                required property bool dismissible
                required property real durationMs

                readonly property var toastData: ({
                    key: slot.key, seq: slot.seq, message: slot.message,
                    actionLabel: slot.actionLabel, severity: slot.severity,
                    sticky: slot.sticky, dismissible: slot.dismissible,
                    durationMs: slot.durationMs
                })

                width: stack.width
                height: toastCard.implicitHeight

                HostToast {
                    id: toastCard
                    anchors.horizontalCenter: parent.horizontalCenter
                    width: Math.min(parent.width, implicitWidth)
                    toast: slot.toastData
                    actionEnabled: ShellStore.hostToastActions[slot.key] !== undefined
                }
            }
        }
    }
}