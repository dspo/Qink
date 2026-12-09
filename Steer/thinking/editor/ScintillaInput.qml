pragma ComponentBehavior: Bound
import QtQuick
import Steer

/**
 * ScintillaInput — Composer 输入区的 QML 包装面（SteerScintillaEdit 前脸）。
 *
 * 分层：SteerScintillaEdit（C++，Scintilla 引擎光栅代理，事件/IME/锚定）+
 * 本文件（QML，视觉纪律与键道分派）。
 *
 * 视觉纪律（照 Composer 原型）：placeholder 为输入框背景 Text（空文本且无
 * preedit 时可见），margins 单一源（hPad/vPad readonly 属性，placeholder 与
 * 编辑器同源取值）；caret 即焦点指示，无焦点描边；等宽 Theme.monoFont、
 * 字号 14、行高 1.5；主题浅深全量重发（applyTheme，Theme.dark 监听）。
 *
 * 键道（Keys.BeforeItem，语义对齐 Composer 现行键道）：
 *   0) IME 组合态优先（双守卫：composing 与 inputMethodComposing 各自独立
 *      源）：组合中按键一律落引擎（候选选择/提交/取消），不进 suggest/
 *      undo 键道——组合态 Enter/Up/Down 被 suggest 先吃会吞候选窗操作
 *   1) 外部键过滤器 keyHandler(event)->bool（suggest 开态优先喂
 *      SuggestWidget.handleKey 同语义；由宿主注入，null 时跳过）
 *   2) undo/redo 键道：标准键判位经引擎 matchesStandardKey（QKeySequence
 *      平台口径，macOS Cmd / Win/Linux Ctrl，与 C++ 键道同源）
 *   3) Enter/Return 分派：无 Shift → sendRequested 上抛宿主 fire；
 *      Shift+Enter 落回 Scintilla 换行（组合态已被 0) 拦截）
 *
 * 对 Composer 的消费面（对齐原 TextArea 句柄）：
 *   text / cursorPosition / composing / inputMethodComposing / activeFocus
 *   clear() / insertAt(pos, text) / undo() / redo() / sendRequested
 *   copy() / cut() / paste() / selectAll()（标准编辑族）
 *   光标锚定走 editor.cursorRectangle（引擎面直取，N-7：包装面零消费
 *   alias 已删，Composer/SuggestWidget/台架同一路径）
 *
 * 行高测量依赖面（I-6 裁定）：editorRowHeight 显式依赖 fontSize/lineHeight/
 * displayLineCount，不含 fontFamily——Theme.monoFont 是 readonly 平台常量
 * （Qt.platform.os 三元式，运行期不可变），会话内字体族不换，行高无陈旧路径。
 */
FocusScope {
    id: root

    // 外部键道过滤器（suggest 开态优先）：(event)=>true 为已消化
    // BND-1 豁免：函数值注入面，QML 无函数类型化属性
    property var keyHandler: null
    // placeholder 文案（busy/引用态由宿主换装，同 Composer 原语义）
    property string placeholder: qsTr("给会话发消息…（/ 命令 · @ 文件）")
    // 单一 margins 源（原型 padding 6px 8px：编辑器与 placeholder 同取）
    readonly property int hPad: 8
    readonly property int vPad: 6
    // 空态判定（placeholder 与键位提示共用）
    readonly property bool empty: sciEdit.text === "" && !sciEdit.composing
    // IME 双守卫两独立源（评审三轮：旧版两属性同读 sciEdit.composing 塌成
    // 单守卫）：composing 读引擎组合标志，inputMethodComposing 读引擎
    // TextEdit 同口径别名面——真件两属性各自独立读取；垫片面
    // inputMethodComposing 为可写真源、composing 含合成位，语义分叉可测
    readonly property bool composing: sciEdit.composing
    readonly property bool inputMethodComposing: sciEdit.inputMethodComposing
    // 引擎件访问别名（外部契约名 editor：Composer/SuggestWidget/验收台架
    // 消费 input.editor；内部 id 改 sciEdit 以不遮蔽本成员——QL:id-shadows-member）
    readonly property alias editor: sciEdit

    // ---- TextEdit 同口径读写属性（宿主 hasDraft/fire 与 SuggestWidget 契约）----
    // 双向同步显式连线（绑定会被外写摧毁，故不用绑定）：引擎→包装随
    // textChanged/cursorPositionChanged 镜像；包装→引擎在差异时回写
    //（等值守卫防回环：赋等值不发 change 信号）
    property string text: ""
    property int cursorPosition: 0
    // Scintilla 行框撑高（多行自适应 + 高度帽）。行框取引擎实测
    // lineHeightPx()（SCI_TEXTHEIGHT；垫片按字号×倍数量测），不再硬编码
    // 21px（评审三轮）。测量函数内部 SCI 读取不进 QML 依赖追踪，fontSize/
    // lineHeight 作显式依赖触发重测。行数取 displayLineCount（软换行视觉
    // 行数，引擎 O(1) 折算并在折行重排后重发 displayLineCountChanged）——
    // lineCount 是物理行数，长段中文软换行只露一行（评审 B-3 根因）
    readonly property int editorRowHeight: {
        const lh = sciEdit.lineHeightPx()
        if (sciEdit.fontSize <= 0 || sciEdit.lineHeight <= 0)
            return lh
        return Math.max(lh, Math.ceil(lh * editorLineCount))
    }
    readonly property int editorLineCount: sciEdit.displayLineCount

    // 发送信号：无 Shift Enter 上抛（宿主 fire），组合中不触发
    signal sendRequested()

    implicitWidth: 400
    implicitHeight: Math.min(280, Math.max(34, editorRowHeight + vPad * 2))

    onTextChanged: if (text !== sciEdit.text) sciEdit.text = text
    onCursorPositionChanged: if (cursorPosition !== sciEdit.cursorPosition) sciEdit.cursorPosition = cursorPosition
    Component.onCompleted: {
        applyThemeNow()
        root.text = sciEdit.text
        root.cursorPosition = sciEdit.cursorPosition
    }
    Connections {
        target: sciEdit
        function onTextChanged() {
            if (root.text !== sciEdit.text)
                root.text = sciEdit.text
        }
        function onCursorPositionChanged() {
            if (root.cursorPosition !== sciEdit.cursorPosition)
                root.cursorPosition = sciEdit.cursorPosition
        }
    }
    Connections {
        target: Theme
        function onDarkChanged() {
            root.applyThemeNow()
        }
    }

    SteerScintillaEdit {
        id: sciEdit
        // 文本输入面 I-beam（评审修复）：引擎是永不 show 的宿主 widget
        //（QHoverEvent 对 QWidget 无效、ScintillaEditBase 无 setCursor 处理），
        // 悬停光标由 HoverHandler 承担——缺省箭头是三平台一致性回归（原
        // TextEdit 自动 I-beam）。走 handler 而非 Item.cursorShape：后者的
        // 属性在类型解析面不存在（仓内先例也走 MouseArea/HoverHandler）
        HoverHandler {
            cursorShape: Qt.IBeamCursor
        }
        x: root.hPad
        y: root.vPad
        width: parent.width - root.hPad * 2
        height: parent.height - root.vPad * 2
        fontFamily: Theme.monoFont
        fontSize: 14
        lineHeight: 1.5
        focus: true // FocusScope 焦点转发：宿主对本面 forceActiveFocus 落引擎
        activeFocusOnTab: true
        // 外壳降普通 role（五轮评审 nit2）：真文本接口在 C++ 真件上，
        // 外壳再挂 EditableText 会致读屏树父子双可编辑节点双重播报
        Accessible.role: Accessible.Grouping
        Accessible.name: qsTr("消息输入框")
        Accessible.editable: true

        Keys.priority: Keys.BeforeItem
        Keys.onPressed: (event) => {
            // 0) IME 组合态优先（评审三轮阻断 3：守卫前移，双守卫两独立源）：
            //    组合中按键一律不接单落引擎（候选选择/提交/取消走引擎与平台
            //    IME 通路），不进 suggest/undo 键道——不 accept，事件照旧
            //    投递到引擎 keyPressEvent（组合态 Return 由引擎半边守卫吞）
            if (root.composing || root.inputMethodComposing)
                return
            // 1) suggest 开态优先（外部过滤器，SuggestWidget.handleKey 同语义）
            if (root.keyHandler !== null && root.keyHandler(event)) {
                event.accepted = true
                return
            }
            // 2) undo/redo 键道：标准键判位委托引擎 QKeySequence 面（与 C++
            //    键道同口径，macOS Cmd / Win/Linux Ctrl 平台判位，不拼死修饰符）
            if (sciEdit.matchesStandardKey("Undo", event.key, event.modifiers)) {
                sciEdit.undo()
                event.accepted = true
                return
            }
            if (sciEdit.matchesStandardKey("Redo", event.key, event.modifiers)) {
                sciEdit.redo()
                event.accepted = true
                return
            }
            // 3) Enter 分派：无 Shift 发送，Shift+Enter 不接单（落回 Scintilla
            //    换行）；组合态已被 0) 拦截，此处不再重复守卫
            if (event.key === Qt.Key_Return || event.key === Qt.Key_Enter) {
                if (!(event.modifiers & Qt.ShiftModifier)) {
                    root.sendRequested()
                    event.accepted = true
                }
            }
        }
    }

    // placeholder（输入框背景 Text）：空文本且无 preedit 时可见
    Text {
        x: root.hPad
        y: root.vPad
        width: parent.width - root.hPad * 2
        objectName: "composerPlaceholder" // 台架探针（五轮评审 nit3：禁声明序取子件）
        text: root.placeholder
        color: Theme.faint
        font.family: Theme.monoFont
        font.pixelSize: Theme.uiLg
        textFormat: Text.PlainText // I-109：纯文本 placeholder 不富文本解析
        elide: Text.ElideRight
        visible: root.empty
    }

    // 主题映射（Theme.dark 切换全量重发；浅深双套截图对照帧）
    function applyThemeNow() {
        sciEdit.applyTheme(Theme.foreground, Theme.card, Theme.foreground, Theme.accent)
    }

    // ---- 宿主消费句柄（对齐 TextArea 契约；text/cursorPosition 为上属性）----
    function clear() { sciEdit.clear() }
    function undo() { sciEdit.undo() }
    function redo() { sciEdit.redo() }
    function insertAt(pos, s) { sciEdit.insertAt(pos, s) }
    // 标准编辑族（将来菜单/上下文面直挂；键盘道已在引擎面 QKeySequence 映射）
    function copy() { sciEdit.copy() }
    function cut() { sciEdit.cut() }
    function paste() { sciEdit.paste() }
    function selectAll() { sciEdit.selectAll() }
}
