pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 行内数学富文本组件（机制 B，wave 后续接线面）：富文本路径中的
// <span data-tex="…" data-display="…"> 占位经 MathDoc.setHtml 嵌入自定义
// 文本对象（PNG）；本组件自洽封装 TextEdit + copy/Cut 钩子。使用方提供
// bodyHtml（含 data-tex span），并放置一个 MathCache 实例承接按需渲染。
TextEdit {
    id: root

    // 富文本源（HTML，含 <span data-tex="E=mc^2">…</span> 占位）
    property string bodyHtml: ""
    // 行字号（px）：任意值经 MathDoc 0.5px 量化入档
    property real bodySize: 16

    readOnly: true
    selectByMouse: true
    selectByKeyboard: true
    textFormat: TextEdit.RichText
    wrapMode: TextEdit.Wrap
    color: "#e8e8ea"
    font.pixelSize: Math.round(bodySize)

    function applyDoc() {
        if (root.bodyHtml === "")
            return
        MathDoc.fontPixels = root.bodySize
        MathDoc.setHtml(root.textDocument, root.bodyHtml)
    }

    onBodySizeChanged: root.applyDoc()
    onBodyHtmlChanged: root.applyDoc()
    // 声明式初值不触发 onChanged：完成时首刷
    Component.onCompleted: root.applyDoc()

    // copy/Cut 拦截：选区含数学对象时重建 $tex$ / $$tex$$ 写剪贴板。
    // 延迟覆盖语义见 MathDoc.copySelection（默认通道先走，下一拍覆盖）。
    Keys.onPressed: function(event) {
        const isCopy = event.matches(StandardKey.Copy)
        const isCut = event.matches(StandardKey.Cut)
        if (!isCopy && !isCut)
            return
        if (root.selectionStart === root.selectionEnd)
            return
        if (isCopy)
            MathDoc.copySelection(root.textDocument, root.selectionStart, root.selectionEnd)
        else
            MathDoc.cutSelection(root.textDocument, root.selectionStart, root.selectionEnd)
        event.accepted = true
    }
}
