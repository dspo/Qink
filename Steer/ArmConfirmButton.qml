pragma ComponentBehavior: Bound
import QtQuick

// 二次确认图标按钮（原地变形，替代模态确认框）：第一次点击「上膛」——
// 图标原地变形为确认文案（destructive 着色）；第二次点击才发 confirmed。
// 超时（timeoutMs）/点击他处/Esc 回退普通态。适用于破坏性但可逆的操作
// （如归档容器）；非破坏性操作（如恢复）直接用 IconButton，不走本组件。
//
// 上膛期间一块全屏护盾（parent 到窗口 contentItem）接管点击：落在本按钮
// 上＝确认，落在别处＝回退——「点击他处回退」由此成立，且同一时刻至多
// 一个实例处于上膛态（护盾吞掉对其他实例的首次点击）。护盾的 QObject
// 父仍是本组件，生命周期随组件销毁，不在窗口上留孤儿。
Rectangle {
    id: root

    property string name
    property string confirmLabel: qsTr("确认")
    property real iconSize: 12
    property real baseSize: 24
    // 普通态宽度（行内紧凑按钮可窄于 baseSize）；上膛态宽度随文案自适应
    property real normalWidth: baseSize
    property color tint: Theme.mutedForeground
    property color confirmTint: Theme.destructive
    property int timeoutMs: 3000

    readonly property alias armed: priv.armed
    signal confirmed()

    function trigger() {
        if (!priv.armed) {
            priv.armed = true
            return
        }
        priv.armed = false
        root.confirmed()
    }
    function disarm() {
        priv.armed = false
    }

    QtObject {
        id: priv
        property bool armed: false
    }

    width: priv.armed ? confirmText.implicitWidth + 12 : root.normalWidth
    height: root.baseSize
    radius: Theme.radiusSmall
    color: priv.armed ? Qt.alpha(root.confirmTint, 0.14)
        : (mouse.containsMouse && root.enabled ? Theme.hover : Theme.hoverOff)
    Behavior on color { ColorAnimation { duration: Theme.motionFast } }
    Behavior on width { NumberAnimation { duration: Theme.motionFast } }

    Accessible.role: Accessible.Button
    Accessible.name: priv.armed ? root.confirmLabel : root.name

    // 隐藏即回退（委托复用/行形态翻转时不带上膛态残留）
    onVisibleChanged: if (!visible) root.disarm()

    MouseArea {
        id: mouse
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        enabled: root.enabled
        onClicked: root.trigger()
    }

    Glyph {
        anchors.centerIn: parent
        visible: !priv.armed
        name: root.name
        size: root.iconSize
        tint: root.tint
    }

    Text {
        id: confirmText
        anchors.centerIn: parent
        visible: priv.armed
        text: root.confirmLabel
        font.pixelSize: Theme.uiXs
        font.weight: Theme.weightMedium
        color: root.confirmTint
    }

    // 超时回退：上膛即计时，回退/确认即停
    Timer {
        interval: root.timeoutMs
        running: priv.armed
        onTriggered: root.disarm()
    }

    // Esc 回退（窗口级；仅上膛时启用，多实例不冲突）
    Shortcut {
        sequence: "Esc"
        enabled: priv.armed
        onActivated: root.disarm()
    }

    MouseArea {
        id: shield
        parent: root.Window.window ? root.Window.window.contentItem : root
        visible: priv.armed
        enabled: priv.armed
        anchors.fill: parent
        z: 10000
        onClicked: (click) => {
            const p = root.mapFromItem(shield, click.x, click.y)
            if (p.x >= 0 && p.y >= 0 && p.x < root.width && p.y < root.height)
                root.trigger()
            else
                root.disarm()
        }
    }
}
