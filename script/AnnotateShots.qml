// P2 泳道 N 注释矩阵截图台架（bench 工具，不进应用模块、不过 qmllint 门槛）。
//
// 生产组件面：StreamHostMarkdown（StreamSelectableTextEdit 真钩子，注释模式 md 块
// 注册契约三元组）+ SelectionController / SelectionMenu / QuoteComposer /
// QuoteChip 全部经 Steer 模块直用生产版。选区由 beginAtMeta/updateAtMeta
// 程序化驱动（生产注册面，与 in-app 契约同路）。
//
// 用法：script/annotate-shots.sh 写 <bench-copy-dir>/annotate-config.json 后
//   QT_QPA_PLATFORM=offscreen qml -I <bench-copy-dir> script/AnnotateShots.qml
// config: { "step": "select1|select2|chips|payload|anchor|send",
//           "shot": "落盘路径", "light": true|false }
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import Steer
import StreamDown

ApplicationWindow {
    id: root

    width: 900
    height: 760
    visible: true
    color: Theme.background

    readonly property string configUrl: Qt.resolvedUrl("../build/bench/annotate-config.json")
    property var cfg: null
    // 断言失败计数（阻断 5 真判据）：末帧/兜底退出按非零码直通 shell
    property int failCount: 0
    readonly property string shotPath: cfg ? (cfg.shot || "") : ""
    readonly property string step: cfg ? (cfg.step || "") : ""

    property string payloadText: ""
    property string statusText: "生产块面台架：StreamHostMarkdown（selectionController 真钩子）× 生产 annotate 组件"

    title: "annotate bench"

    Component.onCompleted: {
        forceGuard.restart()
        const xhr = new XMLHttpRequest()
        xhr.onreadystatechange = function() {
            if (xhr.readyState === XMLHttpRequest.DONE) {
                try {
                    root.cfg = JSON.parse(xhr.responseText)
                } catch (e) {
                    console.warn("annotate config 解析失败", xhr.responseText)
                }
                Theme.dark = !(root.cfg && root.cfg.light === true)
                boot.restart()
            }
        }
        xhr.open("GET", configUrl)
        xhr.send()
    }

    Timer {
        id: forceGuard
        interval: 60000
        onTriggered: Qt.exit(root.failCount > 0 ? 1 : 0)
    }

    // cfg 就绪后下一轮事件循环再驱动（绑定落定）
    // 生产块是懒实例化（offscreen 首帧前未挂载），且注释模式 TextEdit 创建
    // 即向控制器登记：轮询到首行 delegate 挂载且登记数落定后才驱动步骤
    Timer {
        id: boot
        interval: 100
        repeat: true
        triggeredOnStart: true
        onTriggered: {
            if (rows.count === 0)
                root.buildRows()
            if (rows.count > 0 && prodList.itemAtIndex(0) !== null
                    && selector.registeredCount >= root.expectedBlocks()) {
                boot.stop()
                root.runStep()
            }
        }
    }

    // 步骤后落定截图
    Timer {
        id: settle
        interval: 400
        onTriggered: root.shoot()
    }

    function shoot() {
        if (root.shotPath !== "") {
            grabRoot.grabToImage(function(result) {
                const saved = result.saveToFile(root.shotPath)
                console.log("SHOT", root.shotPath, "saved:", saved)
                if (!saved)
                    root.failCount++
                Qt.exit(root.failCount > 0 ? 1 : 0)
            })
        } else {
            Qt.quit()
        }
    }

    // 生产转录：每行一个 StreamHostMarkdown（StreamDown 块 ID rowId:index
    // rowId:seq；含表格行验证私有区清洗）。锚定演练只动文本，rowId 不变。
    // ListElement 不吃脚本值，运行时 append 构建。
    ListModel { id: rows }

    function buildRows() {
        rows.append({ rowId: "a1", text: "## 注释矩阵（生产块面）\n\n第一段：跨 delegate 选区由 SelectionController 协调多个只读 TextEdit 的 select(start,end) 完成。" })
        rows.append({ rowId: "a2", text: "第二段：拖过不可选块时按纵向距离吸附最近文本块；松开后菜单贴选区包围盒并集。" })
        rows.append({ rowId: "a3", text: "| 列甲 | 列乙 |\n| --- | --- |\n| 清洗前 | 文本含引擎私有区标记 |\n| 清洗后 | 引用只留可见字符 |" })
        rows.append({ rowId: "a4", text: "第三段：锚点固化 {rowId, blockId, start, end}，跨块引用保留全部锚点。" })
        rows.append({ rowId: "a5", text: "第四段：chips 内文本创建即冻结，流式追加与复用回收不回写。" })
        rows.append({ rowId: "a6", text: "第五段：滚动位移使已提交选区作废；已入 composer 的引用不受影响。" })
    }

    // 期望登记数：StreamDown 按 AST 顶层块拆分——a1 标题+段落 2 块，
    // a3 表格 header+2 行 3 块，其余各 1 块，共 2+1+3+1+1+1=9。
    function expectedBlocks() {
        return 9
    }

    SelectionController {
        id: selector
        listView: prodList
        coordinateRoot: overlay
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
                    text: qsTr("注释矩阵（生产 StreamHostMarkdown 块面 × 生产 annotate 组件）")
                    color: Theme.foreground
                    font.pixelSize: 14
                    font.bold: true
                }
                Item { Layout.fillWidth: true }
                Text {
                    text: root.statusText
                    color: Theme.faint
                    font.pixelSize: 11
                }
            }

            Item {
                id: content
                Layout.fillWidth: true
                Layout.fillHeight: true

                // 左：生产转录（锚定布局，bench 工具求确定性）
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
                        id: prodList
                        anchors.fill: parent
                        anchors.margins: 8
                        clip: true
                        spacing: 14
                        model: rows
                        // 角色门：StreamHostMarkdown 绑定角色文档
                        // 不参与隐式注入——外置 Item 门接角色，显式传给它
                        // （与 TranscriptView assistantGate 同款模式）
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
                                // qmllint disable unqualified
                                selectionController: selector
                                // qmllint enable unqualified
                                document: rowDoc
                            }

                            Component.onCompleted: rowDoc.setMarkdown(rowGate.text)
                        }
                    }

                    // 滚动即清选区（与生产 TranscriptView 同语义）
                    Connections {
                        target: prodList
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
                                text: root.payloadText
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
                        onCompose: (text, quotes) => root.sendNow(text, quotes)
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
            ? Math.max(8, Math.min(root.width - width - 8,
                selector.current.rect.x + selector.current.rect.width / 2 - width / 2))
            : 0
        y: selector.current
            ? (selector.current.rect.y - height - 8 >= 8
                ? selector.current.rect.y - height - 8
                : Math.min(root.height - height - 8, selector.current.rect.y + selector.current.rect.height + 8))
            : 0
        onCommentRequested: root.commitSelection()
    }

    // 菜单点击等价动作：选区 → chip（引用文本+锚点固化）
    function commitSelection() {
        const info = selector.current
        if (!info)
            return
        composer.addQuote(info)
        selector.clearSelection()
        root.statusText = qsTr("已加入 %1 条引用（%2 块）").arg(composer.count).arg(info.blockCount)
    }

    function sendNow(text, quotes) {
        root.payloadText = JSON.stringify({ message: text, quotes: quotes }, null, 2)
        root.statusText = qsTr("sendUser(text, quotes) payload 就绪（%1 条引用）").arg(quotes.length)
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
        const s = root.step
        if (s === "select1") {
            // 单块内跨行选区 → 菜单（字符 6→200，钳到块尾覆盖标题+段落多行）
            if (root.buildQuoteForStep("a1", "a1:0", 6, "a1", "a1:0", 200))
                root.statusText = "单块跨行选区就绪（菜单应贴上方）"
        } else if (s === "select2") {
            // 跨行跨块选区：a1:0 中部 → a4:0 中部（途经表格块，验证私有区清洗）
            if (root.buildQuoteForStep("a1", "a1:0", 10, "a4", "a4:0", 20))
                root.statusText = "跨行跨块选区就绪（2 行 4 块，途经表格块）"
        } else if (s === "chips") {
            if (root.buildQuoteForStep("a1", "a1:0", 10, "a4", "a4:0", 20)) {
                root.commitSelection()
                composer.setComment(0, "这一段的吸附行为和锚点固化要重点复核")
            }
        } else if (s === "payload") {
            if (root.buildQuoteForStep("a1", "a1:0", 10, "a4", "a4:0", 20)) {
                root.commitSelection()
                composer.setComment(0, "跨块引用 payload 形状检查")
                composer.messageText = "看一下 payload"
                composer.fire()
            }
        } else if (s === "anchor") {
            // 锚定稳定性演练：建引用 → 快照 → 流式追加 → 断言不变
            if (root.buildQuoteForStep("a1", "a1:0", 0, "a6", "a6:0", 20)) {
                root.commitSelection()
                const before = JSON.stringify(composer.quotes)
                // 流式追加：首行文本生长（尾块原地扩）+ 追加新行
                rows.setProperty(0, "text",
                    rows.get(0).text + " 流式追加的增量文本，锚点不应漂移。")
                rows.append({
                    rowId: "a7",
                    text: "第六段：流式追加后的新块（复用池重排不影响已固化引用）。"
                })
                const after = JSON.stringify(composer.quotes)
                const ok = before === after
                console.log("ANCHOR", ok ? "OK" : "DRIFT", "len=" + after.length)
                // 三轮评审阻断 5 同口径：断言须有失败通路（旧只 log 不判）
                if (!ok)
                    root.failCount++
                root.statusText = ok ? "锚定稳定：引用文本+锚点不变（ANCHOR OK）" : "锚点漂移！"
            }
        } else if (s === "send") {
            if (root.buildQuoteForStep("a1", "a1:0", 10, "a4", "a4:0", 20)) {
                root.commitSelection()
                composer.setComment(0, "随消息发送的引用")
                composer.messageText = "带引用发送（payload 面板即 sendUser 入参）"
                composer.fire()
            }
        }
        settle.restart()
    }
}
