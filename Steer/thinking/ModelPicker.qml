pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// ModelPicker（P3 泳道 K）：模型来源选择器组件。经 Composer 模型面板自持渲染
// （本文件只交付组件，不接宿主）。冻结组件 API：
//   property var models   — [{provider, id, name, contextWindow, reasoning, ...}]
//   property string current — 当前模型路由键（"provider/modelId"）
//   property string source — 当前展示源（"thinking" | "pi"，顶层分段控件）
//   signal select(string provider, string modelId)
//   signal sourceSelect(string source)
// select 由宿主接 ThinkingLink.setModel（运维面）；清单经 ThinkingLink.requestModelsFor
// 按 source 装填。空态文案按 source 区分（Thinking 源引导 /login；Pi 源配置引导）。
Item {
    id: root

    // ---- 冻结 API ----
    property var models: []
    property string current: ""
    // 模型来源（Thinking | Pi 分段控件当前档；宿主换装 models）
    property string source: "thinking"
    // 搜索过滤（大小写不敏感子串：provider 展示名/id/模型名）。
    property string filter: ""

    signal select(string provider, string modelId)
    signal sourceSelect(string source)

    // 过滤后的分组清单（provider 保序分组；纯逻辑在 C++ ModelPickerLogic）。
    readonly property var groups: ModelPickerLogic.groups(models, filter)

    implicitWidth: 280
    implicitHeight: 360

    Accessible.role: Accessible.List
    Accessible.name: qsTr("模型选择")

    Column {
        anchors.fill: parent

        // 模型来源分段控件（Thinking | Pi）：点击发 sourceSelect，宿主换装
        // models（Composer 绑定 source 高亮当前档）。
        Rectangle {
            id: sourceSegments
            objectName: "modelSourceSegments"
            width: parent.width
            height: 40
            color: "transparent"

            Rectangle {
                anchors.fill: parent
                anchors.margins: 6
                radius: Theme.radiusControl
                color: Theme.inset
                border.width: 1
                border.color: Theme.borderColor
            }
            Row {
                anchors.fill: parent
                anchors.margins: 8
                spacing: 2

                Button {
                    id: thinkingSourceBtn
                    objectName: "modelSourceThinking"
                    readonly property bool selected: root.source !== "pi"
                    width: (sourceSegments.width - 16 - 2) / 2
                    height: parent.height
                    hoverEnabled: true
                    text: qsTr("Thinking")
                    background: Rectangle {
                        radius: Theme.radiusSmall
                        color: thinkingSourceBtn.selected ? Theme.card
                            : (thinkingSourceBtn.hovered ? Theme.hover : Theme.hoverOff)
                        border.width: thinkingSourceBtn.selected ? 1 : 0
                        border.color: Theme.borderColor
                    }
                    contentItem: Text {
                        text: thinkingSourceBtn.text
                        font.family: ThinkTokens.sans
                        font.pixelSize: ThinkTokens.smSize
                        font.weight: thinkingSourceBtn.selected
                            ? ThinkTokens.semibold : ThinkTokens.regular
                        color: thinkingSourceBtn.selected ? Theme.foreground : Theme.mutedForeground
                        horizontalAlignment: Text.AlignHCenter
                        verticalAlignment: Text.AlignVCenter
                        textFormat: Text.PlainText
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("模型来源：Thinking")
                    Accessible.onPressAction: root.sourceSelect("thinking")
                    onClicked: root.sourceSelect("thinking")
                }
                Button {
                    id: piSourceBtn
                    objectName: "modelSourcePi"
                    readonly property bool selected: root.source === "pi"
                    width: (sourceSegments.width - 16 - 2) / 2
                    height: parent.height
                    hoverEnabled: true
                    text: qsTr("Pi")
                    background: Rectangle {
                        radius: Theme.radiusSmall
                        color: piSourceBtn.selected ? Theme.card
                            : (piSourceBtn.hovered ? Theme.hover : Theme.hoverOff)
                        border.width: piSourceBtn.selected ? 1 : 0
                        border.color: Theme.borderColor
                    }
                    contentItem: Text {
                        text: piSourceBtn.text
                        font.family: ThinkTokens.sans
                        font.pixelSize: ThinkTokens.smSize
                        font.weight: piSourceBtn.selected
                            ? ThinkTokens.semibold : ThinkTokens.regular
                        color: piSourceBtn.selected ? Theme.foreground : Theme.mutedForeground
                        horizontalAlignment: Text.AlignHCenter
                        verticalAlignment: Text.AlignVCenter
                        textFormat: Text.PlainText
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: qsTr("模型来源：Pi")
                    Accessible.onPressAction: root.sourceSelect("pi")
                    onClicked: root.sourceSelect("pi")
                }
            }
        }

        // 搜索框（空配置态隐藏——引导文案优先；字号 fs-base 14 对齐原型 pop-search input）。
        TextField {
            id: search

            visible: root.models.length > 0
            width: parent.width
            height: visible ? 32 : 0
            placeholderText: qsTr("搜索模型")
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.uiSize
            font.weight: ThinkTokens.regular
            Accessible.role: Accessible.EditableText
            Accessible.name: qsTr("搜索模型")
            onTextChanged: root.filter = text
            background: Rectangle {
                color: Theme.inset
                radius: Theme.radiusControl
                border.color: search.activeFocus ? Theme.primary : Theme.borderColor
            }
        }

        // 空配置态：按 source 区分引导文案（Thinking 源发 /login 登录；Pi 源配置引导）。
        Column {
            objectName: "modelPickerEmpty"
            visible: root.models.length === 0
            width: parent.width
            spacing: Theme.space4

            Item { width: 1; height: 16 }
            Label {
                width: parent.width
                horizontalAlignment: Text.AlignHCenter
                text: qsTr("没有可用模型")
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.uiSize
                font.weight: ThinkTokens.semibold
                lineHeightMode: Text.FixedHeight
                lineHeight: ThinkTokens.uiLeading
                color: Theme.foreground
            }
            Label {
                objectName: "modelPickerEmptyHint"
                width: parent.width
                horizontalAlignment: Text.AlignHCenter
                text: root.source === "pi"
                    ? qsTr("未找到 Pi 模型配置（~/.pi/agent/models.json）。\n安装并登录 Pi 后重开本会话即可看到模型清单。")
                    : qsTr("Thinking 源暂无模型——在输入框发送 /login 登录")
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.xsSize
                lineHeightMode: Text.FixedHeight
                lineHeight: ThinkTokens.xsLeading
                color: Theme.mutedForeground
                wrapMode: Text.WordWrap
            }
        }

        // 分组清单：Repeater + provider 标（模型数小，静态 Column 布局即可）。
        ScrollView {
            visible: root.models.length > 0
            width: parent.width
            height: parent.height - sourceSegments.height - (search.visible ? search.height : 0)
            contentWidth: availableWidth
            ScrollBar.horizontal.policy: ScrollBar.AlwaysOff

            Column {
                width: root.width
                spacing: Theme.space1

                Repeater {
                    model: root.groups

                    // 默认子件即 delegate（Repeater 默认属性，序判友好）
                    Column {
                        id: group

                        required property var modelData
                        readonly property var groupData: modelData

                        width: root.width

                        Label {
                            // provider 分组标（展示名）。
                            text: group.groupData.label
                            color: Theme.faint
                            leftPadding: 10
                            topPadding: 6
                            bottomPadding: 2
                            font {
                                family: ThinkTokens.sans
                                pixelSize: ThinkTokens.xxsSize
                                weight: ThinkTokens.semibold
                                letterSpacing: 0.4
                            }
                            lineHeightMode: Text.FixedHeight
                            lineHeight: ThinkTokens.xxsLeading
                        }

                        Repeater {
                            model: group.groupData.items

                            // 默认子件即 delegate（Repeater 默认属性，序判友好）
                            ItemDelegate {
                                id: row

                                required property var modelData
                                readonly property string routeKey: modelData.provider + "/" + modelData.id
                                readonly property bool isCurrent: root.current === routeKey
                                     || (root.current === "" && modelData.current === true)

                                width: root.width
                                height: 48 // 原型 .pop-item padding 6 10 双行面（name+meta 不裁）
                                hoverEnabled: true
                                Accessible.role: Accessible.ListItem
                                Accessible.name: row.modelData.name + (row.isCurrent ? qsTr("（当前）") : "")
                                Accessible.onPressAction: root.select(row.modelData.provider, row.modelData.id)
                                onClicked: root.select(row.modelData.provider, row.modelData.id)

                                contentItem: Column {
                                    z: 1
                                    spacing: Theme.space1
                                    topPadding: 5

                                    Label {
                                        id: nameLabel

                                        width: row.width - 70
                                        text: row.modelData.name
                                        font.family: ThinkTokens.sans
                                        font.pixelSize: ThinkTokens.uiSize // 原型 .pop-item fs-base
                                        font.weight: row.isCurrent ? ThinkTokens.semibold
                                            : ThinkTokens.regular
                                        lineHeightMode: Text.FixedHeight
                                        lineHeight: ThinkTokens.uiLeading
                                        color: row.isCurrent ? Theme.brand : Theme.foreground
                                        elide: Text.ElideRight
                                    }
                                    Label {
                                        // 元信息：reasoning / 上下文窗口 / 无凭据标注。
                                        text: (row.modelData.reasoning === true ? qsTr("reasoning") + " · " : "")
                                              + qsTr("%1 tokens 上下文").arg(ModelPickerLogic.formatTokens(Number(row.modelData.contextWindow ?? 0)))
                                              + (row.modelData.hasKey === false ? " · " + qsTr("未配置凭据") : "")
                                        font.family: ThinkTokens.sans
                                        font.pixelSize: ThinkTokens.smSize // 原型 .pd fs-sm
                                        lineHeightMode: Text.FixedHeight
                                        lineHeight: ThinkTokens.smLeading
                                        color: Theme.mutedForeground
                                        elide: Text.ElideRight
                                        width: row.width - 60
                                    }
                                }

                                // 当前模型徽标（右侧覆盖，不占布局行）。
                                Rectangle {
                                    visible: row.isCurrent
                                    width: badgeText.width + 10
                                    height: 15
                                    radius: Theme.radiusControl
                                    color: Theme.brandTint
                                    anchors {
                                        right: parent.right
                                        rightMargin: Theme.space4
                                        top: parent.top
                                        topMargin: Theme.space2
                                    }

                                    Label {
                                        id: badgeText

                                        anchors.centerIn: parent
                                        text: qsTr("当前")
                                        color: Theme.brand
                                        font {
                                            family: ThinkTokens.sans
                                            pixelSize: ThinkTokens.xxsSize
                                            weight: ThinkTokens.semibold
                                        }
                                        lineHeightMode: Text.FixedHeight
                                        lineHeight: ThinkTokens.xxsLeading
                                    }
                                }

                                background: Rectangle {
                                    z: -1
                                    radius: Theme.radiusRow
                                    // 当前/悬停两态才画（透明态不落几何节点；不用蓝色描边）
                                    visible: row.isCurrent || row.hovered
                                    color: row.isCurrent ? Theme.brandTint : Theme.hover
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
