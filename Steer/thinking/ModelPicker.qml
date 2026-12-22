pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// ModelPicker（P3 泳道 K）：模型来源选择器——Composer 模型弹层的内容件（弹层壳、
// 触发钮锚定与收起归 Popover / Composer；本文件只交付内容，不接宿主）。冻结组件 API：
//   property var models   — [{provider, id, name, contextWindow, reasoning, input?, hasKey?}]
//     input = 输入模态列表（OpenCode 目录 modalities.input 透传；Pi 源目录无此元数据，
//     缺省视为纯文本）
//   property string current — 当前模型路由键（"provider/modelId"）
//   property string source — 当前展示源（"thinking" | "pi"，顶层分段控件）
//   signal select(string provider, string modelId)
//   signal sourceSelect(string source)
// select 由宿主接会话端点 setModel（运维面）；清单经会话端点 requestModelsFor
// 按 source 装填。空态文案按 source 区分（Thinking 源引导 /login；Pi 源配置引导）。
//
// 清单行第二行 = 能力标签 · 上下文窗口：reasoning（支持思考）/ text / image（输入
// 模态，缺的属性不出）· 窗口（只用 K / M 两档）；无凭据尾缀 no key。标签一律英文
//（不 i18n），拼装逻辑在 C++ ModelPickerLogic.metaLine。
//
// 尺寸：隐宽 = 15 个汉字的行文字宽 + 行左右内衬（超宽文案就地裁掉不显示，不换行、
// 不撑宽）；隐高 = 分段控件 + 搜索框 + 清单自然高（视口帽 6 行，超出视口内滚动）或
// 空态块。隐高按「几何常量 × 清单条数」算术推出，不读子件布局结果——
// 宿主是关闭态不 polish 的 Popup，选边与封顶要在开弹前拿到可信隐尺寸；清单行高
// 与分组标高因此是单一常量，delegate 与算术同读。字号一律走外壳 Theme 字阶
//（行文字与菜单项同档 uiSm），行高取字体自然行高（TextMetrics 量具，非 Item）。
Item {
    id: root

    // ---- 冻结 API ----
    property var models: []
    property string current: ""
    // 模型来源（Thinking | Pi 分段控件当前档；宿主换装 models）
    property string source: "thinking"
    // 搜索过滤（模糊子序列，与 suggest 同一内核 FuzzyMatch.h：provider 展示名 /
    // provider id / 模型 id / 模型名四字段并集 haystack；大小写不敏感）。
    property string filter: ""

    signal select(string provider, string modelId)
    signal sourceSelect(string source)

    // 过滤后的分组清单（provider 连续分组；非空 filter 时组按组内最高分、组内按分
    // 降序，同分保目录序；纯逻辑在 C++ ModelPickerLogic）。
    readonly property var groups: ModelPickerLogic.groups(models, filter)

    // ---- 几何单源（px）----
    readonly property real segmentsHeight: 40
    readonly property real searchHeight: 32
    // 行左右内衬
    readonly property real rowPaddingH: 10
    // 清单行：双行面 name(uiSm) + spacing + meta(uiXs) 的自然行高 + 上下内衬 5×2
    readonly property real rowPadding: 5
    readonly property real rowHeight: nameLineHeight + metaLineHeight + Theme.space1 + rowPadding * 2
    // provider 分组标：上衬 6 + 标题行自然行高 + 下衬 2
    readonly property real groupHeaderHeight: 6 + headerLineHeight + 2
    // 清单视口帽：6 个纯行高（不含分组标），超出即视口内滚动
    readonly property real listMaxHeight: rowHeight * 6
    // 过滤无匹配提示块高
    readonly property real noMatchHeight: 44
    // 名称行右端为「当前」徽标让位（徽标 + 右衬 8）
    readonly property real badgeReserve: 44

    // 行高量具：字体族 / 字号与 delegate 同源。TextMetrics.height 是样本文本的排版
    // 行高（行内各字体段取最大），Text 单行高对它向上取整——量尺同口径，行高与文案
    // 内容无关。名称行可能出现 CJK（模型名）：行内混入回退字体时行高取主字体与
    // 回退字体的较大者，是否变高取决于两者的度量，因环境而异——实测（同一 qmltest
    // 运行器）：加载 Geist 后 12px 纯拉丁 / 含 CJK 样本同为 15.58（CJK 回退不高于
    // Geist，不涨）；Geist 不可用时主字体回退为系统字体（14.13），含 CJK 的行高
    // 2–3px。名称量尺因此按含 CJK 的样本取上界，上界取不到的环境里纯拉丁名留出
    // 0–2px 余量；其它更高的回退字形（如 emoji）不在样本内，会被低估。第二行恒为
    // 英文标签 + 数字，量尺用纯拉丁样本即可精确。TextMetrics 非 Item，关闭态 Popup
    // 内可读。
    readonly property string rulerSample: "Ag上下文"
    readonly property string latinSample: "Ag"
    // 隐宽量尺：15 个汉字的行文字宽（CJK 等宽；字体 / 字号与行名称同源）
    TextMetrics {
        id: cjkRuler
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: "一二三四五六七八九十壹贰叁肆伍"
    }
    readonly property real nameLineHeight: Math.ceil(nameRuler.height)
    readonly property real metaLineHeight: Math.ceil(metaRuler.height)
    readonly property real headerLineHeight: Math.ceil(headerRuler.height)

    TextMetrics {
        id: nameRuler
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiSm
        text: root.rulerSample
    }
    TextMetrics {
        id: metaRuler
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.uiXs
        text: root.latinSample
    }
    TextMetrics {
        id: headerRuler
        font.family: ThinkTokens.sans
        font.pixelSize: Theme.ui2xs
        text: root.rulerSample
    }

    readonly property bool listShown: root.models.length > 0
    readonly property real listNaturalHeight: {
        if (root.groups.length === 0)
            return root.listShown ? root.noMatchHeight : 0
        let h = 0
        for (let i = 0; i < root.groups.length; i++)
            h += root.groupHeaderHeight + root.groups[i].items.length * root.rowHeight
        return h + (root.groups.length - 1) * Theme.space1
    }

    // 开弹后聚焦搜索框（清单在场时）：点开即可敲字过滤
    function focusSearch() {
        if (search.visible)
            search.forceActiveFocus()
    }

    // 开弹复位过滤词：搜索框文字是会跨开关持久的普通属性，不复位则重开时清单
    // 停在上次过滤结果（宿主在 Popup aboutToShow 调用——开弹几何读取之前落定）
    function resetFilter() {
        search.text = ""
    }

    // 隐宽 = max(15 汉字实测宽, 15 em) + 行左右内衬：真 CJK 字体汉字宽恒为 1em，
    // 实测与下限同值；环境缺 CJK 字体时样本落 tofu（宽不足 1em），下限保证弹层不塌缩
    readonly property int cjkColumns: 15
    implicitWidth: Math.max(Math.ceil(cjkRuler.advanceWidth), cjkColumns * Theme.uiSm)
        + rowPaddingH * 2
    implicitHeight: root.segmentsHeight
        + (root.listShown
            ? root.searchHeight + Math.min(root.listNaturalHeight, root.listMaxHeight)
            : emptyBlock.implicitHeight)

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
            height: root.segmentsHeight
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
                        font.pixelSize: Theme.uiSm
                        font.weight: thinkingSourceBtn.selected
                            ? Theme.weightSemibold : Theme.weightRegular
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
                        font.pixelSize: Theme.uiSm
                        font.weight: piSourceBtn.selected
                            ? Theme.weightSemibold : Theme.weightRegular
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

        // 搜索框（空配置态隐藏——引导文案优先；字号 uiSm 与行文字同档）
        TextField {
            id: search
            objectName: "modelPickerSearch"

            visible: root.listShown
            width: parent.width
            height: visible ? root.searchHeight : 0
            placeholderText: qsTr("搜索模型")
            font.family: ThinkTokens.sans
            font.pixelSize: Theme.uiSm
            font.weight: Theme.weightRegular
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
        // 隐高读提示块的排版结果（Text 隐尺寸随文案即时更新，不依赖 polish）
        Item {
            id: emptyBlock
            objectName: "modelPickerEmpty"
            visible: !root.listShown
            width: parent.width
            height: visible ? implicitHeight : 0
            implicitHeight: emptyHint.y + emptyHint.implicitHeight + Theme.space5

            Label {
                id: emptyTitle

                y: Theme.space7
                width: parent.width
                horizontalAlignment: Text.AlignHCenter
                text: qsTr("没有可用模型")
                font.family: ThinkTokens.sans
                font.pixelSize: Theme.uiBase
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            Label {
                id: emptyHint
                objectName: "modelPickerEmptyHint"

                y: emptyTitle.y + emptyTitle.height + Theme.space4
                width: parent.width
                horizontalAlignment: Text.AlignHCenter
                text: root.source === "pi"
                    ? qsTr("未找到 Pi 模型配置（~/.pi/agent/models.json）。\n安装并登录 Pi 后重开本会话即可看到模型清单。")
                    : qsTr("Thinking 源暂无模型——在输入框发送 /login 登录")
                font.family: ThinkTokens.sans
                font.pixelSize: Theme.uiXs
                color: Theme.mutedForeground
                wrapMode: Text.WordWrap
            }
        }

        // 分组清单：Repeater + provider 标（模型数小，静态 Column 布局即可）。视口高 =
        // min(清单自然高, 帽, 弹层封顶后的余量)——余量随宿主高度变，封顶即视口内滚动
        ScrollView {
            id: list
            objectName: "modelPickerList"
            visible: root.listShown
            width: parent.width
            height: visible ? Math.max(0, Math.min(root.listNaturalHeight, root.listMaxHeight,
                parent.height - root.segmentsHeight - root.searchHeight)) : 0
            contentWidth: availableWidth
            ScrollBar.horizontal.policy: ScrollBar.AlwaysOff

            Column {
                width: list.width
                spacing: Theme.space1

                Repeater {
                    model: root.groups

                    // 默认子件即 delegate（Repeater 默认属性，序判友好）
                    Column {
                        id: group

                        required property var modelData

                        width: list.width

                        Label {
                            // provider 分组标（展示名）。高度钉到算术常量（自然行高带
                            // 小数，分组 Column 的实际累加与隐高算术由此零漂移）
                            text: group.modelData.label
                            height: root.groupHeaderHeight
                            color: Theme.faint
                            leftPadding: root.rowPaddingH
                            topPadding: 6
                            bottomPadding: 2
                            font {
                                family: ThinkTokens.sans
                                pixelSize: Theme.ui2xs
                                weight: Theme.weightSemibold
                                letterSpacing: 0.4
                            }
                        }

                        Repeater {
                            model: group.modelData.items

                            // 默认子件即 delegate（Repeater 默认属性，序判友好）
                            ItemDelegate {
                                id: row
                                objectName: "modelPickerRow" // 验收探针（行高 / 行框容纳断言）

                                required property var modelData
                                readonly property string routeKey: modelData.provider + "/" + modelData.id
                                readonly property bool isCurrent: root.current === routeKey
                                    || (root.current === "" && modelData.current === true)

                                // 行高单源（清单自然高算术同读）；内衬 5px 10px
                                width: root.width
                                height: root.rowHeight
                                topPadding: root.rowPadding
                                bottomPadding: root.rowPadding
                                leftPadding: root.rowPaddingH
                                rightPadding: root.rowPaddingH
                                hoverEnabled: true
                                Accessible.role: Accessible.ListItem
                                Accessible.name: row.modelData.name + (row.isCurrent ? qsTr("（当前）") : "")
                                Accessible.onPressAction: root.select(row.modelData.provider, row.modelData.id)
                                onClicked: root.select(row.modelData.provider, row.modelData.id)

                                contentItem: Column {
                                    spacing: Theme.space1

                                    // 两行都是单行不换行，超出行宽的部分就地裁掉（不省略、不撑宽）
                                    Label {
                                        // 名称行：当前行右端为「当前」徽标让位（非当前行
                                        // 无徽标，可用满宽）；字号与菜单项同档
                                        objectName: "modelPickerRowName"
                                        width: parent.width - (row.isCurrent ? root.badgeReserve : 0)
                                        text: row.modelData.name
                                        font.family: ThinkTokens.sans
                                        font.pixelSize: Theme.uiSm
                                        font.weight: row.isCurrent ? Theme.weightSemibold
                                            : Theme.weightRegular
                                        color: row.isCurrent ? Theme.brand : Theme.foreground
                                        clip: true
                                    }
                                    Label {
                                        // 第二行：能力标签 · 上下文窗口（逻辑在 ModelPickerLogic）
                                        objectName: "modelPickerRowMeta"
                                        width: parent.width
                                        text: ModelPickerLogic.metaLine(row.modelData)
                                        font.family: ThinkTokens.sans
                                        font.pixelSize: Theme.uiXs
                                        color: Theme.mutedForeground
                                        clip: true
                                    }
                                }

                                // 当前模型徽标（首行右端覆盖，不占布局行）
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
                                            pixelSize: Theme.ui2xs
                                            weight: Theme.weightSemibold
                                        }
                                    }
                                }

                                // hover / 当前两态才画底色（透明态不落几何节点）
                                background: Rectangle {
                                    radius: Theme.radiusRow
                                    visible: row.isCurrent || row.hovered
                                    color: row.isCurrent ? Theme.brandTint : Theme.hover
                                }
                            }
                        }
                    }
                }

                // 过滤无匹配（清单非空但全部滤掉）
                Label {
                    visible: root.groups.length === 0
                    width: parent.width
                    height: root.noMatchHeight
                    horizontalAlignment: Text.AlignHCenter
                    verticalAlignment: Text.AlignVCenter
                    text: qsTr("没有匹配的模型")
                    font.family: ThinkTokens.sans
                    font.pixelSize: Theme.uiSm
                    color: Theme.mutedForeground
                }
            }
        }
    }
}
