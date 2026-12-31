pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Window
import Steer
import "annotate"

// piano sheet body（docs/piano-host.md）：转录（TranscriptView）+ 队列面板
//（QueuePanel）+ Composer 的装配面。生命周期：attach 铸键（sheet id 即稳定会话键）、
// 标题镜像、表现三态上报、immediate 终止=脱离（关闭 sheet 运行继续，显式停止才
// abort）、录制回放 mock 路径（recordingUrl）。斜杠命令（含 /reset /export）与
// fork 进新 sheet 在这里收口——它们需要宿主（ShellStore 开新 sheet / handle 改
// 标题）或会话端点，组件不碰宿主。历史会话弹层与图片拖放归 Composer 自持
//（前者直接调宿主 focusSheet / instantiate，后者落本件附件管线）。
Item {
    id: root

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
    // 批注删除撤销 toast（QuoteComposer.undoStateChanged 驱动）
    property bool annotationUndoVisible: false
    readonly property bool failed: root.conversation !== null && root.conversation.runFailureReason !== ""
    // 瞬态行（同一浮条：commandFailed 的错误 / 导出成功的提示；后写覆盖前写，
    // transientIsError 决定底色）
    property string transientLine: ""
    property bool transientIsError: false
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
    function undoAnnotation() {
        if (composer.slotItem !== null && composer.slotItem.undoRemove)
            composer.slotItem.undoRemove()
    }

    function routeSend(text, quotes, sendMode, images) {
        if (root.conversation === null) return
        const body = withQuotes(text, quotes)
        const imageList = images !== null && images !== undefined ? images : []
        if (body.trim() === "" && imageList.length === 0) return
        root._dispatchRouteSend(text, body, sendMode, imageList)
    }

    function _dispatchRouteSend(text, body, sendMode, imageList) {
        const lane = sendMode === undefined || sendMode === null || sendMode === "" ? "followUp" : String(sendMode)
        const queued = root.conversation.busy && lane !== "interrupt"
        if (queued) root.freezeQueuedQuotes(text, body)
        else root.markQuotesSent()
        if (!root.conversation.busy || lane === "interrupt") transcript.scrollToBottom()
        if (root.conversation.busy) root.sendOnLane(body, lane, imageList)
        else root.conversation.send(body, imageList)
    }

    // 忙碌时的三条车道（durable whenBusy 原词 + interrupt）
    function sendOnLane(body, lane, imageList) {
        if (lane === "interrupt") root.conversation.interruptAndSend(body, imageList)
        else if (lane === "steer") root.conversation.steer(body, imageList)
        else root.conversation.followUp(body, imageList)
    }

    function freezeQueuedQuotes(text, body) {
        if (composer.slotItem !== null && composer.slotItem.freezeQueued)
            composer.slotItem.freezeQueued(text, body)
    }

    function markQuotesSent() {
        if (composer.slotItem !== null && composer.slotItem.markSent)
            composer.slotItem.markSent()
    }

    // 引用块（含批注 comment）格式化单一源在 QuoteComposerLogic.composeMessage
    function withQuotes(text, quotes) {
        const list = quotes !== null && quotes !== undefined ? quotes : []
        const raw = text === null || text === undefined ? "" : String(text)
        return QuoteComposerLogic.composeMessage(raw, list)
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

    // 模型服务未就绪（sidecar 起不来/还在启动）：report 永远回不来，空态不能
    // 只说「尚无已登录的 Provider」——显示 PianoLink 的失败原因（如找不到后端
    // 程序 + 查过的候选路径），否则用户会以为是没登录
    function serviceDownLine() {
        if (PianoLink.status === "failed" && PianoLink.statusError !== "")
            return PianoLink.statusError
        if (PianoLink.status !== "ready")
            return qsTr("模型服务尚未就绪（Piano harness 未启动）")
        return ""
    }

    // 顶部横幅文案：对用户不出现 sidecar 术语；只有确实在启动/重启时才说「重启中」，
    // 否则直接报出 Piano harness 的错误（或单纯「会话未连接」）
    function _bannerLinkDownText() {
        return PianoLink.statusError !== ""
            ? qsTr("Piano harness 发生错误：%1").arg(PianoLink.statusError)
            : qsTr("Piano harness 未就绪")
    }
    function _bannerDetachedText() {
        if (PianoLink.status === "starting") return qsTr("Piano harness 重启中…")
        if (PianoLink.status === "failed") return root._bannerLinkDownText()
        return qsTr("会话未连接")
    }
    function bannerMessage() {
        const state = banner.bannerState
        if (state === "link") return root._bannerLinkDownText()
        if (state === "detached") return root._bannerDetachedText()
        if (state === "failed")
            return qsTr("上一轮以错误结束（%1）——可重发消息重试").arg(root.conversation.runFailureReason)
        return ""
    }

    // 诊断主入口（纯函数，只读入参）：sheet 级绑定单点
    function catalogDiagnosis(report, count) {
        if (count > 0)
            return ""
        if (report === null || report === undefined || Object.keys(report).length === 0)
            return root.serviceDownLine()
        const access = root.authAccessProblem(report)
        return access !== "" ? access : root.catalogGap(report)
    }

    // 斜杠命令收口：单一命令表（C++ SuggestSources）+ 同一校验器；/quit 是本地
    // 命令，不依赖模型（conversation 为空也必须能关页签）。校验失败保留草稿、
    // 显示瞬态错误行，不执行。
    function runCommand(name, args) {
        const argText = args === undefined || args === null ? "" : String(args)
        const check = composer.validateCommand(name, argText)
        if (name === "quit") { root.commandQuit(check); return }
        if (root.conversation === null) return
        if (!check.ok) { root.showErrorLine(String(check.error)); return }
        root.dispatchCommand(name, argText, check)
    }
    function commandQuit(check) {
        if (!check.ok) { root.showErrorLine(String(check.error)); return }
        root.quitCommand()
    }
    function dispatchCommand(name, argText, check) {
        const normalized = check.normalizedArgs !== undefined ? String(check.normalizedArgs) : argText
        const handlers = { model: root.modelCommand, history: root.historyCommand,
            new: root.openNewSheet, thinking: root.thinkingCommand,
            rename: root.rename, compact: root.compactCommand,
            reset: root.resetCommand, export: root.exportCommand }
        if (name === "help") { root.helpOpen = true; return }
        if (name === "graph") { composer.toggleGraph(); return }
        if (handlers[name] !== undefined) handlers[name](normalized, check)
    }

    // /model <provider/id> [effort]：无参开选择器；带参经同一校验器解析 provider/
    // modelId/effort，一次 configure（setModelAndThinking）；无 effort 仅设 model。
    function modelCommand(args, check) {
        const argText = args === undefined || args === null ? "" : String(args).trim()
        if (argText === "") { composer.openModelPicker(); return }
        const v = check !== undefined && check !== null ? check : composer.validateCommand("model", argText)
        if (!v.ok) { root.showErrorLine(String(v.error)); return }
        root.applyModelCommand(v)
    }
    function applyModelCommand(v) {
        if (root.conversation === null) return
        if (v.thinkingLevel !== undefined && String(v.thinkingLevel) !== "")
            root.conversation.setModelAndThinking(String(v.provider), String(v.modelId), String(v.thinkingLevel))
        else
            root.conversation.setModel(String(v.provider), String(v.modelId))
    }

    // /quit：先发 abort {background:true} 并摘槽，再立即关闭页签（历史保留）；录制/
    // 回放模式没有 sidecar，只关页签。重复调用/未知 sheet 幂等。
    function quitCommand() {
        if (root.recordingUrl.toString() === "") PianoLink.quitConversation(root.sheetId)
        ShellStore.forceCloseSheetById(root.sheetId)
    }

    function historyCommand() {
        composer.toggleHistory()
    }

    // /thinking <级别>：无参开选择器；合法档位直接设；非法参数报错（校验器同源统一 7 档）
    function thinkingCommand(args, check) {
        const argText = args === undefined || args === null ? "" : String(args).trim()
        if (argText === "") { composer.openThinkingPicker(); return }
        const v = check !== undefined && check !== null ? check : composer.validateCommand("thinking", argText)
        if (!v.ok) { root.showErrorLine(String(v.error)); return }
        root.applyThinkingCommand(v)
    }
    function applyThinkingCommand(v) {
        if (v.openPicker === true) { composer.openThinkingPicker(); return }
        if (root.conversation !== null) root.conversation.setThinkingLevel(String(v.level))
    }

    // /compact [备注] / /reset [交接]：原样透传给会话（空参由 sidecar 走缺省语义）
    function compactCommand(args) {
        root.conversation.compact(args)
    }

    function resetCommand(args) {
        root.conversation.reset(args)
    }

    // /export [路径|clipboard]：clipboard 写剪贴板；其余经 PianoLink.exportConversation
    // 落盘（无参取 <cwd>/<时间戳>-<标题>.md）；目标已在场先经弹层确认再覆盖
    function exportCommand(args) {
        const arg = args !== null && args !== undefined ? String(args).trim() : ""
        if (arg === "clipboard") {
            HostClipboard.setText(root.conversation.exportMarkdown())
            root.showInfoLine(qsTr("已复制会话 Markdown"))
            return
        }
        root.exportToFile(arg)
    }

    function exportToFile(arg) {
        const r = PianoLink.exportConversation(root.conversation, arg)
        if (r.ok) root.showInfoLine(qsTr("已导出到 %1").arg(r.path))
        else if (r.exists === true) root.confirmExportOverwrite(r.path)
    }

    function exportOverwrite(path) {
        const r = PianoLink.exportConversation(root.conversation, path, true)
        if (r.ok) root.showInfoLine(qsTr("已导出到 %1").arg(r.path))
    }

    // 覆盖确认：复用单行弹层（mode=export，预填目标路径，可改）；确认后以弹层文本为
    // 目标带 overwrite 重调——所见即所得
    function confirmExportOverwrite(path) {
        textPrompt.mode = "export"
        textPrompt.openWith(qsTr("文件已存在，Enter 覆盖："), path)
    }

    // 瞬态行写入（info 深底 / error 红底；8s 自清，errorClear 同一定时器）
    function showInfoLine(text) {
        root.transientIsError = false
        root.transientLine = text
        errorClear.restart()
    }

    function showErrorLine(text) {
        root.transientIsError = true
        root.transientLine = text
        errorClear.restart()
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

    // 队列「立即发送」：撤回后按当前忙闲立即打断 / 直发（核心在
    // PianoConversation::sendNow；排队条目的文本与图片一并重发）
    function sendNow(submissionId) {
        if (root.conversation !== null) root.conversation.sendNow(submissionId)
    }

    function _restoreQueuedQuotes(submissionId, text) {
        if (composer.slotItem !== null && composer.slotItem.restoreQueued)
            return composer.slotItem.restoreQueued(submissionId, text)
        return null
    }

    function _applyTakeBack(restored, text, images) {
        if (images.length > 0) composer.restoreImages(images)
        composer.insertText(restored !== null ? String(restored.bodyText || "") : text)
        if (restored !== null || images.length > 0) composer.focusInput()
    }

    function takeBack(submissionId) {
        if (root.conversation === null) return
        const inbox = root.conversation.inbox
        const text = inbox.textOf(submissionId)
        const images = inbox.imagesOf(submissionId)
        const restored = root._restoreQueuedQuotes(submissionId, text)
        root.conversation.queueRemove(submissionId)
        root._applyTakeBack(restored, text, images)
    }

    function removeQueued(submissionId) {
        if (root.conversation === null) return
        const text = root.conversation.inbox.textOf(submissionId)
        if (composer.slotItem !== null && composer.slotItem.dropQueued)
            composer.slotItem.dropQueued(submissionId, text)
        root.conversation.queueRemove(submissionId)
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
        function onRewindListReply(at, files) { rewindDialog.openWith(at, files) }
        function onRewindApplied(at, result) {
            rewindDialog.applying = false
            rewindDialog.restored = result.restored !== undefined ? result.restored : []
            rewindDialog.skipped = result.skipped !== undefined ? result.skipped : []
        }
        function onInputAccepted(submissionId, text, whenBusy) {
            if (composer.slotItem !== null && composer.slotItem.bindQueuedSubmission)
                composer.slotItem.bindQueuedSubmission(text, submissionId, whenBusy)
        }
        function onCommandFailed(op, errorName, message) {
            if (op === "submit" && composer.slotItem !== null
                    && composer.slotItem.recoverUnboundQueued)
                composer.slotItem.recoverUnboundQueued()
            root.showErrorLine(op + " 失败：" + errorName + " " + message)
        }
    }

    // link 级失败（conversations/models/login 族 + attach 装配失败）
    Connections {
        target: PianoLink

        function onCommandFailed(op, errorName, message) {
            root.showErrorLine("Piano " + op + " 失败：" + errorName + " " + message)
        }
    }

    Timer {
        id: errorClear
        interval: 8000
        onTriggered: root.transientLine = ""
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
        // 编辑卡打开时盖过 sheet 级外点 overlay；QueuePanel 同步抬到更高层
        z: transcript.editorVisible ? 2 : 0
        id: transcript
        conversation: root.conversation
        annotationSource: composer.quoteSource
        streamActive: root.shown && (!Window.window || Window.window.active)
        readOnly: root.readOnly
        anchors {
            top: banner.height > 0 ? banner.bottom : parent.top
            bottom: composer.top
            left: parent.left
            right: parent.right
            bottomMargin: Theme.space4
        }
        // 队列面板 / 提问卡浮在转录下缘（锚 composer.top，向上生长）：可见时
        // 抬转录底部补偿，末行不被面板盖住
        bottomInset: (queueStrip.visible ? queueStrip.height + Theme.space3 + 12 : 0)
            + (askCard.visible ? askCard.height + Theme.space3 : 0)
        // 行级分叉：fork 出的新会话无键，经 forked(conversationId) 开新 sheet 绑定
        //（只读子会话拦截——fork 是对子会话历史的改写）
        onForkRequested: (entryId) => {
            if (!root.readOnly && root.conversation !== null)
                root.conversation.forkFrom(entryId)
        }
        // 子代理工具卡直开：宿主机制开子会话只读页签
        onSubagentOpenRequested: (cid) => root.openSubagentSheet(cid)
        onRenameRequested: {
            if (root.readOnly || root.conversation === null) return
            textPrompt.mode = "rename"
            textPrompt.openWith(qsTr("重命名会话"), root.conversation.title)
        }
        // 编辑重发：预填原输入，确认即 editFrom(本轮首条, 新文本) → 新 sheet
        onEditRequested: (entryId, text) => {
            if (root.readOnly || root.conversation === null) return
            const at = root.conversation.turnStartUserEntry(entryId)
            if (at === "") return
            textPrompt.mode = "edit"
            textPrompt.editAt = at
            textPrompt.openWith(qsTr("编辑并重新发送"), text)
        }
        // 重试本轮：fork at 本轮首条 pi.user → 新 sheet 立即续跑（reason retry）
        onRetryRequested: (entryId) => {
            if (root.readOnly || root.conversation === null) return
            const at = root.conversation.turnStartUserEntry(entryId)
            if (at !== "") root.conversation.retryFrom(at)
        }
        // 回卷本轮文件：先问清单，rewindListReply 到达后开弹层
        onRewindRequested: (entryId) => {
            if (root.readOnly || root.conversation === null) return
            const at = root.conversation.turnStartUserEntry(entryId)
            if (at !== "") root.conversation.rewindList(at)
        }
    }

    // 回卷弹层（RowActions「回卷文件」）：清单经 rewindListReply 注入；确认调
    // rewindFiles；结果经 rewindApplied 回显
    RewindDialog {
        id: rewindDialog
        x: Math.max(0, Math.min(parent.width - width, parent.width / 2 - width / 2))
        y: composer.y - height - Theme.space2
        onRewindRequested: (at, paths, force) => root.conversation.rewindFiles(at, paths, force)
    }

    // 单行文本弹层（重命名 / 编辑重发共用）：各自确认路径在此收口
    InlineTextPrompt {
        id: textPrompt
        x: Math.max(0, Math.min(parent.width - width, parent.width / 2 - width / 2))
        y: composer.y - height - Theme.space2
        // 重命名：改会话标题并镜像页签
        onConfirmed: (text) => {
            if (textPrompt.mode === "rename") root.rename(text)
            else if (textPrompt.mode === "edit" && root.conversation !== null)
                root.conversation.editFrom(textPrompt.editAt, text)
            else if (textPrompt.mode === "export") root.exportOverwrite(text)
        }
        property string mode: "rename"
        property string editAt: ""
    }

    // 待答提问卡（契约 §13）：堆在队列面板/Composer 之上；卡片自持键盘与焦点，
    // 只读子会话不显示（组件实例仍在、visible 关闭，无作答面）。宽度对齐转录内容栏。
    AskCard {
        id: askCard
        objectName: "askCardHost"
        ask: root.conversation !== null ? root.conversation.ask : null
        visible: !root.readOnly && root.conversation !== null
            && root.conversation.ask.pending
        width: Math.max(0, Math.min(root.width - Theme.space6 * 2, transcript.listView.width))
        x: transcript.contentLeft + Math.max(0, (transcript.listView.width - width) / 2)
        anchors {
            bottom: queueStrip.visible ? queueStrip.top : composer.top
            bottomMargin: Theme.space3
        }
    }

    // 批注编辑卡打开时：转录外的 sheet 区域（Composer / 暂存 / 其它）点击一律取消编辑
    Item {
        id: annotationEditorOutsideCatcher
        anchors.fill: parent
        visible: transcript.editorVisible
        z: 1
        TapHandler { onTapped: transcript.cancelEditor() }
    }

    // 暂存面板（pi.inbox）：有排队/引导条目才占位，堆在 Composer 正上方；空闲仍有
    // 条目 = 打断后停靠（onAbort:"keep"），下一轮输入开头领取。宽度与左缘对齐
    // Composer（同转录内容栏最大宽度约束）
    QueuePanel {
        id: queueStrip
        x: composer.x
        width: composer.width
        z: transcript.editorVisible ? 3 : 0
        anchors {
            bottom: composer.top
            bottomMargin: Theme.space3
        }
        visible: root.inboxCount > 0 && !root.readOnly
        inbox: root.conversation !== null ? root.conversation.inbox : null
        paused: root.conversation !== null && !root.conversation.busy && root.inboxCount > 0
        onEditRequested: (id) => root.takeBack(id)
        onRemoveRequested: (id) => root.removeQueued(id)
        onModeChangeRequested: (id, mode) => root.conversation.queueSetMode(id, mode)
        onReorderRequested: (id, beforeId) => root.conversation.queueMove(id, beforeId)
        onSendNowRequested: (id) => {
            root.sendNow(id)
            composer.focusInput()
        }
        onReturnToInput: composer.focusInput()
    }

    // 注入 Composer 引用槽位的 Component（托管模式：消息正文用 Composer 的输入框，
    // 自带输入收起，避免双输入）
    Component {
        id: quoteComposerComp

        QuoteComposer {
            showInput: false
            inbox: root.conversation !== null ? root.conversation.inbox : null
            inboxLive: root.conversation !== null && root.conversation.attached
            onCompose: (text, quotes) => root.routeSend(text, quotes, "", [])
            onEditRequested: (id) => root.transcriptView.openEditEditor(id)
            onUndoStateChanged: (available) => root.annotationUndoVisible = available
        }
    }

    // Composer：宽度与转录区内容栏一致（随 sideInset 居中收窄，最大同
    // presentation.columnWidth；含 rail 时与转录左缘对齐）。只读子会话整面让位
    //（可见性归零 + 高度收零，转录贴到页底不留空洞）
    Composer {
        id: composer
        anchors {
            bottom: parent.bottom
            bottomMargin: Theme.space6
        }
        width: Math.max(0, Math.min(root.width - Theme.space6 * 2, transcript.listView.width))
        x: transcript.contentLeft + Math.max(0, (transcript.listView.width - width) / 2)
        visible: !root.readOnly
        height: root.readOnly ? 0 : composer.implicitHeight
        // Qt 6.12.1 lint 工具多文件模式的解析局限：本文件单独检查、或与 Composer
        // 两两检查均零告警；只要同批含根目录的 SheetHost.qml（实例化本件的文件）
        // 就报 Composer 的这两个 C++ 类型属性缺类型（二分实证：触发文件
        // ContentCard / Main / SheetHost）。局部豁免，不改组件
        // qmllint disable missing-type
        conversation: root.conversation
        models: PianoLink.models
        loginProviders: PianoLink.loginProviders
        catalogDiagnosis: root.catalogDiagnosis(PianoLink.modelsReport, PianoLink.models.count)
        // qmllint enable missing-type
        onCompose: (text, quotes, sendMode, images) => root.routeSend(text, quotes, sendMode, images)
        onStopRequested: {
            if (root.conversation !== null) root.conversation.abort()
        }
        onFocusQueueRequested: (id) => queueStrip.focusHead(id)
        onCommandRequested: (name, args) => root.runCommand(name, args)
        onCommandRejected: (message) => root.showErrorLine(String(message))
        onSubagentOpenRequested: (cid) => root.openSubagentSheet(cid)
    }

    // 删除批注撤销 toast（6 秒窗在 QuoteComposer；此处只画浮条）
    Rectangle {
        id: annotationUndoToast
        objectName: "annotationUndoToast"
        visible: root.annotationUndoVisible && !transcript.editorVisible
        z: 80
        anchors.horizontalCenter: parent.horizontalCenter
        y: composer.y - height - Theme.space4
            - (queueStrip.visible ? queueStrip.height + Theme.space3 : 0)
        width: undoToastRow.implicitWidth + Theme.space6 * 2
        height: 36
        radius: Theme.radiusControl
        color: Theme.popover
        border.width: 1
        border.color: Theme.borderColor

        Row {
            id: undoToastRow
            anchors.centerIn: parent
            spacing: Theme.space6

            Text {
                text: qsTr("已删除批注")
                color: Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiBase
                textFormat: Text.PlainText
            }
            Item {
                id: undoToastBtn
                objectName: "annotationUndoBtn"
                width: undoToastLabel.implicitWidth
                height: undoToastLabel.implicitHeight
                activeFocusOnTab: true
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("撤销")
                Accessible.onPressAction: root.undoAnnotation()
                Keys.onReturnPressed: root.undoAnnotation()
                Keys.onEnterPressed: root.undoAnnotation()
                Keys.onSpacePressed: root.undoAnnotation()

                Text {
                    id: undoToastLabel
                    text: qsTr("撤销")
                    color: Theme.info
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiBase
                    font.weight: Theme.weightSemibold
                    textFormat: Text.PlainText
                }
                MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.undoAnnotation()
                }
            }
        }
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
            text: root.bannerMessage()
            color: Theme.primaryForeground
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiLg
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
        height: 24
        visible: root.readOnly
        radius: 12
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
                font.pixelSize: Theme.uiLg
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
            bottom: askCard.visible ? askCard.top
                : queueStrip.visible ? queueStrip.top : composer.top
            bottomMargin: Theme.space2
        }
        width: errorText.implicitWidth + Theme.space6
        height: root.transientLine !== "" ? 26 : 0
        visible: height > 0
        radius: Theme.radiusControl
        color: root.transientIsError ? Theme.destructive : Theme.inset
        border.width: root.transientIsError ? 0 : 1
        border.color: Theme.borderColor
        opacity: 0.92

        Text {
            id: errorText
            anchors.centerIn: parent
            text: root.transientLine
            color: root.transientIsError ? Theme.primaryForeground : Theme.foreground
            font.pixelSize: Theme.uiLg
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
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            Repeater {
                model: root.helpCommands

                Text {
                    required property var modelData
                    text: modelData
                    font.pixelSize: Theme.uiLg
                    font.family: PianoTokens.mono
                    color: Theme.mutedForeground
                    textFormat: Text.PlainText
                }
            }
        }
    }

    // 帮助文案与命令表同源（C++ SuggestSources.helpLines：11 条 + 统一 7 档）
    readonly property list<string> helpCommands: SuggestSources.helpLines()
}
