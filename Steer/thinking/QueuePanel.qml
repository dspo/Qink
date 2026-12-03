pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// queue/steer 面板（P3-H，UI 篇 §4）：运行态发送入 follow-up / steering 的待发
// 消息列表。收起态 = 待发 chips（泳道徽标 + 截断文本）；展开态 = 列表（行内编辑
// / 删除，drain 序展示：steering 在前、follow-up 在后）。数据面 items 由宿主
// （ThinkingSheet）从 queue 快照（ThinkingLink queueReady）注入；编辑/删除经信号
// 上抛宿主回流（real → queue_edit/queue_remove 命令；mock → 本地镜像）。面板本身
// 不持业务状态——整表替换渲染，与业务「只入队、安全边界 drain」语义对齐。
Rectangle {
    id: root

    // 待发快照：[{id, lane: "steering"|"follow_up", text}]（整表替换）
    property var items: []
    // 展开态（收起为 chips 一行；点头部切换）
    property bool expanded: false
    // 行内编辑中的条目 id（"" = 无编辑态）
    property string editingId: ""

    readonly property int steerCount: {
        let n = 0
        for (let i = 0; i < items.length; i++) {
            if (items[i].lane === "steering") n++
        }
        return n
    }

    signal editRequested(string id, string text)
    signal removeRequested(string id)

    // bench/测试驱动面：进入指定条目的行内编辑态（编辑行按行模型文本初始化）
    function beginEdit(id) {
        if (_indexOf(id) >= 0) {
            root.expanded = true
            root.editingId = String(id)
        }
    }

    function _indexOf(id) {
        for (let i = 0; i < root.items.length; i++) {
            if (String(root.items[i].id) === String(id)) return i
        }
        return -1
    }
    function _laneLabel(lane) {
        return lane === "steering" ? qsTr("改道", "queue lane steering") : qsTr("追加", "queue lane follow-up")
    }
    function _laneColor(lane) {
        return lane === "steering" ? Theme.warn : Theme.info
    }

    implicitWidth: 400
    implicitHeight: root.expanded ? listFace.height + 16 : chipFace.height + 12
    radius: Theme.radiusControl
    color: Theme.raised
    border.width: 1
    border.color: Theme.borderColor

    Accessible.role: Accessible.Grouping
    Accessible.name: qsTr("待发消息（%1 条，其中改道 %2 条）").arg(items.length).arg(steerCount)

    // ---- 收起态：chips 一行（点击头部切换展开）----
    Item {
        id: chipFace
        x: 12
        y: 6
        width: parent.width - 24
        height: 24
        visible: !root.expanded

        Row {
            anchors.verticalCenter: parent.verticalCenter
            spacing: 6

            Text {
                text: "⇥"
                color: Theme.primary
                font.pixelSize: 12
                anchors.verticalCenter: parent.verticalCenter
            }
            Text {
                text: qsTr("待发 %1").arg(root.items.length)
                color: Theme.mutedForeground
                font.pixelSize: 11
                anchors.verticalCenter: parent.verticalCenter
            }
            Repeater {
                model: root.items

                Rectangle {
                    id: chip
                    required property var modelData
                    width: chipText.implicitWidth + 16
                    height: 20
                    radius: 10
                    color: Theme.card
                    border.width: 1
                    border.color: root._laneColor(chip.modelData.lane)

                    Text {
                        id: chipText
                        anchors.centerIn: parent
                        text: root._laneLabel(chip.modelData.lane) + " · "
                            + String(chip.modelData.text || "").replace(/\s+/g, " ")
                        color: root._laneColor(chip.modelData.lane)
                        font.pixelSize: 10
                        // 宽帽 160 内 elide（chips 流式排布不挤爆面板）
                        width: Math.min(implicitWidth, 160)
                        elide: Text.ElideRight
                    }
                    MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.beginEdit(chip.modelData.id)
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("编辑待发消息：%1").arg(String(chip.modelData.text || ""))
                }
            }
        }

        Text {
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            text: "▸"
            color: Theme.faint
            font.pixelSize: 11
        }
        MouseArea {
            anchors.fill: parent
            cursorShape: Qt.PointingHandCursor
            onClicked: root.expanded = true
        }
        Accessible.role: Accessible.Button
        Accessible.name: qsTr("展开待发消息列表")
    }

    // ---- 展开态：列表（编辑/删除/顺序展示）----
    Column {
        id: listFace
        x: 12
        y: 8
        width: parent.width - 24
        spacing: 6
        visible: root.expanded

        Item {
            id: listHeader
            width: parent.width
            height: 20

            Row {
                spacing: 6
                anchors.verticalCenter: parent.verticalCenter

                Text {
                    text: "⇥"
                    color: Theme.primary
                    font.pixelSize: 12
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    text: qsTr("待发消息 %1 条 · 改道 %2 · 追加 %3")
                        .arg(root.items.length).arg(root.steerCount)
                        .arg(root.items.length - root.steerCount)
                    color: Theme.mutedForeground
                    font.pixelSize: 11
                    font.bold: true
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    text: "▾"
                    color: Theme.faint
                    font.pixelSize: 11
                    anchors.verticalCenter: parent.verticalCenter
                }
            }
            MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                    root.expanded = false
                    root.editingId = ""
                }
            }
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("收起待发消息列表")
        }

        Repeater {
            model: root.items

            Rectangle {
                id: queueRow
                objectName: "queueRow_" + index
                required property var modelData
                required property int index
                readonly property bool editing: root.editingId !== ""
                    && String(modelData.id) === root.editingId
                width: parent.width
                height: editing ? editFace.height + 12 : summaryFace.height + 12
                radius: Theme.radiusControl
                color: Theme.card
                border.width: 1
                border.color: root._laneColor(modelData.lane)

                // 摘要行：序号 + 泳道徽标 + 全文 + 编辑/删除
                Row {
                    id: summaryFace
                    x: 8
                    y: 6
                    width: parent.width - 16
                    spacing: 6
                    visible: !queueRow.editing

                    Text {
                        text: String(queueRow.index + 1)
                        color: Theme.faint
                        font.pixelSize: 11
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Rectangle {
                        width: laneLabel.implicitWidth + 10
                        height: 18
                        radius: 9
                        color: Qt.rgba(root._laneColor(queueRow.modelData.lane).r,
                            root._laneColor(queueRow.modelData.lane).g,
                            root._laneColor(queueRow.modelData.lane).b, 0.14)
                        anchors.verticalCenter: parent.verticalCenter
                        Text {
                            id: laneLabel
                            anchors.centerIn: parent
                            text: root._laneLabel(queueRow.modelData.lane)
                            color: root._laneColor(queueRow.modelData.lane)
                            font.pixelSize: 10
                        }
                    }
                    Text {
                        width: parent.width - x - 72
                        height: implicitHeight
                        text: String(queueRow.modelData.text || "")
                        color: Theme.foreground
                        font.pixelSize: 12
                        wrapMode: Text.Wrap
                        anchors.verticalCenter: parent.verticalCenter
                    }

                    // 行内动作：编辑 / 删除（文本 glyph 双 cue，与 ToolCard 同风格）
                    Row {
                        spacing: 4
                        anchors.verticalCenter: parent.verticalCenter

                        Rectangle {
                            objectName: "queueEditBtn"
                            width: 22
                            height: 22
                            radius: 6
                            color: editBtnHover.hovered ? Theme.hover : Theme.hoverOff
                            HoverHandler { id: editBtnHover }
                            Text {
                                anchors.centerIn: parent
                                text: "✎"
                                color: Theme.mutedForeground
                                font.pixelSize: 12
                            }
                            MouseArea {
                                anchors.fill: parent
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.beginEdit(String(queueRow.modelData.id))
                            }
                            Accessible.role: Accessible.Button
                            Accessible.name: qsTr("编辑")
                        }
                        Rectangle {
                            objectName: "queueDeleteBtn"
                            width: 22
                            height: 22
                            radius: 6
                            color: delBtnHover.hovered ? Theme.hover : Theme.hoverOff
                            HoverHandler { id: delBtnHover }
                            Text {
                                anchors.centerIn: parent
                                text: "✕"
                                color: Theme.destructive
                                font.pixelSize: 12
                            }
                            MouseArea {
                                anchors.fill: parent
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.removeRequested(String(queueRow.modelData.id))
                            }
                            Accessible.role: Accessible.Button
                            Accessible.name: qsTr("删除")
                        }
                    }
                }

                // 编辑行：TextField + 保存/取消
                Column {
                    id: editFace
                    x: 8
                    y: 6
                    width: parent.width - 16
                    spacing: 6
                    visible: queueRow.editing

                    TextArea {
                        id: editField
                        objectName: "queueEditField"
                        width: parent.width
                        height: Math.min(96, implicitHeight + 10)
                        wrapMode: TextArea.Wrap
                        font.pixelSize: 12
                        color: Theme.foreground
                        text: String(queueRow.modelData.text || "")
                        activeFocusOnTab: true
                        Accessible.name: qsTr("编辑待发消息")
                        Keys.onEscapePressed: (event) => {
                            root.editingId = ""
                            event.accepted = true
                        }
                        Keys.onReturnPressed: (event) => {
                            if (event.modifiers & Qt.ShiftModifier) {
                                event.accepted = false
                                return
                            }
                            if (editField.text.trim() !== "")
                                root.editRequested(String(queueRow.modelData.id), editField.text)
                            root.editingId = ""
                            event.accepted = true
                        }
                    }
                    Row {
                        spacing: 8

                        ActionButton {
                            objectName: "queueSaveBtn"
                            label: qsTr("保存")
                            primary: true
                            onActivated: {
                                if (editField.text.trim() !== "")
                                    root.editRequested(String(queueRow.modelData.id), editField.text)
                                root.editingId = ""
                            }
                        }
                        ActionButton {
                            label: qsTr("取消")
                            onActivated: root.editingId = ""
                        }
                    }
                }
            }
        }
    }
}
