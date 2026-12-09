pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 轮导航侧轨：turnHeader 行摘要的缩略刻度，点击跳转到对应轮折叠头。
// turns 由 TranscriptView 从行模型归约投喂：[{rowIndex, turnId, label,
// durationMs, open, latest}]——侧轨自身零模型依赖，纯展示+意图信号。
Item {
    id: root

    // BND-1 豁免：turns 是上游归约的 JSON 快照数组（对象形状见头注），
    // QML 类型化属性无法表达 var 列表元素形状
    property var turns: []
    // hover 刻度（D-701）：气泡挂根层，需记 hover 序号与刻度纵位
    // BND-2 豁免：hoverIndex/hoverTickMidY 是悬停状态机写点（enter/exit/
    // 模型替换复位），命令式赋值有意——绑定面只读消费
    property int hoverIndex: -1
    property real hoverTickMidY: 0
    signal jumpRequested(int rowIndex)

    width: 22

    // hover 中的刻度件（Repeater itemAt；越界即 null）
    readonly property Item hoverTick: hoverIndex >= 0 && hoverIndex < ticksRepeater.count
        ? ticksRepeater.itemAt(hoverIndex) : null

    // M-2：turns 整体替换（同长度浅比较不等时上游也全量重赋）→ Repeater
    // 销毁重建全部 delegate，count 不变 hoverTick 绑定不重估——悬停生命周期
    // 随模型替换即结束（否则气泡持已销毁 tick 残留，滚动 mapToItem 抛 TypeError）
    onTurnsChanged: hoverIndex = -1

    function _enterTick(idx, item) {
        hoverIndex = idx
        hoverTickMidY = item.mapToItem(root, 0, item.height / 2).y
    }

    function _exitTick(idx) {
        if (hoverIndex === idx)
            hoverIndex = -1
    }

    // 刻度点：轮多时可滚（百轮压测），hover 显 label
    Flickable {
        id: rail
        objectName: "turnNavRail" // qmltest 探针（M-2 替换后滚动断言）

        anchors.fill: parent
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        contentWidth: width
        contentHeight: railColumn.implicitHeight

        // 滚动时气泡跟随刻度重定位（mapToItem 不发通知，显式补依赖）
        onContentYChanged: {
            if (root.hoverTick !== null)
                root.hoverTickMidY = root.hoverTick.mapToItem(root, 0, root.hoverTick.height / 2).y
        }

        Column {
            id: railColumn
            width: parent.width
            spacing: Theme.space3

            Repeater {
                id: ticksRepeater
                model: root.turns

                Rectangle {
                    id: tick
                    required property var modelData
                    required property int index
                    width: 14
                    height: 14
                    radius: Theme.radiusFull
                    color: tick.modelData.open ? Theme.primary : Theme.track
                    opacity: tickMouse.pressed ? 0.7 : 1
                    border.width: tick.modelData.latest ? 2 : 1
                    border.color: tick.modelData.latest ? Theme.info : Theme.borderColor

                    // 当前展开轮内实心点，折叠轮空心，最新轮描边提示
                    Rectangle {
                        anchors.centerIn: parent
                        width: 6
                        height: 6
                        radius: Theme.radiusFull
                        visible: tick.modelData.open
                        color: Theme.primaryForeground
                    }

                    MouseArea {
                        id: tickMouse
                        anchors.fill: parent
                        anchors.margins: -4
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onEntered: root._enterTick(tick.index, tick)
                        onExited: root._exitTick(tick.index)
                        onClicked: root.jumpRequested(tick.modelData.rowIndex)
                    }

                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("跳转到轮：%1").arg(tick.modelData.label)
                }
            }
        }
    }

    // hover 气泡（D-701）：原挂 Flickable 裁剪子树内（气泡在刻度左侧恒负 x），
    // 被 clip 永久裁掉——移出裁剪子树挂根层（rail 无 clip，负 x 渲进转录区），
    // tooltip 语义不变。
    Rectangle {
        id: bubble

        readonly property string hoverLabel: root.hoverTick !== null
            ? String(root.turns[root.hoverIndex].label || "") : ""
        objectName: "turnNavBubble" // qmltest 探针（M-2 气泡不残留断言）
        x: -width - 6
        y: root.hoverTickMidY - height / 2
        width: bubbleText.implicitWidth + 14
        height: 22
        radius: Theme.radiusRow
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor
        visible: root.hoverTick !== null
        z: 1

        Text {
            id: bubbleText
            anchors.centerIn: parent
            text: bubble.hoverLabel
            color: Theme.foreground
            font.pixelSize: Theme.uiXs
            textFormat: Text.PlainText
        }
    }

    // 空态：不足两轮不渲染刻度（单轮会话无导航价值）
    visible: root.turns.length > 1
}
