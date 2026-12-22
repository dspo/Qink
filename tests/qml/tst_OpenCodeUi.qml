// OpenCode UI 三交互用例（qmltestrunner）：
//   1. ModelPicker 来源分段（Thinking | Pi）发 sourceSelect + 空态文案按源区分
//   2. LoginCard 四态（form/code/success/error）+ 取消短态 / expired 渲染、API Key
//      入口与动作信号；验证 URL 白名单（非法 scheme/host 不调用打开）
//   3. UsageBubble 上下文段 + OpenCode Go 三条 meter（仅 provider=opencode-go 显示）
//   4. TranscriptStore login 单行 upsert + TranscriptView login delegate 接线
//   5. Composer 订阅 ThinkingPort.event（mock 夹具/models/model_switched/model_source）
//      驱动 thinkingModels/piModels/modelSource 与用量气泡接线
//   6. ThinkingPort mock 面（models/login/usage/context_usage 与 /login 拦截）
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 800
    height: 1000

    // ---- 测试面：ModelPicker / LoginCard / UsageBubble ----
    ModelPicker {
        id: picker
        x: 0
        y: 0
        width: 300
        height: 360
    }
    SignalSpy {
        id: sourceSpy
        target: picker
        signalName: "sourceSelect"
    }

    UsageBubble {
        id: usageBubble
        x: 320
        y: 0
        width: 320
    }
    SignalSpy {
        id: refreshSpy
        target: usageBubble
        signalName: "refreshRequested"
    }

    LoginCard {
        id: loginCard
        x: 0
        y: 380
        width: 400
    }
    SignalSpy {
        id: providerSpy
        target: loginCard
        signalName: "providerSelect"
    }
    SignalSpy {
        id: apiKeySpy
        target: loginCard
        signalName: "apiKeySubmitted"
    }
    SignalSpy {
        id: cancelSpy
        target: loginCard
        signalName: "cancelRequested"
    }
    SignalSpy {
        id: codeCopySpy
        target: loginCard
        signalName: "codeCopyRequested"
    }

    // 转录视图（login 归约 + DelegateChooser 接线证据面）
    TranscriptView {
        id: tv
        x: 430
        y: 380
        width: 340
        height: 400
    }

    // Composer 动态实例（属性/函数驱动面）；会话端点 = mock 单例（事件经
    // ThinkingPort.event 直驱，与 sheet 的 mock 接线同款）
    Component {
        id: composerComp

        Composer {
            width: 680
            session: ThinkingPort
        }
    }

    // Composer 注入用 mock link（仅记录方法调用面；事件统一走 ThinkingPort.event）
    QtObject {
        id: mockLink

        property var calls: []
        property int usageCalls: 0
        property string effort: "off"
        property string accessMode: "sandbox"

        function requestModelsFor(source) {
            calls = calls.concat([String(source)])
        }
        function requestUsage() {
            usageCalls++
        }
        function setModel(provider, modelId) {
            calls = calls.concat(["set:" + provider + "/" + modelId])
        }
        function setAccessMode(mode) {
            accessMode = mode
        }
        function setEffort(level) {
            effort = level
        }
    }

    // ThinkingPort mock 事件采集
    property var portEvents: []
    Connections {
        target: ThinkingPort

        function onEvent(type, payload) {
            root.portEvents = root.portEvents.concat([{ type: type, payload: payload }])
        }
    }

    function findPortEvent(type, state) {
        for (let i = root.portEvents.length - 1; i >= 0; i--) {
            const e = root.portEvents[i]
            if (e.type !== type)
                continue
            if (state !== undefined) {
                const p = e.payload !== null && e.payload !== undefined ? e.payload : {}
                if (String(p.state || "") !== state)
                    continue
            }
            return e
        }
        return null
    }

    TestCase {
        name: "ModelPickerSource"
        when: windowShown

        function test_source_segments_emit_and_empty_hint_follows_source() {
            picker.source = "thinking"
            picker.models = []
            sourceSpy.clear()
            const thinkBtn = findChild(picker, "modelSourceThinking")
            const piBtn = findChild(picker, "modelSourcePi")
            verify(thinkBtn !== null, "Thinking 分段钮可达")
            verify(piBtn !== null, "Pi 分段钮可达")
            mouseClick(piBtn, piBtn.width / 2, piBtn.height / 2)
            compare(sourceSpy.count, 1)
            compare(sourceSpy.signalArguments[0][0], "pi")
            picker.source = "pi"
            const emptyBlock = findChild(picker, "modelPickerEmpty")
            const hint = findChild(picker, "modelPickerEmptyHint")
            verify(emptyBlock !== null, "空态块可达")
            verify(hint !== null, "空态提示可达")
            compare(emptyBlock.visible, true)
            verify(hint.text.indexOf("Pi 模型配置") >= 0, "Pi 源空态沿用配置引导：" + hint.text)
            picker.source = "thinking"
            verify(hint.text.indexOf("/login") >= 0, "Thinking 源空态提示 /login：" + hint.text)
            mouseClick(thinkBtn, thinkBtn.width / 2, thinkBtn.height / 2)
            compare(sourceSpy.count, 2)
            compare(sourceSpy.signalArguments[1][0], "thinking")
            picker.models = [
                { provider: "opencode-go", id: "glm-5.2", name: "GLM-5.2",
                  contextWindow: 200000, reasoning: true, hasKey: true, current: true }
            ]
            compare(emptyBlock.visible, false)
            picker.models = []
            picker.source = "thinking"
        }
    }

    TestCase {
        name: "LoginCardStates"
        when: windowShown

        readonly property var providers: [
            { id: "opencode-go", label: "OpenCode Go", authed: false },
            { id: "opencode", label: "OpenCode Zen", authed: true,
              email: "ops@example.com", orgName: "Example Org" }
        ]

        function init() {
            loginCard.loginState = ""
            loginCard.loginProvider = ""
            loginCard.loginProvidersJson = ""
            loginCard.loginUserCode = ""
            loginCard.loginUri = ""
            loginCard.loginExpiresAt = 0
            loginCard.loginEmail = ""
            loginCard.loginOrgName = ""
            loginCard.loginError = ""
            loginCard.resetForReuse()
            providerSpy.clear()
            apiKeySpy.clear()
            cancelSpy.clear()
        }

        function test_form_renders_providers_and_click_emits() {
            loginCard.loginState = "form"
            loginCard.loginProvidersJson = JSON.stringify(providers)
            compare(loginCard.loginState, "form")
            const formBlock = findChild(loginCard, "loginFormBlock")
            verify(formBlock !== null)
            compare(formBlock.visible, true)
            tryVerify(function() {
                return findChild(loginCard, "loginProvider_opencode-go") !== null
            })
            wait(30)
            const row = findChild(loginCard, "loginProvider_opencode-go")
            const status = findChild(loginCard, "loginProviderStatus_opencode-go")
            const statusAuthed = findChild(loginCard, "loginProviderStatus_opencode")
            verify(row !== null && status !== null && statusAuthed !== null)
            compare(status.text, "未登录")
            verify(statusAuthed.text.indexOf("已登录") === 0)
            verify(statusAuthed.text.indexOf("ops@example.com") >= 0)
            verify(statusAuthed.text.indexOf("Example Org") >= 0)
            providerSpy.clear()
            mouseClick(row, row.width / 2, row.height / 2)
            compare(providerSpy.count, 1)
            compare(providerSpy.signalArguments[0][0], "opencode-go")
        }

        function test_api_key_entry_emits_provider_and_key() {
            loginCard.loginState = "form"
            loginCard.loginProvidersJson = JSON.stringify(providers)
            wait(30)
            const apiKeyBtn = findChild(loginCard, "loginApiKeyButton_opencode-go")
            verify(apiKeyBtn !== null)
            mouseClick(apiKeyBtn, apiKeyBtn.width / 2, apiKeyBtn.height / 2)
            compare(loginCard.apiKeyProvider, "opencode-go")
            wait(30)
            const field = findChild(loginCard, "loginApiKeyField")
            const submit = findChild(loginCard, "loginApiKeySubmit")
            verify(field !== null && submit !== null)
            field.text = "sk-test-123"
            apiKeySpy.clear()
            mouseClick(submit, submit.width / 2, submit.height / 2)
            compare(apiKeySpy.count, 1)
            compare(apiKeySpy.signalArguments[0][0], "opencode-go")
            compare(apiKeySpy.signalArguments[0][1], "sk-test-123")
        }

        function test_code_renders_usercode_uri_and_cancel_signal() {
            loginCard.loginState = "code"
            loginCard.loginProvider = "opencode-go"
            loginCard.loginProvidersJson = JSON.stringify(providers)
            loginCard.loginUserCode = "ABCD-1234"
            loginCard.loginUri = "https://console.opencode.ai/device"
            loginCard.loginExpiresAt = Date.now() + 300000
            compare(loginCard.loginState, "code")
            wait(30)
            const codeBlock = findChild(loginCard, "loginCodeBlock")
            verify(codeBlock !== null)
            compare(codeBlock.visible, true)
            const codeText = findChild(loginCard, "loginUserCodeText")
            const uriText = findChild(loginCard, "loginVerificationUri")
            verify(codeText !== null && uriText !== null)
            compare(codeText.text, "ABCD-1234")
            compare(uriText.text, "https://console.opencode.ai/device")
            compare(loginCard.uriAllowed, true)
            const openBtn = findChild(loginCard, "loginOpenUriButton")
            verify(openBtn !== null)
            compare(openBtn.enabled, true)
            const cancelBtn = findChild(loginCard, "loginCancelButton")
            verify(cancelBtn !== null)
            cancelSpy.clear()
            mouseClick(cancelBtn, cancelBtn.width / 2, cancelBtn.height / 2)
            compare(cancelSpy.count, 1)
        }

        function test_code_copy_button_signal_and_transient_state() {
            loginCard.loginState = "code"
            loginCard.loginProvider = "opencode-go"
            loginCard.loginUserCode = "ABCD-1234"
            wait(30)
            const copyBtn = findChild(loginCard, "loginCopyCodeButton")
            verify(copyBtn !== null, "复制按钮已挂载")
            compare(copyBtn.enabled, true)
            codeCopySpy.clear()
            mouseClick(copyBtn, copyBtn.width / 2, copyBtn.height / 2)
            compare(codeCopySpy.count, 1)
            compare(codeCopySpy.signalArguments[0][0], "ABCD-1234")
            compare(loginCard.codeCopied, true, "点击后进入已复制短态")
            compare(copyBtn.label, "已复制")
            tryCompare(loginCard, "codeCopied", false, 2000, "短态 1.5s 后自清")
        }

        function test_uri_validation_blocks_illegal_scheme_and_host() {
            loginCard.loginState = "code"
            loginCard.loginProvider = "opencode-go"
            loginCard.loginUri = "http://console.opencode.ai/device"
            wait(30)
            compare(loginCard.uriAllowed, false, "http scheme 拒绝")
            const openBtn = findChild(loginCard, "loginOpenUriButton")
            verify(openBtn !== null)
            compare(openBtn.enabled, false)
            const invalidHint = findChild(loginCard, "loginUriInvalid")
            verify(invalidHint !== null)
            compare(invalidHint.visible, true)
            const attemptsBefore = loginCard._openAttempts
            loginCard.openVerificationUri()
            compare(loginCard._openAttempts, attemptsBefore, "非法 scheme 不得调用打开")
            loginCard.loginUri = "https://evil.example/device"
            wait(30)
            compare(loginCard.uriAllowed, false, "非白名单 host 拒绝")
            loginCard.openVerificationUri()
            compare(loginCard._openAttempts, attemptsBefore, "非法 host 不得调用打开")
            loginCard.loginUri = "https://console.opencode.ai/device"
            wait(30)
            compare(loginCard.uriAllowed, true, "官方 host 允许")
            compare(openBtn.enabled, true)
            loginCard.loginUri = "https://opencode.ai/device"
            compare(loginCard.uriAllowed, true, "opencode.ai 允许")
            loginCard.loginUri = "https://localhost:8080/device"
            compare(loginCard.uriAllowed, true, "localhost 允许（测试）")
            loginCard.loginUri = "http://console.opencode.ai/device"
        }

        function test_success_renders_label_email_org() {
            loginCard.loginState = "success"
            loginCard.loginProvider = "opencode-go"
            loginCard.loginProvidersJson = JSON.stringify(providers)
            loginCard.loginEmail = "dev@example.com"
            loginCard.loginOrgName = "Example Org"
            compare(loginCard.loginState, "success")
            const successBlock = findChild(loginCard, "loginSuccessBlock")
            verify(successBlock !== null)
            compare(successBlock.visible, true)
            compare(loginCard.providerLabel, "OpenCode Go")
            compare(loginCard.accountLine, "dev@example.com @ Example Org")
            const account = findChild(loginCard, "loginSuccessAccount")
            verify(account !== null)
            compare(account.text, "dev@example.com @ Example Org")
        }

        function test_error_renders_error_and_retry_signal() {
            loginCard.loginState = "error"
            loginCard.loginProvider = "opencode-go"
            loginCard.loginProvidersJson = JSON.stringify(providers)
            loginCard.loginError = "network_error"
            compare(loginCard.loginState, "error")
            const errorBlock = findChild(loginCard, "loginErrorBlock")
            verify(errorBlock !== null)
            compare(errorBlock.visible, true)
            const errorText = findChild(loginCard, "loginErrorText")
            verify(errorText !== null)
            compare(errorText.text, "network_error")
            wait(30)
            const retryBtn = findChild(loginCard, "loginRetryButton")
            verify(retryBtn !== null)
            providerSpy.clear()
            mouseClick(retryBtn, retryBtn.width / 2, retryBtn.height / 2)
            compare(providerSpy.count, 1)
            compare(providerSpy.signalArguments[0][0], "opencode-go")
        }

        function test_expired_renders_hint_and_relogin_signal() {
            loginCard.loginState = "expired"
            loginCard.loginProvider = "opencode-go"
            loginCard.loginProvidersJson = JSON.stringify(providers)
            loginCard.loginError = "登录态已失效，请重新登录"
            const expiredBlock = findChild(loginCard, "loginExpiredBlock")
            verify(expiredBlock !== null)
            compare(expiredBlock.visible, true)
            const expiredText = findChild(loginCard, "loginExpiredText")
            verify(expiredText !== null)
            compare(expiredText.text, "登录态已失效，请重新登录")
            wait(30)
            const reloginBtn = findChild(loginCard, "loginReloginButton")
            verify(reloginBtn !== null)
            providerSpy.clear()
            mouseClick(reloginBtn, reloginBtn.width / 2, reloginBtn.height / 2)
            compare(providerSpy.count, 1)
            compare(providerSpy.signalArguments[0][0], "opencode-go")
            loginCard.loginProvider = ""
            wait(30)
            providerSpy.clear()
            mouseClick(reloginBtn, reloginBtn.width / 2, reloginBtn.height / 2)
            compare(providerSpy.count, 1)
            compare(providerSpy.signalArguments[0][0], "opencode-go")
        }

        function test_cancelled_shows_short_hint() {
            loginCard.loginState = "cancelled"
            loginCard.loginProvider = "opencode-go"
            compare(loginCard.loginState, "cancelled")
            const cancelled = findChild(loginCard, "loginCancelledBlock")
            verify(cancelled !== null)
            compare(cancelled.visible, true)
            verify(cancelled.text.length > 0)
        }
    }

    TestCase {
        name: "UsageBubbleContent"
        when: windowShown

        function init() {
            usageBubble.hasContextUsage = false
            usageBubble.contextUsed = 0
            usageBubble.contextWindowTokens = 0
            usageBubble.contextModel = ""
            usageBubble.goUsageJson = ""
            usageBubble.goUsageError = ""
            usageBubble.modelProvider = ""
            usageBubble.modelName = ""
            refreshSpy.clear()
        }

        function test_context_line_and_model() {
            compare(usageBubble.contextLine, "尚无用量数据")
            usageBubble.hasContextUsage = true
            usageBubble.contextUsed = 42000
            usageBubble.contextWindowTokens = 200000
            usageBubble.contextModel = "glm-5.2"
            compare(usageBubble.contextLine, "42,000 / 200,000 tokens（21%）")
            compare(usageBubble.contextModelName, "glm-5.2")
            compare(findChild(usageBubble, "usageContextLine").text,
                "42,000 / 200,000 tokens（21%）")
            compare(findChild(usageBubble, "usageContextModel").text, "模型：glm-5.2")
            usageBubble.contextWindowTokens = 0
            compare(usageBubble.contextLine, "42,000 tokens")
            usageBubble.hasContextUsage = false
            compare(usageBubble.contextLine, "尚无用量数据")
        }

        function test_go_section_and_three_meters_follow_provider() {
            usageBubble.hasContextUsage = true
            usageBubble.contextUsed = 42000
            usageBubble.contextWindowTokens = 200000
            usageBubble.contextModel = "glm-5.2"
            const now = Date.now()
            usageBubble.goUsageJson = JSON.stringify({
                rolling: { status: "ok", percent: 30,
                    resetsAt: new Date(now + 2 * 3600 * 1000).toISOString() },
                weekly: { status: "rate-limited", percent: 50,
                    resetsAt: new Date(now + 2 * 86400 * 1000).toISOString() },
                monthly: { status: "ok", percent: 45,
                    resetsAt: new Date(now + 20 * 86400 * 1000).toISOString() }
            })
            usageBubble.modelProvider = "opencode-go"
            compare(usageBubble.showGoUsage, true)
            compare(usageBubble.hasGoUsage, true)
            const goSection = findChild(usageBubble, "usageGoSection")
            verify(goSection !== null)
            compare(goSection.visible, true)
            compare(usageBubble.goRows.length, 3)
            compare(usageBubble.goRows[0].label, "5 小时")
            compare(usageBubble.goRows[1].label, "本周")
            compare(usageBubble.goRows[2].label, "本月")
            compare(usageBubble.goRows[0].key, "rolling")
            compare(usageBubble.goRows[1].key, "weekly")
            compare(usageBubble.goRows[2].key, "monthly")
            compare(usageBubble.goRows[1].limited, true)
            compare(usageBubble.goRows[1].statusText, "已限流")
            verify(usageBubble.goRows[0].resetText.indexOf("重置") >= 0)
            wait(60)
            tryVerify(function() {
                return findChild(usageBubble, "usageGoPercent_rolling") !== null
            })
            compare(findChild(usageBubble, "usageGoPercent_rolling").text, "30%")
            compare(findChild(usageBubble, "usageGoPercent_weekly").text, "50%")
            compare(findChild(usageBubble, "usageGoPercent_monthly").text, "45%")
            const weeklyPct = findChild(usageBubble, "usageGoPercent_weekly")
            verify(Qt.colorEqual(weeklyPct.color, Theme.destructive))
            verify(findChild(usageBubble, "usageGoStatus_weekly").visible)
            usageBubble.modelProvider = "bailian"
            compare(usageBubble.showGoUsage, false)
            compare(goSection.visible, false)
        }

        function test_go_error_messages_and_refresh_signal() {
            usageBubble.modelProvider = "opencode-go"
            usageBubble.goUsageJson = ""
            usageBubble.goUsageError = "no_credential"
            compare(usageBubble.hasGoUsage, false)
            compare(usageBubble.goMessage, "未登录 OpenCode Go")
            const msg = findChild(usageBubble, "usageGoMessage")
            verify(msg !== null)
            compare(msg.text, "未登录 OpenCode Go")
            usageBubble.goUsageError = "network_error"
            compare(usageBubble.goMessage, "network_error")
            wait(60)
            const refreshBtn = findChild(usageBubble, "usageRefreshButton")
            verify(refreshBtn !== null)
            refreshSpy.clear()
            mouseClick(refreshBtn, refreshBtn.width / 2, refreshBtn.height / 2)
            compare(refreshSpy.count, 1)
        }
    }

    TestCase {
        name: "LoginReduceAndDelegate"
        when: windowShown

        function init() {
            tv.clearAll()
        }

        function test_login_single_row_upsert_and_card_wiring() {
            tv.reduce({ type: "login", state: "form", providers: [
                { id: "opencode-go", label: "OpenCode Go", authed: false }
            ] })
            compare(tv.rowCount, 1)
            let row = tv.rowsModel.get(0)
            compare(row.kind, "login")
            compare(row.loginState, "form")
            verify(row.loginProvidersJson.indexOf("opencode-go") >= 0)
            tv.reduce({ type: "login", state: "code", provider: "opencode-go",
                userCode: "ABCD-1234", verificationUri: "https://console.opencode.ai/device",
                expiresAt: 123456 })
            compare(tv.rowCount, 1)
            row = tv.rowsModel.get(0)
            compare(row.loginState, "code")
            compare(row.loginProvider, "opencode-go")
            compare(row.loginUserCode, "ABCD-1234")
            compare(row.loginUri, "https://console.opencode.ai/device")
            compare(row.loginExpiresAt, 123456)
            verify(row.loginProvidersJson.indexOf("opencode-go") >= 0)
            tv.reduce({ type: "login", state: "error", provider: "opencode-go",
                error: "boom" })
            compare(tv.rowCount, 1)
            row = tv.rowsModel.get(0)
            compare(row.loginState, "error")
            compare(row.loginError, "boom")
            tv.reduce({ type: "login", state: "success", provider: "opencode-go",
                email: "dev@example.com", orgName: "Example Org" })
            compare(tv.rowCount, 1)
            row = tv.rowsModel.get(0)
            compare(row.loginState, "success")
            compare(row.loginEmail, "dev@example.com")
            compare(row.loginOrgName, "Example Org")
            tv.reduce({ type: "login", state: "cancelled", provider: "opencode-go" })
            compare(tv.rowCount, 1)
            compare(tv.rowsModel.get(0).loginState, "cancelled")
            tryVerify(function() { return findChild(tv, "loginCard") !== null })
            const card = findChild(tv, "loginCard")
            verify(card !== null, "LoginCard delegate 已挂载")
            compare(card.loginState, "cancelled")
            compare(card.loginProvider, "opencode-go")
        }

        function test_login_expired_reduction_and_card_state() {
            tv.reduce({ type: "login", state: "success", provider: "opencode-go",
                email: "dev@example.com", orgName: "Example Org" })
            tv.reduce({ type: "login", state: "expired", provider: "opencode-go" })
            compare(tv.rowCount, 1)
            let row = tv.rowsModel.get(0)
            compare(row.loginState, "expired")
            compare(row.loginProvider, "opencode-go")
            compare(row.loginError, "登录态已失效，请重新登录")
            compare(row.loginUserCode, "")
            compare(row.loginUri, "")
            compare(row.loginExpiresAt, 0)
            tryVerify(function() { return findChild(tv, "loginCard") !== null })
            const card = findChild(tv, "loginCard")
            verify(card !== null, "LoginCard delegate 已挂载")
            compare(card.loginState, "expired")
            compare(card.loginProvider, "opencode-go")
            tv.reduce({ type: "login", state: "expired", error: "token_revoked" })
            row = tv.rowsModel.get(0)
            compare(row.loginState, "expired")
            compare(row.loginProvider, "opencode-go")
            compare(row.loginError, "token_revoked")
        }
    }

    TestCase {
        name: "ComposerOpenCodeWiring"
        when: windowShown

        function init() {
            mockLink.calls = []
            mockLink.usageCalls = 0
            ThinkingPort.mockMode = true
            ThinkingPort.close()
        }

        function test_models_events_drive_lists_and_source_switch() {
            const comp = composerComp.createObject(root, { width: 680, opLink: mockLink })
            verify(comp !== null)
            mockLink.calls = []
            comp.requestModels()
            compare(mockLink.calls.join(","), "thinking,pi")
            // 真实 ThinkingPort 通路（opLink 仅方法面；mockLink 无 event 信号）：
            // ThinkingPort mock 夹具事件驱动 Composer 模型清单。
            ThinkingPort.requestModelsFor("thinking")
            ThinkingPort.requestModelsFor("pi")
            compare(comp.thinkingModels.length, 3)
            compare(comp.piModels.length, 3)
            compare(comp.modelSource, "thinking")
            compare(comp.currentModelName, "GLM-5.2")
            compare(comp.currentModelProvider, "opencode-go")
            // 定向 models 事件（来源跟随 / 手动钉住语义）经同一 ThinkingPort.event 通路。
            ThinkingPort.event("models", { source: "thinking", ok: true, items: [
                { provider: "opencode-go", id: "glm-5.2", name: "GLM-5.2", current: true },
                { provider: "opencode-go", id: "kimi-k3", name: "Kimi K3", current: false }
            ] })
            compare(comp.thinkingModels.length, 2)
            compare(comp.modelSource, "thinking")
            compare(comp.currentModelName, "GLM-5.2")
            ThinkingPort.event("models", { source: "pi", ok: true, items: [
                { provider: "bailian", id: "glm-5.4", name: "GLM-5.4", current: false },
                { provider: "anthropic", id: "claude-fable-5", name: "Claude Fable 5",
                  current: false }
            ] })
            compare(comp.piModels.length, 2)
            compare(comp.modelSource, "thinking")
            // 某源有 current:true 且用户未手动切源 → modelSource 跟随
            ThinkingPort.event("models", { source: "pi", ok: true, items: [
                { provider: "bailian", id: "glm-5.4", name: "GLM-5.4", current: true }
            ] })
            compare(comp.modelSource, "pi")
            compare(comp.currentModelName, "GLM-5.4")
            // 手动切源后钉住来源，不被 models 事件夺回
            comp.selectModelSource("thinking")
            compare(comp.modelSource, "thinking")
            compare(mockLink.calls[mockLink.calls.length - 1], "thinking")
            ThinkingPort.event("models", { source: "pi", ok: true, items: [
                { provider: "bailian", id: "glm-5.4", name: "GLM-5.4", current: true }
            ] })
            compare(comp.modelSource, "thinking")
            // model_switched 按路由键前缀切源并重新请求两源
            mockLink.calls = []
            ThinkingPort.event("model_switched", { from: "bailian/glm-5.4",
                to: "opencode-go/kimi-k3" })
            compare(comp.modelSource, "thinking")
            compare(mockLink.calls.join(","), "thinking,pi")
            mockLink.calls = []
            ThinkingPort.event("model_switched", { from: "opencode-go/kimi-k3",
                to: "anthropic/claude-fable-5" })
            compare(comp.modelSource, "pi")
            compare(mockLink.calls.join(","), "thinking,pi")
            // model_source 引导完成 → 只刷新 pi 源
            mockLink.calls = []
            ThinkingPort.event("model_source", { provider: "bailian" })
            compare(mockLink.calls.join(","), "pi")
            comp.destroy()
        }

        function test_usage_bubble_wiring_and_request_usage() {
            const comp = composerComp.createObject(root, { width: 680, opLink: mockLink })
            verify(comp !== null)
            mockLink.usageCalls = 0
            comp.thinkingModels = [
                { provider: "opencode-go", id: "glm-5.2", name: "GLM-5.2", current: true }
            ]
            comp.modelSource = "thinking"
            comp.hasContextUsage = true
            comp.contextUsed = 42000
            comp.contextWindowTokens = 200000
            comp.contextModel = "glm-5.2"
            comp.goUsageJson = JSON.stringify({
                rolling: { status: "ok", percent: 30 },
                weekly: { status: "ok", percent: 50 },
                monthly: { status: "ok", percent: 45 }
            })
            comp.openUsageBubble()
            verify(comp.usageBubbleOpen, "用量气泡开态")
            compare(mockLink.usageCalls, 1, "打开气泡即 requestUsage")
            const bubble = findChild(comp, "usageBubble")
            verify(bubble !== null, "UsageBubble 面板可达")
            verify(bubble.visible, "用量气泡可见")
            compare(bubble.contextUsed, 42000)
            compare(bubble.contextWindowTokens, 200000)
            compare(bubble.modelProvider, "opencode-go")
            verify(bubble.showGoUsage)
            comp.openModelPicker()
            verify(comp.modelPickerOpen)
            verify(!comp.usageBubbleOpen, "模型面板与用量气泡互斥")
            comp.closeModelPicker()
            comp.openUsageBubble()
            compare(mockLink.usageCalls, 2, "再次打开气泡 requestUsage")
            comp.requestUsageRefresh()
            compare(mockLink.usageCalls, 3, "刷新走 requestUsage")
            comp.closeUsageBubble()
            verify(!comp.usageBubbleOpen)
            comp.destroy()
        }
    }

    TestCase {
        name: "ThinkingPortMockOpenCode"
        when: windowShown

        function init() {
            ThinkingPort.mockMode = true
            ThinkingPort.close()
            root.portEvents = []
        }

        function test_models_fixtures_by_source() {
            ThinkingPort.requestModelsFor("thinking")
            ThinkingPort.requestModelsFor("pi")
            let thinking = null
            let pi = null
            for (let i = 0; i < root.portEvents.length; i++) {
                const e = root.portEvents[i]
                if (e.type !== "models")
                    continue
                if (e.payload.source === "thinking")
                    thinking = e
                else if (e.payload.source === "pi")
                    pi = e
            }
            verify(thinking !== null, "thinking models 事件到达")
            verify(pi !== null, "pi models 事件到达")
            compare(thinking.payload.ok, true)
            verify(thinking.payload.items.length >= 3)
            let current = null
            for (let i = 0; i < thinking.payload.items.length; i++) {
                const it = thinking.payload.items[i]
                verify(it.provider !== undefined && it.id !== undefined && it.name !== undefined)
                if (it.current === true)
                    current = it
            }
            verify(current !== null, "thinking 清单含 current:true 项")
            compare(current.provider, "opencode-go")
            compare(pi.payload.ok, true)
            verify(pi.payload.items.length >= 2)
        }

        function test_slash_login_intercept_and_login_flow_surface() {
            ThinkingPort.sendUser("/login", [])
            const form = root.findPortEvent("login", "form")
            verify(form !== null, "sendUser('/login') 转登录表单")
            compare(form.payload.providers.length, 2)
            let userRows = 0
            for (let i = 0; i < root.portEvents.length; i++) {
                if (root.portEvents[i].type === "user")
                    userRows++
            }
            compare(userRows, 0, "/login 不产生 user 行")
            ThinkingPort.loginSelect("opencode-go")
            const code = root.findPortEvent("login", "code")
            verify(code !== null)
            compare(code.payload.provider, "opencode-go")
            compare(code.payload.userCode, "ABCD-1234")
            verify(code.payload.verificationUri.indexOf("https://") === 0)
            verify(code.payload.expiresAt > Date.now())
            ThinkingPort.loginCancel()
            verify(root.findPortEvent("login", "cancelled") !== null)
            ThinkingPort.loginApiKey("opencode-go", "")
            const err = root.findPortEvent("login", "error")
            verify(err !== null)
            compare(err.payload.error, "empty_key")
            ThinkingPort.loginApiKey("opencode-go", "sk-mock")
            verify(root.findPortEvent("login", "success") !== null)
        }

        function test_usage_fixture_and_context_usage_on_open() {
            ThinkingPort.requestUsage()
            const usage = root.findPortEvent("opencode_usage")
            verify(usage !== null)
            compare(usage.payload.ok, true)
            compare(usage.payload.usage.rolling.percent, 30)
            compare(usage.payload.usage.weekly.percent, 50)
            compare(usage.payload.usage.monthly.percent, 45)
            verify(typeof usage.payload.usage.rolling.resetsAt === "string")
            ThinkingPort.open("mock-test", "")
            const ctx = root.findPortEvent("context_usage")
            verify(ctx !== null, "mock open 发 context_usage")
            compare(ctx.payload.used, 42000)
            compare(ctx.payload.window, 200000)
            compare(ctx.payload.model, "glm-5.2")
            ThinkingPort.close()
        }
    }
}