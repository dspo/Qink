pragma ComponentBehavior: Bound
import QtQuick
import Steer

// Read-only rich/plain text host used by StreamHostText: MathDoc inline
// objects + copy/cut rebuild hooks + cross-block selection drag lifecycle.
// Registers the inner TextEdit (native positionAt/getText/select methods) with
// SelectionController when a selectionController is injected.
Item {
    id: root

    property string richHtml: ""
    property string plainText: ""
    property bool streaming: false
    property bool mathMode: false
    // 富文本默认样式表：宿主注入（如 PianoRichTextStyle）；未注入时用 p4 的表格样式
    property string styleSheet: ""
    property bool dark: false
    property bool handleLinksExternally: true
    property SelectionController controller: null
    property string rowId: ""
    property string blockId: ""
    // 块 markdown 源（宿主注入，StreamDown 块 source 为据）：非空且选区整块
    // 覆盖时 SelectionController.copyCurrent 以此产出 text/markdown；
    // 部分块选区按块内选区纯文本。纯段落留空串（纯文本选区不产 markdown 面）
    property string markdownSource: ""
    property color foreground: Theme.foreground
    property string fontFamily: PianoTokens.sans
    property real pixelSize: Theme.uiLg
    property SelectionController regController: null
    property string regRowId: ""
    property string regBlockId: ""
    property bool alive: true
    // 拖选阈值（区分点击/拖拽）：与平台手势阈值同源
    // qmllint disable missing-property
    readonly property int dragThreshold: Qt.styleHints.startDragDistance
    // qmllint enable missing-property

    readonly property Item activeEdit: edit
    signal clicked()
    property alias wrapMode: edit.wrapMode
    readonly property alias textDocument: edit.textDocument
    readonly property alias selectionStart: edit.selectionStart
    readonly property alias selectionEnd: edit.selectionEnd
    readonly property alias length: edit.length

    implicitWidth: width
    implicitHeight: edit.implicitHeight

    onControllerChanged: root.syncRegistration()
    onRowIdChanged: root.syncRegistration()
    onBlockIdChanged: root.syncRegistration()

    function positionAt(x, y) { return edit.positionAt(x, y) }
    function getText(start, end) { return edit.getText(start, end) }
    function select(start, end) { edit.select(start, end) }
    function deselect() { edit.deselect() }
    function positionToRectangle(pos) { return edit.positionToRectangle(pos) }
    function selectAll() { edit.selectAll() }
    function copySelection() {
        MathDoc.copySelection(edit.textDocument, edit.selectionStart, edit.selectionEnd)
    }
    function selectionText() {
        return MathDoc.selectionMarkdown(edit.textDocument, 0, edit.length)
    }

    // 富文本默认样式表（表格等结构类的表现；深浅色随 Theme）：无外框、表头加粗 +
    // 1px 下边线、行间 1px 细线、单元格 6px 10px 内衬、隔行不底色
    readonly property string tableCss: "table.sd-table { border-collapse: collapse; border-style: none; }"
        + "table.sd-table th.sd-th { border-top: none; border-left: none; border-right: none;"
        + " border-bottom: 1px solid " + Theme.borderColor + "; font-weight: bold;"
        + " padding: 6px 10px; }"
        + "table.sd-table td.sd-td { border-top: 1px solid " + Theme.line
        + "; border-left: none; border-right: none; border-bottom: none; padding: 6px 10px; }"
    // 所有富文本块都经 MathDoc.setHtml：默认样式表（段落 / 引用 / 列表 / 表格的
    // 表现）只有走这条入口才生效。非数学块的 HTML 没有 data-tex 占位，setHtmlDoc
    // 原样通过。流式尾块仍走 text 纯文本。
    function applyDoc() {
        // 流式期间也走富文本（pi-app 一致的边输出边渲染：表格等块级结构随输出成形）。
        // 只要 html 就位就用它；没有 html 时才退回纯文本（见 syncText）。
        if (root.richHtml.length === 0) return
        edit.textFormat = TextEdit.RichText
        MathDoc.fontPixels = root.pixelSize
        MathDoc.styleSheet = root.styleSheet.length > 0 ? root.styleSheet : root.tableCss
        MathDoc.setHtml(edit.textDocument, root.richHtml, root.dark)
    }

    // 文档内容的唯一写入口：有 html 就渲染富文本（含流式中）；
    // 只有 html 还没就位时才退回流式纯文本。
    function syncPlain() {
        edit.textFormat = TextEdit.PlainText
        edit.text = root.plainText
    }
    function syncText() {
        const begin = edit.selectionStart
        const end = edit.selectionEnd
        if (root.richHtml.length > 0) root.applyDoc()
        else root.syncPlain()
        if (begin < end && end <= edit.length)
            edit.select(begin, end)
    }

    function activateLink(link) {
        if (link === null || link === undefined || link === "") return
        edit.lastActivatedLink = link
        if (edit.handleLinksExternally) Qt.openUrlExternally(link)
    }

    function unregister() {
        if (root.regController === null) return
        if (typeof root.regController.unregisterBlock === "function")
            root.regController.unregisterBlock({
                rowId: root.regRowId, blockId: root.regBlockId, textEdit: edit
            })
        root.regController = null
    }

    function register() {
        if (typeof root.controller.registerBlock !== "function") return
        root.regController = root.controller
        root.regRowId = root.rowId
        root.regBlockId = root.blockId
        root.controller.registerBlock({ rowId: root.rowId, blockId: root.blockId, textEdit: edit })
    }

    function syncRegistration() {
        if (!root.alive) return
        root.unregister()
        if (root.controller === null) return
        root.register()
    }

    function handleKey(event) {
        const copy = event.matches(StandardKey.Copy)
        const cut = event.matches(StandardKey.Cut)
        if (!root.mathMode || (!copy && !cut) || edit.selectionStart === edit.selectionEnd)
            return
        if (copy) root.copySelection()
        else MathDoc.cutSelection(edit.textDocument, edit.selectionStart, edit.selectionEnd)
        event.accepted = true
    }

    function dragExceeded(mouse) {
        const dx = mouse.x - selArea.pressX
        const dy = mouse.y - selArea.pressY
        return dx * dx + dy * dy >= root.dragThreshold * root.dragThreshold
    }

    function selectionPress(mouse) {
        const ctl = root.controller
        if (ctl === null || typeof ctl.beginFromItem !== "function") return
        if (edit.inputMethodComposing) return
        selArea.dragged = false
        selArea.pressX = mouse.x
        selArea.pressY = mouse.y
        ctl.beginFromItem(edit, mouse.x, mouse.y)
    }

    function selectionMove(mouse) {
        const ctl = root.controller
        if (!selArea.pressed || ctl === null || typeof ctl.updateFromItem !== "function") return
        if (!selArea.dragged && !root.dragExceeded(mouse)) return
        selArea.dragged = true
        ctl.updateFromItem(edit, mouse.x, mouse.y)
    }

    function cancelAndMaybeLink(mouse) {
        const ctl = root.controller
        if (ctl !== null && typeof ctl.cancelDrag === "function") ctl.cancelDrag()
        const link = ctl !== null && typeof ctl.linkAt === "function"
            ? ctl.linkAt(edit, mouse.x, mouse.y) : ""
        if (link === "") return false
        root.activateLink(link)
        return true
    }

    function finishSelection(mouse) {
        if (selArea.dragged) {
            const ctl = root.controller
            if (typeof ctl.finishDrag === "function") ctl.finishDrag()
            return
        }
        if (!root.cancelAndMaybeLink(mouse)) root.clicked()
    }

    TextEdit {
        id: edit

        property string rowId: root.rowId
        property string blockId: root.blockId
        property bool handleLinksExternally: root.handleLinksExternally
        property string lastActivatedLink: ""

        width: root.width
        height: implicitHeight
        objectName: "mdEdit"
        readOnly: true
        selectByMouse: true
        selectByKeyboard: true
        activeFocusOnPress: false
        persistentSelection: true
        cursorVisible: false
        selectionColor: Qt.alpha(Theme.primary, 0.45)
        // textFormat/content 由 syncText 显式切换，避免 PlainText 状态清掉后续锚点。
        // 注意：text 不能写绑定。流式结束时绑定若把 text 置空，会把文档清掉，
        // 与 applyDoc 的 setHtml 互相覆盖（实测导致内容消失）。改为由 syncText 显式管理。
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: root.pixelSize
        wrapMode: TextEdit.Wrap
        onLinkActivated: (link) => root.activateLink(link)
        Keys.onPressed: (event) => root.handleKey(event)
    }

    onRichHtmlChanged: root.syncText()
    onDarkChanged: root.syncText()
    onPixelSizeChanged: root.syncText()
    onMathModeChanged: root.syncText()
    onStyleSheetChanged: root.syncText()
    onStreamingChanged: if (root.richHtml.length === 0) root.syncText()
    onPlainTextChanged: if (root.richHtml.length === 0) root.syncText()
    Component.onCompleted: {
        root.syncText()
        root.syncRegistration()
    }
    Component.onDestruction: {
        root.alive = false
        root.unregister()
    }

    MouseArea {
        id: selArea

        property bool dragged: false
        property real pressX: 0
        property real pressY: 0

        anchors.fill: parent
        enabled: root.controller !== null
        cursorShape: Qt.IBeamCursor
        acceptedButtons: Qt.LeftButton
        preventStealing: true

        onPressed: (mouse) => root.selectionPress(mouse)
        onPositionChanged: (mouse) => root.selectionMove(mouse)
        onReleased: (mouse) => root.finishSelection(mouse)
        onCanceled: {
            const ctl = root.controller
            if (ctl !== null && ctl.dragging && typeof ctl.cancelDrag === "function")
                ctl.cancelDrag()
        }
    }
}
