// P3 泳道 J：IME 组合态守卫 QtQuick.Test 用例（QInputMethodEvent 注入级证据，
// 经 SteerIme/ImeInject C++ 单例合成 preedit→commit 投递进 Qt 事件管线，
// 非 OS 级真机输入法，如实披露——不走平台 IME 会话，无候选窗/提交键路由；
// 组合→提交的 TextEdit 处理路径与真机同径）。
//
// 生产组件面：SuggestWidget（inputMethodComposing 守卫）× SelectionController
// × StreamHostMarkdown × QuoteComposer（批注 chip 行）× AnnotationEditorCard
// （锚定批注编辑卡）全经 Steer 模块直用生产版。
//
// 覆盖：
//   1. suggest 组合态不触发：preedit 中的触发符不弹层；commit 后恢复评估弹层
//   2. suggest 弹层开态下组合态不动旧状态（守卫防异步源闪空的 IME 半边）
//   3. 注释选区组合态不落选区：批注框组合期间转录选区保持、组合不落成选区
//   4. 批注框 commit 不丢字：preedit 被 commitString 恰好替换，payload 同步
pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtTest
import Steer
import StreamDown
import SteerIme 1.0

Item {
    id: root

    width: 720
    height: 640

    readonly property string shotDir: "build/shots/approval_ime/"
    property int pendingShots: 0

    ListModel { id: rows }

    Component.onCompleted: {
        rows.append({ rowId: "r1", text: "首段：IME 组合态守卫——组合中的输入不触发补全、不落选区。" })
        rows.append({ rowId: "r2", text: "次段：提交事件把 preedit 恰好替换为 commitString，批注不丢字。" })
        rows.append({ rowId: "r3", text: "链接段：无链接用例，纯文本块参与选区保持断言。" })
    }

    SelectionController {
        id: selector
        listView: prodList
        coordinateRoot: root
    }

    Item {
        id: stage
        anchors.fill: parent

        ListView {
            id: prodList

            anchors.fill: parent
            anchors.leftMargin: 12
            anchors.rightMargin: 12
            anchors.topMargin: 8
            clip: true
            spacing: 14
            model: rows

            delegate: Item {
                id: rowGate

                required property string rowId
                required property string text

                width: ListView.view ? ListView.view.width : 0
                height: mdb.implicitHeight

                StreamDocument {
                    id: rowDoc
                    breaks: true
                }

                StreamHostMarkdown {
                    id: mdb
                    width: parent.width
                    rowId: rowGate.rowId
                    selectionController: selector
                    document: rowDoc
                }

                Component.onCompleted: rowDoc.setMarkdown(rowGate.text)
            }
        }

        // suggest 场景：宿主输入框（Composer 同构最小面）+ 生产弹层/注册表
        Rectangle {
            id: inputWrap
            x: 12
            y: root.height - 120
            width: root.width - 24
            height: 64
            radius: 8
            color: Theme.card
            border.width: 1
            border.color: editor.activeFocus ? Theme.primary : Theme.borderColor

            TextArea {
                id: editor
                objectName: "imeEditor"
                x: 8
                y: 8
                width: parent.width - 16
                height: parent.height - 16
                wrapMode: TextEdit.Wrap
                font.pixelSize: 14
                color: Theme.foreground
                background: null
                activeFocusOnTab: true
            }

            SuggestWidget {
                id: suggest
                editor: editor
                triggers: suggestTriggers.triggers
            }
        }
    }

    SuggestTriggers {
        id: suggestTriggers
    }

    // 批注框（生产 QuoteComposer）：「commit 不丢字」与选区保持的宿主面
    QuoteComposer {
        id: composer
        objectName: "imeComposer"
        x: 12
        y: root.height - height - 130
        width: root.width - 24
    }

    // 生产锚定批注编辑卡（TranscriptView 内同款组件）：批注输入 IME 组合守卫
    AnnotationEditorCard {
        id: commentCard
        objectName: "imeCommentCard"
        visible: composer.count > 0
        x: 24
        y: 240
        number: 1
        quoteText: "被引用的原文"
        onSaveRequested: (comment) => {
            if (composer.count > 0) composer.setComment(0, comment)
        }
    }

    TestCase {
        id: testCase
        when: windowShown
        name: "ImeGuards"

        function init() {
            selector.clearSelection()
            composer.clearQuotes()
            editor.clear()
            suggest.close()
        }

        function blockMeta(blockId) {
            selector.refreshBlocks()
            for (let i = 0; i < selector.blocks.length; i++) {
                if (selector.blocks[i].blockId === blockId)
                    return selector.blocks[i]
            }
            return null
        }

        function pointInRoot(blockId, dx, dy) {
            const b = blockMeta(blockId)
            if (b === null)
                return Qt.point(0, 0)
            const p = b.te.mapToItem(root, dx, dy)
            return Qt.point(p.x, p.y)
        }

        function commentEditor() {
            // 生产锚定编辑卡的批注输入框（objectName 契约）
            const stack = [commentCard]
            while (stack.length > 0) {
                const cur = stack.pop()
                const kids = cur.children
                for (let i = 0; i < kids.length; i++) {
                    const k = kids[i]
                    if (k.objectName === "annotationEditorInput")
                        return k
                    stack.push(k)
                }
            }
            return null
        }

        function takeShot(name) {
            root.pendingShots++
            root.grabToImage(function(result) {
                root.pendingShots--
                console.log("SHOT", name, "saved:", result.saveToFile(root.shotDir + name))
            })
        }

        function test_suggestComposingDoesNotTrigger() {
            // 1. preedit 里的触发符不弹层：组合态 evaluate 早退（生产守卫）。
            //    口径：组合文本不进 TextEdit.text（preedit 不落 text 属性）
            editor.forceActiveFocus()
            verify(ImeInject.preedit(editor, "/mo"), "Object exists")
            verify(editor.inputMethodComposing)
            compare(editor.text, "")
            // textChanged → evaluate 已跑（守卫早退）：稳定后仍不开
            tryVerify(function() { return !suggest.open })
            compare(suggest.items.length, 0)
            compare(suggest.tokenStart, -1)

            // 2. commit 后恢复评估：commitString 替换 preedit，触发符生效
            verify(ImeInject.commit(editor, "/mo"))
            verify(!editor.inputMethodComposing)
            tryCompare(suggest, "open", true)
            verify(suggest.items.length > 0)
            compare(suggest.query, "mo")
            compare(editor.text, "/mo")
        }

        function test_suggestOpenIgnoresComposition() {
            // 开态下组合：守卫不动旧状态（items 保留，异步源不闪空）
            editor.forceActiveFocus()
            editor.text = "/mo"
            editor.cursorPosition = editor.text.length
            tryCompare(suggest, "open", true)
            const countBefore = suggest.items.length
            const queryBefore = suggest.query
            verify(ImeInject.preedit(editor, "del"))
            verify(editor.inputMethodComposing)
            // 组合期间：弹层不关、清单不重查（同 token 同 query 快路径也不进）
            verify(suggest.open)
            compare(suggest.items.length, countBefore)
            compare(suggest.query, queryBefore)

            // commit 空串（组合放弃）：preedit 清空、弹层恢复过滤评估
            verify(ImeInject.commit(editor, ""))
            verify(!editor.inputMethodComposing)
            compare(editor.text, "/mo")
            tryVerify(function() { return suggest.open })
        }

        function test_annotateSelectionNotDuringComposing() {
            // 拖选建选区 → 批注框组合：组合态不落选区（选区保持、块文本不动）
            composer.addQuote({ text: "选区保持用引用", source: { rowId: "r1", blockId: "r1:0", start: 0, end: 6 } })
            tryCompare(selector, "registeredCount", 3)
            const p0 = pointInRoot("r1:0", 15, 6)
            const p1 = pointInRoot("r1:0", 120, 6)
            mouseDrag(root, p0.x, p0.y, p1.x - p0.x, 0, Qt.LeftButton)
            tryVerify(function() { return selector.current !== null })
            const selBefore = String(selector.current.text)
            verify(selBefore.length > 0)

            const cmt = commentEditor()
            verify(!!cmt, "Object exists")
            cmt.forceActiveFocus()
            verify(ImeInject.preedit(cmt, "组"))
            verify(cmt.inputMethodComposing)
            takeShot("ime-composing-selection-kept.png")
            tryVerify(function() { return root.pendingShots === 0 })

            // 组合期间选区不落：选区仍在、块内组合不写成选区
            verify(selector.current !== null)
            compare(String(selector.current.text), selBefore)
            const b = blockMeta("r1:0")
            verify(b !== null, "Object exists")
            compare(b.te.selectedText, selBefore)

            // commit：批注入文、选区依旧完整
            verify(ImeInject.commit(cmt, "批注甲"))
            verify(!cmt.inputMethodComposing)
            compare(String(selector.current.text), selBefore)
            compare(b.te.selectedText, selBefore)
        }

        function test_quoteCommentCommitKeepsCharacters() {
            // 批注编辑卡 commit 不丢字：preedit 恰好被 commitString 替换，保存回填 chip 行
            composer.addQuote({ text: "被引用的原文", source: { rowId: "r1", blockId: "r1:0", start: 0, end: 6 } })
            tryCompare(composer, "count", 1)
            const cmt = commentEditor()
            verify(!!cmt, "Object exists")
            cmt.forceActiveFocus()

            verify(ImeInject.preedit(cmt, "ab"))
            verify(cmt.inputMethodComposing)
            // preedit 阶段：组合文本不落 text 属性（不进 text/payload）
            compare(cmt.text, "")

            verify(ImeInject.commit(cmt, "批注乙"))
            verify(!cmt.inputMethodComposing)
            compare(cmt.text, "批注乙")
            keyClick(Qt.Key_Return)
            tryCompare(composer, "count", 1)
            compare(composer.quotes[0].comment, "批注乙")

            // 连续两次注入不丢字：commit 累积追加
            verify(ImeInject.preedit(cmt, "xy"))
            verify(ImeInject.commit(cmt, "续"))
            compare(cmt.text, "批注乙续")
            keyClick(Qt.Key_Return)
            compare(composer.quotes[0].comment, "批注乙续")
        }
    }
}
