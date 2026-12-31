// PianoSheet 装配面 qmltest（docs/piano-host.md §12 录制回放 mock 路径，无
// sidecar 进程）：recordingUrl 装配 piano-harness/mock/*.json → replayAll 到底 →
// 转录/Composer 绑同一会话、收尾态镜像到句柄；队列录制逐帧回放到 inbox 非空
// 时面板可见且行数对齐；斜杠命令路由（/help /model /thinking /rename）；immediate
// 终止 = ready 表态 + proceed 即 done（关闭=脱离）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 640
    height: 720

    // 录制素材：tests/qml 相对路径解析到仓库根（fixtures/tiny8.png 同款惯例）
    readonly property url chatRecording: Qt.resolvedUrl("../../piano-harness/mock/chat.json")
    readonly property url queueRecording: Qt.resolvedUrl("../../piano-harness/mock/queue.json")

    PianoSheet {
        id: sheet
        anchors.fill: parent
        sheetId: "piano:tst-1"
        handle: benchHandle
        lifecycle: benchLifecycle
        autoAttach: false
        recordingUrl: root.chatRecording
    }

    SheetHandle {
        id: benchHandle
        sheetId: "piano:tst-1"
        kind: "piano"
        title: "Piano"
    }

    SheetLifecycle {
        id: benchLifecycle
        sheetId: "piano:tst-1"
    }

    SignalSpy { id: readySpy; target: benchLifecycle; signalName: "ready" }
    SignalSpy { id: doneSpy; target: benchLifecycle; signalName: "done" }

    TestCase {
        name: "PianoFlatMarkdown"

        function test_single_size_style_sheet() {
            verify(PianoRichTextStyle.heading.indexOf("font-size") < 0,
                "标题不设字号（承段落单字号，Qt h 标签放大被段落类绕过）")
            verify(PianoRichTextStyle.heading.indexOf("p.sd-h1") >= 0,
                "H1 走段落类而非 Qt 强制放大的 h1 标签")
            verify(PianoRichTextStyle.heading.indexOf("text-decoration: underline") >= 0,
                "H1 下划线")
            verify(PianoRichTextStyle.heading.indexOf("color:") >= 0, "标题走 heading 色")
            verify(PianoRichTextStyle.code.indexOf("font-size") < 0,
                "行内代码不改字号")
            verify(PianoRichTextStyle.code.indexOf("background") < 0,
                "行内代码无底色")
            verify(PianoRichTextStyle.emphasis.indexOf("font-weight: 700") >= 0
                && PianoRichTextStyle.emphasis.indexOf("font-style: italic") >= 0,
                "粗体/斜体靠字重和字形区分")
            verify(PianoRichTextStyle.list.indexOf("ul.sd-l1, ol.sd-l1 { margin-left: 16px; }") >= 0
                && PianoRichTextStyle.list.indexOf("ul.sd-l2, ol.sd-l2 { margin-left: 12px; }") >= 0,
                "嵌套列表缩进按层级累加收敛")
        }
    }

    TestCase {
        name: "PianoSheetWiring"
        when: windowShown

        // Component.onCompleted 已装配回放会话并 replayAll 到底（同步）
        function test_recording_replay_end_state() {
            verify(sheet.conversation !== null, "回放会话已装配")
            verify(sheet.conversation.attached, "装载即 attached（attach 视图就位）")
            compare(sheet.conversation.replayRemaining, 0, "回放到底")
            compare(sheet.conversation.entries.count, 3, "收尾转录 3 条")
            verify(!sheet.conversation.busy, "busy 落 false")
            verify(!sheet.conversation.streaming, "streaming 落 false")
            verify(!benchHandle.busy, "句柄 busy 上报落 false")
            verify(!benchHandle.failed, "收尾无 runFailure → failed=false")
        }

        function test_transcript_and_composer_share_conversation() {
            compare(sheet.transcriptView.conversation, sheet.conversation, "转录绑同一会话")
            compare(sheet.composerItem.conversation, sheet.conversation, "Composer 绑同一会话")
            // 转录行数 = 条目模型行数（录制里无 tool-result 孤行）
            compare(sheet.transcriptView.listView.count, sheet.conversation.entries.count,
                    "ListView 行数对齐条目")
            compare(sheet.composerItem.width, sheet.transcriptView.listView.width,
                    "Composer 与转录内容栏同宽（最大宽度受限）")
            compare(sheet.composerItem.x, sheet.transcriptView.contentLeft,
                    "Composer 左缘对齐转录内容栏")
            verify(!sheet.queuePanel.visible, "收尾 inbox 为空 → 队列面板不占位")
        }

        function test_title_keeps_handle_when_summary_empty() {
            // 录制在首条输入前附着：摘要标题为空 → 句柄保留自己的标题（镜像只写非空）
            benchHandle.title = "句柄标题"
            sheet.mirrorTitle()
            compare(benchHandle.title, "句柄标题", "摘要标题空 → 不覆盖句柄标题")
        }

        function test_slash_commands_route() {
            sheet.runCommand("help", "")
            verify(sheet.helpOpen, "/help 开帮助浮层")
            sheet.helpOpen = false
            sheet.runCommand("model", "")
            verify(sheet.composerItem.modelPickerOpen, "/model 开模型选择器")
            sheet.runCommand("thinking", "")
            verify(sheet.composerItem.benchEffortMenu.visible, "/thinking（无参）开档位选择器")
            sheet.runCommand("rename", "新名字")
            compare(benchHandle.title, "新名字", "/rename 改句柄标题")
        }

        function test_immediate_close_finishes_without_abort() {
            readySpy.clear()
            doneSpy.clear()
            // requested → immediate 契约直接 ready 表态（不 needsTime 不问询）
            benchLifecycle.requested("close")
            compare(readySpy.count, 1, "immediate：requested 即 ready")
            // proceed → done 立即完成；会话对象不动（脱离不中断运行）
            benchLifecycle.proceed(0)
            compare(doneSpy.count, 1, "proceed 即 done（无 drain）")
            verify(sheet.conversation !== null, "脱离保留会话对象")
            verify(sheet.conversation.attached, "脱离不翻 attached（运行继续）")
        }
    }

    // 队列场景：第二个 sheet 装配 queue.json，逐帧回放到 inbox 非空
    PianoSheet {
        id: queueSheet
        x: 1000
        width: 640
        height: 720
        sheetId: "piano:tst-2"
        handle: queueHandle
        lifecycle: queueLifecycle
        autoAttach: false
        recordingUrl: root.queueRecording
    }

    SheetHandle {
        id: queueHandle
        sheetId: "piano:tst-2"
        kind: "piano"
        title: "Queue"
    }

    SheetLifecycle {
        id: queueLifecycle
        sheetId: "piano:tst-2"
    }

    TestCase {
        name: "PianoSheetQueue"
        when: windowShown

        // 重新装载后逐帧步进，直到 inbox 非空（录制在运行中排队了条目）
        function replayToInbox() {
            verify(queueSheet.conversation.loadRecording(root.queueRecording), "重新装载")
            let guard = 0
            while (queueSheet.conversation.inbox.count === 0 && queueSheet.conversation.replayRemaining > 0 && guard < 200) {
                queueSheet.conversation.replayStep()
                guard++
            }
        }

        function test_queue_panel_tracks_inbox() {
            verify(queueSheet.conversation !== null, "队列回放会话已装配")
            replayToInbox()
            verify(queueSheet.conversation.inbox.count > 0, "回放到 inbox 非空")
            verify(queueSheet.queuePanel.visible, "inbox 非空 → 队列面板可见")
            compare(queueSheet.queuePanel.items.length, queueSheet.conversation.inbox.count,
                    "面板行数 = inbox 行数")
            compare(queueSheet.queuePanel.inbox, queueSheet.conversation.inbox, "面板直绑 inbox 模型")
        }
    }

    // ---- 子会话只读页签（Piano 二期 #2）：seed.readOnly → 一切输入/改写面让位，
    // 转录保持实时；徽标在场；rename 守卫；只读 seed 形状契约 ----
    PianoSheet {
        id: roSheet
        x: 2000
        width: 640
        height: 720
        sheetId: "piano:tst-ro"
        handle: roHandle
        lifecycle: roLifecycle
        autoAttach: false
        recordingUrl: root.chatRecording
        readOnly: true
    }

    SheetHandle {
        id: roHandle
        sheetId: "piano:tst-ro"
        kind: "piano"
        title: "子会话"
    }

    SheetLifecycle {
        id: roLifecycle
        sheetId: "piano:tst-ro"
    }

    // 只读附着分流探针（生产形态：autoAttach 缺省、无录制）：缺 conversationId
    // 时 attachObserved 同步报 attach 失败；无进程的 bench 里 PianoLink 不铸槽
    PianoSheet {
        id: obsSheet
        x: 2000
        width: 640
        height: 720
        sheetId: "piano:tst-obs"
        handle: obsHandle
        lifecycle: obsLifecycle
        readOnly: true
    }

    SheetHandle {
        id: obsHandle
        sheetId: "piano:tst-obs"
        kind: "piano"
        title: "子会话"
    }

    SheetLifecycle {
        id: obsLifecycle
        sheetId: "piano:tst-obs"
    }

    // 注入形态的只读页签（autoAttach=false、无录制）：会话由调用方装配
    PianoSheet {
        id: injSheet
        x: 2000
        width: 640
        height: 720
        sheetId: "piano:tst-inj"
        handle: injHandle
        lifecycle: injLifecycle
        autoAttach: false
        readOnly: true
    }

    SheetHandle {
        id: injHandle
        sheetId: "piano:tst-inj"
        kind: "piano"
        title: "子会话"
    }

    SheetLifecycle {
        id: injLifecycle
        sheetId: "piano:tst-inj"
    }

    // link 级失败探针（onCompleted 时 spy 尚未建：用例里重调 attachConversation）
    SignalSpy { id: attachSpy; target: PianoLink; signalName: "commandFailed" }

    TestCase {
        name: "PianoSheetReadOnly"
        when: windowShown

        function test_input_surfaces_hidden() {
            verify(roSheet.conversation !== null, "只读页签同样装配回放会话")
            verify(roSheet.readOnly)
            compare(roSheet.transcriptView.conversation, roSheet.conversation,
                "转录照常绑会话（entries 流不受只读影响）")
            verify(!roSheet.composerItem.visible, "Composer（输入/建议/斜杠命令）整面让位")
            compare(roSheet.composerItem.height, 0, "Composer 高度收零，转录贴底无空洞")
            verify(!roSheet.queuePanel.visible, "队列面板让位")
            verify(roSheet.transcriptView.readOnly, "转录收到只读注入")
        }

        function test_badge_visible() {
            const badge = findChild(roSheet, "readOnlyBadge")
            verify(badge !== null, "只读徽标在场")
            verify(badge.visible)
            verify(String(badge.children[0].children[1].text).indexOf("只读") >= 0,
                "徽标文案「子会话 · 只读」")
            // 默认 sheet 徽标让位
            const normalBadge = findChild(sheet, "readOnlyBadge")
            verify(normalBadge !== null)
            verify(!normalBadge.visible)
        }

        function test_transcript_live_and_actions_hidden() {
            const list = roSheet.transcriptView.listView
            tryVerify(function() { return list.count === 3 }, 2000, "转录实时照常（3 条）")
            const gate = list.itemAtIndex(2)
            verify(gate !== null, "assistant 行已实例化")
            const actions = findChild(gate, "assistantActionsHost")
            verify(actions !== null)
            verify(!actions.active, "行级动作（fork/继续/复制）只读不激活")
        }

        function test_rename_guarded() {
            roHandle.title = "子会话标题"
            roSheet.rename("改写尝试")
            compare(roHandle.title, "子会话标题", "只读 rename 守卫不动标题")
            // 非只读路径不受守卫影响（既有用例 /rename 已覆盖正向）
        }

        function test_subagent_seed_shape() {
            const seed = sheet.subagentSeed("/tmp/ws", "425201")
            compare(seed.workspaceRoot, "/tmp/ws")
            compare(seed.conversationId, "425201")
            compare(seed.readOnly, true, "只读 seed：readOnly 位恒 true")
            const emptySeed = sheet.subagentSeed("", "")
            compare(emptySeed.readOnly, true, "形状不随参数变")
        }

        // 只读附着分流：readOnly + autoAttach 走 PianoLink.attachObserved（按
        // conversationId 观察，不把页签 id 当宿主键绑到子会话）。无进程的 bench
        // 形态下 PianoLink 对缺 conversationId 的只读附着同步报 attach 失败且带
        // 守卫文案；旧分流 PianoLink.attach(sheetId) 报的是进程级 statusError——
        // 以文案为探针钉住分流
        function test_readonly_attaches_observed_without_host_key() {
            attachSpy.clear()
            obsSheet.attachConversation()
            compare(attachSpy.count, 1, "只读分流恰好发一次 attach（不经会话键路径）")
            const args = attachSpy.signalArguments[0]
            compare(args[0], "attach")
            compare(args[2], "只读附着需要槽位键与 conversationId")
            compare(obsSheet.conversation, null, "缺目标会话不装配")
        }

        // 注入形态（autoAttach=false、无录制）的只读页签不碰 PianoLink：bench
        // 注入会话照旧由调用方装配，不被 attachObserved 覆盖
        function test_readonly_injection_leaves_link_alone() {
            attachSpy.clear()
            injSheet.attachConversation()
            compare(injSheet.conversation, null, "注入形态不自行装配会话")
            compare(attachSpy.count, 0, "autoAttach=false 不走 link 级 attach")
        }

        // 只读：选区菜单「引用并批注」不出场；quoteRequested 意图被 sheet 拦下
        //（Composer 整面让位，没有可落的 QuoteComposer）
        function test_selection_quote_hidden_and_intercepted() {
            const menu = findChild(roSheet.transcriptView, "selectionMenu")
            verify(menu !== null, "选区菜单在场")
            compare(menu.commentEnabled, false, "只读：引用并批注不出场")
            const commentBtn = findChild(menu, "selectionMenuComment")
            const copyBtn = findChild(menu, "selectionMenuCopy")
            verify(commentBtn !== null && copyBtn !== null)
            // Item.visible 读的是沿祖先链的有效可见性：菜单本身隐匿时子项都报
            // false，先让菜单出场再比（显隐本身另由 tst_AnnotateSelection 台架覆盖）
            menu.visible = true
            compare(commentBtn.visible, false, "批注钮隐藏")
            compare(copyBtn.visible, true, "拷贝照常")
            menu.visible = false
            roSheet.transcriptView.quoteRequested({ text: "t", anchors: [], blockCount: 1 })
            compare(roSheet.composerItem.slotHasQuotes, false, "引用意图被拦下：QuoteComposer 不收")
            // 非只读 sheet 的菜单不受影响
            compare(findChild(sheet.transcriptView, "selectionMenu").commentEnabled, true)
        }
    }

    // catalogDiagnosis 纯函数单测：规则序固定（report 空 → 凭据缺失 → 不可读 →
    // 目录健康 → 零凭据 → 有凭据无模型）。hand-built CatalogReport JS 对象
    //（协议 §4 原样，QVariantMap → JS 对象同形）
    TestCase {
        name: "CatalogDiagnosis"

        // 规则 1：report 空（未装载 / link 未就绪）→ ""（不诊断）
        function test_empty_report_is_silent() {
            const expectedEmpty = PianoLink.status === "failed" ? sheet.serviceDownLine() : ""
            compare(sheet.catalogDiagnosis({}, 0), expectedEmpty, "空 report 不伪造凭据缺失诊断")
        }

        // 规则 2：凭据文件缺失 → 指路 + 登录引导
        function test_missing_auth_file() {
            const report = {
                agentDir: "/tmp/agent",
                auth: { path: "/tmp/agent/auth.json", exists: false, readable: false,
                        providers: [] }
            }
            compare(sheet.catalogDiagnosis(report, 0),
                "未找到凭据文件 /tmp/agent/auth.json——在下方登录一个 provider（与 pi CLI / zu 共用）")
        }

        // 规则 3：凭据文件不可读（error 详情优先呈现；无详情退化无尾注）
        function test_unreadable_auth_file() {
            const report = {
                auth: { path: "/tmp/agent/auth.json", exists: true, readable: false,
                        error: "EACCES permission denied", providers: ["zhipu"] }
            }
            compare(sheet.catalogDiagnosis(report, 0),
                "凭据文件 /tmp/agent/auth.json 不可读：EACCES permission denied")
            const plain = {
                auth: { path: "/tmp/agent/auth.json", exists: true, readable: false,
                        providers: ["zhipu"] }
            }
            compare(sheet.catalogDiagnosis(plain, 0),
                "凭据文件 /tmp/agent/auth.json 不可读")
        }

        // 规则 4：目录健康（count > 0）→ ""（不诊断）
        function test_healthy_catalog_is_silent() {
            const report = {
                auth: { path: "/tmp/agent/auth.json", exists: true, readable: true,
                        providers: ["zhipu"] }
            }
            compare(sheet.catalogDiagnosis(report, 3), "", "目录非空 → 空诊断")
        }

        // 规则 5：凭据文件在但零 provider → 登录引导
        function test_no_credentials() {
            const report = {
                auth: { path: "/tmp/agent/auth.json", exists: true, readable: true,
                        providers: [] }
            }
            compare(sheet.catalogDiagnosis(report, 0),
                "凭据文件 /tmp/agent/auth.json 里没有任何 provider 凭据——在下方登录一个 provider")
        }

        // 规则 6：有凭据无模型（+ models.json 解析失败尾注；无错误只有主句）
        function test_credentials_without_models() {
            const report = {
                auth: { path: "/tmp/agent/auth.json", exists: true, readable: true,
                        providers: ["anthropic", "zhipu"] },
                modelsJson: { path: "/tmp/agent/models.json", exists: true,
                              error: "unexpected token", warnings: [] }
            }
            compare(sheet.catalogDiagnosis(report, 0),
                "有凭据的 provider（anthropic、zhipu）在目录里没有模型"
                + "；models.json 解析失败：unexpected token（自建 provider 已忽略）")
            const plain = {
                auth: { path: "/tmp/agent/auth.json", exists: true, readable: true,
                        providers: ["zhipu"] },
                modelsJson: { path: "/tmp/agent/models.json", exists: true, warnings: [] }
            }
            compare(sheet.catalogDiagnosis(plain, 0),
                "有凭据的 provider（zhipu）在目录里没有模型")
        }
    }
    TestCase {
        name: "PianoSheetAskCard"
        when: windowShown

        function pendingAsk() {
            return {
                callId: "a1",
                taskId: 7,
                questions: [{
                    question: "数据库选哪一个？",
                    header: "存储",
                    multiSelect: false,
                    options: [
                        { label: "PostgreSQL", description: "事务成熟" },
                        { label: "SQLite", description: "零运维" }
                    ]
                }],
                createdAt: 1
            }
        }

        function test_ask_card_visibility_and_readonly_guard() {
            verify(sheet.conversation !== null, "演示会话已装配")
            const host = findChild(sheet, "askCardHost")
            verify(host !== null, "AskCard 宿主在场")
            verify(!host.visible, "无待答提问时不显示")
            sheet.conversation.handleFrame({ event: "ask", pending: pendingAsk() })
            tryVerify(function() { return host.visible }, 1000, "pending 到达即显示")
            verify(host.height > 0, "卡片有高度")
            verify(host.y + host.height <= sheet.composerItem.y + 1, "卡片排在 Composer 之上")
            // 只读子会话不挂载作答面
            const roHost = findChild(roSheet, "askCardHost")
            verify(roHost !== null)
            roSheet.conversation.handleFrame({ event: "ask", pending: pendingAsk() })
            wait(20)
            verify(!roHost.visible, "只读子会话不显示提问卡")
            // 清理，避免影响同会话其它用例
            sheet.conversation.handleFrame({ event: "ask", pending: null })
            roSheet.conversation.handleFrame({ event: "ask", pending: null })
        }
    }

}
