import QtQuick

// 台架垫片（qml 直跑 / qmltestrunner 专用，不入应用模块）：
// QuickMirror.Editor 是 C++ QML 模块（EditorView 场景图编辑器），qml 工具
// 载不了 C++ 插件；这里以「包一个 TextEdit 的 FocusScope」同签名垫片占位，
// 让 EditorInput / Composer / 测试可实例化并走通键道/锚定/主题/文本契约。
// 真实 QuickMirror EditorView 行为由 editor_shots / integrate_shots / Steer
// 自检与 ctest 覆盖。
FocusScope {
    id: shim

    // ---- 属性契约（EditorInput 消费面）----
    property alias text: te.text
    property alias cursorPosition: te.cursorPosition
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

    // 软换行视觉行数（TextEdit.lineCount 布局行数近似；真件由引擎折算）
    readonly property int displayLineCount: te.lineCount

    // IME 组合态合成（垫片自持标志位）：composePreedit 置位，
    // commitPreedit/取消复位。inputMethodComposing 与 composing 同源
    //（对齐 QuickMirror EditorView 的单真源契约）。
    property bool _syntheticComposing: false
    readonly property bool composing: _syntheticComposing || te.inputMethodComposing
    readonly property bool inputMethodComposing: composing

    TextEdit {
        id: te
        anchors.fill: parent
        focus: true
        activeFocusOnTab: true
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
            if (shim.composing)
                return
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

    // ---- 契约方法 ----
    function clear() {
        te.remove(0, te.length)
    }

    function insertAt(pos, s) {
        te.cursorPosition = pos
        te.insert(te.cursorPosition, s)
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
        shim._syntheticComposing = preedit !== ""
    }

    function commitPreedit(committed) {
        shim._syntheticComposing = false
        if (committed !== "")
            shim.insertAt(shim.cursorPosition, committed)
    }

    // 诊断探针：行框像素（垫片按字号 × 行高倍数量测；真件按度量行高 × factor）
    function lineHeightPx() {
        return Math.max(1, Math.round(shim.fontSize * shim.lineHeight * 100) / 100)
    }
}
