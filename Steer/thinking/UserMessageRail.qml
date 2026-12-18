pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 左侧 user message rail（pi-app v2 §9.2）：一人一条提问一枚 2×12 刻度，
// 10px 槽高；24px 宽贴转录区左缘 12px。悬停/键盘焦点山形梯度 + 两段摘要气泡
// （120/80ms，用户原文 2 行 + 助手回复 3 行，220 字内）；点击跳转对应 user 行；
// scroll-spy 高亮离视口顶最近的一枚；有提问即显示（单条也显示）。
Item {
    id: root
    objectName: "userMessageRail"

    // BND-1 豁免：items 是 C++ 行模型归约出的 JSON 快照数组（对象形状见下），
    // QML 类型化属性无法表达元素形状
    property var items: []
    property int activeIndex: -1
    signal jumpRequested(int rowIndex)

    property int _hoverIndex: -1
    property int _focusIndex: -1
    property int _openIndex: -1
    property real _popoverY: 8
    readonly property int _tickStep: 10

    onActiveIndexChanged: Qt.callLater(_ensureActiveVisible)
    onHeightChanged: Qt.callLater(_ensureActiveVisible)
    Component.onCompleted: Qt.callLater(_ensureActiveVisible)

    readonly property int interactionIndex: _focusIndex >= 0 ? _focusIndex : _hoverIndex
    readonly property string signature: _signature()

    width: 24
    height: parent ? parent.height : 400
    visible: items.length > 0

    onSignatureChanged: {
        _hoverIndex = -1
        _focusIndex = -1
        _openIndex = -1
        openTimer.stop()
        closeTimer.stop()
        Qt.callLater(_ensureActiveVisible)
    }

    function _signature(): string {
        const parts = []
        for (let i = 0; i < items.length; i++)
            parts.push(String(items[i].rowIndex) + ":" + String(items[i].rowId))
        return parts.join(",")
    }

    function _enter(index, source) {
        if (source === "hover") _hoverIndex = index
        else _focusIndex = index
        closeTimer.stop()
        if (_openIndex >= 0) _setOpen(index)
        else openTimer.restart()
    }

    function _setOpen(index) {
        _openIndex = index
        _updatePopoverY()
    }

    function _clearSource(index, source) {
        if (source === "hover" && _hoverIndex === index)
            _hoverIndex = -1
        if (source === "focus" && _focusIndex === index)
            _focusIndex = -1
    }

    function _leave(index, source) {
        _clearSource(index, source)
        if (interactionIndex < 0) {
            openTimer.stop()
            closeTimer.restart()
            return
        }
        if (_openIndex >= 0) _setOpen(interactionIndex)
        else openTimer.restart()
    }

    function _ensureActiveVisible() {
        if (railFlick.contentHeight <= railFlick.height) {
            railFlick.contentY = 0
            return
        }
        if (root.activeIndex < 0 || root.activeIndex >= root.items.length)
            return
        _scrollToTick(root.activeIndex)
    }

    function _scrollToTick(index) {
        const top = index * root._tickStep
        const viewTop = railFlick.contentY
        const bottom = viewTop + railFlick.height
        let next = viewTop
        if (top < viewTop) next = top
        else if (top + root._tickStep > bottom) next = top + root._tickStep - railFlick.height
        const maxY = Math.max(0, railFlick.contentHeight - railFlick.height)
        railFlick.contentY = Math.max(0, Math.min(maxY, next))
    }

    function _updatePopoverY() {
        if (_openIndex < 0 || _openIndex >= items.length)
            return
        const tick = ticksRepeater.itemAt(_openIndex)
        if (tick === null)
            return
        const top = tick.mapToItem(root, 0, 0).y
        _popoverY = Math.min(Math.max(top, 8),
                             Math.max(8, root.height - 8 - popover.height))
    }

    function _collapse(s) {
        return String(s || "").replace(/\s+/g, " ").trim()
    }

    function _preview(text) {
        const parts = String(text || "").split(/\n[ \t]*\n/)
        let out = ""
        for (let i = 0; i < parts.length && i < 2; i++) {
            const p = _collapse(parts[i])
            if (p !== "") out += (out === "" ? "" : "\n") + p
        }
        return out.length > 220 ? out.slice(0, 216).replace(/\s+$/, "") + "..." : out
    }

    Timer {
        id: openTimer
        interval: 120
        repeat: false
        onTriggered: {
            if (root.interactionIndex >= 0 && root.interactionIndex < root.items.length)
                root._setOpen(root.interactionIndex)
        }
    }

    Timer {
        id: closeTimer
        interval: 80
        repeat: false
        onTriggered: root._openIndex = -1
    }

    Flickable {
        id: railFlick
        objectName: "railFlick"
        x: 0
        y: (root.height - height) / 2
        width: root.width
        height: Math.min(root.height, root.items.length * root._tickStep)
        contentWidth: width
        contentHeight: ticksCol.height
        boundsBehavior: Flickable.StopAtBounds
        clip: true
        interactive: contentHeight > height

        onContentYChanged: {
            if (root._openIndex >= 0)
                root._updatePopoverY()
        }
        onContentHeightChanged: Qt.callLater(root._ensureActiveVisible)

        Column {
            id: ticksCol
            x: 0
            y: 0
            width: railFlick.width
            spacing: 0

            Repeater {
                id: ticksRepeater
                model: root.items

                Item {
                    id: tick
                    objectName: "railTick"
                    required property var modelData
                    required property int index

                    readonly property int dist: root.interactionIndex >= 0
                        ? Math.abs(index - root.interactionIndex) : -1
                    readonly property real rawScale: dist === 0 ? 2.6
                        : dist === 1 ? 1.7
                        : dist === 2 ? 1.25 : 1
                    readonly property real barScale: Math.min(rawScale, 2)
                    readonly property real barOpacity: {
                        let o = 0.58
                        if (dist === 0)
                            o = 1
                        else if (dist === 1)
                            o = 0.86
                        else if (dist === 2)
                            o = 0.72
                        else if (dist < 0 && index === root.activeIndex)
                            o = 0.9
                        if (modelData.running)
                            o = Math.max(o, 0.72)
                        return o
                    }
                    readonly property bool fullTone: dist === 0
                        || (dist < 0 && index === root.activeIndex)

                    width: root.width
                    height: 10
                    activeFocusOnTab: true

                    Rectangle {
                        anchors.fill: parent
                        radius: Theme.radiusSmall
                        color: tick.activeFocus ? Theme.hover : "transparent"
                    }

                    Rectangle {
                        width: 12
                        height: 2
                        radius: 1
                        anchors.verticalCenter: parent.verticalCenter
                        transformOrigin: Item.Left
                        scale: tick.barScale
                        opacity: tick.barOpacity
                        color: tick.fullTone ? Theme.foreground
                            : Qt.rgba(Theme.foreground.r, Theme.foreground.g,
                                      Theme.foreground.b, Theme.dark ? 0.30 : 0.40)

                        Behavior on scale {
                            enabled: !ThinkTokens.reduceMotion
                            NumberAnimation { duration: 150; easing.type: Easing.OutCubic }
                        }
                        Behavior on opacity {
                            enabled: !ThinkTokens.reduceMotion
                            NumberAnimation { duration: 150; easing.type: Easing.OutCubic }
                        }
                        Behavior on color {
                            enabled: !ThinkTokens.reduceMotion
                            ColorAnimation { duration: 150 }
                        }
                    }

                    MouseArea {
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onEntered: root._enter(tick.index, "hover")
                        onExited: root._leave(tick.index, "hover")
                        onClicked: root.jumpRequested(tick.modelData.rowIndex)
                    }

                    onActiveFocusChanged: {
                        if (activeFocus)
                            root._enter(tick.index, "focus")
                        else
                            root._leave(tick.index, "focus")
                    }

                    Keys.onPressed: (event) => {
                        if (event.key === Qt.Key_Space || event.key === Qt.Key_Return
                                || event.key === Qt.Key_Enter) {
                            root.jumpRequested(tick.modelData.rowIndex)
                            event.accepted = true
                        }
                    }

                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("跳转到第 %1 条提问").arg(tick.index + 1)
                }
            }
        }
    }

    Rectangle {
        id: popover
        objectName: "railPopover"
        visible: root._openIndex >= 0 && root._openIndex < root.items.length
        x: 32
        y: root._popoverY
        width: 320
        height: popCol.implicitHeight + 24
        radius: Theme.radiusRow
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor
        z: 40

        onVisibleChanged: {
            if (visible)
                root._updatePopoverY()
        }
        onHeightChanged: {
            if (visible)
                root._updatePopoverY()
        }

        Column {
            id: popCol
            x: 12
            y: 12
            width: parent.width - 24
            spacing: 8

            Text {
                width: parent.width
                text: {
                    if (root._openIndex < 0 || root._openIndex >= root.items.length)
                        return ""
                    const preview = root._preview(root.items[root._openIndex].userText)
                    return preview !== "" ? preview : qsTr("（无文本）")
                }
                color: Theme.foreground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                font.weight: ThinkTokens.medium
                lineHeightMode: Text.FixedHeight
                lineHeight: ThinkTokens.smLeading
                wrapMode: Text.Wrap
                maximumLineCount: 2
                elide: Text.ElideRight
                textFormat: Text.PlainText
            }

            Text {
                width: parent.width
                text: {
                    if (root._openIndex < 0 || root._openIndex >= root.items.length)
                        return ""
                    const item = root.items[root._openIndex]
                    const preview = root._preview(item.assistantText)
                    if (preview !== "")
                        return preview
                    return item.running ? qsTr("正在回复…") : qsTr("暂无回复")
                }
                color: root._openIndex >= 0 && root._openIndex < root.items.length
                    && root._preview(root.items[root._openIndex].assistantText) !== ""
                    ? Qt.rgba(Theme.foreground.r, Theme.foreground.g,
                              Theme.foreground.b, 0.8)
                    : Theme.faint
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                font.weight: ThinkTokens.regular
                lineHeightMode: Text.FixedHeight
                lineHeight: ThinkTokens.smLeading
                wrapMode: Text.Wrap
                maximumLineCount: 3
                elide: Text.ElideRight
                textFormat: Text.PlainText
            }
        }

        MouseArea {
            anchors.fill: parent
            hoverEnabled: true
            onEntered: closeTimer.stop()
            onExited: closeTimer.restart()
        }
    }
}
