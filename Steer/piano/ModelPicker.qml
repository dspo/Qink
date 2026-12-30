pragma ComponentBehavior: Bound
import QtQuick
import QtQml
import QtQuick.Controls.Basic
import Steer

// ModelPicker：Composer 模型弹层的内容件（弹层壳、触发钮锚定与收起归 Popover /
// Composer；本文件只交付内容，不接宿主）。数据源是 PianoLink.models（PianoModelModel，
// durable 目录 models.list 的 provider × models 展平投影，角色名即 durable 原词）。
// 冻结组件 API：
//   property PianoModelModel models
//   property string currentProvider / currentModelId — 当前模型（pi.agent.model 原词，
//     Composer 从 conversation.modelProvider/modelId 绑入）
//   property string filter — 搜索过滤（大小写不敏感子串：providerName / provider /
//     modelId / modelName 四字段并集）
//   property string diagnosis — 空目录态的成因一句话（宿主从 CatalogReport 生成；
//     "" = 目录健康或未就绪，不占位）
//   signal select(provider, modelId) — 宿主接 conversation.setModel
//   signal loginRequested(provider) — 分组头「登录…」（无凭据 provider）与清单底部
//     「登录其他 Provider…」通用入口；空串 = 宿主自行预选
//
// 分组：provider 连续段成组（目录原序），组头 = providerName + 凭据徽标（api_key /
// oauth 原词 / 未登录）+ 未登录组的「登录…」行；模型行两行面 name + reasoning/窗口。
//
// 尺寸：隐宽 = 15 个汉字的行文字宽 + 行左右内衬（超宽文案就地裁掉不显示）；隐高 =
// 搜索框 + 清单自然高（视口帽 6 行，超出视口内滚动）或空态块 + 登录入口行。隐高按
// 「几何常量 × 清单条数」算术推出，不读子件布局结果——宿主是关闭态不 polish 的
// Popup，选边与封顶要在开弹前拿到可信隐尺寸。行高 / 分组标高是单一常量，delegate
// 与算术同读。字号走外壳 Theme 字阶。
Item {
    id: root

    // ---- 冻结 API ----
    property PianoModelModel models: null
    property string currentProvider: ""
    property string currentModelId: ""
    property string filter: ""
    // 空目录态诊断（宿主生成注入）：成因一句话，可含凭据 / models.json 路径
    property string diagnosis: ""

    signal select(string provider, string modelId)
    signal loginRequested(string provider)

    // ---- 目录投影：Instantiator 持类型化行对象，collectRows 读全部角色字段投影为
    // 行 map（ModelPickerLogic.metaLine 与 delegate 消费同形键 provider/providerName/
    // id/name/…）。QAbstractListModel 在 QML 无声明式行读取，此件是唯一的行投影边界。
    // revision 是目录变化的缓存序号：count 不变的变化（dataChanged / reset / 等行数
    // 换目录）不触发 count 之外的绑定依赖，投影靠它重算（Instantiator 先建连，
    // delegate 已更新再投影）。----
    property int revision: 0

    readonly property list<var> rows: root.revision >= 0 ? root.collectRows() : []

    onModelsChanged: root.revision++

    Instantiator {
        id: rowCache
        model: root.models

        delegate: QtObject {
            required property string provider
            required property string providerName
            required property string modelId
            required property string modelName
            required property int contextWindow
            required property bool reasoning
            required property string credentialType
            required property bool supportsOauth
        }
    }

    Connections {
        target: root.models

        function onDataChanged() { root.revision++ }
        function onLayoutChanged() { root.revision++ }
        function onRowsMoved() { root.revision++ }
        function onRowsInserted() { root.revision++ }
        function onRowsRemoved() { root.revision++ }
        function onModelReset() { root.revision++ }
    }

    // Instantiator delegate 的 required 角色在 qmllint 6.12.1 不可推断
    //（objectAt 动态类型；运行时语义由 qmltest 钉住）——局部 disable
    // qmllint disable missing-property
    function collectRows() {
        const out = []
        for (let i = 0; i < rowCache.count; i++) {
            const r = rowCache.objectAt(i)
            out.push({ provider: r.provider, providerName: r.providerName, id: r.modelId,
                name: r.modelName, contextWindow: r.contextWindow, reasoning: r.reasoning,
                credentialType: r.credentialType, supportsOauth: r.supportsOauth })
        }
        return out
    }
    // qmllint enable missing-property

    // 过滤后的分组清单（provider 连续段保序；子串过滤，非空 filter 命中才入组）。
    readonly property list<var> groups: root.collectGroups()

    function rowMatches(r) {
        if (root.filter === "")
            return true
        const needle = root.filter.toLowerCase()
        return r.provider.toLowerCase().indexOf(needle) >= 0
            || r.providerName.toLowerCase().indexOf(needle) >= 0
            || r.id.toLowerCase().indexOf(needle) >= 0
            || r.name.toLowerCase().indexOf(needle) >= 0
    }

    function groupForRow(out, r) {
        const last = out.length > 0 ? out[out.length - 1] : null
        if (last !== null && last.provider === r.provider)
            return last
        const group = { provider: r.provider, label: r.providerName,
            credentialType: r.credentialType, items: [] }
        out.push(group)
        return group
    }

    function collectGroups() {
        const out = []
        for (let i = 0; i < root.rows.length; i++) {
            const r = root.rows[i]
            if (root.rowMatches(r))
                root.groupForRow(out, r).items.push(r)
        }
        return out
    }

    function isCurrent(r) {
        return root.currentModelId !== "" && r.provider === root.currentProvider
            && r.id === root.currentModelId
    }

    // ---- 几何单源（px）----
    readonly property real searchHeight: 32
    // 行左右内衬
    readonly property real rowPaddingH: 10
    // 清单行：双行面 name + spacing + meta（均 uiLg 单字号）的自然行高 + 上下内衬 5×2
    readonly property real rowPadding: 5
    readonly property real rowHeight: nameLineHeight + metaLineHeight + Theme.space1 + rowPadding * 2
    // provider 分组标：上衬 6 + 标题行自然行高 + 下衬 2
    readonly property real groupHeaderHeight: 6 + headerLineHeight + 2
    // 登录入口行（清单底部通用入口）
    readonly property real loginRowHeight: 30
    // 清单视口帽：6 个纯行高（不含分组标），超出即视口内滚动
    readonly property real listMaxHeight: rowHeight * 6
    // 过滤无匹配提示块高
    readonly property real noMatchHeight: 44
    // 名称行右端为「当前」徽标让位（徽标 + 右衬 8；14px 下「当前」约 38 + 边距）
    readonly property real badgeReserve: 50

    // 行高量具：字体族 / 字号与 delegate 同源（TextMetrics.height 是样本文本的排版
    // 行高，Text 单行高对它向上取整——量尺同口径，行高与文案内容无关）。名称行可能
    // 出现 CJK（模型名）：按含 CJK 的样本取上界。第二行恒为英文标签 + 数字，纯拉丁
    // 样本即可精确。TextMetrics 非 Item，关闭态 Popup 内可读。
    readonly property string rulerSample: "Ag上下文"
    readonly property string latinSample: "Ag"
    // 隐宽量尺：15 个汉字的行文字宽（CJK 等宽；字体 / 字号与行名称同源）
    TextMetrics {
        id: cjkRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        text: "一二三四五六七八九十壹贰叁肆伍"
    }
    readonly property real nameLineHeight: Math.ceil(nameRuler.height)
    readonly property real metaLineHeight: Math.ceil(metaRuler.height)
    readonly property real headerLineHeight: Math.ceil(headerRuler.height)

    TextMetrics {
        id: nameRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        text: root.rulerSample
    }
    TextMetrics {
        id: metaRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        text: root.latinSample
    }
    TextMetrics {
        id: headerRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        text: root.rulerSample
    }

    readonly property bool listShown: root.rows.length > 0
    readonly property real listNaturalHeight: {
        if (root.groups.length === 0)
            return root.listShown ? 0 : root.noMatchHeight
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
    implicitWidth: Math.max(Math.ceil(cjkRuler.advanceWidth), cjkColumns * Theme.uiLg)
        + rowPaddingH * 2
    implicitHeight: (root.listShown
        ? root.searchHeight + Math.min(root.listNaturalHeight, root.listMaxHeight)
        : root.searchHeight + emptyBlock.implicitHeight) + root.loginRowHeight

    Accessible.role: Accessible.List
    Accessible.name: qsTr("模型选择")

    Column {
        anchors.fill: parent

        // 搜索框（空目录态也显示——先登录先过滤都是入口；uiLg 与行文字同档）
        TextField {
            id: search
            objectName: "modelPickerSearch"

            width: parent.width
            height: root.searchHeight
            placeholderText: qsTr("搜索模型")
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiLg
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

        // 空目录态：诊断一句话（成因：凭据文件缺失/不可读/有凭据无模型——宿主从
        // CatalogReport 生成注入；路径可选中拷贝）+ 引导先登录（PianoLink 懒启动，
        // 登录面经 loginRequested 上抛）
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
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            TextEdit {
                id: emptyDiagnosis
                objectName: "modelPickerEmptyDiagnosis"

                // 只读可选中：诊断里的凭据 / models.json 路径可选中拷贝
                readOnly: true
                selectByMouse: true
                visible: root.diagnosis !== ""
                y: emptyTitle.y + emptyTitle.height + Theme.space4
                width: parent.width
                horizontalAlignment: Text.AlignHCenter
                text: root.diagnosis
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                color: Theme.mutedForeground
                wrapMode: Text.WordWrap
                textFormat: Text.PlainText
            }
            Label {
                id: emptyHint
                objectName: "modelPickerEmptyHint"

                y: emptyDiagnosis.visible
                    ? emptyDiagnosis.y + emptyDiagnosis.height + Theme.space4
                    : emptyTitle.y + emptyTitle.height + Theme.space4
                width: parent.width
                horizontalAlignment: Text.AlignHCenter
                text: qsTr("尚无已登录的模型 Provider。\n点下方「登录 Provider…」完成登录后，模型清单即刻就位。")
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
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
                parent.height - root.searchHeight - root.loginRowHeight)) : 0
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

                        // provider 分组标（展示名 + 凭据徽标）。高度钉到算术常量
                        //（自然行高带小数，分组 Column 的实际累加与隐高算术零漂移）
                        Item {
                            width: parent.width
                            height: root.groupHeaderHeight

                            Label {
                                anchors.verticalCenter: parent.verticalCenter
                                anchors.left: parent.left
                                anchors.leftMargin: root.rowPaddingH
                                text: group.modelData.label
                                color: Theme.faint
                                font {
                                    family: PianoTokens.sans
                                    pixelSize: Theme.uiLg
                                    weight: Theme.weightSemibold
                                    letterSpacing: 0.4
                                }
                            }
                            Label {
                                id: credBadge

                                anchors.verticalCenter: parent.verticalCenter
                                anchors.right: credLogin.visible ? credLogin.left : parent.right
                                anchors.rightMargin: root.rowPaddingH
                                objectName: "modelCredBadge_" + group.modelData.provider
                                text: group.modelData.credentialType === ""
                                      ? qsTr("未登录")
                                      : group.modelData.credentialType
                                color: group.modelData.credentialType === ""
                                      ? Theme.warn : Theme.faint
                                font {
                                    family: PianoTokens.sans
                                    pixelSize: Theme.uiLg
                                }
                            }
                            // 无凭据组：登录入口（loginRequested 上抛宿主开登录面）
                            Item {
                                id: credLogin
                                objectName: "modelLoginRow_" + group.modelData.provider

                                visible: group.modelData.credentialType === ""
                                anchors.verticalCenter: parent.verticalCenter
                                anchors.right: parent.right
                                anchors.rightMargin: root.rowPaddingH
                                width: loginLabel.implicitWidth + 8
                                height: 20
                                opacity: credLoginMouse.pressed ? 0.6 : 1
                                activeFocusOnTab: true
                                Accessible.role: Accessible.Button
                                Accessible.name: qsTr("登录 %1").arg(group.modelData.label)
                                Accessible.onPressAction: root.loginRequested(group.modelData.provider)
                                Keys.onReturnPressed: root.loginRequested(group.modelData.provider)
                                Keys.onSpacePressed: root.loginRequested(group.modelData.provider)

                                Text {
                                    id: loginLabel
                                    anchors.centerIn: parent
                                    text: qsTr("登录…")
                                    color: credLoginMouse.containsMouse
                                           ? Theme.foreground : Theme.primary
                                    font.family: PianoTokens.sans
                                    font.pixelSize: Theme.uiLg
                                    textFormat: Text.PlainText
                                }
                                MouseArea {
                                    id: credLoginMouse
                                    anchors.fill: parent
                                    hoverEnabled: true
                                    cursorShape: Qt.PointingHandCursor
                                    onClicked: root.loginRequested(group.modelData.provider)
                                }
                            }
                        }

                        Repeater {
                            model: group.modelData.items

                            // 默认子件即 delegate（Repeater 默认属性，序判友好）
                            ItemDelegate {
                                id: row
                                objectName: "modelPickerRow" // 验收探针（行高 / 行框容纳断言）

                                required property var modelData
                                readonly property bool isCurrent: root.isCurrent(row.modelData)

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
                                        font.family: PianoTokens.sans
                                        font.pixelSize: Theme.uiLg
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
                                        font.family: PianoTokens.sans
                                        font.pixelSize: Theme.uiLg
                                        color: Theme.mutedForeground
                                        clip: true
                                    }
                                }

                                // 当前模型徽标（首行右端覆盖，不占布局行）
                                Rectangle {
                                    visible: row.isCurrent
                                    width: badgeText.width + 10
                                    height: 20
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
                                            family: PianoTokens.sans
                                            pixelSize: Theme.uiLg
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

                // 过滤无匹配（目录非空但全部滤掉）
                Label {
                    visible: root.listShown && root.groups.length === 0
                    width: parent.width
                    height: root.noMatchHeight
                    horizontalAlignment: Text.AlignHCenter
                    verticalAlignment: Text.AlignVCenter
                    text: qsTr("没有匹配的模型")
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    color: Theme.mutedForeground
                }
            }
        }

        // 登录入口（通用）：任何时刻可发起登录（provider 空串 = 宿主自行预选）
        Item {
            id: anyLogin
            objectName: "modelLoginAny"
            width: parent.width
            height: root.loginRowHeight

            Rectangle {
                anchors.fill: parent
                anchors.margins: 2
                radius: Theme.radiusSmall
                color: anyLoginMouse.containsMouse || anyLogin.activeFocus
                       ? Theme.hover : "transparent"
                border.width: anyLogin.activeFocus ? 1 : 0
                border.color: Theme.primary
            }
            Row {
                anchors.centerIn: parent
                spacing: Theme.space2

                Text {
                    text: "＋"
                    color: Theme.primary
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                }
                Text {
                    id: anyLoginLabel
                    text: qsTr("登录 Provider…")
                    color: anyLoginMouse.containsMouse ? Theme.foreground : Theme.mutedForeground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                }
            }
            MouseArea {
                id: anyLoginMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.loginRequested("")
            }
            Accessible.role: Accessible.Button
            Accessible.name: qsTr("登录 Provider")
            Accessible.onPressAction: root.loginRequested("")
            Keys.onReturnPressed: root.loginRequested("")
            Keys.onSpacePressed: root.loginRequested("")
        }
    }
}
