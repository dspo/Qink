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

    // catalogDiagnosis 纯函数单测：规则序固定（report 空 → 凭据缺失 → 不可读 →
    // 目录健康 → 零凭据 → 有凭据无模型）。hand-built CatalogReport JS 对象
    //（协议 §4 原样，QVariantMap → JS 对象同形）
    TestCase {
        name: "CatalogDiagnosis"

        // 规则 1：report 空（未装载 / link 未就绪）→ ""（不诊断）
        function test_empty_report_is_silent() {
            compare(sheet.catalogDiagnosis({}, 0), "", "空 report → 空诊断")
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
}
