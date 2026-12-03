pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import Steer

// ModelPicker（P3 泳道 K）：模型来源选择器组件。经 H 泳道 ThinkingSheet 的
// modelPickerComp 槽位外挂（本文件只交付组件，不接宿主）。冻结组件 API：
//   property var models   — [{provider, id, name, contextWindow, reasoning, ...}]
//   property string current — 当前模型路由键（"provider/modelId"）
//   signal select(string provider, string modelId)
// select 由宿主接 ThinkingLink.setModel（运维面）；清单经 ThinkingLink.requestModels
// / modelsReady 装填。空配置态给引导文案（Pi 配置缺失/损坏不崩溃，如实呈现）。
Item {
    id: root

    // ---- 冻结 API ----
    property var models: []
    property string current: ""
    signal select(string provider, string modelId)

    // 搜索过滤（大小写不敏感子串：provider 展示名/id/模型名）。
    property string filter: ""

    // 千分位格式化（QuickJS toLocaleString 会出 "1e+06"，手工分组）。
    function formatTokens(n): string {
        const raw = String(Math.max(0, Math.floor(n)));
        return raw.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    }

    // 过滤后的分组清单（provider 保序分组；readonly 计算属性，不写绑定）。
    readonly property var groups: {
        const needle = filter.toLowerCase();
        const byProvider = [];
        let currentProvider = null;
        for (const m of models) {
            const providerId = String(m.provider ?? "");
            const haystack = (String(m.providerName ?? providerId) + " " + providerId + " "
                              + String(m.id ?? "") + " " + String(m.name ?? "")).toLowerCase();
            if (needle !== "" && !haystack.includes(needle)) continue;
            if (providerId !== currentProvider) {
                currentProvider = providerId;
                byProvider.push({ provider: providerId, label: String(m.providerName ?? providerId), items: [] });
            }
            byProvider[byProvider.length - 1].items.push(m);
        }
        return byProvider;
    }

    implicitWidth: 280
    implicitHeight: 360

    Accessible.role: Accessible.List
    Accessible.name: qsTr("模型选择")

    Column {
        anchors.fill: parent

        // 搜索框（空配置态隐藏——引导文案优先）。
        TextField {
            id: search

            visible: root.models.length > 0
            width: parent.width
            height: visible ? 32 : 0
            placeholderText: qsTr("搜索模型")
            font.pixelSize: 12
            background: Rectangle {
                color: Theme.inset
                radius: Theme.radiusControl
                border.color: search.activeFocus ? Theme.ring : Theme.borderColor
            }
            onTextChanged: root.filter = text
            Accessible.role: Accessible.EditableText
            Accessible.name: qsTr("搜索模型")
        }

        // 空配置态：无 Pi 模型源（未安装 Pi / models.json 缺失损坏 / provider 均不可用）。
        Column {
            visible: root.models.length === 0
            width: parent.width
            spacing: 8

            Item { width: 1; height: 16 }
            Label {
                width: parent.width
                horizontalAlignment: Text.AlignHCenter
                text: qsTr("没有可用模型")
                font.pixelSize: 13
                font.weight: Font.DemiBold
                color: Theme.foreground
            }
            Label {
                width: parent.width
                horizontalAlignment: Text.AlignHCenter
                text: qsTr("未找到 Pi 模型配置（~/.pi/agent/models.json）。\n安装并登录 Pi 后重开本会话即可看到模型清单。")
                font.pixelSize: 11
                color: Theme.mutedForeground
                wrapMode: Text.WordWrap
            }
        }

        // 分组清单：Repeater + provider 标（模型数小，静态 Column 布局即可）。
        ScrollView {
            visible: root.models.length > 0
            width: parent.width
            height: parent.height - (search.visible ? search.height : 0)
            contentWidth: availableWidth
            ScrollBar.horizontal.policy: ScrollBar.AlwaysOff

            Column {
                width: root.width
                spacing: 2

                Repeater {
                    model: root.groups

                    delegate: Column {
                        id: group

                        required property var modelData
                        readonly property var groupData: modelData

                        width: root.width

                        Label {
                            // provider 分组标（展示名）。
                            text: group.groupData.label
                            font.pixelSize: 10
                            font.weight: Font.DemiBold
                            font.letterSpacing: 0.4
                            color: Theme.faint
                            leftPadding: 10
                            topPadding: 6
                            bottomPadding: 2
                        }

                        Repeater {
                            model: group.groupData.items

                            delegate: ItemDelegate {
                                id: row

                                required property var modelData
                                readonly property string routeKey: modelData.provider + "/" + modelData.id
                                readonly property bool isCurrent: root.current === routeKey
                                     || (root.current === "" && modelData.current === true)

                                width: root.width
                                height: 40
                                hoverEnabled: true

                                contentItem: Column {
                                    z: 1
                                    spacing: 1
                                    topPadding: 5

                                    Label {
                                        id: nameLabel

                                        width: row.width - 70
                                        text: row.modelData.name
                                        font.pixelSize: 12
                                        font.weight: row.isCurrent ? Font.DemiBold : Font.Normal
                                        color: row.isCurrent ? Theme.brand : Theme.foreground
                                        elide: Text.ElideRight
                                    }
                                    Label {
                                        // 元信息：reasoning / 上下文窗口 / 无凭据标注。
                                        text: (row.modelData.reasoning === true ? qsTr("reasoning") + " · " : "")
                                              + qsTr("%1 tokens 上下文").arg(root.formatTokens(Number(row.modelData.contextWindow ?? 0)))
                                              + (row.modelData.hasKey === false ? " · " + qsTr("未配置凭据") : "")
                                        font.pixelSize: 10
                                        color: Theme.mutedForeground
                                        elide: Text.ElideRight
                                        width: row.width - 60
                                    }
                                }

                                // 当前模型徽标（右侧覆盖，不占布局行）。
                                Rectangle {
                                    visible: row.isCurrent
                                    anchors.right: parent.right
                                    anchors.rightMargin: 8
                                    anchors.top: parent.top
                                    anchors.topMargin: 4
                                    width: badgeText.width + 10
                                    height: 15
                                    radius: 8
                                    color: Theme.brandTint

                                    Label {
                                        id: badgeText

                                        anchors.centerIn: parent
                                        text: qsTr("当前")
                                        font.pixelSize: 9
                                        font.weight: Font.DemiBold
                                        color: Theme.brand
                                    }
                                }

                                background: Rectangle {
                                    z: -1
                                    radius: Theme.radiusRow
                                    color: row.isCurrent ? Theme.brandTint
                                         : (row.hovered ? Theme.hover : "transparent")
                                    border.color: row.isCurrent ? Theme.ring : "transparent"
                                }

                                onClicked: root.select(row.modelData.provider, row.modelData.id)
                                Accessible.role: Accessible.ListItem
                                Accessible.name: row.modelData.name + (row.isCurrent ? qsTr("（当前）") : "")
                                Accessible.onPressAction: root.select(row.modelData.provider, row.modelData.id)
                            }
                        }
                    }
                }
            }
        }
    }
}
