// 泳道 A 修复验收截图台架（bench 工具，不进应用模块；入 script/lint.sh 门禁）：
// 目视帧四张 + 模型弹层开态断言（评审 D-101/D-203/D-401/D-204/D-403 闭环证据；
// 弹层是挂窗口 overlay 的 Popup，board 抓帧拍不到，开态帧见自检 fix5_model_panel.png）。
// 用法：script/fixa-shots.sh 写 build/bench/fixa-config.json 后
//   QT_QPA_PLATFORM=offscreen qml -I <bench-copy-dir> script/FixaShots.qml
// config: { "step": "buttons|editing|queuechip|picker|escafter|reuse",
//           "shot": "落盘路径（空 = 纯断言步，不拍帧）", "light": true|false }
// ASSERT 行带 pass= 判据（评审三轮阻断项 5）：FAIL 累计 failCount，
// 抓帧完成后 Qt.exit(1) 非零退出；驱动器超时兜底同样计失败。
import QtQuick
import QtQuick.Controls.Basic
import Steer

ApplicationWindow {
    id: root

    width: 720
    height: 900
    visible: true
    color: "#161616"

    readonly property string configUrl: Qt.resolvedUrl("../build/bench/fixa-config.json")
    property var cfg: null
    readonly property string shotPath: cfg ? (cfg.shot || "") : ""
    readonly property string step: cfg ? (cfg.step || "") : ""

    // 断言失败计数（评审三轮阻断项 5）：pass=false 或落盘失败/超时 → 非零退出
    property int failCount: 0
    // editing 步：翻编辑态前实测的用户行静息高（撑高判据的基线）
    property int idleRowHeight: 0

    Timer {
        id: forceGuard
        interval: 30000
        // 超时兜底 = 台架失败（驱动器就绪条件未达成，如编辑态撑高不达标）
        onTriggered: {
            root.failCount++
            root.finish()
        }
    }

    // ASSERT 行格式保持 "ASSERT <name> <detail> pass=<bool>"，FAIL 累计计数
    function assertLine(name, ok, detail) {
        if (!ok)
            root.failCount++
        console.log("ASSERT " + name + " " + detail + " pass=" + ok)
    }

    // 抓帧完成后的统一退出判定（grab 回调异步，退出必须晚于断言与落盘）
    function finish() {
        Qt.exit(root.failCount > 0 ? 1 : 0)
    }

    function shoot() {
        if (root.shotPath !== "") {
            board.grabToImage(function(result) {
                const saved = result.saveToFile(root.shotPath)
                console.log("SHOT", root.shotPath, "saved:", saved)
                if (!saved)
                    root.failCount++
                root.finish()
            })
        } else {
            root.finish()
        }
    }

    // qml 工具语境无 QtTest.findChild：自写深度遍历（按 objectName）
    function findDescendant(node, name) {
        if (node === null || node === undefined)
            return null
        if (node.objectName === name)
            return node
        const kids = node.children
        for (let i = 0; i < kids.length; i++) {
            const hit = findDescendant(kids[i], name)
            if (hit !== null)
                return hit
        }
        return null
    }

    Item {
        id: board
        anchors.fill: parent
        Rectangle { anchors.fill: parent; color: "#161616" }

        // ---- 步骤 1/2/4/5：转录台（生产 ThinkingSheet 全装配）----
        ThinkingSheet {
            id: sheet
            anchors.fill: parent
            sheetId: "thinking:fixa"
            handle: benchHandle
            lifecycle: benchLifecycle
            shellReporting: false
            autoOpen: false
            visible: root.step !== "queuechip" && root.step !== "reuse"
        }
        // ---- 步骤 3：queue 面板（收起态芯片 + 编辑面）----
        QueuePanel {
            id: queuePanel
            anchors.fill: parent
            anchors.margins: 40
            visible: root.step === "queuechip"
            items: [
                { id: "q1", lane: "steering", text: "补充用例：复用池复位回归断言", mode: "steer" },
                { id: "q2", lane: "follow_up", text: "把 sweep 的宽限期配置挪进 settings", mode: "queue" }
            ]
        }

        // ---- 步骤 5：复用池同文行转录（独立视图：30 行同文 assistant）----
        TranscriptView {
            id: reuseView
            anchors.fill: parent
            visible: root.step === "reuse"
            annotationController: selector
        }
        SelectionController {
            id: selector
            listView: reuseView.listView
            coordinateRoot: reuseView
        }
        SelectionMenu {
            id: reuseMenu
            parent: reuseView
            info: selector.current
            visible: selector.current !== null && !selector.dragging
            x: visible && info !== null
                ? Math.max(8, Math.min(reuseView.width - width - 8, info.rect.x + info.rect.width / 2 - width / 2))
                : 0
            y: visible && info !== null ? info.rect.y - height - 8 : 0
        }
    }

    SheetHandle {
        id: benchHandle
        sheetId: "fixa"
    }
    SheetLifecycle {
        id: benchLifecycle
        sheetId: "fixa"
    }

    Component.onCompleted: {
        forceGuard.restart()
        const xhr = new XMLHttpRequest()
        xhr.onreadystatechange = function() {
            if (xhr.readyState === XMLHttpRequest.DONE) {
                try {
                    root.cfg = JSON.parse(xhr.responseText)
                } catch (e) {
                    console.warn("fixa config 解析失败", xhr.responseText)
                    Qt.exit(1) // config 解析失败：台架失败而非静默成功
                    return
                }
                boot.restart()
            }
        }
        xhr.open("GET", configUrl)
        xhr.send()
    }

    function buildReuseRows() {
        // 30 行同文 assistant（rowId 各异）：复用池换行后同文不误锚
        reuseView.clearAll()
        const SAME = "复用池回归：选中锚必须随行身份（rowId）走，同文行不得串锚。"
        for (let i = 0; i < 30; i++) {
            reuseView.reduce({ type: "message", role: "assistant", rowSeq: i, text: SAME })
        }
        reuseView.jumpToRow(24) // 顶部行回收进复用池，24 行取复用实例
    }

    // cfg 就绪后下一轮事件循环再驱动（绑定落定）
    Timer {
        id: boot
        interval: 150
        onTriggered: {
            if (root.step === "buttons") {
                // 空闲直发：用户行命令排（改 / 分叉）可见可用
                sheet.routeSend("为什么这段代码会死循环？", null, "queue")
                driveButtons.restart()
            } else if (root.step === "editing") {
                // 行内编辑态：编辑器撑高不溢出（命令排让位）
                sheet.routeSend("为什么这段代码会死循环？", null, "queue")
                driveEdit.restart()
            } else if (root.step === "queuechip") {
                // 芯片点击进编辑（点击通路由 qmltest mouseClick 证据；
                // 本帧目视编辑面渲染）
                queuePanel.beginEdit("q1")
                shootTimer.restart()
            } else if (root.step === "picker") {
                // 开态断言步（不拍帧）：模型弹层是挂窗口 overlay 的 Popup，board 抓帧
                // 拍不到——拍了就是关态假证据；开态帧由 THINKING_SHEET 自检的
                // window grab 产出（fix5_model_panel.png）
                sheet.composerItem.openModelPicker()
                pickerCheck.restart()
            } else if (root.step === "escafter") {
                // Esc 后帧：面板关、焦点回输入框（caret 可见 = 键盘活）
                sheet.composerItem.openModelPicker()
                sheet.composerItem.closeModelPicker()
                shootTimer.restart()
            } else if (root.step === "reuse") {
                root.buildReuseRows()
                driveReuse.restart()
            }
        }
    }

    // 命令排帧驱动：等 RowActions 实例化（接线生效）即拍
    Timer {
        id: driveButtons
        interval: 250
        repeat: true
        onTriggered: {
            const host = root.userActionsHost()
            // 就绪判据：行动作件已实例化且有静息高。不写死 px——行高随排版改版
            //（user rail 重构 28 → 24），写死即永不触拍、静默超时
            if (host !== null && host.item !== null && host.item.implicitHeight > 0) {
                root.assertLine("row-actions-wired",
                    host.item.row !== null && String(host.item.row.kind) === "user",
                    "row=" + JSON.stringify(host.item.row))
                root.shoot()
            }
        }
    }

    // 用户行 host 探针（buttons/editing 共用）
    function userActionsHost() {
        const tv = sheet.transcriptView
        for (let i = tv.rowCount - 1; i >= 0; i--) {
            if (tv.rowsModel.get(i).kind !== "user")
                continue
            const item = tv.listView.itemAtIndex(i)
            if (item === null)
                continue
            const host = findDescendant(item, "rowActionsHost")
            if (host !== null)
                return host
        }
        return null
    }

    // 编辑态驱动：等用户行实例化后翻编辑态，编辑器撑高即拍
    Timer {
        id: driveEdit
        interval: 300
        repeat: true
        onTriggered: {
            const host = root.userActionsHost()
            if (host === null || host.item === null || host.item.implicitHeight <= 0)
                return
            if (!host.item.editing) {
                root.idleRowHeight = host.item.implicitHeight
                host.item.editing = true
                return
            }
            // 撑高超过实测静息高即判据（不达标永不触拍 → forceGuard 超时计失败）
            if (host.item.implicitHeight > root.idleRowHeight) {
                root.assertLine("inline-edit-height", host.item.implicitHeight > root.idleRowHeight,
                    "idle=" + root.idleRowHeight + " h=" + host.item.implicitHeight)
                root.shoot()
            }
        }
    }

    // 复用帧驱动：在复用行上起选 → 拖拽提交 → 菜单出现 → 断言行即拍
    Timer {
        id: driveReuse
        interval: 250
        repeat: true
        onTriggered: {
            if (selector.current === null) {
                // 复用行（24）文本内起选拖拽（控制器元数据面驱动）
                const ok = selector.beginAtMeta("a24", "a24:0", 4)
                if (!ok)
                    return
                selector.updateAtMeta("a24", "a24:0", 40)
                selector.finishDrag()
                return
            }
            const a = selector.current.anchors
            root.assertLine("reuse-anchor", String(a[0].rowId) === "a24",
                "rowId=" + String(a[0].rowId) + " blockId=" + String(a[0].blockId))
            root.shoot()
        }
    }

    // 兜底拍（queuechip/escafter 直驱；其余由各自驱动器就绪触发）
    Timer {
        id: shootTimer
        interval: 320
        onTriggered: {
            if (root.step === "escafter")
                root.assertEscClosed()
            root.shoot()
        }
    }

    // Esc 后关态断言（帧附带的判据）：弹层关、焦点回输入框
    function assertEscClosed() {
        const c = sheet.composerItem
        root.assertLine("model-picker-closed", !c.modelPickerOpen,
            "modelPickerOpen=" + c.modelPickerOpen)
        root.assertLine("focus-back-input", c.inputArea.editor.activeFocus,
            "editorActiveFocus=" + c.inputArea.editor.activeFocus)
    }

    // 模型弹层开态 + 锚定断言（弹层入场过渡落定后取）：parent 即模型钮，贴钮侧
    //（上翻：底缘 = 钮顶 − gap）留 gap、右缘对齐
    Timer {
        id: pickerCheck
        interval: 320
        onTriggered: {
            const c = sheet.composerItem
            const pop = c.benchModelPopover
            const verticalOk = pop.opensAbove
                ? Math.abs(pop.y + pop.height + c.popoverGap) <= 0.5
                : Math.abs(pop.y - pop.parent.height - c.popoverGap) <= 0.5
            root.assertLine("model-picker-open", c.modelPickerOpen && pop.visible,
                "modelPickerOpen=" + c.modelPickerOpen)
            root.assertLine("model-picker-anchored",
                pop.parent.objectName === "modelPickerButton" && verticalOk
                    && Math.abs(pop.x + pop.width - pop.parent.width) <= 0.5,
                "parent=" + pop.parent.objectName + " opensAbove=" + pop.opensAbove
                + " x=" + pop.x + " y=" + pop.y + " w=" + pop.width + " h=" + pop.height)
            root.finish()
        }
    }
}
