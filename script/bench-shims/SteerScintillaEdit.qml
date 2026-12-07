import QtQuick
import Steer

// 台架垫片（qml 直跑环境专用，不入应用模块）：SteerScintillaEdit 是
// QML_ELEMENT C++ 件（Scintilla 光栅代理，隐藏宿主 QWidget 需要
// QApplication，qml 工具纯 QGuiApplication 装不了），只在应用进程注册；
// qml 直跑台架无 C++ 类型面，这里以**包一个 TextEdit 的 Item** 同签名垫片
// 占位（四轮评审治本：旧版继承 TextEdit 再重声明 inputMethodComposing 触发
// property-override，靠 lint 豁免掩盖；包 Item 后无继承冒充，script/ 可全量
// 进门禁）。Composer/ScintillaInput 可实例化且键道/锚定/主题通路可走。
// Scintilla 真实行为（行高/IME/undo 栈/2x 锐度）由 editor_shots 与
// integrate_shots（QApplication 独立 main）及 THINKING_SHEET 自检在真装配
// 路径验证。
// 根用 FocusScope：activeFocus 语义即「含活跃焦点子件为真」，消费面读
// .activeFocus 与真件（QQuickPaintedItem 自身焦点）同口径；Item.activeFocus
// 是 FINAL 不可 alias/覆写（四轮评审治本过程中的实测约束）。
// 契约面（对齐 SteerScintillaEdit.h）：text / cursorPosition / composing /
// inputMethodComposing / cursorRectangle / lineCount / displayLineCount /
// readOnly / fontFamily / fontSize / lineHeight / activeFocus / clear() /
// insertAt() / undo() / redo() / copy() / cut() / paste() / selectAll() /
// pointFromPosition() / applyTheme() / composePreedit() / commitPreedit() /
// pressReturn() / lineHeightPx() / firstVisibleLine() / matchesStandardKey()。
FocusScope {
    id: shim

    // ---- 内建编辑面（焦点链：宿主 FocusScope → 本 Item focus:true → te）----
    TextEdit {
        id: te
        anchors.fill: parent
        focus: true
        activeFocusOnTab: true
        wrapMode: TextEdit.Wrap
        color: typeof Theme !== "undefined" ? Theme.foreground : "#1f2328"
        selectionColor: "#88888888"
        topPadding: 0
        leftPadding: 0
        rightPadding: 0
        bottomPadding: 0
        font.family: shim.fontFamily
        font.pixelSize: shim.fontSize
    }

    // ---- 契约属性（alias 直透，无继承重声明）----
    property alias text: te.text
    property alias cursorPosition: te.cursorPosition
    property alias cursorRectangle: te.cursorRectangle
    property alias lineCount: te.lineCount
    property alias readOnly: te.readOnly

    // 版式契约面（ScintillaInput 绑定源；落地到内建 font）
    property string fontFamily: ""
    property int fontSize: 14
    property real lineHeight: 1.5

    // 软换行视觉行数（真件按 SCI_WRAPCOUNT 折算；垫片面 TextEdit.lineCount
    // 布局行数近似——折行真值由 editor_shots 真装配路径验证）
    readonly property int displayLineCount: te.lineCount

    // IME 组合态合成（引擎半边无 QWidget 通路，垫片自持标志位）：
    // composePreedit 置位，commitPreedit（非空提交落 text）/取消复位。
    // inputMethodComposing 为自有可写注入位（FocusScope 无此基属性）：
    // **平台 IME 真实 preedit 态在垫片不可观测**（内建 TextEdit 的只读
    // inputMethodComposing 未接出；真件该面读引擎），仅供测试注入双守卫
    // 独立性；composing 只读绑定（注入位 || 合成位）——单向无环
    property bool _syntheticComposing: false
    property bool inputMethodComposing: false
    readonly property bool composing: inputMethodComposing || _syntheticComposing

    // ---- 契约方法（真路径同语义）----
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

    // 补全锚定通道：TextEdit.positionToRectangle（文档位 → 本地矩形）
    function pointFromPosition(position) {
        const r = te.positionToRectangle(position)
        return Qt.point(r.x, r.y)
    }

    // 主题映射（Theme.dark 切换全量重发；垫片仅字色/选区可表达）
    function applyTheme(foreground, background, caret, selectionBackground) {
        te.color = foreground
        te.selectionColor = selectionBackground
    }

    // 标准键匹配（真件经 QKeySequence::StandardKey 平台判位；垫片无
    // QKeySequence 面，按平台近似同口径：macOS Cmd / 其他 Ctrl；Redo 在
    // macOS 仅 Cmd+Shift+Z，Win/Linux 另含 Ctrl+Y）
    function matchesStandardKey(standardKey, key, modifiers) {
        const osx = Qt.platform.os === "osx"
        const accel = osx ? Qt.MetaModifier : Qt.ControlModifier
        const hasAccel = (modifiers & accel) !== 0
        const hasShift = (modifiers & Qt.ShiftModifier) !== 0
        if (standardKey === "Undo")
            return hasAccel && !hasShift && key === Qt.Key_Z
        if (standardKey === "Redo") {
            if (osx)
                return hasAccel && hasShift && key === Qt.Key_Z
            return hasAccel && ((key === Qt.Key_Z && hasShift) || (key === Qt.Key_Y && !hasShift))
        }
        return false
    }

    function composePreedit(preedit) {
        shim._syntheticComposing = true
    }

    function commitPreedit(committed) {
        shim._syntheticComposing = false
        if (committed !== "")
            shim.insertAt(shim.cursorPosition, committed)
    }

    // Return 合成（引擎半边组合态吞键守卫同语义）
    function pressReturn() {
        if (!shim.composing)
            te.insert(te.cursorPosition, "\n")
    }

    // 诊断探针（测试/台架用）：行框像素（垫片按字号 × 行高倍数量测）
    function lineHeightPx() {
        return Math.max(21, Math.round(te.font.pixelSize * shim.lineHeight))
    }

    function firstVisibleLine() {
        return 0
    }
}
