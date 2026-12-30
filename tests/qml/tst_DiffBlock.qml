// I-7 回归：多文件 diff 语料实证——inHunk 在 diff --git/文件头边界复位，
// 节间空行与 index/mode 文件头不再误计 ctx 行（旧行为行号漂移）；
// hunk 内裸空行（I-705）与末尾换行伪影语义保持。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 480
    height: 600

    Component {
        id: diffComp

        DiffBlock {
            width: 440
        }
    }

    TestCase {
        name: "DiffBlockParse"
        when: windowShown

        function _lines(block) {
            return block.lines
        }

        function test_multi_file_corpus_no_ghost_ctx() {
            const corpus = [
                "diff --git a/a.txt b/a.txt",
                "index 1111111..2222222 100644",
                "--- a/a.txt",
                "+++ b/a.txt",
                "@@ -1,3 +1,3 @@",
                " ctx1",
                "-old",
                "+new",
                " ctx2",
                "",
                "diff --git a/b.txt b/b.txt",
                "index 3333333..4444444 100644",
                "--- a/b.txt",
                "+++ b/b.txt",
                "@@ -10,2 +10,2 @@",
                " ctxB",
                "-oldB",
                "+newB"
            ].join("\n")
            const block = diffComp.createObject(root, { diffText: corpus })
            verify(block !== null, "Component exists")
            const lines = _lines(block)
            let hunks = 0
            let ctx = 0
            let ghost = 0
            for (let i = 0; i < lines.length; i++) {
                const l = lines[i]
                if (l.type === "hunk") hunks++
                if (l.type === "ctx") {
                    ctx++
                    // 节间空行/文件头不得落 ctx（旧 bug 实证面）
                    if (l.text === "" || l.text.indexOf("diff --git") === 0
                            || l.text.indexOf("index ") === 0)
                        ghost++
                }
            }
            compare(hunks, 2)
            compare(ctx, 3, "ctx 恰 3 行（ctx1/ctx2/ctxB）")
            compare(ghost, 0, "节间空行与文件头零误计")
            // 文件头 meta 渲染不占行号
            for (let j = 0; j < lines.length; j++) {
                if (lines[j].text.indexOf("diff --git") === 0
                        || lines[j].text.indexOf("index ") === 0) {
                    compare(lines[j].type, "meta")
                    compare(lines[j].oldNo, "")
                    compare(lines[j].newNo, "")
                }
            }
            // 第二文件 hunk 行号从 @@ 头重置（不受第一文件进号污染）
            let ctxB = null
            let newB = null
            for (let k = 0; k < lines.length; k++) {
                if (lines[k].text === "ctxB") ctxB = lines[k]
                if (lines[k].text === "newB") newB = lines[k]
            }
            verify(ctxB !== null)
            compare(ctxB.oldNo, "10")
            compare(ctxB.newNo, "10")
            verify(newB !== null)
            compare(newB.newNo, "11")
            block.destroy()
        }

        function test_bare_empty_line_in_hunk_counts_and_trailing_artifact_skipped() {
            // I-705 语义保持：hunk 内裸空行占行号；末尾 split 伪影不算行
            const corpus = [
                "@@ -5,3 +5,3 @@",
                " head",
                "",
                " tail",
                ""
            ].join("\n")
            const block = diffComp.createObject(root, { diffText: corpus })
            verify(block !== null, "Component exists")
            const lines = _lines(block)
            compare(lines.length, 4, "hunk + 3 行（末尾伪影剔除）")
            compare(lines[1].oldNo, "5")
            compare(lines[2].type, "ctx", "裸空行占行号")
            compare(lines[2].oldNo, "6")
            compare(lines[2].newNo, "6")
            compare(lines[2].text, "")
            compare(lines[3].oldNo, "7")
            block.destroy()
        }

        function test_no_newline_marker_is_meta() {
            const corpus = [
                "@@ -1,1 +1,1 @@",
                "-old",
                "\\ No newline at end of file",
                "+new"
            ].join("\n")
            const block = diffComp.createObject(root, { diffText: corpus })
            verify(block !== null, "Component exists")
            const lines = _lines(block)
            compare(lines.length, 4)
            compare(lines[2].type, "meta")
            compare(lines[2].oldNo, "")
            compare(lines[3].newNo, "1", "标记行不占行号")
            block.destroy()
        }

        function test_row_background_is_square() {
            const corpus = ["@@ -1,2 +1,2 @@", " ctx", "-old", "+new"].join("\n")
            const block = diffComp.createObject(root, { diffText: corpus })
            verify(block !== null, "Component exists")
            const row = findChild(block, "diffRow")
            verify(row !== null, "行背景已实例化")
            compare(row.radius, 0, "diff 行着色直角")
            block.destroy()
        }
    }
}