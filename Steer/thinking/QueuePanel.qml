pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// queue/steer 面板（P3-H，UI 篇 §4）：运行态发送入 follow-up / steering 的待发
// 消息列表。收起态 = 待发 chips（模式徽标 + 截断文本）；展开态 = 列表（行内
// 模式徽标点击换模式 / 编辑 / 删除，drain 序展示：steering 在前、follow-up 在
// 后）。数据面 items 由宿主（ThinkingSheet）从 queue 快照（ThinkingLink
// queueReady）注入；items 条目 mode 字段（C2 契约 QueuedSendMode："steer"
// |"queue"；缺省由 lane 推导 steering→steer / 其余→queue）。「打断」是
// Composer 发送模式（sendWithMode 三档面），不属待发队列改写档位——队列
// 快照永不携带该值，行内模式菜单只提供业务 queue_set_mode 接受的两档。
// 编辑/删除/换模式经信号上抛宿主回流（real → queue_edit/queue_remove/queue_set_mode
// 命令；mock → 本地镜像）。面板本身不持业务状态——整表替换渲染，与业务「只入队、
// 安全边界 drain」语义对齐。
Rectangle {
    id: root

    // 待发快照：[{id, lane: "steering"|"follow_up", text, mode?}]（整表替换）
    // BND-1 豁免：queue 快照 JSON 数组（C2 契约形状），类型化属性无法表达
    property var items: []
    // 展开态（收起为 chips 一行；点头部切换）
    property bool expanded: false
    // 行内编辑中的条目 id（"" = 无编辑态）
    property string editingId: ""

    readonly property int steerCount: {
        let n = 0
        for (let i = 0; i < items.length; i++) {
            if (_effectiveMode(items[i]) !== "queue") n++
        }
        return n
    }

    // ---- 收起态芯片预算（I-401）----
    // chips 原为不限量 Row：多条长消息把首行挤爆面板右缘。改逐枚实测宽累计
    // （隐藏 Text 同字体量宽），容不下的收折为「+N」——任何窗口宽不溢行。
    // 预算过程要写量宽件 chipMeasure.text（副作用），必须走命令式 recalc——
    // 绑定内写自身依赖属性即刻自环（binding loop 实证）。
    // BND-2 豁免：maxChips 的 recalc 写点即上述有意命令式面
    property int maxChips: 0

    // caret-right Glyph box width (fixed by icon size, not font metrics)
    readonly property real arrowBox: 11

    signal editRequested(string id, string text)
    signal removeRequested(string id)
    // 行内换模式（C2 冻结契约 queueSetMode 的 UI 通路）：宿主回流 real 命令 /
    // mock 本地镜像
    signal modeChangeRequested(string id, string mode)

    onItemsChanged: _recalcChips()
    onWidthChanged: _recalcChips()

    Component.onCompleted: _recalcChips()

    function _recalcChips() {
        // I-3：⇥ glyph 宽走隐藏 Text 实测（同 chipMeasure 惯例）——跨平台字体
        // 度量不保证魔数；▸ caret 是固定 Glyph 盒（arrowBox），不量字
        let avail = chipFace.width - glyphMeasure.implicitWidth - collapsedCountLabel.implicitWidth
            - collapsedRow.spacing * 2 - root.arrowBox
        let n = 0
        for (let i = 0; i < root.items.length; i++) {
            const w = root._chipNatWidth(i) + (n > 0 ? collapsedRow.spacing : 0)
            if (avail < w)
                break
            avail -= w
            n++
        }
        if (n < root.items.length) {
            // 尾款「+N」要占一枚缝 + 自身宽（量宽件用固定文本「+999」，不得读
            // collapsedPlusLabel——其 text 依赖 maxChips，回读即环）；容不下
            // 就退一枚芯片换位
            const plusW = plusMeasure.implicitWidth + collapsedRow.spacing
            while (n > 0 && avail < plusW) {
                avail += root._chipNatWidth(n - 1) + (n > 1 ? collapsedRow.spacing : 0)
                n--
            }
        }
        root.maxChips = n
    }

    // 芯片自然宽（内容驱动）：标签实测帽 160 + 内衬 16（与芯片面同式）
    function _chipNatWidth(i) {
        chipMeasure.text = root._chipLabel(root.items[i])
        return Math.min(chipMeasure.implicitWidth, 160) + 16
    }

    function _chipLabel(item) {
        const cond = String(item.text || "").replace(/\s+/g, " ")
        return root._modeLabel(root._effectiveMode(item)) + " · " + cond
    }


    implicitWidth: 400
    // 原型 .queue-panel padding 4px：收起条/列表贴 4 上缘；行 min-height 34（queue-row）
    implicitHeight: root.expanded ? listFace.height + 10 : chipFace.height + 8
    radius: Theme.radiusControl
    color: Theme.raised
    border.width: 1
    border.color: Theme.borderColor

    Accessible.role: Accessible.Grouping
    Accessible.name: qsTr("待发消息（%1 条，其中插队 %2 条）").arg(items.length).arg(steerCount)

    // 行内换模式菜单（Controls Menu 即 StyledMenu）：popup(parent, x, y) 锚定
    // 徽标触发件——翻面/窗口越界/外点收起（closePolicy 缺省）/键盘导航全由
    // Controls Popup 语义承担；当前模式对钩（rowMode 随开随带）。仅两档
    //（引导/排队）：业务 queue_set_mode 只接受 steer|queue，「打断」档发即
    // invalid_mode 被拒回退——死选项不上菜单（评审 M-4）
    StyledMenu {
        id: modeMenu

        objectName: "queueModeMenu" // qmltest 探针（菜单仅两档断言）

        property string rowId: ""
        property string rowMode: ""

        StyledMenuItem {
            text: qsTr("引导（工具批间注入）")
            checked: modeMenu.rowMode === "steer"
            onTriggered: root.modeChangeRequested(modeMenu.rowId, "steer")
        }
        StyledMenuItem {
            text: qsTr("排队（本轮结束后执行）")
            checked: modeMenu.rowMode === "queue"
            onTriggered: root.modeChangeRequested(modeMenu.rowId, "queue")
        }
    }

    // ---- 收起态：chips 一行（点击头部切换展开；行高 34 对齐原型 queue-row）----
    Item {
        id: chipFace
        x: 12
        y: 4
        width: parent.width - 24
        height: 34
        visible: !root.expanded
        opacity: faceMouse.pressed ? 0.7 : 1
        Accessible.role: Accessible.Button
        Accessible.name: qsTr("展开待发消息列表")

        // 隐藏量宽件（I-401 预算用；与芯片同字体同字号）
        Text {
            id: chipMeasure
            visible: false
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xxsSize
        }
        // 「+N」尾款量宽件（固定文本，预算不回读真实 +N 标签——绑定环断口）
        Text {
            id: plusMeasure
            visible: false
            text: "+999"
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.xxsSize
        }
        // ⇥ glyph 量宽件（I-3：与可见面同字体同字号，预算实测不写魔数）
        Text {
            id: glyphMeasure
            visible: false
            text: "⇥"
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.smSize
        }

        Row {
            id: collapsedRow
            objectName: "queueChipRow" // 验收探针（I-401 芯片收折断言）
            // z 提升到面部 MouseArea 之上（评审 D-401）：面部命中区盖整行
            //（点击空白/头部展开），芯片自身可点击进编辑——不提 z 则同层
            // 后声明者在上，芯片点击被面部吞掉
            z: 1
            anchors.verticalCenter: parent.verticalCenter
            spacing: Theme.space4 // 原型 .queue-row gap:8px

            Text {
                text: "⇥"
                color: Theme.primary
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                anchors.verticalCenter: parent.verticalCenter
            }
            Text {
                id: collapsedCountLabel
                text: qsTr("待发 %1").arg(root.items.length)
                color: Theme.mutedForeground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.xsSize
                textFormat: Text.PlainText
                anchors.verticalCenter: parent.verticalCenter
            }
            Repeater {
                model: root.items.slice(0, root.maxChips)

                Rectangle {
                    id: chip
                    required property var modelData
                    required property int index
                    objectName: "queueChip_" + index // bench/测试探针（D-401 点击进编辑）
                    readonly property string mode: root._effectiveMode(modelData)
                    // 宽随帽后文本（160 内 elide）+ 内衬——用帽前 implicitWidth
                    // 会让长文本芯片无限宽（I-401 原始溢出根因）
                    width: Math.min(chipText.implicitWidth, 160) + 16
                    height: 20
                    radius: Theme.radiusFull
                    color: chipMouse.containsMouse ? Theme.hover : Theme.card
                    opacity: chipMouse.pressed ? 0.7 : 1
                    border.width: 1
                    border.color: root._modeColor(chip.mode)
                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("编辑待发消息：%1").arg(String(chip.modelData.text || ""))

                    Text {
                        id: chipText
                        anchors.centerIn: parent
                        text: root._chipLabel(chip.modelData)
                        color: root._modeColor(chip.mode)
                        font.family: ThinkTokens.sans
                        font.pixelSize: ThinkTokens.xxsSize
                        textFormat: Text.PlainText
                        // 宽帽 160 内 elide（chips 流式排布不挤爆面板）
                        width: Math.min(implicitWidth, 160)
                        elide: Text.ElideRight
                    }
                    MouseArea {
                        id: chipMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.beginEdit(chip.modelData.id)
                    }
                }
            }
            Text {
                id: collapsedPlusLabel
                objectName: "queuePlusLabel" // qmltest 探针（芯片预算 +N 断言）
                visible: root.items.length > root.maxChips
                text: qsTr("+%1").arg(root.items.length - root.maxChips)
                color: Theme.mutedForeground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.xxsSize
                textFormat: Text.PlainText
                anchors.verticalCenter: parent.verticalCenter
            }
        }

        Glyph {
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            name: "caret-right"
            size: 11
            tint: faceMouse.containsMouse ? Theme.primary : Theme.faint
        }
        MouseArea {
            id: faceMouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: root.expanded = true
        }
    }

    // ---- 展开态：列表（换模式/编辑/删除/顺序展示；行距 2 对齐 .queue-list gap）----
    Column {
        id: listFace
        x: 12
        y: 5
        width: parent.width - 24
        spacing: Theme.space1
        visible: root.expanded

        Item {
            id: listHeader
            width: parent.width
            height: 20
            opacity: headerMouse.pressed ? 0.7 : 1
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("收起待发消息列表")

            Row {
                spacing: Theme.space3
                anchors.verticalCenter: parent.verticalCenter

                Text {
                    text: "⇥"
                    color: Theme.primary
                    font.family: ThinkTokens.sans
                    font.pixelSize: ThinkTokens.smSize
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    text: qsTr("待发消息 %1 条 · 插队 %2 · 排队 %3")
                        .arg(root.items.length).arg(root.steerCount)
                        .arg(root.items.length - root.steerCount)
                    color: Theme.mutedForeground
                    font.family: ThinkTokens.sans
                    font.pixelSize: ThinkTokens.xsSize
                    font.weight: ThinkTokens.semibold
                    anchors.verticalCenter: parent.verticalCenter
                }
                Glyph {
                    name: "caret-down"
                    size: 11
                    tint: headerMouse.containsMouse ? Theme.primary : Theme.faint
                    anchors.verticalCenter: parent.verticalCenter
                }
            }
            MouseArea {
                id: headerMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                    root.expanded = false
                    root.editingId = ""
                }
            }
        }

        Repeater {
            model: root.items

            Rectangle {
                id: queueRow
                required property var modelData
                required property int index
                readonly property string mode: root._effectiveMode(modelData)
                readonly property bool editing: root.editingId !== ""
                    && String(modelData.id) === root.editingId
                objectName: "queueRow_" + index
                // 徽标 → 换模式菜单：popup(parent, x, y) 锚定徽标（翻面/外点
                // 收起由 Controls 承担）
                function popupModeMenu() {
                    modeMenu.rowId = String(queueRow.modelData.id)
                    modeMenu.rowMode = queueRow.mode
                    modeMenu.popup(modeBadge, 0, modeBadge.height + 4)
                }
                width: parent.width
                // 行 min-height 34（原型 .queue-row min-height:34px）
                height: Math.max(34, editing ? editFace.height + 12 : summaryFace.height + 12)
                radius: Theme.radiusCard // 原型 --r-xl
                color: Theme.card
                border.width: 1
                border.color: root._modeColor(queueRow.mode)

                // 摘要行：序号 + 模式徽标（点击换模式）+ 全文 + 编辑/删除
                Row {
                    id: summaryFace
                    x: 8
                    y: 6
                    width: parent.width - 16
                    spacing: Theme.space3
                    visible: !queueRow.editing

                    Text {
                        text: String(queueRow.index + 1)
                        color: Theme.faint
                        font.family: ThinkTokens.sans
                        font.pixelSize: ThinkTokens.xsSize
                        anchors.verticalCenter: parent.verticalCenter
                    }
                    Rectangle {
                        id: modeBadge
                        objectName: "queueModeBadge_" + queueRow.index
                        width: modeLabel.implicitWidth + 10 + Theme.space1 + 16
                        height: 18
                        radius: Theme.radiusFull
                        color: Qt.alpha(root._modeColor(queueRow.mode), 0.14)
                        border.width: queueModeHover.hovered ? 1 : 0
                        border.color: root._modeColor(queueRow.mode)
                        opacity: modeBadgeMouse.pressed ? 0.7 : 1
                        anchors.verticalCenter: parent.verticalCenter
                        Accessible.role: Accessible.Button
                        Accessible.name: qsTr("发送模式：%1（点击更换）").arg(root._modeLabel(queueRow.mode))
                        Accessible.onPressAction: queueRow.popupModeMenu()
                        HoverHandler { id: queueModeHover }
                        Row {
                            anchors.centerIn: parent
                            spacing: Theme.space1
                            Text {
                                id: modeLabel
                                text: root._modeLabel(queueRow.mode)
                                color: root._modeColor(queueRow.mode)
                                font.family: ThinkTokens.sans
                                font.pixelSize: ThinkTokens.xxsSize
                            }
                            Glyph {
                                name: "caret-down"
                                size: 10
                                tint: root._modeColor(queueRow.mode)
                                anchors.verticalCenter: parent.verticalCenter
                            }
                        }
                        MouseArea {
                            id: modeBadgeMouse
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: queueRow.popupModeMenu()
                        }
                    }
                    Text {
                        width: parent.width - x - 72
                        height: implicitHeight
                        text: String(queueRow.modelData.text || "")
                        color: Theme.foreground
                        font.family: ThinkTokens.sans
                        font.pixelSize: ThinkTokens.smSize
                        textFormat: Text.PlainText
                        wrapMode: Text.Wrap
                        anchors.verticalCenter: parent.verticalCenter
                    }

                    // 行内动作：编辑 / 删除（注册字形 pencil/close，与 ToolCard 同风格）
                    Row {
                        spacing: Theme.space2
                        anchors.verticalCenter: parent.verticalCenter

                        Rectangle {
                            objectName: "queueEditBtn"
                            width: 22
                            height: 22
                            radius: Theme.radiusSmall
                            color: editBtnHover.hovered ? Theme.hover : Theme.hoverOff
                            opacity: editMouse.pressed ? 0.6 : 1
                            Accessible.role: Accessible.Button
                            Accessible.name: qsTr("编辑")
                            HoverHandler { id: editBtnHover }
                            Glyph {
                                anchors.centerIn: parent
                                name: "pencil"
                                size: 12
                                tint: Theme.mutedForeground
                            }
                            MouseArea {
                                id: editMouse
                                anchors.fill: parent
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.beginEdit(String(queueRow.modelData.id))
                            }
                        }
                        Rectangle {
                            objectName: "queueDeleteBtn"
                            width: 22
                            height: 22
                            radius: Theme.radiusSmall
                            color: delBtnHover.hovered ? Theme.hover : Theme.hoverOff
                            opacity: delMouse.pressed ? 0.6 : 1
                            Accessible.role: Accessible.Button
                            Accessible.name: qsTr("删除")
                            HoverHandler { id: delBtnHover }
                            Glyph {
                                anchors.centerIn: parent
                                name: "close"
                                size: 12
                                tint: Theme.destructive
                            }
                            MouseArea {
                                id: delMouse
                                anchors.fill: parent
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.removeRequested(String(queueRow.modelData.id))
                            }
                        }
                    }
                }

                // 编辑行：TextField + 保存/取消
                Column {
                    id: editFace
                    x: 8
                    y: 6
                    width: parent.width - 16
                    spacing: Theme.space3
                    visible: queueRow.editing

                    TextArea {
                        id: editField
                        objectName: "queueEditField"
                        width: parent.width
                        height: Math.min(96, implicitHeight + 10)
                        wrapMode: TextArea.Wrap
                        font.family: ThinkTokens.sans
                        font.pixelSize: ThinkTokens.smSize
                        color: Theme.foreground
                        text: String(queueRow.modelData.text || "")
                        activeFocusOnTab: true
                        Accessible.name: qsTr("编辑待发消息")
                        Keys.onEscapePressed: (event) => {
                            root.editingId = ""
                            event.accepted = true
                        }
                        Keys.onPressed: (event) => {
                            // 小键盘 Enter（主区 Return 走下方 onReturnPressed）
                            if (event.key === Qt.Key_Enter)
                                root.commitQueueEdit(String(queueRow.modelData.id), editField.text, event)
                        }
                        Keys.onReturnPressed: (event) => root.commitQueueEdit(String(queueRow.modelData.id), editField.text, event)
                    }
                    Row {
                        spacing: Theme.space4

                        ActionButton {
                            labelFontFamily: ThinkTokens.sans
                            labelFontSize: ThinkTokens.smSize
                            labelFontWeight: ThinkTokens.medium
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
                            labelFontFamily: ThinkTokens.sans
                            labelFontSize: ThinkTokens.smSize
                            labelFontWeight: ThinkTokens.medium
                            label: qsTr("取消")
                            onActivated: root.editingId = ""
                        }
                    }
                }
            }
        }
    }

    // bench/测试驱动面：进入指定条目的行内编辑态（编辑行按行模型文本初始化）
    function beginEdit(id) {
        if (_indexOf(id) >= 0) {
            root.expanded = true
            root.editingId = String(id)
        }
    }

    // 行内编辑提交道：Return（Keys.onReturnPressed）与小键盘 Enter 共用
    // 一——Qt.Key_Enter 只落 Keys.onPressed，onReturnPressed 不认它，此前
    // 小键盘 Enter 漏成 TextArea 换行默认（评审补漏）；Shift 修饰交还换行
    function commitQueueEdit(rowId, text, event) {
        if (event.modifiers & Qt.ShiftModifier) {
            event.accepted = false
            return
        }
        if (text.trim() !== "")
            root.editRequested(rowId, text)
        root.editingId = ""
        event.accepted = true
    }

    function _indexOf(id) {
        for (let i = 0; i < root.items.length; i++) {
            if (String(root.items[i].id) === String(id)) return i
        }
        return -1
    }

    // 有效模式：mode 字段优先（C2 契约 QueuedSendMode：steer|queue），缺省由
    // lane 推导（旧快照兼容）；非契约值（含历史遗留的 "interrupt"——它只属
    // Composer 发送模式，业务队列永不落地）一律归 lane 推导
    function _effectiveMode(item) {
        const m = item !== null && item !== undefined ? item.mode : null
        if (m === "steer" || m === "queue") return String(m)
        return item !== null && item !== undefined && item.lane === "steering" ? "steer" : "queue"
    }
    function _modeLabel(mode) {
        if (mode === "steer") return qsTr("引导", "queue mode steer")
        return qsTr("排队", "queue mode queue")
    }
    function _modeColor(mode) {
        if (mode === "steer") return Theme.warn
        return Theme.info
    }
}
