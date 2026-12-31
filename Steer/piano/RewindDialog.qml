pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import Steer

// RewindDialog —— 回卷本轮改动的文件（四期，前镜像）。Popover 基座与 RenamePrompt
// 同构（宿主 Composer 持锚，向上浮）：
//   打开：宿主先 conversation.rewindList(at) → rewindListReply(at, files) 到达后
//         openWith(at, files)。files = [{ path, hasPreImage, currentChanged, skipped? }]。
//   勾选：默认全选「可回卷」行（hasPreImage 且未在轮后被改）；不可回卷行置灰并说明原因。
//   确认：rewindApplied 回来前禁用确认钮；结果行（恢复 N 个 / 跳过 M 个）留在弹层里。
//   固定一句：bash 命令改动的文件不在回卷范围（前镜像只覆盖 write / edit / ast_edit）。
// 本件不接 conversation：文件清单与恢复调用归宿主（sheet），本件只管清单呈现与勾选。
Popup {
    id: root

    // 本轮首条 pi.user 条目 id（宿主注入；原样回传给 rewindFiles）
    property string at: ""
    // 文件清单（宿主注入，[{path, hasPreImage, currentChanged, skipped?}]）
    property list<var> files: []
    // 恢复结果（宿主注入 { restored: string[], skipped: [{path, reason}] }；空 = 未恢复）
    property list<var> restored: []
    property list<var> skipped: []
    // 恢复进行中（宿主置位，防重复确认）
    property bool applying: false

    // 已勾选路径（JSON 字符串承载，不新增 property var）
    property string selectedJson: "[]"

    signal rewindRequested(string at, var paths, bool force)

    implicitWidth: 460
    // 行高由 TextMetrics 推导（14px 单字号 + 上下内衬）；列表视口与 delegate 同源
    TextMetrics {
        id: rowLineRuler
        font.family: PianoTokens.sans
        font.pixelSize: Theme.uiLg
        text: "Ag\u56de\u5377"
    }
    readonly property real rowHeight: Math.max(28, Math.ceil(rowLineRuler.height) + 8)
    padding: Theme.space4
    closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
    modal: false
    focus: true

    background: PopoverPlate {
        open: root.visible
    }

    // 不可回卷原因（空 = 可回卷）：无前镜像（过大 / 二进制 / 非普通文件）才是真阻塞；
    // 本轮新增的文件有前镜像（exists:false = 回卷即删除），可回卷
    function blockedReason(f) {
        const skipped = f.skipped !== undefined ? String(f.skipped) : ""
        if (skipped === "skipped:large") return qsTr("文件过大，未留前镜像")
        if (skipped === "skipped:binary") return qsTr("二进制文件，未留前镜像")
        if (skipped === "skipped:not-file") return qsTr("不是普通文件（目录 / 链接 / 管道），不可回卷")
        if (skipped === "skipped:evicted") return qsTr("前镜像已过期清理，不可回卷")
        if (!f.hasPreImage) return qsTr("无轮前记录")
        return ""
    }

    // 风险提示（空 = 无）：轮后又被改的文件可回卷，但会覆盖轮后改动——勾选即 force
    function warnReason(f) {
        return f.currentChanged ? qsTr("轮后又有改动，回卷将覆盖") : ""
    }

    // 按路径查文件行（清单很小，线性）
    function fileOf(path) {
        for (let i = 0; i < root.files.length; i++)
            if (String(root.files[i].path) === String(path)) return root.files[i]
        return null
    }

    function selectedPaths() {
        return JSON.parse(root.selectedJson)
    }

    function isSelected(path) {
        return root.selectedPaths().indexOf(String(path)) >= 0
    }

    // 勾选切换（不可回卷行忽略）
    function toggle(path) {
        const f = root.fileOf(path)
        if (f === null || root.blockedReason(f) !== "") return
        const sel = root.selectedPaths()
        const i = sel.indexOf(String(path))
        if (i >= 0) sel.splice(i, 1)
        else sel.push(String(path))
        root.selectedJson = JSON.stringify(sel)
    }

    // 默认勾选：可回卷且无风险提示的行（轮后又改的不默认勾，避免误覆盖）
    function defaultSelection(fileList) {
        const sel = []
        for (let i = 0; i < fileList.length; i++)
            if (root.blockedReason(fileList[i]) === "" && root.warnReason(fileList[i]) === "")
                sel.push(String(fileList[i].path))
        return JSON.stringify(sel)
    }

    // 打开：重置状态、默认全选可回卷行
    function openWith(atId, fileList) {
        root.at = String(atId)
        root.files = fileList
        root.restored = []
        root.skipped = []
        root.applying = false
        root.selectedJson = root.defaultSelection(fileList)
        root.open()
    }

    // 勾选里有「轮后又改」的行 → 须强制回卷
    function needsForce(paths) {
        for (let i = 0; i < root.files.length; i++) {
            const f = root.files[i]
            if (paths.indexOf(String(f.path)) >= 0 && f.currentChanged) return true
        }
        return false
    }

    function accept() {
        if (root.applying || root.at === "") return
        const paths = root.selectedPaths()
        if (paths.length === 0) return
        root.applying = true
        root.rewindRequested(root.at, paths, root.needsForce(paths))
    }

    contentItem: ColumnLayout {
        spacing: Theme.space3

        Text {
            text: qsTr("回卷本轮改动的文件")
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiLg
            font.weight: Theme.weightSemibold
            color: Theme.foreground
        }

        Text {
            Layout.fillWidth: true
            text: qsTr("把本轮 write / edit 改过的文件恢复到轮前内容。bash 命令改动的文件不在回卷范围。")
            wrapMode: Text.Wrap
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiLg
            color: Theme.mutedForeground
        }

        // 文件清单
        ListView {
            id: fileList
            objectName: "rewindFileList"
            Layout.fillWidth: true
            Layout.preferredHeight: Math.min(root.files.length, 8) * root.rowHeight
            clip: true
            interactive: true
            model: root.files
            Accessible.role: Accessible.List
            Accessible.name: qsTr("本轮改动的文件")

            delegate: Item {
                id: row
                required property var modelData
                required property int index

                width: fileList.width
                height: root.rowHeight
                readonly property string reason: root.blockedReason(row.modelData)
                readonly property bool blocked: row.reason !== ""
                // 风险行（轮后又改）：可勾选，警示色；勾选即 force 回卷
                readonly property string warning: root.warnReason(row.modelData)

                Accessible.role: Accessible.ListItem
                Accessible.checkable: true
                Accessible.checked: root.isSelected(row.modelData.path)
                Accessible.name: row.modelData.path + (row.blocked ? " — " + row.reason
                    : (row.warning !== "" ? " — " + row.warning : ""))
                Accessible.onToggleAction: if (!row.blocked) root.toggle(row.modelData.path)

                RowLayout {
                    anchors.fill: parent
                    spacing: Theme.space2

                    Rectangle {
                        id: checkbox
                        objectName: "rewindCheck_" + row.index
                        Layout.preferredWidth: 14
                        Layout.preferredHeight: 14
                        radius: 3
                        color: root.isSelected(row.modelData.path) ? Theme.primary : Theme.inset
                        border.width: 1
                        border.color: row.blocked ? Theme.line
                            : (root.isSelected(row.modelData.path) ? Theme.primary : Theme.line)
                        opacity: row.blocked ? 0.5 : 1
                        Glyph {
                            anchors.centerIn: parent
                            visible: root.isSelected(row.modelData.path)
                            name: "check"
                            size: 10
                            tint: Theme.primaryForeground
                        }
                        MouseArea {
                            anchors.fill: parent
                            enabled: !row.blocked
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.toggle(row.modelData.path)
                        }
                    }

                    Text {
                        Layout.fillWidth: true
                        text: row.modelData.path
                        elide: Text.ElideMiddle
                        font.family: PianoTokens.mono
                        font.pixelSize: Theme.uiLg
                        color: row.blocked ? Theme.faint : Theme.foreground
                    }

                    Text {
                        visible: row.blocked || row.warning !== ""
                        text: row.blocked ? row.reason : row.warning
                        font.family: PianoTokens.sans
                        font.pixelSize: Theme.uiLg
                        color: row.blocked ? Theme.faint : Theme.warn
                    }
                }
            }
        }

        // 结果行（恢复后）
        Text {
            objectName: "rewindResult"
            Layout.fillWidth: true
            visible: root.restored.length > 0 || root.skipped.length > 0
            text: qsTr("已恢复 %1 个文件").arg(root.restored.length)
                  + (root.skipped.length > 0 ? qsTr("，跳过 %1 个").arg(root.skipped.length) : "")
            wrapMode: Text.Wrap
            font.family: PianoTokens.sans
            font.pixelSize: Theme.uiLg
            color: Theme.up
        }

        RowLayout {
            Layout.fillWidth: true
            Item { Layout.fillWidth: true }

            Button {
                objectName: "rewindCancel"
                text: qsTr("取消")
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                onClicked: root.close()
            }
            Button {
                id: confirmBtn
                objectName: "rewindConfirm"
                text: qsTr("回卷")
                font.family: PianoTokens.sans
                font.pixelSize: Theme.uiLg
                enabled: !root.applying && root.selectedPaths().length > 0
                onClicked: root.accept()
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("回卷所选文件")
            }
        }
    }
}
