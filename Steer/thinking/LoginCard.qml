pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer

// 登录卡（对话区表单）：OpenCode device flow 四态（form / code / success / error）
// + 取消短态 / 登录态失效（expired），另提供 API Key 登录入口。行字段由 TranscriptView 的 login delegate
// 以 typed 属性直接注入（避免 property var 快照）；动作以信号上抛，宿主接
// ThinkingPort.loginSelect / loginApiKey / loginCancel。
Rectangle {
    id: root

    // ---- 冻结 API（typed 行字段注入面）----
    property string loginState: ""
    property string loginProvider: ""
    property string loginProvidersJson: ""
    property string loginUserCode: ""
    property string loginUri: ""
    property real loginExpiresAt: 0
    property string loginEmail: ""
    property string loginOrgName: ""
    property string loginError: ""

    signal providerSelect(string provider)
    signal apiKeySubmitted(string provider, string key)
    signal cancelRequested()
    // 验证码复制（宿主接 ThinkingPort.copyToClipboard；短态回执由本卡自持）
    signal codeCopyRequested(string code)

    // 复制回执短态（1.5s 自清； QTimer parent 归 root 免 GC）
    property bool codeCopied: false
    property Timer codeCopiedTimer: Timer {
        interval: 1500
        onTriggered: root.codeCopied = false
    }

    // API Key 登录入口：当前展开的 provider（空 = 未展开）
    property string apiKeyProvider: ""
    // 测试探针：通过校验后才递增的打开次数
    property int _openAttempts: 0

    readonly property list<var> providers: {
        if (root.loginProvidersJson === "")
            return []
        try {
            const parsed = JSON.parse(root.loginProvidersJson)
            return Array.isArray(parsed) ? parsed : []
        } catch (e) {
            return []
        }
    }
    readonly property string providerLabel: {
        const list = root.providers
        for (let i = 0; i < list.length; i++) {
            const p = list[i]
            if (String(p.id || "") === root.loginProvider)
                return String(p.label || p.id || root.loginProvider)
        }
        return root.loginProvider !== "" ? root.loginProvider : qsTr("Provider")
    }
    readonly property string accountLine: {
        const parts = []
        if (root.loginEmail !== "") parts.push(root.loginEmail)
        if (root.loginOrgName !== "") parts.push(root.loginOrgName)
        return parts.join(" @ ")
    }
    readonly property string retryProvider: root.loginProvider !== ""
        ? root.loginProvider
        : (root.providers.length > 0 ? String(root.providers[0].id || "") : "")
    readonly property string apiKeyTarget: root.apiKeyProvider !== ""
        ? root.apiKeyProvider
        : (root.providers.length > 0 ? String(root.providers[0].id || "") : "opencode-go")
    readonly property bool uriAllowed: root.isSafeUri(root.loginUri)

    function providerStatusText(p) {
        if (p === null || p === undefined || p.authed !== true)
            return qsTr("未登录")
        const detail = [p.email || "", p.orgName || ""].filter((s) => String(s) !== "")
        return detail.length > 0 ? qsTr("已登录（%1）").arg(detail.join(" @ ")) : qsTr("已登录")
    }

    function isSafeUri(url) {
        const text = String(url || "")
        if (!/^https:\/\//i.test(text))
            return false
        const host = text.replace(/^https:\/\//i, "").split(/[/?#:]/)[0].toLowerCase()
        return host === "console.opencode.ai" || host === "opencode.ai"
            || host === "localhost" || host === "127.0.0.1"
    }

    function openVerificationUri() {
        if (!root.uriAllowed)
            return
        root._openAttempts++
        Qt.openUrlExternally(root.loginUri)
    }

    function submitApiKey() {
        root.apiKeySubmitted(root.apiKeyTarget, apiKeyField.text)
    }

    function resetForReuse() {
        root.apiKeyProvider = ""
        apiKeyField.text = ""
    }

    onLoginStateChanged: root.resetForReuse()

    implicitWidth: 400
    implicitHeight: content.implicitHeight + 24
    radius: Theme.radiusCard
    color: Theme.card
    border.width: 1
    border.color: root.loginState === "success" ? Theme.up
        : root.loginState === "error" || root.loginState === "expired"
            ? Theme.destructive : Theme.borderColor

    Accessible.role: Accessible.Grouping
    Accessible.name: qsTr("登录 Provider")

    Column {
        id: content
        x: 12
        y: 12
        width: parent.width - 24
        spacing: Theme.space4

        // ---- form：provider 列表（点击行发起 device flow；右侧 API Key 入口）----
        Column {
            id: formBlock
            objectName: "loginFormBlock"
            visible: root.loginState === "form"
            width: parent.width
            spacing: Theme.space3

            Text {
                text: qsTr("登录 Provider")
                color: Theme.foreground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.uiSize
                font.weight: ThinkTokens.semibold
                textFormat: Text.PlainText
            }

            Repeater {
                model: root.providers

                Rectangle {
                    id: provRow
                    required property var modelData
                    objectName: "loginProvider_" + String(provRow.modelData.id || "")
                    width: parent.width
                    height: 40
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
                        text: String(provRow.modelData.label || provRow.modelData.id || "")
                        color: Theme.foreground
                        font.family: ThinkTokens.sans
                        font.pixelSize: ThinkTokens.uiSize
                        font.weight: ThinkTokens.semibold
                        textFormat: Text.PlainText
                        elide: Text.ElideRight
                    }
                    Text {
                        id: provStatus
                        objectName: "loginProviderStatus_" + String(provRow.modelData.id || "")
                        anchors {
                            right: apiKeyBtn.left
                            rightMargin: 8
                            verticalCenter: parent.verticalCenter
                        }
                        text: root.providerStatusText(provRow.modelData)
                        color: provRow.modelData.authed === true ? Theme.up : Theme.mutedForeground
                        font.family: ThinkTokens.sans
                        font.pixelSize: ThinkTokens.xsSize
                        textFormat: Text.PlainText
                    }
                    ActionButton {
                        labelFontFamily: ThinkTokens.sans
                        labelFontSize: ThinkTokens.smSize
                        labelFontWeight: ThinkTokens.medium
                        id: apiKeyBtn
                        objectName: "loginApiKeyButton_" + String(provRow.modelData.id || "")
                        anchors {
                            right: parent.right
                            rightMargin: 8
                            verticalCenter: parent.verticalCenter
                        }
                        label: qsTr("API Key")
                        onActivated: {
                            root.apiKeyProvider = String(provRow.modelData.id || "")
                            apiKeyField.forceActiveFocus()
                        }
                    }
                    MouseArea {
                        id: provMouse
                        anchors {
                            left: parent.left
                            right: apiKeyBtn.left
                            top: parent.top
                            bottom: parent.bottom
                        }
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.providerSelect(String(provRow.modelData.id || ""))
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: provLabel.text + " " + provStatus.text
                }
            }

            Text {
                visible: root.providers.length === 0
                width: parent.width
                text: qsTr("没有可登录的 Provider")
                color: Theme.mutedForeground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }

            // API Key 登录区（点 provider 行右侧「API Key」展开）
            Column {
                objectName: "loginApiKeySection"
                visible: root.apiKeyProvider !== ""
                width: parent.width
                spacing: Theme.space2

                Text {
                    width: parent.width
                    text: qsTr("用 API Key 登录 %1").arg(root.apiKeyProvider)
                    color: Theme.mutedForeground
                    font.family: ThinkTokens.sans
                    font.pixelSize: ThinkTokens.xsSize
                    textFormat: Text.PlainText
                }
                Item {
                    width: parent.width
                    height: 32

                    TextField {
                        id: apiKeyField
                        objectName: "loginApiKeyField"
                        width: parent.width - apiKeySubmit.width - Theme.space2
                        height: parent.height
                        placeholderText: qsTr("粘贴 API Key")
                        font.family: ThinkTokens.sans
                        font.pixelSize: ThinkTokens.smSize
                        echoMode: TextInput.Password
                        Accessible.role: Accessible.EditableText
                        Accessible.name: qsTr("API Key")
                        background: Rectangle {
                            color: Theme.inset
                            radius: Theme.radiusControl
                            border.color: apiKeyField.activeFocus ? Theme.primary : Theme.borderColor
                        }
                    }
                    ActionButton {
                        labelFontFamily: ThinkTokens.sans
                        labelFontSize: ThinkTokens.smSize
                        labelFontWeight: ThinkTokens.medium
                        id: apiKeySubmit
                        objectName: "loginApiKeySubmit"
                        anchors {
                            right: parent.right
                            verticalCenter: parent.verticalCenter
                        }
                        label: qsTr("登录")
                        primary: true
                        onActivated: root.submitApiKey()
                    }
                }
            }
        }

        // ---- code：说明 + 大号 userCode + 验证 URL + 打开浏览器 + 取消 ----
        Column {
            id: codeBlock
            objectName: "loginCodeBlock"
            visible: root.loginState === "code"
            width: parent.width
            spacing: Theme.space3

            Text {
                text: qsTr("登录 %1").arg(root.providerLabel)
                color: Theme.foreground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.uiSize
                font.weight: ThinkTokens.semibold
                textFormat: Text.PlainText
            }
            Text {
                width: parent.width
                text: qsTr("在浏览器打开以下链接，输入验证码完成登录：")
                color: Theme.mutedForeground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }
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
                    text: root.loginUserCode
                    color: Theme.foreground
                    font.family: ThinkTokens.mono
                    font.pixelSize: ThinkTokens.bodySize * 2
                    font.weight: ThinkTokens.semibold
                    textFormat: Text.PlainText
                }
                ActionButton {
                    labelFontFamily: ThinkTokens.sans
                    labelFontSize: ThinkTokens.smSize
                    labelFontWeight: ThinkTokens.medium
                    id: codeCopyButton
                    objectName: "loginCopyCodeButton"
                    anchors {
                        right: parent.right
                        rightMargin: 8
                        verticalCenter: parent.verticalCenter
                    }
                    label: root.codeCopied ? qsTr("已复制") : qsTr("复制")
                    onActivated: {
                        if (root.loginUserCode === "")
                            return
                        root.codeCopied = true
                        root.codeCopiedTimer.restart()
                        root.codeCopyRequested(root.loginUserCode)
                    }
                    Accessible.role: Accessible.Button
                    Accessible.name: label
                }
            }
            Text {
                id: uriText
                objectName: "loginVerificationUri"
                width: parent.width
                visible: root.loginUri !== ""
                text: root.loginUri
                color: Theme.info
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                textFormat: Text.PlainText
                wrapMode: Text.WrapAnywhere
            }
            Text {
                objectName: "loginUriInvalid"
                visible: root.loginUri !== "" && !root.uriAllowed
                width: parent.width
                text: qsTr("验证链接不可打开（仅允许 OpenCode 官方 https 链接）")
                color: Theme.destructive
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.xsSize
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }
            Row {
                spacing: Theme.space3

                ActionButton {
                    labelFontFamily: ThinkTokens.sans
                    labelFontSize: ThinkTokens.smSize
                    labelFontWeight: ThinkTokens.medium
                    objectName: "loginOpenUriButton"
                    label: qsTr("打开浏览器")
                    primary: true
                    enabled: root.uriAllowed
                    onActivated: root.openVerificationUri()
                }
                ActionButton {
                    labelFontFamily: ThinkTokens.sans
                    labelFontSize: ThinkTokens.smSize
                    labelFontWeight: ThinkTokens.medium
                    objectName: "loginCancelButton"
                    label: qsTr("取消")
                    onActivated: root.cancelRequested()
                }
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
                    text: qsTr("等待浏览器授权中…")
                    color: Theme.mutedForeground
                    font.family: ThinkTokens.sans
                    font.pixelSize: ThinkTokens.smSize
                    textFormat: Text.PlainText
                    anchors.verticalCenter: parent.verticalCenter
                }
            }
        }

        // ---- success：✓ + label + email @ orgName ----
        Row {
            id: successBlock
            objectName: "loginSuccessBlock"
            visible: root.loginState === "success"
            width: parent.width
            spacing: Theme.space3

            Text {
                text: "✓"
                color: Theme.up
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.bodySize
                font.weight: ThinkTokens.semibold
                textFormat: Text.PlainText
                anchors.verticalCenter: parent.verticalCenter
            }
            Column {
                width: parent.width - 36
                spacing: Theme.space1
                anchors.verticalCenter: parent.verticalCenter

                Text {
                    text: root.providerLabel
                    color: Theme.foreground
                    font.family: ThinkTokens.sans
                    font.pixelSize: ThinkTokens.uiSize
                    font.weight: ThinkTokens.semibold
                    textFormat: Text.PlainText
                }
                Text {
                    objectName: "loginSuccessAccount"
                    visible: root.accountLine !== ""
                    width: parent.width
                    text: root.accountLine
                    color: Theme.mutedForeground
                    font.family: ThinkTokens.sans
                    font.pixelSize: ThinkTokens.smSize
                    textFormat: Text.PlainText
                    elide: Text.ElideRight
                }
            }
        }

        // ---- error：错误文本 + 重试 ----
        Column {
            id: errorBlock
            objectName: "loginErrorBlock"
            visible: root.loginState === "error"
            width: parent.width
            spacing: Theme.space3

            Text {
                text: qsTr("登录失败")
                color: Theme.destructive
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.uiSize
                font.weight: ThinkTokens.semibold
                textFormat: Text.PlainText
            }
            Text {
                objectName: "loginErrorText"
                width: parent.width
                text: root.loginError
                color: Theme.mutedForeground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }
            ActionButton {
                labelFontFamily: ThinkTokens.sans
                labelFontSize: ThinkTokens.smSize
                labelFontWeight: ThinkTokens.medium
                objectName: "loginRetryButton"
                label: qsTr("重试")
                primary: true
                onActivated: {
                    if (root.retryProvider !== "")
                        root.providerSelect(root.retryProvider)
                }
            }
        }

        // ---- expired：登录态失效提示 + 重新登录 ----
        Column {
            id: expiredBlock
            objectName: "loginExpiredBlock"
            visible: root.loginState === "expired"
            width: parent.width
            spacing: Theme.space3

            Text {
                text: qsTr("登录态已失效")
                color: Theme.destructive
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.uiSize
                font.weight: ThinkTokens.semibold
                textFormat: Text.PlainText
            }
            Text {
                objectName: "loginExpiredText"
                width: parent.width
                text: root.loginError !== "" ? root.loginError
                    : qsTr("登录态已失效，请重新登录")
                color: Theme.mutedForeground
                font.family: ThinkTokens.sans
                font.pixelSize: ThinkTokens.smSize
                textFormat: Text.PlainText
                wrapMode: Text.WordWrap
            }
            ActionButton {
                labelFontFamily: ThinkTokens.sans
                labelFontSize: ThinkTokens.smSize
                labelFontWeight: ThinkTokens.medium
                objectName: "loginReloginButton"
                label: qsTr("重新登录")
                primary: true
                onActivated: root.providerSelect(root.loginProvider !== ""
                    ? root.loginProvider : "opencode-go")
            }
        }

        // ---- cancelled：非阻塞短提示 ----
        Text {
            id: cancelledBlock
            objectName: "loginCancelledBlock"
            visible: root.loginState === "cancelled"
            width: parent.width
            text: qsTr("已取消登录")
            color: Theme.faint
            font.family: ThinkTokens.sans
            font.pixelSize: ThinkTokens.smSize
            textFormat: Text.PlainText
        }
    }
}
