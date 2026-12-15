pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Effects

// 宿主级 toast 单条（issues-1207 issue_7）：参考页面 ui/toast 的 popover 语言
//（圆角/1px 边/柔和投影/14px 文本/底部上滑淡入），由宿主统一渲染与定时；
// ShellStore.hostToasts 条目可覆盖行为（停留时长/可关闭/动作/severity），
// 视觉令牌归宿主。整条可点 = 主操作；动作钮与关闭钮各自有键盘可达面。
Rectangle {
    id: card
    objectName: "hostToastCard"

    // ShellStore.hostToasts 行（key/seq/message/actionLabel/severity/sticky/
    // dismissible/durationMs）；动作回调在 ShellStore.hostToastActions 表，
    // 由外层传 actionEnabled（卡片只按 key 调 activateHostToast）
    property var toast: null
    property bool actionEnabled: false

    readonly property string toastKey: card.toast ? String(card.toast.key) : ""
    readonly property string severityName: card.toast ? String(card.toast.severity || "") : ""
    readonly property bool hasAction: card.actionEnabled
    readonly property bool hasActionLabel: card.toast !== null
        && String(card.toast.actionLabel || "") !== ""
    readonly property bool dismissible: card.toast === null || card.toast.dismissible !== false
    readonly property bool sticky: card.toast !== null && card.toast.sticky === true
    readonly property int durationMs: card.toast !== null ? Number(card.toast.durationMs || 0) : 0

    readonly property int padH: 12
    readonly property int padV: 8

    radius: Theme.radiusCard
    color: Theme.popover
    border.width: 1
    border.color: Theme.borderColor
    implicitWidth: Math.min(420, card.padH * 2 + contentRow.implicitWidth)
    implicitHeight: Math.max(36, contentRow.implicitHeight + card.padV * 2)
    opacity: 0

    Accessible.role: Accessible.AlertMessage
    Accessible.name: messageText.text

    // 投影：同 StyledMenu 的 layer + MultiEffect（有 toast 才存在；1:1 就地渲染）
    layer.enabled: true
    layer.effect: MultiEffect {
        autoPaddingEnabled: true
        shadowEnabled: true
        shadowColor: Theme.shadow
        shadowBlur: 0.3
        shadowVerticalOffset: 2
    }

    transform: Translate { id: slide; y: 0 }

    // 入场：底部滑入 + 淡入；reduceMotion 直接落定（不做位移）
    Component.onCompleted: {
        armTimer()
        if (Theme.reduceMotion) {
            card.opacity = 1
            return
        }
        reveal.restart()
    }
    ParallelAnimation {
        id: reveal
        OpacityAnimator { target: card; from: 0; to: 1; duration: Theme.motionFast }
        NumberAnimation {
            target: slide
            property: "y"
            from: 8
            to: 0
            duration: Theme.motionFast
            easing.type: Theme.easingEnter
        }
    }

    // 自动消失：sticky 不装表；durationMs<=0 也不装。delegate 复用，行变更
    // （同 key 替换等，seq 递增）时由 toast 对象更新触发重装计时
    onToastChanged: armTimer()
    function armTimer() {
        autoDismiss.stop()
        if (card.toast === null || card.sticky || card.durationMs <= 0)
            return
        autoDismiss.interval = card.durationMs
        autoDismiss.restart()
    }
    Timer {
        id: autoDismiss
        repeat: false
        onTriggered: if (card.toastKey !== "") ShellStore.dismissHostToast(card.toastKey)
    }

    // 悬停态：关闭钮 hover 显现（键盘 Tab 聚焦它时也显现）
    HoverHandler { id: hover }

    // 整条主操作点击面（动作钮/关闭钮声明在它之后，各自拦截自己的点击）
    MouseArea {
        id: primaryClick
        anchors.fill: parent
        enabled: card.hasAction
        acceptedButtons: Qt.LeftButton
        hoverEnabled: true
        cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
        onClicked: ShellStore.activateHostToast(card.toastKey)
    }

    // 左缘语义色条：warn（阻塞待答）/ info
    Rectangle {
        visible: card.severityName !== ""
        anchors.left: parent.left
        anchors.leftMargin: 3
        anchors.top: parent.top
        anchors.topMargin: 8
        anchors.bottom: parent.bottom
        anchors.bottomMargin: 8
        width: 3
        radius: 1.5
        color: card.severityName === "warn" ? Theme.warn : Theme.info
        Accessible.ignored: true
    }

    TextMetrics {
        id: messageMetrics
        font: messageText.font
        text: messageText.text
    }

    Row {
        id: contentRow
        anchors.left: parent.left
        anchors.leftMargin: card.padH
        anchors.right: parent.right
        anchors.rightMargin: card.padH
        anchors.verticalCenter: parent.verticalCenter
        spacing: 8

        Text {
            id: messageText
            objectName: "hostToastMessage"
            anchors.verticalCenter: parent.verticalCenter
            width: Math.min(300, Math.ceil(messageMetrics.advanceWidth))
            text: card.toast ? String(card.toast.message || "") : ""
            font.pixelSize: Theme.uiLg
            color: Theme.foreground
            elide: Text.ElideRight
            maximumLineCount: 1
            wrapMode: Text.NoWrap
            Accessible.ignored: true
        }

        // 主操作钮（如「去回答」）：整条也可点，这里给明确的 affordance 与键盘入口
        Rectangle {
            id: actionButton
            visible: card.hasActionLabel
            width: visible ? actionText.implicitWidth + 16 : 0
            height: 24
            anchors.verticalCenter: parent.verticalCenter
            radius: Theme.radiusControl
            color: actionMouse.containsMouse ? Theme.hover : Theme.hoverOff
            border.width: actionButton.activeFocus ? 1 : 0
            border.color: Theme.ring
            opacity: actionMouse.pressed ? 0.7 : 1
            activeFocusOnTab: visible
            Accessible.role: Accessible.Button
            Accessible.name: actionText.text
            Behavior on color { ColorAnimation { duration: Theme.motionFast } }
            Text {
                id: actionText
                anchors.centerIn: parent
                text: card.toast && card.toast.actionLabel
                    ? String(card.toast.actionLabel) : ""
                font.pixelSize: Theme.uiSm
                font.weight: Theme.weightMedium
                color: Theme.primary
            }
            MouseArea {
                id: actionMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: ShellStore.activateHostToast(card.toastKey)
            }
            Keys.onReturnPressed: ShellStore.activateHostToast(card.toastKey)
            Keys.onEnterPressed: ShellStore.activateHostToast(card.toastKey)
            Keys.onSpacePressed: ShellStore.activateHostToast(card.toastKey)
        }

        // 关闭钮：可关闭时 hover/聚焦显现（固定宽度始终预留，避免整行跳动）
        Rectangle {
            id: closeButton
            visible: card.dismissible
            width: visible ? 20 : 0
            height: 20
            anchors.verticalCenter: parent.verticalCenter
            radius: Theme.radiusSmall
            color: closeMouse.containsMouse ? Theme.hover : Theme.hoverOff
            opacity: hover.hovered || closeButton.activeFocus ? 1 : 0
            activeFocusOnTab: visible
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("关闭通知")
            Behavior on opacity { NumberAnimation { duration: Theme.motionFast } }
            Text {
                anchors.centerIn: parent
                text: "×"
                font.pixelSize: Theme.uiLg
                color: Theme.mutedForeground
            }
            MouseArea {
                id: closeMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: ShellStore.dismissHostToast(card.toastKey)
            }
            Keys.onReturnPressed: ShellStore.dismissHostToast(card.toastKey)
            Keys.onEnterPressed: ShellStore.dismissHostToast(card.toastKey)
            Keys.onSpacePressed: ShellStore.dismissHostToast(card.toastKey)
        }
    }
}