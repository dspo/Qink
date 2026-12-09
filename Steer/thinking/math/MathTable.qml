pragma ComponentBehavior: Bound

import QtQuick
import Steer
import "mathml-parse.js" as MathML

// Repeater.itemAt() 返回 Item，具体 MathNode 类型 qmllint 不可知。
// qmllint disable missing-property

// mtable：列宽 = 各列最大 cell 宽；columnalign 支持 left/center/right；
// 列间距取 mtable 的 columnspacing（KaTeX 矩阵为 1em），行距取 rowspacing。
Item {
    id: root

    property var node: null
    property real fontSize: 16
    property bool displayMode: true
    property int scriptLevel: 0
    property bool cramped: false
    property color color: Theme.foreground
    property real fenceHeight: 0

    readonly property var rowNodes: {
        const result = []
        if (node && node.children) {
            for (const child of node.children) {
                if (child && child.tag === "mtr")
                    result.push(child)
            }
        }
        return result
    }
    readonly property var cellRows: {
        const result = []
        for (const rowNode of rowNodes) {
            const cells = []
            for (const child of rowNode.children) {
                if (child && child.tag === "mtd")
                    cells.push(child)
            }
            result.push(cells)
        }
        return result
    }
    readonly property int columnCount: {
        let count = 0
        for (const cells of cellRows)
            count = Math.max(count, cells.length)
        return count
    }
    readonly property var flatCells: {
        const result = []
        for (let row = 0; row < cellRows.length; row++) {
            const cells = cellRows[row]
            for (let col = 0; col < cells.length; col++)
                result.push({ node: cells[col], row: row, col: col })
        }
        return result
    }
    readonly property var columnAligns: {
        const raw = node && node.attrs.columnalign ? node.attrs.columnalign.trim() : ""
        const parts = raw.length > 0 ? raw.split(/\s+/) : ["center"]
        const result = []
        for (let col = 0; col < columnCount; col++)
            result.push(parts[Math.min(col, parts.length - 1)])
        return result
    }
    readonly property real columnSpacing: node && node.attrs.columnspacing
        ? MathML.lengthToPx(node.attrs.columnspacing, fontSize) : fontSize
    readonly property real rowSpacing: node && node.attrs.rowspacing
        ? MathML.lengthToPx(node.attrs.rowspacing, fontSize) : fontSize * 0.16

    readonly property var metrics: measure()
    implicitWidth: metrics.width
    implicitHeight: metrics.height
    readonly property real mathBaseline: metrics.rowAscents.length > 0
        ? metrics.rowAscents[0] : 0

    Item {
        id: grid
        anchors.fill: parent

        Repeater {
            id: cellsRepeater
            model: root.flatCells

            // 默认子件即 delegate（Composer 先例：显式 delegate: 关键字会把
            // 包装行计入子件块，触发 ORD-1 判序违例）
            MathNode {
                required property var modelData

                node: modelData.node
                fontSize: root.fontSize
                displayMode: root.displayMode
                scriptLevel: root.scriptLevel
                cramped: root.cramped
                color: root.color
                x: root.metrics.colX[modelData.col]
                    + root.alignOffset(modelData.col, implicitWidth)
                y: root.metrics.rowY[modelData.row]
                    + root.metrics.rowAscents[modelData.row] - mathBaseline
            }
        }
    }

    function indexOfCell(rowIndex, colIndex) {
        let index = 0
        for (let row = 0; row < rowIndex; row++)
            index += cellRows[row].length
        return index + colIndex
    }

    function cellAt(rowIndex, colIndex) {
        const cells = cellRows[rowIndex]
        if (!cells || colIndex >= cells.length)
            return null
        return cellsRepeater.itemAt(indexOfCell(rowIndex, colIndex))
    }

    function measure() {
        const count = cellsRepeater.count
        const columns = columnCount
        const colWidths = []
        for (let col = 0; col < columns; col++)
            colWidths.push(0)

        const rowAscents = []
        const rowDescents = []
        for (let row = 0; row < cellRows.length; row++) {
            let ascent = 0
            let descent = 0
            const cells = cellRows[row]
            for (let col = 0; col < cells.length; col++) {
                const cell = cellAt(row, col)
                if (cell === null || count === 0)
                    continue
                colWidths[col] = Math.max(colWidths[col], cell.implicitWidth)
                ascent = Math.max(ascent, cell.mathBaseline)
                descent = Math.max(descent, cell.implicitHeight - cell.mathBaseline)
            }
            rowAscents.push(ascent)
            rowDescents.push(descent)
        }

        const colX = []
        let x = 0
        for (let col = 0; col < columns; col++) {
            colX.push(x)
            x += colWidths[col] + columnSpacing
        }
        const width = columns > 0 ? x - columnSpacing : 0

        const rowY = []
        let y = 0
        for (let row = 0; row < cellRows.length; row++) {
            rowY.push(y)
            y += rowAscents[row] + rowDescents[row] + rowSpacing
        }
        const height = cellRows.length > 0 ? y - rowSpacing : 0

        return {
            colWidths: colWidths,
            colX: colX,
            rowAscents: rowAscents,
            rowDescents: rowDescents,
            rowY: rowY,
            width: width,
            height: height
        }
    }

    function alignOffset(col, cellWidth) {
        const slack = Math.max(0, metrics.colWidths[col] - cellWidth)
        const align = columnAligns[col]
        if (align === "left")
            return 0
        if (align === "right")
            return slack
        return slack / 2
    }
}