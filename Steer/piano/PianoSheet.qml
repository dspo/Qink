pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Window
import Steer
import "annotate"

// piano sheet body（docs/piano-host.md）：转录（TranscriptView）+ 队列面板
//（QueuePanel）+ Composer 的装配面。生命周期：attach 铸键（sheet id 即稳定会话键）、
// 标题镜像、表现三态上报、immediate 终止=脱离（关闭 sheet 运行继续，显式停止才
// abort）、录制回放 mock 路径（recordingUrl）。斜杠命令与 fork 进新 sheet 在这里
// 收口——它们需要宿主（ShellStore 开新 sheet / handle 改标题），组件不碰宿主。
Item {
    id: root

    // Piano 对话面等宽字面装载（Maple Mono NF CN 四字面；家族名经 PianoTokens.mono
    // 单源在 piano 子树生效）
    PianoFonts { id: pianoFonts }

    // SheetHost 注入
    required property string sheetId
    property bool shown: true
    required property SheetHandle handle
    required property SheetLifecycle lifecycle
    property string workspaceRoot: ""
    // fork / 重开历史进新 sheet：宿主键绑既有会话（协议 §5 attach { key, conversationId }）
    property string conversationId: ""
    // 子会话只读页签（子代理工具卡直开，SheetHost 注入 seed.readOnly）：隐藏一切
    // 输入/改写面（Composer、队列面板、行级动作、选区「引用并批注」），转录保持
    // 实时与可选可拷贝
    property bool readOnly: false

    // bench/qmltest 注入（docs/piano-host.md §12）：recordingUrl 非空 = 录制回放
    // mock 路径（PianoReplay 装配本地回放会话，无 sidecar 进程）；缺省 autoAttach
    // 走 PianoLink.attach——sheet id 即稳定会话键（piano:<containerId>-<n>）
    property bool autoAttach: true
    property url recordingUrl: ""

    // 会话端点：onCompleted 装配；attach 应答/回放就位前 attached=false
    property PianoConversation conversation: null
    readonly property int inboxCount: root.conversation !== null ? root.conversation.inbox.count : 0
    readonly property bool failed: root.conversation !== null && root.conversation.runFailureReason !== ""
    // commandFailed 的瞬态行（link 级 + 频道级）
    property string errorLine: ""
    // /help 浮层
    property bool helpOpen: false

    // 验收面：转录 / 队列 / Composer 句柄（bench 与 qmltest 驱动用）
    readonly property alias transcriptView: transcript
    readonly property alias queuePanel: queueStrip
    readonly property alias composerItem: composer

    Component.onCompleted: {
        composer.quoteComposer = quoteComposerComp
        root.attachConversation()
        // 目录刷新归 sheet：Composer/ModelPicker 不拉进程，生产路径进 sheet 即刷
        if (root.autoAttach) {
            PianoLink.refreshModels()
            PianoLink.refreshConversations()
        }
    }

    // 只读页签按 conversationId 观察（attachObserved），不把页签 id 当宿主键绑到
    // 子会话：绑定会写子会话的 piano.meta.key，关闭重开 / 多页签附着都会撞键
    function attachConversation() {
        if (root.recordingUrl.toString() !== "")
            root.conversation = root.attachRecording()
        else if (root.readOnly && root.autoAttach)
            root.conversation = PianoLink.attachObserved(root.sheetId, root.conversationId)
        else if (root.autoAttach)
            root.conversation = PianoLink.attach(root.sheetId, root.workspaceRoot, root.conversationId)
        root.publishHandleState()
        root.mirrorTitle()
    }

    // 录制回放：PianoReplay 装配本地回放会话（父对象归 sheet 树）并放完
    function attachRecording() {
        const replayed = PianoReplay.load(root.recordingUrl, root)
        if (replayed !== null)
            replayed.replayAll()
        return replayed
    }

    // 标题镜像（docs/piano-host.md §4：视图不携带标题，来源是会话摘要）：非空才写句柄
    function mirrorTitle() {
        if (root.handle === null || root.conversation === null) return
        if (root.conversation.title !== "")
            root.handle.title = root.conversation.title
    }

    // 表现三态上报（SheetHandle 属性协议）
    function publishHandleState() {
        if (root.handle === null || root.conversation === null) return
        root.handle.busy = root.conversation.busy
        root.handle.failed = root.failed
        if (root.failed) root.handle.unread = true
    }

    // 发送路由：引用以引用块并入正文（durable 只有文本输入）；忙碌按车道：
    // interrupt = abort 后发送，steer = 下一边界，followUp = 本轮结束
    function routeSend(text, quotes, sendMode, images) {
        if (root.conversation === null) return
        const body = withQuotes(text, quotes)
        const imageList = images !== null && images !== undefined ? images : []
        if (body.trim() === "" && imageList.length === 0) return
        const lane = sendMode === undefined || sendMode === null || sendMode === "" ? "followUp" : String(sendMode)
        if (root.conversation.busy) root.sendOnLane(body, lane, imageList)
        else root.conversation.send(body, imageList)
    }

    // 忙碌时的三条车道（durable whenBusy 原词 + interrupt）
    function sendOnLane(body, lane, imageList) {
        if (lane === "interrupt") root.conversation.interruptAndSend(body, imageList)
        else if (lane === "steer") root.conversation.steer(body, imageList)
        else root.conversation.followUp(body, imageList)
    }

    // 引用块：每条引用逐行加 "> "，引用之间空引用行隔开
    function withQuotes(text, quotes) {
        const list = quotes !== null && quotes !== undefined ? quotes : []
        if (list.length === 0) return text
        const lines = []
        for (let i = 0; i < list.length; i++) {
            const quoteText = String(list[i].text !== undefined ? list[i].text : list[i])
            lines.push("> " + quoteText.split("\n").join("\n> "))
        }
        return lines.join("\n>\n") + "\n\n" + text
    }

    // ---- 目录诊断（PianoLink.modelsReport → 空目录成因一句话，注入 Composer /
    // ModelPicker 空态）---- report 形见协议 §4 CatalogReport：QVariantMap → JS
    // 对象的动态 JSON 契约面，子字段经函数参数/局部 const 持有，不加 property var。
    // 规则序（固定）：report 空 → ""；凭据文件缺失；凭据文件不可读；目录健康
    //（count > 0）→ ""；有凭据文件但零 provider；有凭据无模型（+ models.json 错误尾注）
    function authOf(report) {
        const auth = report.auth
        return auth !== undefined && auth !== null ? auth : {}
    }

    function authPathOf(report) {
        const auth = root.authOf(report)
        return String(auth.path !== undefined ? auth.path : "")
    }

    function authProviders(report) {
        const list = root.authOf(report).providers
        const out = []
        if (list !== undefined && list !== null) {
            for (let i = 0; i < list.length; i++)
                out.push(String(list[i]))
        }
        return out
    }

    function authMissingLine(report) {
        return qsTr("未找到凭据文件 %1——在下方登录一个 provider（与 pi CLI / zu 共用）")
            .arg(root.authPathOf(report))
    }

    function authUnreadableLine(report) {
        const auth = root.authOf(report)
        const path = root.authPathOf(report)
        if (auth.error === undefined || auth.error === "")
            return qsTr("凭据文件 %1 不可读").arg(path)
        return qsTr("凭据文件 %1 不可读：%2").arg(path).arg(String(auth.error))
    }

    // 凭据文件面问题（规则 2/3）：缺失优先，其次不可读（error 与 readable 位同证）
    function authAccessProblem(report) {
        const auth = root.authOf(report)
        if (auth.exists !== true)
            return root.authMissingLine(report)
        if (auth.readable !== true || (auth.error !== undefined && auth.error !== ""))
            return root.authUnreadableLine(report)
        return ""
    }

    function noCredentialsLine(report) {
        return qsTr("凭据文件 %1 里没有任何 provider 凭据——在下方登录一个 provider")
            .arg(root.authPathOf(report))
    }

    function noModelsSuffix(report) {
        const mj = report.modelsJson !== undefined && report.modelsJson !== null
            ? report.modelsJson : {}
        return mj.error !== undefined && mj.error !== ""
            ? qsTr("；models.json 解析失败：%1（自建 provider 已忽略）").arg(String(mj.error))
            : ""
    }

    function hasCredentialsNoModelsLine(report, providers) {
        return qsTr("有凭据的 provider（%1）在目录里没有模型").arg(providers.join("、"))
            + root.noModelsSuffix(report)
    }

    // 目录健康（count > 0）不诊断；余下按 无凭据 → 有凭据无模型 收窄
    function catalogGap(report) {
        const providers = root.authProviders(report)
        return providers.length === 0 ? root.noCredentialsLine(report)
            : root.hasCredentialsNoModelsLine(report, providers)
    }

    // 诊断主入口（纯函数，只读入参）：sheet 级绑定单点
    function catalogDiagnosis(report, count) {
        if (report === null || report === undefined || count > 0
                || Object.keys(report).length === 0)
            return ""
        const access = root.authAccessProblem(report)
        return access !== "" ? access : root.catalogGap(report)
    }

    // 斜杠命令收口：/model /thinking /compact /rename /new /help
    function runCommand(name, args) {
        if (root.conversation === null) return
        if (name === "model") { composer.openModelPicker(); return }
        if (name === "thinking") { root.thinkingCommand(args); return }
        if (name === "compact") { root.conversation.compact(args); return }
        if (name === "rename") { root.rename(args); return }
        if (name === "new") { root.openNewSheet(""); return }
        if (name === "help") root.helpOpen = true
    }

    // /thinking <级别>：合法级别直接设，缺省/非法则开选择器
    function thinkingCommand(args) {
        if (args !== "" && composer.thinkingLevels.indexOf(args) >= 0)
            root.conversation.setThinkingLevel(args)
        else
            composer.openThinkingPicker()
    }

    function rename(title) {
        if (root.readOnly || root.conversation === null || title === "") return
        root.conversation.setTitle(title)
        root.handle.title = title
    }

    // 新 sheet：/new 开空会话；fork 带新会话数值 id → 宿主键绑到它（seed.conversationId）
    function openNewSheet(forkedId) {
        const cwd = root.conversation !== null ? root.conversation.cwd : root.workspaceRoot
        const params = { workspaceRoot: cwd }
        if (forkedId !== "") params.conversationId = forkedId
        ShellStore.instantiate("piano", ShellStore.activeNodeNid, params)
    }

    // 子代理只读页签的 seed（契约：按子会话 conversationId 观察 + readOnly 让宿主
    // 走只读装配；不携带宿主键——只读附着不向子会话写 piano.meta.key）。
    // 纯函数面（qmltest 断言形状），openSubagentSheet 经宿主机制消费
    function subagentSeed(workspaceRoot, childConversationId) {
        return { workspaceRoot: workspaceRoot,
            conversationId: childConversationId, readOnly: true }
    }

    // 子代理工具卡直开（TranscriptView 上抛）：经宿主 focus-or-create 开页签——
    // ShellStore.openPianoChildSheet(父页签, 子会话 id, 标题, seed)：同一子会话恒
    // 一个页签（页签 id 确定 = 容器 + 子会话 id，已开则聚焦），落在父页签同组；
    // 工作目录取父会话 cwd。返回页签 id（"" = 未打开）
    function openSubagentSheet(childConversationId) {
        if (childConversationId === "") return ""
        const cwd = root.conversation !== null ? root.conversation.cwd : root.workspaceRoot
        return ShellStore.openPianoChildSheet(root.sheetId, childConversationId, qsTr("子会话"),
            root.subagentSeed(cwd, childConversationId))
    }

    // 队列「立即发送」：撤回后按当前忙闲 steer / send（排队条目只回放文本）
    function sendNow(submissionId) {
        if (root.conversation === null) return
        const text = root.conversation.inbox.textOf(submissionId)
        if (text === "") return
        root.conversation.queueRemove(submissionId)
        if (root.conversation.busy) root.conversation.steer(text)
        else root.conversation.send(text)
    }

    function clearQueue() {
        if (root.conversation === null) return
        const ids = root.conversation.inbox.submissionIds()
        for (let i = 0; i < ids.length; i++) root.conversation.queueRemove(ids[i])
    }

    function takeBack(submissionId) {
        if (root.conversation === null) return
        const text = root.conversation.inbox.textOf(submissionId)
        root.conversation.queueRemove(submissionId)
        composer.insertText(text)
    }

    onShownChanged: root.publishHandleState()

    // 会话信号面：标题/三态镜像 + 隐藏时落定计未读 + fork 进新 sheet + 瞬态错误行
    Connections {
        target: root.conversation

        function onTitleChanged() { root.mirrorTitle() }
        function onBusyChanged() { root.publishHandleState() }
        function onRunFailureReasonChanged() { root.publishHandleState() }
        function onSettled(submissionId, status, reason) {
            if (!root.shown && root.handle !== null)
                root.handle.unread = true
        }
        function onForked(conversationId, title) { root.openNewSheet(conversationId) }
        function onCommandFailed(op, errorName, message) {
            root.errorLine = op + " 失败：" + errorName + " " + message
            errorClear.restart()
        }
    }

    // link 级失败（conversations/models/login 族 + attach 装配失败）
    Connections {
        target: PianoLink

        function onCommandFailed(op, errorName, message) {
            root.errorLine = "Piano " + op + " 失败：" + errorName + " " + message
            errorClear.restart()
        }
    }

    Timer {
        id: errorClear
        interval: 8000
        onTriggered: root.errorLine = ""
    }

    // 终止契约（immediate，docs/sheet-termination-protocol.md）：关闭 sheet =
    // 脱离（协议 §9）——会话由 PianoLink 按键持有到进程生命周期结束，运行继续，
    // 重开 sheet 重附着同一对象；显式停止才 conversation.abort()。无后事不问询
    Connections {
        target: root.lifecycle

        function onRequested(reason) {
            if (root.lifecycle) root.lifecycle.ready()
        }
        function onProceed(graceMs) {
            if (root.lifecycle) root.lifecycle.done()
        }
    }

    Rectangle {
        anchors.fill: parent
        color: Theme.background
    }

    TranscriptView {
        id: transcript
        conversation: root.conversation
        streamActive: root.shown && (!Window.window || Window.window.active)
        readOnly: root.readOnly
        anchors {
            top: banner.height > 0 ? banner.bottom : parent.top
            bottom: composer.top
            left: parent.left
            right: parent.right
            bottomMargin: Theme.space4
        }
        // 队列面板浮在转录下缘（锚 composer.top，向上生长）：面板可见时抬转录
        // 底部补偿，末行不被面板盖住
        bottomInset: queueStrip.visible ? queueStrip.height + Theme.space3 + 12 : 0
        // 引用落 Composer 的 QuoteComposer：只读子会话没有可落的面（Composer 整面
        // 让位），意图在此拦下（菜单侧同步不出场，见 TranscriptView 选区菜单）
        onQuoteRequested: (info) => { if (!root.readOnly) composer.addQuote(info) }
        // 行级分叉：fork 出的新会话无键，经 forked(conversationId) 开新 sheet 绑定
        //（只读子会话拦截——fork 是对子会话历史的改写）
        onForkRequested: (entryId) => {
            if (!root.readOnly && root.conversation !== null)
                root.conversation.forkFrom(entryId)
        }
        // 子代理工具卡直开：宿主机制开子会话只读页签
        onSubagentOpenRequested: (cid) => root.openSubagentSheet(cid)
    }

    // 暂存面板（pi.inbox）：有排队/引导条目才占位，堆在 Composer 正上方；空闲仍有
    // 条目 = 打断后停靠（onAbort:"keep"），下一轮输入开头领取
    QueuePanel {
        id: queueStrip
        anchors {
            left: parent.left
            right: parent.right
            bottom: composer.top
            leftMargin: Theme.space6
            rightMargin: Theme.space6
            bottomMargin: Theme.space3
        }
        visible: root.inboxCount > 0 && !root.readOnly
        inbox: root.conversation !== null ? root.conversation.inbox : null
        paused: root.conversation !== null && !root.conversation.busy && root.inboxCount > 0
        onEditRequested: (id) => root.takeBack(id)
        onRemoveRequested: (id) => root.conversation.queueRemove(id)
        onModeChangeRequested: (id, mode) => root.conversation.queueSetMode(id, mode)
        onReorderRequested: (id, beforeId) => root.conversation.queueMove(id, beforeId)
        onSendNowRequested: (id) => root.sendNow(id)
        onClearRequested: root.clearQueue()
    }

    // 注入 Composer 引用槽位的 Component（托管模式：消息正文用 Composer 的输入框，
    // 自带输入收起，避免双输入）
    Component {
        id: quoteComposerComp

        QuoteComposer {
            showInput: false
            onCompose: (text, quotes) => root.routeSend(text, quotes, "", [])
        }
    }

    // Composer：水平居中、宽度受 160 列宽帽约束（QML 里 left+right 锚与 width 互斥）。
    // 只读子会话整面让位（可见性归零 + 高度收零，转录贴到页底不留空洞）
    Composer {
        id: composer
        anchors {
            horizontalCenter: parent.horizontalCenter
            bottom: parent.bottom
            margins: Theme.space6
        }
        width: Math.min(parent.width - Theme.space6 * 2, composer.composerMaxWidth)
        visible: !root.readOnly
        height: root.readOnly ? 0 : composer.implicitHeight
        // Qt 6.12.1 lint 工具多文件模式的解析局限：本文件单独检查、或与 Composer
        // 两两检查均零告警；只要同批含根目录的 SheetHost.qml（实例化本件的文件）
        // 就报 Composer 的这两个 C++ 类型属性缺类型（二分实证：触发文件
        // ContentCard / Main / SheetHost）。局部豁免，不改组件
        // qmllint disable missing-type
        conversation: root.conversation
        models: PianoLink.models
        catalogDiagnosis: root.catalogDiagnosis(PianoLink.modelsReport, PianoLink.models.count)
        // qmllint enable missing-type
        onCompose: (text, quotes, sendMode, images) => root.routeSend(text, quotes, sendMode, images)
        onStopRequested: {
            if (root.conversation !== null) root.conversation.abort()
        }
        onSendNowRequested: (id) => root.sendNow(id)
        onCommandRequested: (name, args) => root.runCommand(name, args)
    }

    // 顶部横幅：sidecar 失败 / 会话未连接 / 上一轮失败（持久显示，非瞬态）
    Rectangle {
        id: banner
        anchors {
            left: parent.left
            right: parent.right
            top: parent.top
        }
        height: bannerText.text !== "" ? 28 : 0
        visible: height > 0
        color: bannerState === "failed" ? Theme.destructive : Theme.warn
        opacity: 0.9
        // 探针（qmltest findChild），不参与任何协议
        property string bannerState: PianoLink.status === "failed" ? "link"
                             : root.conversation !== null && !root.conversation.attached ? "detached"
                             : root.failed ? "failed" : ""

        Text {
            id: bannerText
            anchors.centerIn: parent
            text: banner.bannerState === "link" ? qsTr("Piano sidecar 未就绪：%1").arg(PianoLink.statusError)
                  : banner.bannerState === "detached" ? qsTr("会话未连接——sidecar 重启中")
                  : banner.bannerState === "failed" ? qsTr("上一轮以错误结束（%1）——可重发消息重试").arg(root.conversation.runFailureReason)
                  : ""
            color: Theme.primaryForeground
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiSm
            textFormat: Text.PlainText
        }
    }

    // 只读徽标（子会话 · 只读）：贴右上角浮在转录上方，标示当前页签是子会话
    // 只读镜像（隔离决策：用户不能向子会话输入）
    Rectangle {
        objectName: "readOnlyBadge" // qmltest 探针
        anchors {
            top: parent.top
            right: parent.right
            margins: Theme.space3
        }
        width: readOnlyRow.implicitWidth + Theme.space3 * 2
        height: 22
        visible: root.readOnly
        radius: 11
        color: Theme.inset
        border.width: 1
        border.color: Theme.line

        Row {
            id: readOnlyRow
            anchors.centerIn: parent
            spacing: 4

            Glyph {
                name: "lock"
                size: 12
                tint: Theme.mutedForeground
                anchors.verticalCenter: parent.verticalCenter
            }
            Text {
                text: qsTr("子会话 · 只读")
                color: Theme.mutedForeground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiXs
                textFormat: Text.PlainText
                anchors.verticalCenter: parent.verticalCenter
            }
        }

        Accessible.role: Accessible.StaticText
        Accessible.name: qsTr("子会话只读页签")
    }

    // 瞬态错误行（commandFailed）：贴 Composer 上缘，8 秒自清
    Rectangle {
        anchors {
            horizontalCenter: parent.horizontalCenter
            bottom: queueStrip.visible ? queueStrip.top : composer.top
            bottomMargin: Theme.space2
        }
        width: errorText.implicitWidth + Theme.space6
        height: root.errorLine !== "" ? 26 : 0
        visible: height > 0
        radius: Theme.radiusControl
        color: Theme.destructive
        opacity: 0.92

        Text {
            id: errorText
            anchors.centerIn: parent
            text: root.errorLine
            color: Theme.primaryForeground
            font.pixelSize: Theme.uiXs
            textFormat: Text.PlainText
        }
    }

    // /help：斜杠命令一览（点外部关闭）
    MouseArea {
        anchors.fill: parent
        visible: root.helpOpen
        onClicked: root.helpOpen = false
    }

    Rectangle {
        anchors {
            horizontalCenter: parent.horizontalCenter
            bottom: composer.top
            bottomMargin: Theme.space3
        }
        width: helpColumn.implicitWidth + Theme.space6
        height: helpColumn.implicitHeight + Theme.space6
        visible: root.helpOpen
        radius: Theme.radiusCard
        color: Theme.card
        border.color: Theme.borderColor
        border.width: 1

        Column {
            id: helpColumn
            anchors.centerIn: parent
            spacing: Theme.space2

            Text {
                text: qsTr("斜杠命令")
                font.pixelSize: Theme.uiSm
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            Repeater {
                model: root.helpCommands

                Text {
                    required property var modelData
                    text: modelData
                    font.pixelSize: Theme.uiXs
                    font.family: PianoTokens.mono
                    color: Theme.mutedForeground
                    textFormat: Text.PlainText
                }
            }
        }
    }

    readonly property list<string> helpCommands: [
        "/model            选择模型",
        "/thinking <级别>  off | low | medium | high | max",
        "/compact [说明]   压缩上下文",
        "/rename <标题>    重命名会话",
        "/new              新建会话",
        "/help             本帮助"
    ]
}
