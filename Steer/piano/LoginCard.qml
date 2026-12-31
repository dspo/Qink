pragma ComponentBehavior: Bound
import QtQuick
import QtQml
import QtQuick.Controls.Basic
import Steer

// 登录卡（Composer 登录弹层的内容件）：pi-ai 登录流 over PianoLink 进程级 login.*。
//
// 流程：选 provider（PianoModelModel 行的 provider 连续段去重，带凭据徽标）→
// 选方式（oauth：provider.auth 含 oauth 才出；api_key：恒有，协议保证必有一条
// secret prompt）→ PianoLink.loginStart(provider, method) → 事件驱动：
//   loginNotify  info/progress → 状态行；auth_url → 链接 + 打开浏览器；
//                device_code → 大号 userCode + 验证 URI
//   loginPrompt  text|secret|select|manual_code → 内联表单，loginAnswer 应答
//   loginDone    终态 → finished(ok, error)
// 只认本卡发起流程的 loginId（activeLoginId 过滤——PianoLink 是进程级单例，
// 其它 sheet 的并行登录流事件不得串进来）。取消 → loginCancel + closeRequested。
// 成功后 PianoLink 已自动刷新模型目录，宿主关弹层即可。
//
// 视觉沿用旧卡语言（卡片底板归 Popover：本件只交付内容面——标题/表单/大号验证码/
// 状态行/按钮行全走 Theme token）。
Item {
    id: root

    // ---- 冻结 API ----
    property PianoModelModel models: null
    property string preselectProvider: ""
    signal closeRequested()
    // ok=true：登录完成（PianoLink 已刷新目录）；ok=false：message 带错误面
    signal finished(bool ok, string message)

    // ---- 流程状态 ----
    // 本卡流程的 loginId（空 = 未发起）；过滤 loginNotify/loginPrompt/loginDone
    property string activeLoginId: ""
    // 当前选择的 provider（"" = 未选，显 provider 列表）
    property string selectedProvider: ""
    // "choose" | "method" | "running"
    property string phase: "choose"
    // notify 面
    property string statusLine: ""
    property url authUrl: ""
    property string userCode: ""
    property url verificationUri: ""
    // prompt 面（loginPrompt 原词缓存）
    property string promptId: ""
    property string promptType: ""
    property string promptMessage: ""
    property string promptDefault: ""
    property list<var> promptOptions: []
    // 错误面（ok=false 终态落本地短态，宿主自行决定是否关弹层）
    property string errorLine: ""
    // 复制回执短态（1.5s 自清）
    property bool copied: false

    // provider 行投影（models 是 provider × models 展平、provider 连续段有序 →
    // 连续去重即得 provider 级行；无凭据 = 未登录，可发起登录）。revision 是目录
    // 变化的缓存序号（等行数 reset / dataChanged 不触发 count 之外依赖，投影靠它
    // 重算；Instantiator 先建连，delegate 已更新再投影）
    property int revision: 0
    // 可登录 Provider 清单（宿主注入：PianoLink.loginProviders，契约 §4
    // login.providers 应答）。非空时优先于从模型目录投影的 providers——未登录的
    // 内置 provider（如 opencode-go）不在模型目录里，但必须有登录入口
    property list<var> loginProviders: []
    // 空态诊断（宿主注入：目录为空 / 服务未就绪的原因一句话；空串 = 不显示）
    property string diagnosis: ""
    // provider 列表搜索词（列表长时出现搜索框）
    property string providerFilter: ""
    readonly property int providerListMax: 300

    readonly property list<var> providers: root.loginProviders.length > 0
        ? root.hostProviderRows()
        : (root.revision >= 0 ? root.collectProviders() : [])

    onModelsChanged: root.revision++

    Instantiator {
        id: modelRows
        model: root.models

        delegate: QtObject {
            required property string provider
            required property string providerName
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
    function providerRow(r) {
        return { id: r.provider, label: r.providerName !== "" ? r.providerName : r.provider,
            credentialType: r.credentialType, supportsOauth: r.supportsOauth }
    }

    function collectProviders() {
        const out = []
        for (let i = 0; i < modelRows.count; i++) {
            const r = modelRows.objectAt(i)
            const last = out.length > 0 ? out[out.length - 1] : null
            if (last === null || last.id !== r.provider)
                out.push(root.providerRow(r))
        }
        return out
    }
    // qmllint enable missing-property

    // 宿主 login.providers 原始行（{id, name, auth[], credential?}）→ 卡内行
    function authListOf(p) {
        return p.auth !== undefined && p.auth !== null ? p.auth : []
    }
    function hasOauth(auth) {
        for (let i = 0; i < auth.length; i++)
            if (String(auth[i]) === "oauth") return true
        return false
    }
    function credOf(p) {
        return p.credential !== undefined && p.credential !== null ? p.credential : {}
    }
    function hostRowOf(p) {
        const cred = root.credOf(p)
        return {
            id: String(p.id),
            label: String(p.name !== undefined && p.name !== "" ? p.name : p.id),
            credentialType: String(cred.type !== undefined ? cred.type : ""),
            supportsOauth: root.hasOauth(root.authListOf(p))
        }
    }
    function hostProviderRows() {
        const out = []
        const list = root.loginProviders
        for (let i = 0; i < list.length; i++)
            out.push(root.hostRowOf(list[i]))
        return out
    }
    // 搜索过滤（空串 = 全量；大小写不敏感命中 id 或显示名）
    function matchesProvider(row, needle) {
        return row.id.toLowerCase().indexOf(needle) >= 0
            || row.label.toLowerCase().indexOf(needle) >= 0
    }
    function filteredProviders() {
        const all = root.providers
        const needle = root.providerFilter.trim().toLowerCase()
        if (needle === "") return all
        const out = []
        for (let i = 0; i < all.length; i++)
            if (root.matchesProvider(all[i], needle)) out.push(all[i])
        return out
    }

    function providerLabelOf(id) {
        const list = root.providers
        for (let i = 0; i < list.length; i++) {
            if (list[i].id === id)
                return list[i].label
        }
        return id !== "" ? id : qsTr("Provider")
    }

    // https 链接才允许外开（验证 URI 由 provider 下发，scheme 白名单不设）
    function isSafeUri(url) {
        return String(url).indexOf("https://") === 0
    }

    Component.onCompleted: root.preselect(root.preselectProvider)

    // 宿主 openLogin(provider) 落点：预选 provider 直达方式选择
    function preselect(provider) {
        root.errorLine = ""
        root.selectedProvider = String(provider === undefined ? "" : provider)
        root.phase = root.selectedProvider !== "" ? "method" : "choose"
    }

    function chooseProvider(id) {
        root.errorLine = ""
        root.selectedProvider = id
        root.phase = "method"
    }

    function resetFlow() {
        root.statusLine = ""
        root.authUrl = ""
        root.userCode = ""
        root.verificationUri = ""
        root.errorLine = ""
        root.clearPrompt()
    }

    function startWith(method) {
        if (root.selectedProvider === "")
            return
        root.resetFlow()
        PianoLink.loginStart(root.selectedProvider, method)
        // loginId 从首个事件取（契约 §4：start 应答无 body，事件带 loginId）
        root.activeLoginId = "?pending"
        root.phase = "running"
    }

    // start 后首个 login.* 事件即认领本流程的 loginId（"?pending" 占位期）
    function acceptEvent(loginId) {
        if (root.activeLoginId === "?pending") {
            root.activeLoginId = loginId
            return true
        }
        return loginId === root.activeLoginId
    }

    function clearPrompt() {
        root.promptId = ""
        root.promptType = ""
        root.promptMessage = ""
        root.promptDefault = ""
        root.promptOptions = []
        promptField.text = ""
    }

    function submitPrompt() {
        if (root.activeLoginId === "" || root.promptId === "")
            return
        PianoLink.loginAnswer(root.activeLoginId, root.promptId, promptField.text)
        root.clearPrompt()
    }

    function cancelFlow() {
        if (root.activeLoginId !== "" && root.activeLoginId !== "?pending")
            PianoLink.loginCancel(root.activeLoginId)
        root.reset()
        root.closeRequested()
    }

    function reset() {
        root.activeLoginId = ""
        root.selectedProvider = ""
        root.phase = "choose"
        root.resetFlow()
    }

    // 失败落回方式选择短态（同 provider 重试少两步点击）并显示错误；成功交宿主关弹层
    function keepFailureFallback(ok, hadFlow, fallbackProvider, message) {
        if (ok || !hadFlow || fallbackProvider === "")
            return
        root.selectedProvider = fallbackProvider
        root.phase = "method"
        root.errorLine = message
    }

    function finish(ok, message) {
        const hadFlow = root.activeLoginId !== ""
        const fallbackProvider = root.selectedProvider !== "" ? root.selectedProvider : root.preselectProvider
        root.reset()
        root.finished(ok, ok ? "" : message)
        root.keepFailureFallback(ok, hadFlow, fallbackProvider, message)
    }

    function copyText(text) {
        clipEdit.text = text
        clipEdit.selectAll()
        clipEdit.copy()
        root.copied = true
        copyReset.restart()
    }

    onPreselectProviderChanged: root.preselect(root.preselectProvider)

    // ---- PianoLink 事件面（loginId 过滤；"manual_code" 等类型按 prompt 原词呈现）----
    Connections {
        target: PianoLink

        function onLoginNotify(loginId, type, message, url, userCode, verificationUri) {
            if (!root.acceptEvent(loginId))
                return
            root.applyNotify(type, message, url, userCode, verificationUri)
        }

        function onLoginPrompt(loginId, promptId, type, message, options, defaultValue) {
            if (!root.acceptEvent(loginId))
                return
            root.storePrompt(promptId, type, message, options, defaultValue)
        }

        function onLoginDone(loginId, ok, error) {
            if (!root.acceptEvent(loginId))
                return
            root.finish(ok, ok ? "" : (error !== "" ? error : qsTr("登录失败")))
        }

        function onCommandFailed(op, errorName, message) {
            // link 级 login.* op 失败（start/answer/cancel 面）：流程内才上抛
            if (root.activeLoginId === "" || op.indexOf("login") !== 0)
                return
            root.finish(false, errorName + " " + message)
        }
    }

    implicitWidth: 320
    implicitHeight: content.implicitHeight
    // 行高/输入框高由 TextMetrics 推导（14px 单字号 + padding；delegate 与固定行同源）
    TextMetrics {
        id: lineRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        text: "Ag\u767b\u5f55"
    }
    readonly property real lineHeight: Math.ceil(lineRuler.height)
    readonly property real searchFieldHeight: Math.max(32, lineHeight + 12)
    readonly property real providerRowHeight: Math.max(36, lineHeight + 16)
    readonly property real methodRowHeight: Math.max(32, lineHeight + 12)
    readonly property real optionRowHeight: Math.max(30, lineHeight + 10)

    Accessible.role: Accessible.Grouping
    Accessible.name: qsTr("登录 Provider")

    TextEdit {
        id: clipEdit
        visible: false
        width: 0
        height: 0
    }

    Timer {
        id: copyReset
        interval: 1500
        onTriggered: root.copied = false
    }

    Column {
        id: content
        width: parent.width
        spacing: Theme.space3

        // ---- choose：provider 列表（可搜索/滚动；凭据徽标，无凭据即可发起登录）----
        Column {
            id: formBlock
            objectName: "loginFormBlock"
            visible: root.phase === "choose"
            width: parent.width
            spacing: Theme.space2

            Text {
                text: qsTr("登录 Provider")
                color: Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                textFormat: Text.PlainText
            }

            TextField {
                id: provSearch
                objectName: "loginProviderSearch"
                visible: root.providers.length > 6
                width: parent.width
                height: root.searchFieldHeight
                placeholderText: qsTr("搜索 Provider")
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightRegular
                Accessible.role: Accessible.EditableText
                Accessible.name: qsTr("搜索 Provider")
                onTextChanged: root.providerFilter = text
                background: Rectangle {
                    color: Theme.inset
                    radius: Theme.radiusControl
                    border.color: provSearch.activeFocus ? Theme.primary : Theme.borderColor
                }
            }

            ScrollView {
                id: provScroll
                objectName: "loginProviderScroll"
                visible: root.providers.length > 0
                width: parent.width
                height: Math.min(provList.implicitHeight, root.providerListMax)
                contentWidth: availableWidth
                clip: true
                ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
                ScrollBar.vertical.policy: provList.implicitHeight > root.providerListMax
                    ? ScrollBar.AsNeeded : ScrollBar.AlwaysOff

                Column {
                    id: provList
                    width: provScroll.availableWidth
                    spacing: Theme.space2

                    Repeater {
                        model: root.filteredProviders()

                        Rectangle {
                            id: provRow
                            required property var modelData

                            objectName: "loginProvider_" + String(provRow.modelData.id)
                            width: parent.width
                            height: root.providerRowHeight
                            radius: Theme.radiusControl
                            color: provMouse.containsMouse ? Theme.hover : Theme.hoverOff
                            border.width: 1
                            border.color: Theme.borderColor

                            Text {
                                id: provLabel
                                anchors {
                                    left: parent.left
                                    leftMargin: 12
                                    right: provStatus.left
                                    rightMargin: 8
                                    verticalCenter: parent.verticalCenter
                                }
                                text: String(provRow.modelData.label)
                                color: Theme.foreground
                                font.family: PianoTokens.sans
                                font.pixelSize: Theme.uiLg
                                font.weight: Theme.weightSemibold
                                textFormat: Text.PlainText
                                elide: Text.ElideRight
                            }
                            Text {
                                id: provStatus
                                objectName: "loginProviderStatus_" + String(provRow.modelData.id)
                                anchors {
                                    right: parent.right
                                    rightMargin: 12
                                    verticalCenter: parent.verticalCenter
                                }
                                text: provRow.modelData.credentialType === ""
                                      ? qsTr("未登录") : provRow.modelData.credentialType
                                color: provRow.modelData.credentialType === ""
                                      ? Theme.warn : Theme.up
                                font.family: PianoTokens.sans
                                font.pixelSize: Theme.uiLg
                                textFormat: Text.PlainText
                            }
                            MouseArea {
                                id: provMouse
                                anchors.fill: parent
                                hoverEnabled: true
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.chooseProvider(String(provRow.modelData.id))
                            }
                            Accessible.role: Accessible.Button
                            Accessible.name: provLabel.text + " " + provStatus.text
                            Accessible.onPressAction: root.chooseProvider(String(provRow.modelData.id))
                        }
                    }
                }
            }

            Text {
                visible: root.providers.length > 0 && root.filteredProviders().length === 0
                width: parent.width
                text: qsTr("没有匹配的 Provider")
                color: Theme.mutedForeground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }

            Text {
                visible: root.providers.length === 0
                width: parent.width
                text: root.diagnosis !== ""
                      ? root.diagnosis
                      : qsTr("没有可登录的 Provider——模型目录尚未就位。")
                color: Theme.mutedForeground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }
        }

        // ---- method：登录方式（oauth 按 provider.auth 出现；api_key 恒有）----
        Column {
            id: methodBlock
            objectName: "loginMethodBlock"
            visible: root.phase === "method"
            width: parent.width
            spacing: Theme.space2

            Text {
                text: qsTr("登录 %1").arg(root.providerLabelOf(root.selectedProvider))
                color: Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                textFormat: Text.PlainText
            }

            Repeater {
                model: root.methodRows()

                Rectangle {
                    id: methodRow
                    required property var modelData

                    objectName: "loginMethod_" + String(methodRow.modelData.id)
                    width: parent.width
                    height: root.methodRowHeight
                    radius: Theme.radiusControl
                    color: methodMouse.containsMouse ? Theme.hover : Theme.hoverOff
                    border.width: 1
                    border.color: Theme.borderColor

                    Text {
                        anchors {
                            left: parent.left
                            leftMargin: 12
                            right: parent.right
                            rightMargin: 12
                            verticalCenter: parent.verticalCenter
                        }
                        text: String(methodRow.modelData.label)
                        color: Theme.foreground
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiLg
                        textFormat: Text.PlainText
                        elide: Text.ElideRight
                    }
                    MouseArea {
                        id: methodMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.startWith(String(methodRow.modelData.id))
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: String(methodRow.modelData.label)
                    Accessible.onPressAction: root.startWith(String(methodRow.modelData.id))
                }
            }

            Row {
                spacing: Theme.space3

                ActionButton {
                    labelFontFamily: PianoTokens.sans
                    labelFontSize: Theme.uiLg
                    labelFontWeight: Theme.weightMedium
                    objectName: "loginBackButton"
                    label: qsTr("返回")
                    onActivated: root.phase = "choose"
                }
            }
        }

        // ---- running：notify / prompt / 终态前状态面 ----
        Column {
            id: runBlock
            objectName: "loginRunBlock"
            visible: root.phase === "running"
            width: parent.width
            spacing: Theme.space3

            Text {
                text: qsTr("登录 %1").arg(root.providerLabelOf(root.selectedProvider))
                color: Theme.foreground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                textFormat: Text.PlainText
            }

            // auth_url：链接 + 打开浏览器（https 才放行外开）
            Column {
                objectName: "loginAuthUrlBlock"
                visible: root.authUrl !== ""
                width: parent.width
                spacing: Theme.space2

                Text {
                    objectName: "loginVerificationUri"
                    width: parent.width
                    text: String(root.authUrl)
                    color: Theme.info
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                    wrapMode: Text.WrapAnywhere
                }
                ActionButton {
                    labelFontFamily: PianoTokens.sans
                    labelFontSize: Theme.uiLg
                    labelFontWeight: Theme.weightMedium
                    objectName: "loginOpenUriButton"
                    label: qsTr("在浏览器中打开")
                    primary: true
                    enabled: root.isSafeUri(root.authUrl)
                    onActivated: Qt.openUrlExternally(root.authUrl)
                }
            }

            // device_code：大号 userCode + 复制 + 验证 URI
            Column {
                objectName: "loginDeviceCodeBlock"
                visible: root.userCode !== ""
                width: parent.width
                spacing: Theme.space2

                Rectangle {
                    width: parent.width
                    height: codeText.implicitHeight + 20
                    radius: Theme.radiusControl
                    color: Theme.inset
                    border.width: 1
                    border.color: Theme.borderColor

                    Text {
                        id: codeText
                        objectName: "loginUserCodeText"
                        anchors.centerIn: parent
                        text: root.userCode
                        color: Theme.foreground
                        font.family: PianoTokens.mono
                        font.pixelSize: Theme.uiLg
                        font.weight: Theme.weightSemibold
                        textFormat: Text.PlainText
                    }
                    ActionButton {
                        labelFontFamily: PianoTokens.sans
                        labelFontSize: Theme.uiLg
                        labelFontWeight: Theme.weightMedium
                        objectName: "loginCopyCodeButton"
                        anchors {
                            right: parent.right
                            rightMargin: 8
                            verticalCenter: parent.verticalCenter
                        }
                        label: root.copied ? qsTr("已复制") : qsTr("复制")
                        onActivated: {
                            if (root.userCode !== "")
                                root.copyText(root.userCode)
                        }
                    }
                }
                Text {
                    objectName: "loginDeviceUri"
                    width: parent.width
                    visible: root.verificationUri !== ""
                    text: String(root.verificationUri)
                    color: Theme.mutedForeground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                    wrapMode: Text.WrapAnywhere
                }
                ActionButton {
                    labelFontFamily: PianoTokens.sans
                    labelFontSize: Theme.uiLg
                    labelFontWeight: Theme.weightMedium
                    objectName: "loginOpenDeviceUriButton"
                    visible: root.verificationUri !== ""
                    label: qsTr("在浏览器中打开")
                    enabled: root.isSafeUri(root.verificationUri)
                    onActivated: Qt.openUrlExternally(root.verificationUri)
                }
            }

            // prompt：text / secret 输入；select 选项按钮（manual_code 同 text 呈现）
            Column {
                id: promptBlock
                objectName: "loginPromptBlock"
                visible: root.promptId !== ""
                width: parent.width
                spacing: Theme.space2

                Text {
                    width: parent.width
                    text: root.promptMessage !== "" ? root.promptMessage : qsTr("请输入以继续")
                    color: Theme.mutedForeground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                    wrapMode: Text.WordWrap
                }
                Row {
                    visible: root.promptType !== "select"
                    width: parent.width
                    spacing: Theme.space2

                    TextField {
                        id: promptField
                        objectName: "loginPromptField"
                        width: parent.width - promptSubmit.width - parent.spacing
                        placeholderText: root.promptType === "secret" ? qsTr("粘贴密钥")
                            : qsTr("输入")
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiLg
                        echoMode: root.promptType === "secret" ? TextInput.Password : TextInput.Normal
                        Accessible.role: Accessible.EditableText
                        Accessible.name: root.promptMessage
                        background: Rectangle {
                            color: Theme.inset
                            radius: Theme.radiusControl
                            border.color: promptField.activeFocus ? Theme.primary : Theme.borderColor
                        }
                        Keys.onReturnPressed: root.submitPrompt()
                        Keys.onEnterPressed: root.submitPrompt()
                    }
                    ActionButton {
                        id: promptSubmit
                        labelFontFamily: PianoTokens.sans
                        labelFontSize: Theme.uiLg
                        labelFontWeight: Theme.weightMedium
                        objectName: "loginPromptSubmit"
                        anchors.verticalCenter: parent.verticalCenter
                        label: qsTr("提交")
                        primary: true
                        onActivated: root.submitPrompt()
                    }
                }
                Repeater {
                    model: root.promptType === "select" ? root.promptOptions : []

                    Rectangle {
                        id: optionRow
                        required property var modelData
                        required property int index

                        objectName: "loginPromptOption_" + index
                        width: promptBlock.width
                        height: root.optionRowHeight
                        radius: Theme.radiusControl
                        color: optionMouse.containsMouse ? Theme.hover : Theme.hoverOff
                        border.width: 1
                        border.color: Theme.borderColor

                        Text {
                            anchors {
                                left: parent.left
                                leftMargin: 12
                                right: parent.right
                                rightMargin: 12
                                verticalCenter: parent.verticalCenter
                            }
                            text: root.optionLabel(optionRow.modelData)
                            color: Theme.foreground
                            font.family: PianoTokens.sans
                            font.pixelSize: Theme.uiLg
                            textFormat: Text.PlainText
                            elide: Text.ElideRight
                        }
                        MouseArea {
                            id: optionMouse
                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: Qt.PointingHandCursor
                            onClicked: {
                                PianoLink.loginAnswer(root.activeLoginId, root.promptId,
                                    root.optionValue(optionRow.modelData))
                                root.clearPrompt()
                            }
                        }
                        Accessible.role: Accessible.Button
                        Accessible.name: root.optionLabel(optionRow.modelData)
                    }
                }
            }

            // 状态行（info / progress）
            Text {
                objectName: "loginStatusLine"
                visible: root.statusLine !== ""
                width: parent.width
                text: root.statusLine
                color: Theme.mutedForeground
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }

            Row {
                spacing: Theme.space3

                PixelSpinner {
                    variant: "waiting"
                    size: 12
                    running: true
                    anchors.verticalCenter: parent.verticalCenter
                }
                Text {
                    text: qsTr("等待 provider 授权中…")
                    color: Theme.mutedForeground
                    font.family: PianoTokens.sans
                    font.pixelSize: Theme.uiLg
                    textFormat: Text.PlainText
                    anchors.verticalCenter: parent.verticalCenter
                }
                ActionButton {
                    labelFontFamily: PianoTokens.sans
                    labelFontSize: Theme.uiLg
                    labelFontWeight: Theme.weightMedium
                    objectName: "loginCancelButton"
                    label: qsTr("取消")
                    anchors.verticalCenter: parent.verticalCenter
                    onActivated: root.cancelFlow()
                }
            }
        }

        // 错误行（link 级失败 / 终态失败短态；各 phase 通用）
        Text {
            objectName: "loginErrorText"
            visible: root.errorLine !== ""
            width: parent.width
            text: root.errorLine
            color: Theme.destructive
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiLg
            textFormat: Text.PlainText
            wrapMode: Text.WordWrap
        }
    }

    // notify 分支（pi-ai 原词映射）：auth_url → 链接面；device_code → 验证码面；
    // info/progress → 状态行
    function applyNotify(type, message, url, userCode, verificationUri) {
        if (type === "auth_url") { root.authUrl = url; return }
        if (type === "device_code") { root.userCode = userCode; root.verificationUri = verificationUri; return }
        root.statusLine = message
    }

    // login.prompt 原词落卡（prompt 表单就位并持焦）
    function storePrompt(promptId, type, message, options, defaultValue) {
        root.promptId = promptId
        root.promptType = type
        root.promptMessage = message
        root.promptDefault = defaultValue
        root.promptOptions = Array.from(options)
        promptField.text = defaultValue
        promptField.forceActiveFocus()
    }

    function optionLabel(option) {
        return String(option !== null && option !== undefined && option.label !== undefined
            ? option.label : option)
    }

    function optionValue(option) {
        return String(option !== null && option !== undefined && option.value !== undefined
            ? option.value : option)
    }

    function selectedProviderSupportsOauth() {
        const list = root.providers
        for (let i = 0; i < list.length; i++) {
            if (list[i].id === root.selectedProvider)
                return list[i].supportsOauth
        }
        return false
    }

    function methodRows() {
        const rows = [{ id: "api_key", label: qsTr("API Key 登录") }]
        if (root.selectedProviderSupportsOauth())
            rows.unshift({ id: "oauth", label: qsTr("OAuth 浏览器登录") })
        return rows
    }
}
