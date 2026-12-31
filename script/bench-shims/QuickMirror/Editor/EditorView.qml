import QtQuick

// 台架垫片（qml 直跑 / qmltestrunner 专用，不入应用模块）：
// QuickMirror.Editor 是 C++ QML 模块（EditorView 场景图编辑器），qml 工具
// 载不了 C++ 插件；这里以「包一个 TextEdit 的 FocusScope」同签名垫片占位，
// 让 EditorInput / Composer / 测试可实例化并走通键道/锚定/主题/文本契约。
// 真件由 quickmirror_editor_test 与 Steer 自检覆盖。
FocusScope {
    id: shim

    // ---- 属性契约（EditorInput 消费面）----
    property alias text: te.text
    // 逻辑光标（含 preedit 偏移；对齐真件「doc 含 preedit」口径）
    property int cursorPosition: 0
    property alias cursorRectangle: te.cursorRectangle
    property alias lineCount: te.lineCount
    property alias readOnly: te.readOnly
    property alias contentHeight: te.contentHeight
    property alias selectionStart: te.selectionStart
    property alias selectionEnd: te.selectionEnd
    property string fontFamily: ""
    property int fontSize: 14
    property real lineHeight: 1.5
    property bool gutterVisible: false
    property bool syntaxHighlightingEnabled: false
    property bool autoCloseEnabled: false
    // 键位过滤器（EditorInput 绑定注入）：function(event)->bool
    property var keyHandler: null
    // 鼠标按下过滤器（真件 EditorView.mouseHandler 同口径）：function(event)->bool
    property var mouseHandler: null
    // 光标闪烁开关（真件 EditorView.cursorBlinkEnabled；垫片转发 TextEdit.cursorVisible 控制）
    property bool cursorBlinkEnabled: true

    // 合成 preedit：不写入 te.text（text 口径剔除 preedit），liveText 在提交光标处
    // 插入 preedit（含 preedit 的 live 文档口径）；composing 置位。
    property string _syntheticPreedit: ""
    property bool _syntheticComposing: false
    property bool _updatingCursor: false
    readonly property string liveText: {
        const base = te.text
        if (!_syntheticComposing || _syntheticPreedit === "") return base
        const pos = Math.max(0, Math.min(base.length, te.cursorPosition))
        return base.slice(0, pos) + _syntheticPreedit + base.slice(pos)
    }
    // 软换行视觉行数（TextEdit.lineCount 布局行数近似；真件由引擎折算）
    readonly property int displayLineCount: te.lineCount

    readonly property bool composing: _syntheticComposing || te.inputMethodComposing
    readonly property bool inputMethodComposing: composing

    function syncCursorFromTe() {
        if (shim._updatingCursor) return
        const offset = shim.composing ? shim._syntheticPreedit.length : 0
        const next = Math.min(shim.liveText.length,
                              te.cursorPosition + offset)
        shim._updatingCursor = true
        shim.cursorPosition = next
        shim._updatingCursor = false
    }
    onCursorPositionChanged: {
        if (shim._updatingCursor) return
        if (shim.composing) return
        const target = Math.max(0, Math.min(te.length, shim.cursorPosition))
        if (te.cursorPosition !== target) {
            shim._updatingCursor = true
            te.cursorPosition = target
            shim._updatingCursor = false
        }
    }
    onComposingChanged: shim.syncCursorFromTe()

    TextEdit {
        id: te
        anchors.fill: parent
        focus: true
        activeFocusOnTab: true
        cursorVisible: shim.cursorBlinkEnabled
        wrapMode: TextEdit.Wrap
        color: "#1f2328"
        selectionColor: "#88888888"
        font.family: shim.fontFamily
        font.pixelSize: shim.fontSize
        topPadding: 0
        leftPadding: 0
        rightPadding: 0
        bottomPadding: 0

        Keys.priority: Keys.BeforeItem
        Keys.onPressed: (event) => {
            if (shim.composing) {
                // 组合态按键归引擎/候选窗：Return/Tab 不落入 TextEdit 换行/插入
                if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter
                        || event.key === Qt.Key_Tab)
                    event.accepted = true
                return
            }
            if (shim.keyHandler !== null && shim.keyHandler(event)) {
                event.accepted = true
                return
            }
            if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
                if (event.modifiers & Qt.ShiftModifier)
                    return // Shift+Enter 落引擎换行
                event.accepted = true
            }
        }
    }
    Connections {
        target: te
        function onCursorPositionChanged() { shim.syncCursorFromTe() }
    }
    // 鼠标按下过滤器：仅注入 handler 时挂；handler 返回 false 时不消费，事件继续
    // 落到下层 TextEdit（关闭 suggest 同时落光标/开始拖选）。
    MouseArea {
        anchors.fill: parent
        acceptedButtons: Qt.LeftButton
        enabled: shim.mouseHandler !== null
        onPressed: (mouse) => {
            const handled = shim.mouseHandler !== null && shim.mouseHandler({
                button: mouse.button, modifiers: mouse.modifiers,
                x: mouse.x, y: mouse.y
            })
            if (!handled) mouse.accepted = false
        }
    }

    // 初始光标同步
    Component.onCompleted: shim.syncCursorFromTe()

    // ---- 契约方法 ----
    function clear() {
        shim._syntheticComposing = false
        shim._syntheticPreedit = ""
        shim._updatingCursor = true
        te.remove(0, te.length)
        te.cursorPosition = 0
        shim.cursorPosition = 0
        shim._updatingCursor = false
    }

    function replaceRange(from, to, text) {
        const s = Math.max(0, Math.min(te.length, Number(from)))
        const e = Math.max(s, Math.min(te.length, Number(to)))
        const ins = String(text)
        const next = te.text.slice(0, s) + ins + te.text.slice(e)
        shim._updatingCursor = true
        te.text = next
        te.cursorPosition = s + ins.length
        shim.cursorPosition = s + ins.length
        shim._updatingCursor = false
    }

    function insertAt(pos, s) {
        const p = Math.max(0, Math.min(te.length, Number(pos)))
        const ins = String(s)
        shim._updatingCursor = true
        te.insert(p, ins)
        te.cursorPosition = p + ins.length
        shim.cursorPosition = shim.composing
            ? Math.min(shim.liveText.length, te.cursorPosition + shim._syntheticPreedit.length)
            : te.cursorPosition
        shim._updatingCursor = false
    }

    function undo() {
        if (te.canUndo)
            te.undo()
    }

    function redo() {
        if (te.canRedo)
            te.redo()
    }

    function copy() {
        te.copy()
    }

    function cut() {
        te.cut()
    }

    function paste() {
        te.paste()
    }

    function selectAll() {
        te.selectAll()
    }

    // 补全锚定通道：文档位 → 本地矩形
    function pointFromPosition(position) {
        const r = te.positionToRectangle(position)
        return Qt.point(r.x, r.y)
    }

    // 主题映射（垫片仅字色/选区可表达；真件背景由 EditorView 自绘）
    function applyThemeColors(background, foreground, selectionBackground, selectionForeground) {
        te.color = foreground
        te.selectionColor = selectionBackground
    }

    function composePreedit(preedit) {
        const p = preedit === undefined || preedit === null ? "" : String(preedit)
        shim._syntheticPreedit = p
        shim._syntheticComposing = p !== ""
        shim.syncCursorFromTe()
    }

    function commitPreedit(committed) {
        const basePos = te.cursorPosition
        const ins = committed === undefined || committed === null ? "" : String(committed)
        shim._syntheticComposing = false
        shim._syntheticPreedit = ""
        if (ins !== "") {
            shim._updatingCursor = true
            te.text = te.text.slice(0, basePos) + ins + te.text.slice(basePos)
            te.cursorPosition = basePos + ins.length
            shim.cursorPosition = basePos + ins.length
            shim._updatingCursor = false
        }
        shim.syncCursorFromTe()
    }

    // 诊断探针：行框像素（垫片按字号 × 行高倍数量测；真件按度量行高 × factor）
    function lineHeightPx() {
        return Math.max(1, Math.round(shim.fontSize * shim.lineHeight * 100) / 100)
    }
}
