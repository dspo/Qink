pragma ComponentBehavior: Bound
import QtQuick
import Steer

/**
 * SuggestWidget — 编辑器级 suggest 弹层（生产组件，非 Controls Menu）。
 *
 * 参考实现三决策的原生移植（单源形状分支/仅光标上方/高度帽不翻面）：
 * 1. 单源按形状分支：触发注册表逐项 match（Phase 1 仅 `/` 斜杠命令——静态命令表
 *    同步应答；@ 文件与参数领地候选随 Phase 2 回归）。同一领地同一源——源异步
 *    pending 时旧列表保留不清（request 的代际号丢弃过期应答），双源并发闪空在
 *    本结构下不可能发生。光标瞬态复位（程序化 set text / IME 重排）的误关由
 *    scheduleClose 延迟一跳化解。
 * 2. 只出现在光标上方：y 钉死「光标顶边 − 高度」；高度帽 = min(cap, 光标上方
 *    可用空间，地板 minSpace)，空间不足列表变矮而永不翻面。
 * 3. defaultKeymap 语义：Up/Down/PageUp/PageDown 移动、Enter/Tab 接受、
 *    Esc 关闭、续输即过滤；焦点始终留在 TextArea（本组件 focus:false）。
 *
 * 视觉 token 取自 Theme 单例（可按宿主覆盖，属性保持可写以供测试探针）。
 *
 * 契约：
 *   editor: TextArea（宿主须 Keys.priority: Keys.BeforeItem 先喂 handleKey）
 *   triggers: [{ trigger:"/", match(before)->{tokenStart,query,replaceFrom?}|null/undefined,
 *                source:{ query(q, cb) } }]，cb(list) 同步或异步皆可，
 *               list 行 = {label, rich, detail, icon, applyText? / apply?}
 *   accepted(entry): 接受后发射；替换 [replaceFrom ?? tokenStart, cursor) 为
 *               entry.applyText ?? (entry.apply ? entry.apply(label) : label)
 * 无障碍：ListView 取 List 角色，行取 ListItem 角色 + selected 表达
 *   activeDescendant 语义（Qt Accessible 无 activedescendant 直映）。
 */
Item {
    id: root

    property var editor: null
    property var triggers: [] // 触发注册表（`#` 等预留位以 match:null 项占位）

    // 视觉 token：默认接 Theme（深浅双套随 Theme.dark 切换），宿主可覆盖
    property color cBackground: Theme.popover
    property color cBorder: Theme.borderColor
    property color cText: Theme.foreground
    property color cDetail: Theme.mutedForeground
    property color cHover: Theme.hover
    property color cSelected: Theme.accent
    property color cIcon: Theme.brand

    property int maxHeightCap: 280 // 参考实现高度帽上限
    property int minSpaceFloor: 80 // 参考实现下限：空间再小也保 80 可用
    // 行高由 TextMetrics + 上下内衬推导（14px 单字号）；height 帽与 delegate 同源
    TextMetrics {
        id: rowRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        text: "Ag\u5019\u9009"
    }
    readonly property real rowHeight: Math.max(28, Math.ceil(rowRuler.height) + 8)
    property int popupGap: 2 // 弹层底边与光标顶边的缝

    readonly property bool open: tokenStart >= 0 && items.length > 0
    readonly property alias listView: list // 宿主探针/测试用（滚轮、滚动采样）
    property var items: []
    property int currentIndex: 0
    property int hoverIndex: -1 // 鼠标通道高亮（不夺键盘选择；驱动亦可注入）
    property int tokenStart: -1
    property int replaceFrom: -1 // 接受替换起点（参数领地在参数词首，保留 "/cmd "）
    property int replaceTo: -1 // 当前 token 结束（含光标在 token 中间时由 acceptAt 向后扩边界）
    property string query: ""
    property var activeTrigger: null
    property int gen: 0 // 代际号：过期应答丢弃（防串话/防闪空）
    // 锚定唯一来源：cursorRectangle。定位在 parent 系（x/y 相对宿主），上方
    // 空间按场景系（弹层是 drop-up，悬于转录区上，不受宿主自身高度挤压）。
    // mapToItem 是 C++ 调用，QML 声明式依赖追踪捕不到其内部读取——绑定会吃
    // 陈旧值（实验版靠绑定环检测侥幸收敛）——生产版以显式 syncAnchor 消除：
    // 光标/文本/宿主几何任一变化即重测，映射目标恒非自身（无自指环）。
    property point cursorLocal: Qt.point(0, 0) // 光标顶边（parent 系）
    property real spaceAbove: 0 // 光标上方整窗可用空间（scene 系测）

    // —— 防瞬态误关（防闪空的第二半）：程序化 set text / IME 重排会把
    // cursorPosition 瞬时复位，紧随的 evaluate 误判「光标离域」走 close，
    // 把 pending 中旧列表清掉（异步源即闪空）。关闭决策延迟一跳：同一
    // JS 轮内随后的光标修正会先命中并取消它；Esc/失焦仍走立即 close。
    property var pendingClose: null

    signal accepted(var entry)

    visible: open
    enabled: open
    focus: false // 焦点始终留 TextArea
    width: Math.min(480, parent ? parent.width : 480)
    // 高度帽：内容高与上方空间取小；小列表按内容高（不撑空壳），
    // 空间不足时地板 minSpaceFloor —— 变矮不翻面
    height: open
        ? Math.min(Math.min(maxHeightCap, items.length * rowHeight + 8),
                   Math.max(Math.min(minSpaceFloor, items.length * rowHeight + 8), spaceAbove))
        : 0
    x: parent ? Math.max(4, Math.min(cursorLocal.x, parent.width - width - 4)) : 0
    // 允许负 y：drop-up 升出宿主顶界（悬于转录区上）；高度帽已保证弹层
    // 顶边不越窗（height ≤ 光标上方整窗空间），故不做 0 下夹
    y: parent ? cursorLocal.y - height - popupGap : 0

    Accessible.role: Accessible.List
    Accessible.name: qsTr("候选列表")
    Accessible.ignored: !open

    onEditorChanged: syncAnchor()
    Component.onCompleted: Qt.callLater(syncAnchor)

    // 光标移动/文本变化驱动；编辑器失焦关闭（CM6 blur 语义）。
    // 锚定同步先行：mapToItem 无依赖追踪，必须在这些变化点显式重测。
    // 滚动跟随挂 cursorRectangleChanged（I-3）：滚动/换行改矩形不改光标位，
    // 且引擎侧 cursorPositionChanged 已真值门控——矩形通道才是位置真源
    Connections {
        target: root.editor
        // qmltest/旧宿主可能仍是裸 TextEdit（无 liveText 面）：textChanged 已覆盖
        ignoreUnknownSignals: true
        function onCursorRectangleChanged() { root.syncAnchor() }
        function onCursorPositionChanged() { root.evaluate() }
        function onTextChanged() { root.syncAnchor(); root.evaluate() }
        function onLiveTextChanged() { root.syncAnchor(); root.evaluate() }
        function onWidthChanged() { root.syncAnchor() }
        function onHeightChanged() { root.syncAnchor() }
        function onActiveFocusChanged() {
            if (root.editor && !root.editor.activeFocus) root.close()
        }
    }

    // 宿主随 sheet 布局移动/缩放时重测（弹层钉在光标顶边，跟手不漂移）
    Connections {
        target: root.parent
        function onXChanged() { root.syncAnchor() }
        function onYChanged() { root.syncAnchor() }
        function onWidthChanged() { root.syncAnchor() }
        function onHeightChanged() { root.syncAnchor() }
    }

    Rectangle {
        anchors.fill: parent
        color: root.cBackground
        border.color: root.cBorder
        radius: Theme.radiusControl

        ListView {
            id: list

            anchors.fill: parent
            anchors.margins: Theme.space2
            clip: true
            // 虚拟化靠 ListView 惰性实例化（200 行仅可见行实例化）。
            // 不开 reuseItems：本 Qt 构建（6.12.1）滚动中模型骤缩时回收池
            // 出池委托会出现整屏空白（实验复现），生产行数 ≤200 回收无收益
            interactive: false // 滚轮走 WheelHandler，不夺 TextArea 焦点
            keyNavigationEnabled: false
            model: root.items
            currentIndex: root.currentIndex
            // delegate 走 inline Component（ListView 默认属性非 delegate，裸子件
            // 会落进 data 直挂实例化即崩 required property）；Component 包装同时
            // 让 id 前置合乎序判（delegate: Type { id } 包装行会被计入子件块）
            delegate: rowComp
            Accessible.role: Accessible.List

            WheelHandler {
                target: null // 只消费事件手动滚 contentY，不经 Flickable 自动道
                acceptedModifiers: Qt.NoModifier
                onWheel: (ev) => {
                    const d = ev.angleDelta.y > 0 ? -3 : 3
                    list.contentY = Math.max(0, Math.min(list.contentHeight - list.height, list.contentY + d))
                }
            }

            Component {
                id: rowComp

                Item {
                    id: row

                    required property var modelData
                    required property int index

                    width: list.width
                    height: root.rowHeight
                    Accessible.role: Accessible.ListItem
                    Accessible.name: modelData ? modelData.label + (modelData.detail !== "" ? " — " + modelData.detail : "") : ""
                    Accessible.selectable: true
                    Accessible.selected: ListView.isCurrentItem

                    HoverHandler {
                        cursorShape: Qt.PointingHandCursor
                        onHoveredChanged: root.hoverIndex = hovered ? row.index : -1
                    }
                    TapHandler {
                        // 鼠标道组合态守卫（五轮评审 nit1：键盘道有、鼠标道漏——
                        // 组合中点击候选会拼进 tentative preedit）
                        onTapped: {
                            if (root.editor && (root.editor.composing
                                    || root.editor.inputMethodComposing))
                                return
                            root.acceptAt(row.index) // 点击接受，焦点不离开输入面
                        }
                    }

                    Rectangle {
                        anchors.fill: parent
                        radius: Theme.radiusSmall
                        // 选中/悬停两态才画（透明态不落几何节点）
                        visible: row.ListView.isCurrentItem || root.hoverIndex === row.index
                        color: row.ListView.isCurrentItem ? root.cSelected : root.cHover
                        border.color: root.cBorder
                        border.width: row.ListView.isCurrentItem ? 1 : 0
                    }
                    Text {
                        id: icon
                        x: 8
                        anchors.verticalCenter: parent.verticalCenter
                        width: 18
                        text: row.modelData ? row.modelData.icon : ""
                        color: root.cIcon
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiLg
                        Accessible.ignored: true
                    }
                    Text {
                        id: label
                        anchors.verticalCenter: parent.verticalCenter
                        x: 28
                        width: parent.width - 28 - detail.width - 16
                        text: row.modelData ? row.modelData.rich : ""
                        textFormat: Text.StyledText
                        color: root.cText
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiLg
                        elide: Text.ElideRight
                        Accessible.ignored: true
                    }
                    Text {
                        id: detail
                        width: Math.min(implicitWidth, parent.width * 0.45)
                        text: row.modelData ? row.modelData.detail : ""
                        color: root.cDetail
                        font.family: PianoTokens.mono
                        font.pixelSize: Theme.uiLg
                        elide: Text.ElideMiddle
                        horizontalAlignment: Text.AlignRight
                        Accessible.ignored: true
                        anchors {
                            right: parent.right
                            rightMargin: Theme.space4
                            verticalCenter: parent.verticalCenter
                        }
                    }
                }
            }
        }
    }

    /** 重测锚定（同步、无环）：须在光标/文本/宿主几何变化点显式调用 */
    function syncAnchor() {
        if (!editor || !parent) return
        const scene = editor.mapToItem(null, editor.cursorRectangle.x, editor.cursorRectangle.y)
        const origin = parent.mapToItem(null, 0, 0)
        cursorLocal = Qt.point(scene.x - origin.x, scene.y - origin.y)
        spaceAbove = Math.max(0, scene.y - popupGap - 8)
    }

    function editorText() {
        if (!editor) return ""
        if (editor.liveText !== undefined && editor.liveText !== null)
            return String(editor.liveText)
        return String(editor.text !== undefined && editor.text !== null ? editor.text : "")
    }

    function close() {
        tokenStart = -1; replaceFrom = -1; replaceTo = -1
        items = []
        query = ""
        activeTrigger = null
        currentIndex = 0
        hoverIndex = -1
        gen++
    }

    function scheduleClose() {
        if (pendingClose !== null) return
        pendingClose = () => {
            pendingClose = null
            // 组合态允许延迟关闭：liveText 已含 preedit，失配时不再永远保留旧弹层
            const before = root.editorText().slice(0, editor.cursorPosition)
            for (let i = 0; i < triggers.length; i++) {
                if (triggers[i].match(before) != null) return // 已复活，别关（null/undefined 同为失配）
            }
            close()
        }
        Qt.callLater(pendingClose)
    }

    /** 逐键评估：形状分支 → 同 token 同 query 则只更新替换区间 → 发源查询 */
    function evaluate() {
        if (!editor) return
        if (!editor.activeFocus) { close(); return }
        // 组合态用 liveText 评估候选（可过滤/可关闭）；接受仍被 handleKey/acceptAt 禁止
        const before = root.editorText().slice(0, editor.cursorPosition)
        let hit = null
        for (let i = 0; i < triggers.length; i++) {
            const m = triggers[i].match(before)
            // replaceFrom/replaceTo 随命中携带：参数领地按当前 token 整段替换
            if (m) { hit = { entry: triggers[i], tokenStart: m.tokenStart,
                query: m.query, replaceFrom: m.replaceFrom,
                replaceTo: m.replaceTo }; break }
        }
        if (!hit) { scheduleClose(); return }
        pendingClose = null // 命中即取消延迟关闭
        const from = hit.replaceFrom !== undefined ? hit.replaceFrom : hit.tokenStart
        const to = hit.replaceTo !== undefined ? hit.replaceTo : editor.cursorPosition
        if (activeTrigger !== null && hit.tokenStart === tokenStart && hit.query === query
                && hit.entry.trigger === activeTrigger.trigger) {
            replaceFrom = from
            replaceTo = to
            return // 同 token：无操作
        }
        tokenStart = hit.tokenStart
        replaceFrom = from
        replaceTo = to
        query = hit.query
        activeTrigger = hit.entry
        hoverIndex = -1
        request(hit.entry.source, hit.query)
    }

    /** 发源查询：cb 未回前 items 原样保留（pending 不清空）；过期代际丢弃 */
    function request(source, q) {
        gen++
        const g = gen
        source.query(q, function (result) {
            // 只看 token 是否仍激活 + 代际：不依赖 items 非空（空列表态的
            // 新结果也必须能落地上屏，否则永不弹层）
            if (g !== gen || tokenStart < 0) return
            items = result
            currentIndex = 0
            hoverIndex = -1
            // 新结果集总是回顶。不能同步赋值：模型刚换、布局未跑，contentY
            // 会被随后的布局/fixup 用旧值覆盖（残留滚动深处→整屏空白），
            // 必须 polish 之后再回顶
            Qt.callLater(function () {
                if (g !== gen) return
                list.contentY = 0
                list.positionViewAtIndex(0, ListView.Beginning)
            })
        })
    }

    function move(delta) {
        if (items.length === 0) return
        currentIndex = Math.max(0, Math.min(items.length - 1, currentIndex + delta))
        list.positionViewAtIndex(currentIndex, ListView.Contain)
    }

    function acceptAt(i) {
        if (i < 0 || i >= items.length || !editor) return
        // 组合态守卫（鼠标/键盘/程序路径统一）：组合中按键归引擎/候选窗
        if (editor.composing || editor.inputMethodComposing) return
        const entry = items[i]
        const inserted = entry.applyText !== undefined
            ? entry.applyText
            : (entry.apply ? entry.apply(entry.label) : entry.label)
        const from = replaceFrom >= 0 ? replaceFrom : tokenStart
        const text = root.editorText()
        let to = replaceTo >= 0 ? replaceTo : editor.cursorPosition
        if (to < editor.cursorPosition) to = editor.cursorPosition
        // 光标在 token 中间（/mod|el）时向后扩到 token 边界，整段替换不留后缀
        if (to === editor.cursorPosition) {
            while (to < text.length) {
                const ch = text.charAt(to)
                if (ch === " " || ch === "\t" || ch === "\n") break
                to++
            }
        }
        if (to > text.length) to = text.length
        if (typeof editor.replaceRange === "function") {
            editor.replaceRange(from, to, inserted)
        } else {
            editor.text = text.slice(0, from) + inserted + text.slice(to)
            editor.cursorPosition = from + inserted.length
        }
        accepted(entry)
        // 事务替换已发 text/liveText 变化信号驱动 evaluate：命令领地自然过渡到参数领地
    }

    function acceptCurrent() { acceptAt(currentIndex) }

    /** defaultKeymap 语义；宿主在 Keys.BeforeItem 优先喂入 */
    function handleKey(event) {
        if (!open) return false
        // IME 组合态守卫（评审三轮阻断 3，双源）：组合中按键归引擎/候选窗，
        // suggest 不截 Enter/Tab/方向键（TextArea 宿主无 composing 面时读 undefined 落空）
        if (editor && (editor.composing || editor.inputMethodComposing)) return false
        // 候选导航键的修饰键守卫：仅无任何修饰时归弹层；带 Command/Control/Alt 的
        // ↑/↓/翻页是宿主/编辑器快捷键（⌘↑/⌘↓ 等），带 Shift 的 ↑/↓ 是编辑器扩选——
        // 均不吞、交还编辑器（光标移出 token 后弹层自然关闭）。小键盘不算
        const nav = (event.modifiers & (Qt.ShiftModifier | Qt.ControlModifier | Qt.AltModifier
                                       | Qt.MetaModifier)) === 0
        const isNav = event.key === Qt.Key_Up || event.key === Qt.Key_Down
                || event.key === Qt.Key_PageUp || event.key === Qt.Key_PageDown
        if (isNav && !nav) return false
        switch (event.key) {
        case Qt.Key_Up: move(-1); return true
        case Qt.Key_Down: move(1); return true
        case Qt.Key_PageUp: move(-6); return true
        case Qt.Key_PageDown: move(6); return true
        case Qt.Key_Enter:
        case Qt.Key_Return:
        case Qt.Key_Tab: acceptCurrent(); return true
        case Qt.Key_Escape: close(); return true
        default: return false // 续输走 textChanged → evaluate 过滤
        }
    }
}
