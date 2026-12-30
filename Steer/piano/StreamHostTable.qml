pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 表格块宿主：Qt Quick 的 Text/TextEdit 富文本不排版 <table>（QTextDocument 有表，
// 但 QQuickTextEdit 按 block 画会把单元格摊平成行内文字），所以这里把 StreamDown
// 发出的 <table class="sd-table"> HTML 解析成真实 QML 列布局：等宽列、表头底色 +
// 粗体、行间 1px 细线、单元格 6/10 内衬、单元格内容富文本可选中拷贝。
Item {
    id: root

    property string html: ""
    property color foreground: Theme.foreground
    property string fontFamily: PianoTokens.sans
    property real pixelSize: Theme.uiLg
    property real lineHeightFactor: 1.6
    width: 100

    readonly property int columns: root._columnCount()

    implicitWidth: width
    implicitHeight: bodyCol.implicitHeight

    function _splitRows(src) {
        const start = src.indexOf("<tr>")
        if (start < 0) return []
        const parts = src.slice(start).split("<tr>")
        const rows = []
        for (let i = 1; i < parts.length; ++i) rows.push(parts[i].split("</tr>")[0])
        return rows
    }

    function _splitCells(rowHtml) {
        const cells = []
        const re = /<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g
        let m = re.exec(rowHtml)
        while (m !== null) {
            cells.push(m[1])
            m = re.exec(rowHtml)
        }
        return cells
    }

    function _columnCount() {
        const rows = root._splitRows(root.html)
        let max = 1
        for (let i = 0; i < rows.length; ++i)
            max = Math.max(max, root._splitCells(rows[i]).length)
        return max
    }

    function _rowOf(rowHtml, isFirst) {
        return {
            header: isFirst && rowHtml.indexOf("<th") >= 0,
            cells: root._splitCells(rowHtml)
        }
    }

    function _rows() {
        const rows = root._splitRows(root.html)
        const out = []
        for (let i = 0; i < rows.length; ++i)
            out.push(root._rowOf(rows[i], i === 0))
        return out
    }

    Column {
        id: bodyCol
        width: root.width

        Repeater {
            model: root._rows()

            delegate: Item {
                id: rowItem

                required property int index
                required property var modelData
                readonly property bool header: modelData !== null && modelData.header === true
                readonly property bool hasTopLine: !header
                readonly property bool hasBottomLine: header
                width: bodyCol.width
                height: cellRow.implicitHeight + (hasTopLine ? 1 : 0) + (hasBottomLine ? 1 : 0)

                // 表头底边线 / 正文行顶边线（不画竖线，与 pi-app 表格一致）
                Rectangle {
                    width: parent.width
                    height: 1
                    y: 0
                    color: Theme.line
                    visible: rowItem.hasTopLine
                }

                Row {
                    id: cellRow
                    x: 0
                    y: rowItem.hasTopLine ? 1 : 0
                    width: parent.width

                    Repeater {
                        model: rowItem.modelData !== null && rowItem.modelData !== undefined
                            ? rowItem.modelData.cells : []

                        delegate: Rectangle {
                            id: cell

                            required property string modelData
                            readonly property real cw: cellRow.width / Math.max(root.columns, 1)
                            width: cell.cw
                            height: cellEdit.implicitHeight + 12
                            color: rowItem.header ? Theme.muted : "transparent"

                            Rectangle {
                                width: parent.width
                                height: 1
                                y: parent.height - 1
                                color: Theme.line
                                visible: rowItem.hasBottomLine
                            }

                            TextEdit {
                                id: cellEdit
                                x: 10
                                y: 6
                                width: parent.width - 20
                                readOnly: true
                                selectByMouse: true
                                selectByKeyboard: true
                                activeFocusOnPress: false
                                textFormat: TextEdit.RichText
                                text: cell.modelData
                                color: root.foreground
                                font.family: root.fontFamily
                                font.pixelSize: root.pixelSize
                                font.bold: rowItem.header
                                wrapMode: TextEdit.Wrap
                                selectionColor: Qt.alpha(Theme.primary, 0.45)
                                height: implicitHeight
                            }
                        }
                    }
                }
            }
        }
    }
}
