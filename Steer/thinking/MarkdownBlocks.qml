pragma ComponentBehavior: Bound
import QtQuick
import Steer
import "math"
import "mermaid"

// 助手消息正文：稳定块 ListModel + 增量管线（profiler 根因修正，P1 必修）。
//
// lab 实验的根因是「每 flush 全量重拆分 + Repeater 数组替换 + 尾行 delegate 全重建」；
// 本组件落实四件套之二/三：
//   - blocks 是稳定 ListModel：新块 append、尾块 setProperty——delegate 实例跨 flush 存活；
//   - 流式期间只重解析尾块（未闭合 fence/quote 容忍到末尾），前缀块零接触；
//   - 尾块种类翻转（md 中打开 fence）时原行原地换角色（ListModel.set），blockId 不变。
// 稳定块 ID：bId = rowId + ":" + seq（seq 只增不改），注释锚点跨流式稳定（P2 消费）。
Column {
    id: root

    required property string rowId
    required property string text
    property bool streaming: false

    // 注释模式钩子（冻结契约，annotate 泳道消费）：null 时 md 块保持 Text（零
    // 行为变化）；非 null 时 md 块切只读 TextEdit.MarkdownText，并把
    // { rowId, blockId, textEdit } 登记给控制器（registerBlock/unregisterBlock，
    // 控制器侧同名方法可选实现——此处以 typeof 守卫，任何形状的控制器都安全）。
    property var selectionController: null

    // 增量游标：_syncedText 是已入模的文本前缀，_tailStart 是模型尾块的全文偏移
    property string _syncedText: ""
    property int _tailStart: 0
    property int _seq: 0
    // 行内数学按需缓存挂载判定：任何 md 块出现行内数学即挂（sticky 到全量
    // 重置重算——流式只增不减，翻转回无数学不值得拆缓存实例）
    property bool _mathActive: false

    spacing: 6
    width: 400

    // ORD-1：附着处理器置于子件之前
    onTextChanged: _sync()
    Component.onCompleted: _sync()

    ListModel { id: blocks }

    // 复用池复位（ListView.reuseItems，D-403/D-102）：增量游标与块表整体归零，
    // 随新行身份重新全量同步。onReused 时 text 角色已换新值且 onTextChanged
    // 先于 onReused 跑过 _sync（旧游标参与过增量切分）——清游标后显式 _sync
    // 一次落全量；块表清空同时销毁旧块 delegate，mdEdit 注销旧锚点后按新
    // rowId 重登记（I-305）。
    function resetForReuse() {
        blocks.clear()
        _seq = 0
        _tailStart = 0
        _syncedText = ""
        _mathActive = false
        _sync()
    }

    function _sync() {
        const t = root.text
        if (t === _syncedText)
            return
        const res = MarkdownSplit.splitIncremental(_syncedText, _tailStart, t)
        _syncedText = t
        if (res.full) {
            blocks.clear()
            _seq = 0
            _tailStart = 0
            root._mathActive = false
        }
        for (let m = 0; m < res.tail.length && !root._mathActive; m++) {
            if (res.tail[m].type === "md" && MarkdownSplit.hasInlineMath(res.tail[m].text))
                root._mathActive = true
        }
        // 尾块合入：首块尽量原行 set（delegate 存活），其余 append
        let i = 0
        const lastIdx = blocks.count - 1
        if (!res.full && res.tail.length > 0 && lastIdx >= 0) {
            const first = res.tail[0]
            const old = blocks.get(lastIdx)
            const firstLang = first.lang || "text"
            if (old.bType === first.type && (first.type !== "code" || old.bLang === firstLang)) {
                blocks.setProperty(lastIdx, "bText", first.text)
                blocks.setProperty(lastIdx, "bLang", firstLang)
            } else {
                // 种类翻转（md 尾块打开 fence 等）：原行原地换角色，保住 bId
                blocks.set(lastIdx, { bType: first.type, bText: first.text, bLang: firstLang, bId: old.bId })
            }
            i = 1
        }
        for (; i < res.tail.length; i++) {
            const b = res.tail[i]
            blocks.append({ bType: b.type, bText: b.text, bLang: b.lang || "text", bId: root.rowId + ":" + _seq })
            _seq++
        }
        if (res.tail.length > 0)
            _tailStart = res.tail[res.tail.length - 1].start
    }

    Repeater {
        model: blocks

        Loader {
            required property int index
            required property string bType
            required property string bText
            required property string bLang
            required property string bId
            // 行内数学探测（readonly 缓存，随 bText 流式更新）：md 块含
            // $…$/$$…$$ 时切 MathRichText 路径，无数学保持 MarkdownText 快路径
            readonly property bool bHasMath: bType === "md" && MarkdownSplit.hasInlineMath(bText)
            width: root.width
            // 尾块才可能在流式里变化；首选项按种类分派，仅翻种类时才换源组件。
            // code+lang=mermaid → MermaidBlock（$$ math 在拆分层已是独立块种类）。
            // 注释模式恒走 mdEditComp：只读 TextEdit.MarkdownText，行内数学以
            // $…$ 原文占位呈现（选区协调与对象面互斥，残差记录方案 §9）。
            sourceComponent: bType === "code" ? (bLang === "mermaid" ? mermaidComp : codeComp)
                : bType === "math" ? mathComp
                : bType === "quote" ? quoteComp
                : bType === "hr" ? hrComp
                : root.selectionController !== null ? mdEditComp
                : bHasMath ? mdMathComp : mdComp
        }
    }

    // 行内数学按需渲染缓存：块内出现行内数学才挂（Loader.active 门控），
    // 挂为可见场景成员但移出视口 + 0 尺寸——grabToImage 需要 scene graph
    // 节点（隐藏页子树拿不到图，render2 泳道实证），Column 布局零占位。
    Loader {
        active: root._mathActive
        x: -3000
        width: 0
        height: 0
        sourceComponent: MathCache { width: 0; height: 0 }
    }

    Component {
        id: mdComp

        Text {
            // host 是外层 Loader delegate（bText/bLang 角色在那里）；var 化通路
            // 让 delegate 角色经宿主转发，内嵌组件本身保持无模型依赖
            property var host: parent
            width: parent.width
            text: MarkdownSplit.escapeHtmlTags(host.bText)
            textFormat: Text.MarkdownText
            color: Theme.foreground
            wrapMode: Text.Wrap
            font.family: ThinkTokens.sans
            font.pixelSize: Theme.uiLg
            font.weight: Theme.weightRegular
            lineHeightMode: Text.FixedHeight
            lineHeight: Theme.uiLg * 1.6
            linkColor: Theme.primary
            onLinkActivated: (link) => Qt.openUrlExternally(link)
        }
    }

    // 注释模式 md 块：观感与 mdComp 一致，换只读 TextEdit（Qt 6.12 Text 无
    // select/selectedText/positionAt，选区协调必须 TextEdit）；创建即向控制器
    // 登记三元组，销毁时撤销。块面 MouseArea 承接真鼠标拖选（跨块由控制器
    // 吸附续选）：拖拽阈值区分点击/拖拽，无拖拽的释放走链接激活保留
    // linkActivated 语义；IME 组合态按下不进选区生命周期。
    Component {
        id: mdEditComp

        TextEdit {
            id: mdEdit

            property var host: parent
            // 链接打开器：默认系统打开；bench/测试可替换（避免回归真开浏览器）
            property var linkOpener: null
            // 拖选阈值（区分点击/拖拽）：与平台手势阈值同源。styleHints 在
            // QML 类型面是 QObject，成员未被 qmltypes 收录——局部豁免
            // qmllint disable missing-property
            readonly property int dragThreshold: Qt.styleHints.startDragDistance
            // qmllint enable missing-property

            // 登记元组（评审 I-305）：创建时快照 rowId/blockId——复用池换行后
            // host.bId/root.rowId 已是新身份，注销必须用创建时缓存的旧元组才
            // 摘得掉旧登记；rowId 变化（复用重挂）时摘旧按新重登记
            property var regMeta: null
            // 锚点身份镜像（root.rowId + 块 bId）：任一变化即复用重挂信号
            //（readonly 绑定随角色更新发 changed；析构期间置哨兵不重登记）
            readonly property string anchorId: (host !== null && host.bId !== undefined ? host.bId : "") + "@" + root.rowId
            property bool alive: true

            function expose() {
                const ctl = root.selectionController
                if (ctl === null || ctl === undefined)
                    return
                if (typeof ctl.registerBlock !== "function")
                    return
                mdEdit.regMeta = { rowId: root.rowId, blockId: mdEdit.host.bId, textEdit: mdEdit }
                ctl.registerBlock(mdEdit.regMeta)
            }

            function retract() {
                const ctl = root.selectionController
                if (ctl === null || ctl === undefined || mdEdit.regMeta === null)
                    return
                if (typeof ctl.unregisterBlock === "function")
                    ctl.unregisterBlock(mdEdit.regMeta)
                mdEdit.regMeta = null
            }

            function reregister() {
                if (mdEdit.regMeta === null)
                    return
                mdEdit.retract()
                mdEdit.expose()
            }

            // 链接激活统一入口：MouseArea 点击路径与内置 linkActivated 同路
            function activateLink(link) {
                if (link === null || link === undefined || link === "")
                    return
                if (mdEdit.linkOpener !== null)
                    mdEdit.linkOpener(link)
                else
                    Qt.openUrlExternally(link)
            }

            width: parent.width
            objectName: "mdEdit"
            readOnly: true
            selectByMouse: true
            // 选区由控制器 select() 协调：块面从不持有焦点（activeFocusOnPress
            // 关掉），persistentSelection 让失焦状态下高亮照常显示
            activeFocusOnPress: false
            persistentSelection: true
            cursorVisible: false
            selectionColor: Qt.alpha(Theme.primary, 0.45)
            text: MarkdownSplit.escapeHtmlTags(mdEdit.host.bText)
            textFormat: TextEdit.MarkdownText
            color: Theme.foreground
            font.family: ThinkTokens.sans
            font.pixelSize: Theme.uiLg
            font.weight: Theme.weightRegular
            wrapMode: TextEdit.Wrap
            // 无 lineHeight/linkColor——TextEdit 没有这两个属性（Text 专属）；
            // 注释模式行距缺失观感由 annotate 泳道按方案 §9.8 以 document
            // defaultStyleSheet 补偿，不在本钩子内越界处理
            onLinkActivated: (link) => mdEdit.activateLink(link)

            // ORD-1：附着处理器置于子件之前（注册/撤销生命周期先行声明）
            Component.onCompleted: mdEdit.expose()
            // 复用重挂（行身份切换）：摘创建时缓存的旧登记，按新 rowId 重登记
            //（块表清空重建路径走 onDestruction/onCompleted，不经此处）
            onAnchorIdChanged: {
                if (mdEdit.alive)
                    mdEdit.reregister()
            }
            Component.onDestruction: {
                mdEdit.alive = false
                mdEdit.retract()
            }

            MouseArea {
                id: selArea

                // 按下时是否已越过拖拽阈值（false 的释放按点击处理）
                property bool dragged: false
                property real pressX: 0
                property real pressY: 0

                anchors.fill: parent
                cursorShape: Qt.IBeamCursor
                acceptedButtons: Qt.LeftButton
                // 跨块拖选要穿过 ListView（Flickable）：越阈值必被夺 grab 使
                // 选区中途作废——文本面拖拽即选区语义，拒夺；列表滚动仍可从
                // 非文本面（缝隙/卡片）起拖或滚轮（夺权语义在 TranscriptView）
                preventStealing: true

                onPressed: (mouse) => {
                    const ctl = root.selectionController
                    if (ctl === null || ctl === undefined || typeof ctl.beginFromItem !== "function")
                        return
                    // IME 组合态守卫（与 suggest 触发同语义）：组合中文时
                    // 按下不进选区生命周期，避免组合串落点被误起选
                    if (mdEdit.inputMethodComposing)
                        return
                    selArea.dragged = false
                    selArea.pressX = mouse.x
                    selArea.pressY = mouse.y
                    // 按下即像素命中起选（TextEdit.positionAt）；未越阈值前
                    // 不续拖，释放时清掉这段零宽生命周期
                    ctl.beginFromItem(mdEdit, mouse.x, mouse.y)
                }
                onPositionChanged: (mouse) => {
                    const ctl = root.selectionController
                    if (!selArea.pressed || ctl === null || ctl === undefined
                            || typeof ctl.updateFromItem !== "function")
                        return
                    if (!selArea.dragged) {
                        const dx = mouse.x - selArea.pressX
                        const dy = mouse.y - selArea.pressY
                        if (dx * dx + dy * dy < mdEdit.dragThreshold * mdEdit.dragThreshold)
                            return
                        selArea.dragged = true
                    }
                    // 越块拖拽：控制器按几何纵向距离吸附最近文本块续选
                    ctl.updateFromItem(mdEdit, mouse.x, mouse.y)
                }
                onReleased: (mouse) => {
                    const ctl = root.selectionController
                    if (ctl === null || ctl === undefined)
                        return
                    if (selArea.dragged && typeof ctl.finishDrag === "function") {
                        // 释放 → 菜单（锚点 = 各块矩形并集）
                        ctl.finishDrag()
                        return
                    }
                    // 点击（未越阈值）：清掉按下起的零宽选区生命周期
                    if (typeof ctl.cancelDrag === "function")
                        ctl.cancelDrag()
                    // 链接点击保留：无拖拽的释放按落点还原链接激活语义
                    if (typeof mdEdit.linkAt === "function")
                        mdEdit.activateLink(mdEdit.linkAt(mouse.x, mouse.y))
                }
                onCanceled: () => {
                    const ctl = root.selectionController
                    if (ctl !== null && ctl !== undefined
                            && ctl.dragging && typeof ctl.cancelDrag === "function")
                        ctl.cancelDrag()
                }
            }
        }
    }

    // 块级数学：$$ fence 出块（MarkdownSplit），TeX 源交 QuickTeX→MathML 布局树→QML 管线。
    Component {
        id: mathComp

        MathBlock {
            property var host: parent
            width: parent.width
            tex: host.bText
            displayMode: true
            fontSize: Theme.uiLg
            dark: Theme.dark
        }
    }

    // md 块行内数学路径（P3 wave3 泳道 G）：机制 B 对象 PNG + AlignBaseline
    // 经 MathRichText（bodyMarkdown 源），copy 钩子由其 Keys 拦截生效；
    // 字形色档随主题（dark 键维度，切换即时重渲）
    Component {
        id: mdMathComp

        MathRichText {
            property var host: parent
            width: parent.width
            bodyMarkdown: host.bText
            bodySize: Theme.uiLg
            color: Theme.foreground
            dark: Theme.dark
        }
    }

    // mermaid flowchart 子集原生渲染；不支持的图类型由块内降级徽标 + 原文。
    Component {
        id: mermaidComp

        MermaidBlock {
            property var host: parent
            width: parent.width
            source: host.bText
            maxLayoutWidth: parent.width
            dark: Theme.dark
        }
    }

    Component {
        id: codeComp

        CodeCard {
            property var host: parent
            width: parent.width
            code: host.bText
            lang: host.bLang
        }
    }

    Component {
        id: quoteComp

        // 助手正文里的引用块：透明底 + 3px 中性竖线 + 次级墨色（pi-app blockquote）。
        // 与 user 横幅（muted 底 + primary 色条 + 前景墨色）刻意区分。
        Item {
            id: quoteRoot
            property var host: parent
            width: parent.width
            height: quoteText.implicitHeight

            Rectangle {
                x: 0
                y: 0
                width: 3
                height: parent.height
                color: Theme.line
            }
            Text {
                id: quoteText
                x: 15
                width: parent.width - 15
                text: MarkdownSplit.escapeHtmlTags(quoteRoot.host.bText)
                textFormat: Text.MarkdownText
                color: Theme.mutedForeground
                wrapMode: Text.Wrap
                font.family: ThinkTokens.sans
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightRegular
                lineHeightMode: Text.FixedHeight
                lineHeight: Theme.uiLg * 1.6
            }
        }
    }

    Component {
        id: hrComp

        Rectangle {
            width: parent.width
            height: 1
            color: Theme.line
        }
    }
}
