pragma ComponentBehavior: Bound
import QtQuick
import Steer
import QuickMirror.Editor

/**
 * EditorInput — Composer 输入区的 QML 包装面（QuickMirror EditorView 前脸）。
 *
 * 分层：EditorView（C++，QSGTextNode 场景图渲染 + 事务/undo/IME/选区/读屏）+
 * 本文件（QML，视觉纪律与键道分派）。
 *
 * 视觉纪律（照 Composer 原型）：placeholder 为输入框背景 Text（空文本且无
 * preedit 时可见），margins 单一源（hPad/vPad readonly 属性，placeholder 与
 * 编辑器同源取值）；caret 即焦点指示，无焦点描边；等宽 PianoTokens.mono、
 * 目标行框 24px（经 lineHeightPx 反解 factor）；主题浅深
 * 全量重发（applyThemeColors，Theme.dark 监听）。
 *
 * 键道（EditorView.keyHandler，C++ keyPressEvent 内置键位之前调用）：
 *   0) IME 组合态优先：组合中按键一律落引擎（候选选择/提交/取消），不进
 *      suggest 键道——组合态 Return 由引擎侧守卫吞掉（不换行/不发送）
 *   1) 外部键过滤器 keyHandler(event)->bool（suggest 开态优先喂
 *      SuggestWidget.handleKey 同语义；由宿主注入，null 时跳过）
 *   2) Enter/Return 分派：无 Shift → sendRequested(modifiers) 上抛宿主 fire
 *      （无修饰=排队、⌘/Ctrl=引导、⇧⌘/Ctrl+Shift=打断；带 ControlModifier 的
 *      Enter 先于外部 keyHandler 分派，不被 suggest 劫持）；
 *      Shift+Enter 落回 EditorView 换行；undo/redo/剪贴板/方向键等由
 *      EditorView 内置键位处理
 *
 * 对 Composer 的消费面（对齐原 TextArea 句柄）：
 *   text / cursorPosition / composing / inputMethodComposing / activeFocus
 *   clear() / insertAt(pos, text) / undo() / redo() / sendRequested
 *   copy() / cut() / paste() / selectAll()（标准编辑族）
 *   光标锚定走 editor.cursorRectangle（EditorView 真值直取）
 */
FocusScope {
    id: root

    // 外部键道过滤器（suggest 开态优先）：(event)=>true 为已消化
    // BND-1 豁免：函数值注入面，QML 无函数类型化属性
    property var keyHandler: null
    // 鼠标按下过滤器（suggest 开态点输入区先关弹层再落光标）：(event)=>bool
    // 同 EditorView.mouseHandler；BND-1 豁免：函数值注入面
    property var mouseHandler: null
    // placeholder 文案（busy/引用态由宿主换装，同 Composer 原语义；Phase 1 仅 / 命令）
    property string placeholder: qsTr("给会话发消息…（/ 命令）")
    // 单一 margins 源（原型 padding 6px 8px：编辑器与 placeholder 同取）
    readonly property int hPad: 8
    readonly property int vPad: 0
    // 空态判定（placeholder 与键位提示共用）：liveText 含 preedit，组合中不显 placeholder
    readonly property bool empty: root.liveText === "" && !ed.composing
    // IME 组合态（EditorView 真源；inputMethodComposing 为 QQuickTextEdit 同口径别名）
    readonly property bool composing: ed.composing
    readonly property bool inputMethodComposing: ed.inputMethodComposing
    // 引擎件访问别名（外部契约名 editor：Composer/SuggestWidget/验收台架
    // 消费 input.editor）
    readonly property alias editor: ed
    // 可编辑文本面标记：焦点持有者是引擎 EditorView（C++ QQuickItem，非
    // TextInput/TextEdit），外部按类型判定「焦点是否在可编辑文本」认不出它；
    // 全局键位让位方（如 TranscriptView 的 ⌘C 守卫）沿焦点件父链认此标记
    readonly property bool editableTextSurface: true

    // ---- TextEdit 同口径读写属性（宿主 hasDraft/fire 与 SuggestWidget 契约）----
    property string text: ""
    // live 文本（含 IME preedit）：Composer 发送/草稿/命令解析与补全评估读它；
    // text 保留兼容（剔除 preedit，读屏/旧消费者）
    readonly property string liveText: ed.liveText
    property int cursorPosition: 0
    // 行框属性绑定源（Q_PROPERTY NOTIFY lineHeightPxChanged）：热路径不调
    // Q_INVOKABLE，字体/字号/行高变化均能触发高度链重算
    readonly property real rowPitchPx: ed.lineHeightPx
    // 行框撑高（多行自适应 + 高度帽）：行框取引擎实测 lineHeightPx（目标
    // 24px 反解 factor），行数取 displayLineCount（软换行
    // 视觉行数）——物理 lineCount 只计硬换行，长段中文软换行只露一行（B-3）
    readonly property int editorRowHeight: {
        const lh = rowPitchPx
        if (ed.fontSize <= 0 || ed.lineHeight <= 0)
            return Math.ceil(lh)
        return Math.max(Math.ceil(lh), Math.ceil(lh * editorLineCount))
    }
    readonly property int editorLineCount: ed.displayLineCount

    // 发送信号：无 Shift Enter 上抛（宿主 fire），组合中不触发
    signal sendRequested(int modifiers)

    implicitWidth: 400
    implicitHeight: Math.min(280, Math.max(34, editorRowHeight + vPad * 2))

    onTextChanged: if (text !== ed.text) ed.text = text
    onCursorPositionChanged: if (cursorPosition !== ed.cursorPosition) ed.cursorPosition = cursorPosition
    Component.onCompleted: {
        syncLineHeight()
        applyThemeNow()
        root.text = ed.text
        root.cursorPosition = ed.cursorPosition
    }
    Connections {
        target: ed
        function onTextChanged() {
            if (root.text !== ed.text)
                root.text = ed.text
        }
        function onCursorPositionChanged() {
            if (root.cursorPosition !== ed.cursorPosition)
                root.cursorPosition = ed.cursorPosition
        }
    }
    Connections {
        target: Theme
        function onDarkChanged() {
            root.applyThemeNow()
        }
    }

    // 原型定稿：输入区不铺独立底色（整块 Composer 底纹即 Theme.inset），
    // EditorView 的文本背景色同用 inset（applyThemeNow），视觉上无白盒。

    EditorView {
        id: ed
        // EditorView 自带 8px 水平内容内边距（gutter 关闭时 textOriginX = 8），
        // 故编辑器贴 wrapper 左缘即与 placeholder 的 hPad 对齐。
        x: 0
        y: root.vPad
        width: root.width
        height: Math.max(0, root.height - root.vPad * 2)
        fontFamily: PianoTokens.mono
        fontSize: Theme.uiLg
        lineHeight: 1.5
        gutterVisible: false
        syntaxHighlightingEnabled: false
        autoCloseEnabled: false
        mouseHandler: root.mouseHandler
        // 光标闪烁随系统 cursorFlashTime；关动效（Theme.reduceMotion）时恒亮
        cursorBlinkEnabled: !Theme.reduceMotion
        focus: true // FocusScope 焦点转发：宿主对本面 forceActiveFocus 落引擎
        activeFocusOnTab: true
        keyHandler: (event) => {
            if (root.composing || root.inputMethodComposing)
                return false
            const isEnter = event.key === Qt.Key_Return || event.key === Qt.Key_Enter
            const primary = (event.modifiers & Qt.ControlModifier) !== 0
            // 修饰键发送道先于外部 keyHandler（suggest）：⌘/Ctrl+Enter 引导、
            // ⇧⌘/Ctrl+Shift+Enter 打断，不被 suggest 的 Enter accept 劫持。
            if (isEnter && primary) {
                root.sendRequested(event.modifiers)
                return true
            }
            if (root.keyHandler !== null && root.keyHandler(event))
                return true
            if (isEnter) {
                if (!(event.modifiers & Qt.ShiftModifier)) {
                    root.sendRequested(event.modifiers)
                    return true
                }
            }
            return false
        }
        HoverHandler {
            cursorShape: Qt.IBeamCursor
        }
        // 真实文本接口在 EditorView（C++ QAccessible EditableText + 文本接口）；
        // 外壳 Composer 侧挂 Grouping，避免父子双可编辑节点。
        Accessible.role: Accessible.EditableText
        Accessible.name: qsTr("消息输入框")
        Accessible.editable: true
    }

    // placeholder（输入框背景 Text）：空文本且无 preedit 时可见
    Text {
        x: root.hPad
        y: root.vPad
        width: parent.width - root.hPad * 2
        objectName: "composerPlaceholder" // 台架探针（禁声明序取子件）
        text: root.placeholder
        color: Theme.faint
        font.family: PianoTokens.mono
        font.pixelSize: Theme.uiLg
        textFormat: Text.PlainText // I-109：纯文本 placeholder 不富文本解析
        elide: Text.ElideRight
        visible: root.empty
    }

    // 行框目标 24px（原型正文行高）：QuickMirror rowPitch = 字体度量行高 × factor，
    // 以当前实测反解 factor 使行框落 24px，保持 Composer 高度链与目视行距。
    function syncLineHeight() {
        const base = ed.lineHeightPx
        if (base > 0)
            ed.lineHeight = 24.0 * 1.5 / base
    }

    // 主题映射（Theme.dark 切换全量重发；取色照原 Composer/Theme token）
    function applyThemeNow() {
        ed.applyThemeColors(Theme.inset, Theme.foreground, Theme.accent, Theme.foreground)
    }

    // 焦点面自身防御裁剪（EditorView 另有 QSGClipNode 硬裁剪；suggest 是 Composer
    // 根下的兄弟节点，不在本件内，不被此 clip 影响上探）
    clip: true

    // ---- 宿主消费句柄（对齐 TextArea 契约；text/cursorPosition 为上属性）----
    function clear() { ed.clear() }
    function undo() { ed.undo() }
    function redo() { ed.redo() }
    function insertAt(pos, s) { ed.insertAt(pos, s) }
    function copy() { ed.copy() }
    function cut() { ed.cut() }
    function paste() { ed.paste() }
    function selectAll() { ed.selectAll() }
}
