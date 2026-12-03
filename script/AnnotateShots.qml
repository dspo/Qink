// P2 泳道 N 注释矩阵截图台架（bench 工具，不进应用模块、不过 qmllint 门槛）。
//
// 生产组件面：SelectionController / SelectionMenu / QuoteComposer / QuoteChip
// 全部经 Steer 模块直用生产版。fixture 只替代 MarkdownBlocks 的块暴露面
// （R2 泳道契约形状：selectableBlock 标记 + {rowId, blockId, textEdit}）——
// R2 落地合并后，本台架的 fixture 可切到生产 MarkdownBlocks 复拍。
//
// 用法：script/annotate-shots.sh 写 <bench-copy-dir>/annotate-config.json 后
//   QT_QPA_PLATFORM=offscreen qml -I <bench-copy-dir> script/AnnotateShots.qml
// config: { "step": "select1|select2|chips|payload|anchor|send",
//           "shot": "落盘路径", "light": true|false }
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import Steer

ApplicationWindow {
    id: win

    width: 900
    height: 760
    visible: true
    color: Theme.background

    readonly property string configUrl: Qt.resolvedUrl("../build/bench/annotate-config.json")
    property var cfg: null
    readonly property string shotPath: cfg ? (cfg.shot || "") : ""
    readonly property string step: cfg ? (cfg.step || "") : ""

    property string payloadText: ""
    property string statusText: "fixture 台架：生产 annotate 组件 + R2 契约形状块面"

    title: "annotate bench"

    Component.onCompleted: {
        forceGuard.restart()
        const xhr = new XMLHttpRequest()
        xhr.onreadystatechange = function() {
            if (xhr.readyState === XMLHttpRequest.DONE) {
                try {
                    win.cfg = JSON.parse(xhr.responseText)
                } catch (e) {
                    console.warn("annotate config 解析失败", xhr.responseText)
                }
                Theme.dark = !(win.cfg && win.cfg.light === true)
                boot.restart()
            }
        }
        xhr.open("GET", configUrl)
        xhr.send()
    }

    Timer {
        id: forceGuard
        interval: 60000
        onTriggered: Qt.quit()
    }

    // cfg 就绪后下一轮事件循环再驱动（绑定落定）
    // fixture delegate 是懒实例化（offscreen 首帧前 itemAtIndex 为 null）：
    // 轮询到首个 delegate 挂载后才驱动步骤，否则选区块收集为空
    Timer {
        id: boot
        interval: 100
        repeat: true
        triggeredOnStart: true
        onTriggered: {
            if (fixtureList.count === 0)
                win.buildFixture()
            if (fixtureList.count > 0 && fixtureList.itemAtIndex(0) !== null) {
                boot.stop()
                win.runStep()
            }
        }
    }

    // 步骤后落定截图
    Timer {
        id: settle
        interval: 400
        onTriggered: win.shoot()
    }

    function shoot() {
        if (win.shotPath !== "") {
            grabRoot.grabToImage(function(result) {
                console.log("SHOT", win.shotPath, "saved:", result.saveToFile(win.shotPath))
                Qt.quit()
            })
        } else {
            Qt.quit()
        }
    }

    // fixture 转录：块级行模型（稳定块 ID a1:0..、a2:0..；含表格块验证
    // 私有区清洗）。锚定演练的流式追加只动文本，不换 rowId/blockId。
    // ListElement 不吃脚本值，运行时 append 构建。
    ListModel { id: fixtureRows }

    function buildFixture() {
        fixtureRows.append({ rowId: "a1", blockId: "a1:0", blockText: "## 注释矩阵 fixture\n\n第一段：跨 delegate 选区由 SelectionController 协调多个只读 TextEdit 的 select(start,end) 完成。" })
        fixtureRows.append({ rowId: "a1", blockId: "a1:1", blockText: "第二段：拖过不可选块时按纵向距离吸附最近文本块；松开后菜单贴选区包围盒并集。" })
        fixtureRows.append({ rowId: "a1", blockId: "a1:2", blockText: "| 列甲 | 列乙 |\n| --- | --- |\n| 清洗前 | 文本含引擎私有区标记 |\n| 清洗后 | 引用只留可见字符 |" })
        fixtureRows.append({ rowId: "a2", blockId: "a2:0", blockText: "第三段：锚点固化 {rowId, blockId, start, end}，跨块引用保留全部锚点。" })
        fixtureRows.append({ rowId: "a2", blockId: "a2:1", blockText: "第四段：chips 内文本创建即冻结，流式追加与复用回收不回写。" })
        fixtureRows.append({ rowId: "a2", blockId: "a2:2", blockText: "第五段：滚动位移使已提交选区作废；已入 composer 的引用不受影响。" })
    }

    SelectionController {
        id: selector
        listView: fixtureList
        coordinateRoot: overlay
    }

    // R2 契约形状的可选块（fixture；生产为 MarkdownBlocks 只读 TextEdit 模式）
    Component {
        id: fixtureRow

        TextEdit {
            id: blockEdit
            required property string rowId
            required property string blockId
            required property string blockText
            // 契约暴露面：selectableBlock 标记 + {rowId, blockId, textEdit}
            property bool selectableBlock: true
            text: blockText
            textFormat: TextEdit.MarkdownText
            readOnly: true
            selectByMouse: false
            selectByKeyboard: false
            activeFocusOnPress: false
            persistentSelection: true
            wrapMode: TextEdit.Wrap
            color: Theme.foreground
            font.pixelSize: 14
            width: ListView.view ? ListView.view.width : 0
            selectionColor: Qt.rgba(Theme.primary.r, Theme.primary.g, Theme.primary.b, 0.45)

            MouseArea {
                anchors.fill: parent
                cursorShape: Qt.IBeamCursor
                acceptedButtons: Qt.LeftButton
                onPressed: (mouse) => selector.beginFromItem(blockEdit, mouse.x, mouse.y)
                onPositionChanged: (mouse) => {
                    if (selector.dragging)
                        selector.updateFromItem(blockEdit, mouse.x, mouse.y)
                }
                onReleased: selector.finishDrag()
                onCanceled: selector.cancelDrag()
            }
        }
    }

    Item {
        id: grabRoot
        anchors.fill: parent

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: 12
            spacing: 10

            RowLayout {
                Layout.fillWidth: true
                spacing: 8

                Text {
                    text: qsTr("注释矩阵（fixture 块面 × 生产 annotate 组件）")
                    color: Theme.foreground
                    font.pixelSize: 14
                    font.bold: true
                }
                Item { Layout.fillWidth: true }
                Text {
                    text: win.statusText
                    color: Theme.faint
                    font.pixelSize: 11
                }
            }

            Item {
                id: content
                Layout.fillWidth: true
                Layout.fillHeight: true

                // 左：fixture 转录（锚定布局，bench 工具求确定性）
                Rectangle {
                    id: listPanel
                    anchors.top: parent.top
                    anchors.bottom: parent.bottom
                    anchors.left: parent.left
                    width: parent.width - 344
                    color: Theme.background
                    border.width: 1
                    border.color: Theme.borderColor

                    ListView {
                        id: fixtureList
                        anchors.fill: parent
                        anchors.margins: 8
                        clip: true
                        spacing: 14
                        model: fixtureRows
                        delegate: fixtureRow
                    }

                    // 滚动即清选区（与生产 TranscriptView 同语义）
                    Connections {
                        target: fixtureList
                        function onContentYChanged() {
                            if (selector.current !== null && !selector.dragging)
                                selector.clearSelection()
                        }
                    }
                }

                // 右：payload 面板 + QuoteComposer
                Item {
                    id: sidePanel
                    anchors.top: parent.top
                    anchors.bottom: parent.bottom
                    anchors.right: parent.right
                    width: 330

                    Rectangle {
                        id: payloadPanel
                        anchors.top: parent.top
                        anchors.left: parent.left
                        anchors.right: parent.right
                        anchors.bottom: composer.top
                        anchors.bottomMargin: 10
                        radius: Theme.radiusControl
                        color: Theme.card
                        border.width: 1
                        border.color: Theme.borderColor

                        Column {
                            anchors.fill: parent
                            anchors.margins: 8
                            spacing: 6

                            Text {
                                text: qsTr("payload（sendUser）")
                                color: Theme.faint
                                font.pixelSize: 11
                            }
                            TextArea {
                                width: parent.width
                                height: payloadPanel.height - 40
                                readOnly: true
                                text: win.payloadText
                                color: Theme.foreground
                                font.pixelSize: 11
                                wrapMode: TextEdit.Wrap
                            }
                        }
                    }

                    QuoteComposer {
                        id: composer
                        anchors.left: parent.left
                        anchors.right: parent.right
                        anchors.bottom: parent.bottom
                        onCompose: (text, quotes) => win.sendNow(text, quotes)
                    }
                }
            }
        }

        // 滚动视口外的浮层坐标根（菜单贴选区包围盒并集）
        Item {
            id: overlay
            anchors.fill: parent
            z: 50
        }
    }

    SelectionMenu {
        id: menu
        parent: overlay
        info: selector.current
        visible: selector.current !== null && !selector.dragging
        x: selector.current
            ? Math.max(8, Math.min(win.width - width - 8,
                selector.current.rect.x + selector.current.rect.width / 2 - width / 2))
            : 0
        y: selector.current
            ? (selector.current.rect.y - height - 8 >= 8
                ? selector.current.rect.y - height - 8
                : Math.min(win.height - height - 8, selector.current.rect.y + selector.current.rect.height + 8))
            : 0
        onCommentRequested: win.commitSelection()
    }

    // 菜单点击等价动作：选区 → chip（引用文本+锚点固化）
    function commitSelection() {
        const info = selector.current
        if (!info)
            return
        composer.addQuote(info)
        selector.clearSelection()
        win.statusText = qsTr("已加入 %1 条引用（%2 块）").arg(composer.count).arg(info.blockCount)
    }

    function sendNow(text, quotes) {
        win.payloadText = JSON.stringify({ message: text, quotes: quotes }, null, 2)
        win.statusText = qsTr("sendUser(text, quotes) payload 就绪（%1 条引用）").arg(quotes.length)
        settle.restart()
    }

    function buildQuoteForStep(beginRow, beginBlock, beginPos, endRow, endBlock, endPos) {
        if (!selector.beginAtMeta(beginRow, beginBlock, beginPos))
            return false
        selector.updateAtMeta(endRow, endBlock, endPos)
        selector.finishDrag()
        return selector.current !== null
    }

    function runStep() {
        const s = win.step
        if (s === "select1") {
            // 单块内跨行选区 → 菜单（字符 6→200，钳到块尾覆盖多行）
            if (win.buildQuoteForStep("a1", "a1:0", 6, "a1", "a1:0", 200))
                win.statusText = "单块跨行选区就绪（菜单应贴上方）"
        } else if (s === "select2") {
            // 跨行跨块选区：a1:1 中部 → a2:2 中部（途经表格块，验证私有区清洗）
            if (win.buildQuoteForStep("a1", "a1:1", 10, "a2", "a2:2", 20))
                win.statusText = "跨行跨块选区就绪（2 行 5 块）"
        } else if (s === "chips") {
            if (win.buildQuoteForStep("a1", "a1:1", 10, "a2", "a2:2", 20)) {
                win.commitSelection()
                composer.setComment(0, "这一段的吸附行为和锚点固化要重点复核")
            }
        } else if (s === "payload") {
            if (win.buildQuoteForStep("a1", "a1:1", 10, "a2", "a2:2", 20)) {
                win.commitSelection()
                composer.setComment(0, "跨块引用 payload 形状检查")
                composer.messageText = "看一下 payload"
                composer.fire()
            }
        } else if (s === "anchor") {
            // 锚定稳定性演练：建引用 → 快照 → 流式追加 → 断言不变
            if (win.buildQuoteForStep("a1", "a1:0", 0, "a2", "a2:2", 30)) {
                win.commitSelection()
                const before = JSON.stringify(composer.quotes)
                // 流式追加：同 rowId/blockId 文本生长 + 追加新块
                fixtureRows.setProperty(0, "blockText",
                    fixtureRows.get(0).blockText + " 流式追加的增量文本，锚点不应漂移。")
                fixtureRows.append({
                    rowId: "a3", blockId: "a3:0",
                    blockText: "第六段：流式追加后的新块（复用池重排不影响已固化引用）。"
                })
                const after = JSON.stringify(composer.quotes)
                const ok = before === after
                console.log("ANCHOR", ok ? "OK" : "DRIFT", "len=" + after.length)
                win.statusText = ok ? "锚定稳定：引用文本+锚点不变（ANCHOR OK）" : "锚点漂移！"
            }
        } else if (s === "send") {
            if (win.buildQuoteForStep("a1", "a1:1", 10, "a2", "a2:2", 20)) {
                win.commitSelection()
                composer.setComment(0, "随消息发送的引用")
                composer.messageText = "带引用发送（payload 面板即 sendUser 入参）"
                composer.fire()
            }
        }
        settle.restart()
    }
}
