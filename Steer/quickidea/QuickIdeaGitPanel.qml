pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import Steer

// Git 工具窗（QI-016~QI-019）：变更/暂存/提交/分支/日志图/stash/冲突版本/
// Diff 与比较/目录比较与合并/worktree 列表。所有操作经 GitController/VcsClient。
Rectangle {
    id: root

    required property QuickIdeaController controller
    readonly property GitController git: controller.git

    property string commitMessage: ""
    property string newBranchName: ""
    property string compareRevision: "HEAD"
    property string revisionFrom: "HEAD^"
    property string revisionTo: "HEAD"
    property string dirLeft: ""
    property string dirRight: ""
    property string confirmAction: ""
    property int confirmIndex: -1
    property string confirmName: ""
    property string confirmPath: ""
    property string compareLeft: ""
    property string compareRight: ""

    color: Theme.background

    function askConfirm(action, index, name, message, path) {
        root.confirmAction = action
        root.confirmIndex = index
        root.confirmName = name
        root.confirmPath = path ? String(path) : ""
        confirmText.text = message
        confirmPopup.open()
    }

    function runConfirm() {
        const a = root.confirmAction; const i = root.confirmIndex
        const n = root.confirmName; const p = root.confirmPath
        root.confirmAction = ""; root.confirmPath = ""
        confirmPopup.close()
        root.git.runConfirmedAction(a, i, n, p, root.compareLeft, root.compareRight)
    }

    Component.onCompleted: root.dirLeft = root.controller.projectRoot

    Connections {
        target: root.controller
        function onProjectChanged() {
            root.dirLeft = root.controller.projectRoot
            root.git.refresh()
        }
    }

    Connections {
        target: root.git
        function onCommitFinished(ok) {
            if (ok) root.commitMessage = ""
        }
    }

    Flickable {
        id: flick

        anchors.fill: parent
        anchors.margins: Theme.space5
        contentWidth: width
        contentHeight: body.implicitHeight + Theme.space7
        clip: true
        boundsBehavior: Flickable.StopAtBounds

        Column {
            id: body

            width: flick.width
            spacing: Theme.space5

            // ---- 仓库状态 ----
            RowLayout {
                width: parent.width
                spacing: Theme.space3

                Glyph {
                    name: "branch"
                    size: 12
                    tint: Theme.primary
                }
                Text {
                    Layout.fillWidth: true
                    text: root.git.hasRepository
                        ? (root.git.branchHead.length > 0 ? root.git.branchHead : qsTr("(detached)"))
                        : qsTr("未检测到 Git 仓库")
                    elide: Text.ElideRight
                    font.family: Theme.monoFont
                    font.pixelSize: Theme.uiXs
                    font.weight: Theme.weightSemibold
                    color: Theme.foreground
                }
                QuickIdeaSmallButton {
                    label: qsTr("刷新")
                    onActivated: root.git.refresh()
                }
            }
            Text {
                width: parent.width
                visible: text.length > 0
                text: root.git.upstream.length > 0
                    ? root.git.upstream + "  +" + root.git.ahead + " / -" + root.git.behind
                    : root.git.statusText
                elide: Text.ElideRight
                font.family: Theme.monoFont
                font.pixelSize: Theme.ui2xs
                color: Theme.mutedForeground
            }
            Text {
                width: parent.width
                visible: root.git.operation.length > 0
                text: root.git.operation
                font.pixelSize: Theme.ui2xs
                color: Theme.warn
            }

            // ---- 变更 ----
            RowLayout {
                width: parent.width
                spacing: Theme.space3

                Text {
                    Layout.fillWidth: true
                    text: qsTr("变更（%1）").arg(root.git.changes.count)
                    font.pixelSize: Theme.uiXs
                    font.weight: Theme.weightSemibold
                    color: Theme.foreground
                }
                QuickIdeaSmallButton {
                    label: qsTr("全暂存")
                    onActivated: root.git.stageAll()
                }
                QuickIdeaSmallButton {
                    label: qsTr("全取消")
                    onActivated: root.git.unstageAll()
                }
            }

            Repeater {
                model: root.git.changes

                delegate: Rectangle {
                    id: changeRow
                    required property string path
                    required property string relPath
                    required property string stagedText
                    required property string unstagedText
                    required property int index

                    width: body.width
                    height: 44
                    radius: Theme.radiusSmall
                    color: changeMouse.containsMouse ? Theme.hover : Theme.hoverOff

                    Column {
                        anchors.left: parent.left
                        anchors.leftMargin: Theme.space3
                        anchors.right: parent.right
                        anchors.rightMargin: Theme.space2
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: Theme.space2

                        Row {
                            width: parent.width
                            spacing: Theme.space3

                            Text {
                                width: 22
                                text: changeRow.stagedText + changeRow.unstagedText
                                font.family: Theme.monoFont
                                font.pixelSize: Theme.ui2xs
                                color: Theme.warn
                            }
                            Text {
                                width: parent.width - 28
                                text: changeRow.relPath
                                elide: Text.ElideMiddle
                                font.family: Theme.monoFont
                                font.pixelSize: Theme.ui2xs
                                color: Theme.foreground
                            }
                        }
                        Row {
                            spacing: Theme.space2
                            QuickIdeaSmallButton {
                                visible: changeRow.stagedText.length === 0
                                label: qsTr("暂存")
                                onActivated: root.git.stageRow(changeRow.index)
                            }
                            QuickIdeaSmallButton {
                                visible: changeRow.stagedText.length > 0
                                label: qsTr("取消")
                                onActivated: root.git.unstageRow(changeRow.index)
                            }
                            QuickIdeaSmallButton {
                                visible: changeRow.stagedText.length === 0
                                label: qsTr("丢弃")
                                onActivated: root.askConfirm("discard", changeRow.index, "",
                                    qsTr("丢弃 %1 的未暂存修改？该操作不可撤销。").arg(changeRow.relPath),
                                    changeRow.path)
                            }
                            QuickIdeaSmallButton {
                                label: qsTr("Diff")
                                onActivated: root.git.openDiff(changeRow.path,
                                    changeRow.stagedText.length > 0)
                            }
                            QuickIdeaSmallButton {
                                visible: changeRow.stagedText.length === 0
                                    && changeRow.unstagedText.length === 0
                                label: qsTr("冲突")
                                onActivated: root.git.loadConflictVersions(changeRow.path)
                            }
                        }
                    }

                    MouseArea {
                        id: changeMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        onClicked: root.git.openDiff(changeRow.path,
                            changeRow.stagedText.length > 0)
                    }
                }
            }

            // ---- 提交 / Stash ----
            QuickIdeaTextField {
                width: parent.width
                placeholderText: qsTr("提交信息")
                text: root.commitMessage
                onEdited: function(text) { root.commitMessage = text }
                onAccepted: root.commitNow()
            }
            RowLayout {
                width: parent.width
                spacing: Theme.space3
                QuickIdeaSmallButton {
                    label: qsTr("提交")
                    primary: true
                    enabled: root.commitMessage.trim().length > 0
                    onActivated: root.commitNow()
                }
                QuickIdeaSmallButton {
                    label: qsTr("Stash 暂存")
                    onActivated: root.git.stashPush(root.commitMessage)
                }
            }

            Repeater {
                model: root.git.stashes

                delegate: Rectangle {
                    id: stashRow
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    width: body.width
                    height: 26
                    radius: Theme.radiusSmall
                    color: Theme.hoverOff

                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: Theme.space3
                        anchors.rightMargin: Theme.space2
                        spacing: Theme.space2

                        Text {
                            Layout.fillWidth: true
                            text: "#" + stashRow.modelData.index + " " + stashRow.modelData.message
                            elide: Text.ElideRight
                            font.pixelSize: Theme.ui2xs
                            color: Theme.foreground
                        }
                        QuickIdeaSmallButton {
                            label: qsTr("应用")
                            onActivated: root.git.stashApply(stashRow.modelData.index, false)
                        }
                        QuickIdeaSmallButton {
                            label: qsTr("Pop")
                            onActivated: root.askConfirm("stashPop", stashRow.modelData.index, "",
                                qsTr("Pop stash #%1？").arg(stashRow.modelData.index))
                        }
                        QuickIdeaSmallButton {
                            label: qsTr("删除")
                            onActivated: root.askConfirm("stashDrop", stashRow.modelData.index, "",
                                qsTr("删除 stash #%1？该操作不可撤销。").arg(stashRow.modelData.index))
                        }
                    }
                }
            }

            // ---- 分支 ----
            Text {
                text: qsTr("分支（%1）").arg(root.git.branches.length)
                font.pixelSize: Theme.uiXs
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            Repeater {
                model: root.git.branches

                delegate: Rectangle {
                    id: branchRow
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    width: body.width
                    height: 26
                    radius: Theme.radiusSmall
                    color: branchRow.modelData.current ? Theme.accent : Theme.hoverOff

                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: Theme.space3
                        anchors.rightMargin: Theme.space2
                        spacing: Theme.space2

                        Text {
                            Layout.fillWidth: true
                            text: (branchRow.modelData.current ? "* " : "") + branchRow.modelData.name
                            elide: Text.ElideRight
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.ui2xs
                            color: Theme.foreground
                        }
                        QuickIdeaSmallButton {
                            visible: !branchRow.modelData.current
                            label: qsTr("切换")
                            onActivated: root.git.checkoutBranch(branchRow.modelData.name)
                        }
                        QuickIdeaSmallButton {
                            visible: !branchRow.modelData.current
                            label: qsTr("合并")
                            onActivated: root.askConfirm("branchMerge", -1, branchRow.modelData.name,
                                qsTr("合并分支 %1 到当前分支？").arg(branchRow.modelData.name))
                        }
                        QuickIdeaSmallButton {
                            visible: !branchRow.modelData.current
                            label: qsTr("变基")
                            onActivated: root.askConfirm("branchRebase", -1, branchRow.modelData.name,
                                qsTr("将当前分支变基到 %1？").arg(branchRow.modelData.name))
                        }
                        QuickIdeaSmallButton {
                            visible: !branchRow.modelData.current
                            label: qsTr("删")
                            onActivated: root.askConfirm("branchDelete", -1, branchRow.modelData.name,
                                qsTr("删除分支 %1？该操作不可撤销。").arg(branchRow.modelData.name))
                        }
                    }
                }
            }
            RowLayout {
                width: parent.width
                spacing: Theme.space3
                QuickIdeaTextField {
                    Layout.fillWidth: true
                    placeholderText: qsTr("新分支名")
                    text: root.newBranchName
                    onEdited: function(text) { root.newBranchName = text }
                }
                QuickIdeaSmallButton {
                    label: qsTr("创建")
                    enabled: root.newBranchName.trim().length > 0
                    onActivated: root.createBranchNow()
                }
            }

            // ---- 提交日志（多分支 lane 图） ----
            Text {
                text: qsTr("提交日志（%1）").arg(root.git.commits.length)
                font.pixelSize: Theme.uiXs
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            Repeater {
                model: root.git.commits

                delegate: Rectangle {
                    id: logRow
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    required property int index
                    width: body.width
                    height: 30
                    radius: Theme.radiusSmall
                    color: logMouse.containsMouse ? Theme.hover : Theme.hoverOff

                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: Theme.space2
                        anchors.rightMargin: Theme.space3
                        spacing: Theme.space3

                        Item {
                            Layout.preferredWidth: 56
                            Layout.preferredHeight: 28

                            Repeater {
                                model: Number(logRow.modelData.laneCount || 1)
                                delegate: Rectangle {
                                    id: laneLine
                                    required property int index
                                    x: 6 + laneLine.index * 12
                                    y: 0
                                    width: 1
                                    height: 28
                                    color: (logRow.modelData.activeLanes || []).indexOf(laneLine.index) >= 0
                                        ? Theme.borderColor : "transparent"
                                }
                            }
                            Repeater {
                                model: logRow.modelData.edges || []
                                delegate: Rectangle {
                                    id: laneEdge
                                    // BND-1: Qt model delegate payload
                                    required property var modelData
                                    x: 6 + Math.min(Number(laneEdge.modelData.from || 0),
                                        Number(laneEdge.modelData.to || 0)) * 12 + 1
                                    y: 14
                                    width: Math.abs(Number(laneEdge.modelData.to || 0)
                                        - Number(laneEdge.modelData.from || 0)) * 12
                                    height: 1
                                    color: Theme.borderColor
                                    visible: Number(laneEdge.modelData.from || 0)
                                        !== Number(laneEdge.modelData.to || 0)
                                }
                            }
                            Rectangle {
                                x: 6 + Number(logRow.modelData.lane || 0) * 12 - 3
                                y: 10
                                width: 7
                                height: 7
                                radius: 4
                                color: Number(logRow.modelData.lane || 0) === 0
                                    ? Theme.up : Theme.info
                            }
                        }
                        Text {
                            Layout.preferredWidth: 46
                            text: logRow.modelData.shortId
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.ui2xs
                            color: Theme.faint
                        }
                        Text {
                            Layout.fillWidth: true
                            text: logRow.modelData.summary
                            elide: Text.ElideRight
                            font.pixelSize: Theme.ui2xs
                            color: Theme.foreground
                        }
                        Text {
                            visible: String(logRow.modelData.refs || "").length > 0
                            text: String(logRow.modelData.refs || "")
                            elide: Text.ElideRight
                            Layout.maximumWidth: 80
                            font.pixelSize: Theme.ui2xs
                            color: Theme.up
                        }
                    }

                    MouseArea {
                        id: logMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        onClicked: root.git.openCommitDetails(logRow.index)
                    }
                }
            }

            Text {
                width: parent.width
                visible: root.git.commitDetailsVisible
                text: root.git.commitDetailId + " · " + root.git.commitDetailMessage
                elide: Text.ElideRight
                wrapMode: Text.Wrap
                font.pixelSize: Theme.ui2xs
                color: Theme.mutedForeground
            }
            Repeater {
                model: root.git.commitDetailsVisible ? root.git.commitFiles : []
                delegate: Rectangle {
                    id: commitFileRow
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    required property int index
                    width: body.width
                    height: 22
                    radius: Theme.radiusSmall
                    color: commitMouse.containsMouse ? Theme.hover : Theme.hoverOff

                    Text {
                        anchors.left: parent.left
                        anchors.leftMargin: Theme.space3
                        anchors.verticalCenter: parent.verticalCenter
                        text: commitFileRow.modelData.kind + "  " + commitFileRow.modelData.path
                        elide: Text.ElideRight
                        font.pixelSize: Theme.ui2xs
                        color: Theme.foreground
                    }
                    MouseArea {
                        id: commitMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        onClicked: root.git.openCommitFile(commitFileRow.index)
                    }
                }
            }

            // ---- 修订 Diff ----
            Text {
                text: qsTr("修订比较 / Diff")
                font.pixelSize: Theme.uiXs
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            RowLayout {
                width: parent.width
                spacing: Theme.space2
                QuickIdeaTextField {
                    Layout.fillWidth: true
                    placeholderText: qsTr("从 revision")
                    text: root.revisionFrom
                    onEdited: function(text) { root.revisionFrom = text }
                }
                QuickIdeaTextField {
                    Layout.fillWidth: true
                    placeholderText: qsTr("到 revision")
                    text: root.revisionTo
                    onEdited: function(text) { root.revisionTo = text }
                }
            }
            QuickIdeaSmallButton {
                label: qsTr("加载修订 Diff 文件")
                onActivated: root.git.loadRevisionFiles(root.revisionFrom, root.revisionTo)
            }
            Repeater {
                model: root.git.revisionFiles
                delegate: Rectangle {
                    id: revisionRow
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    required property int index
                    width: body.width
                    height: 22
                    radius: Theme.radiusSmall
                    color: revisionMouse.containsMouse ? Theme.hover : Theme.hoverOff

                    Text {
                        anchors.left: parent.left
                        anchors.leftMargin: Theme.space3
                        anchors.verticalCenter: parent.verticalCenter
                        text: revisionRow.modelData.kind + "  " + revisionRow.modelData.path
                        elide: Text.ElideRight
                        font.pixelSize: Theme.ui2xs
                        color: Theme.foreground
                    }
                    MouseArea {
                        id: revisionMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        onClicked: root.git.openRevisionFile(revisionRow.index)
                    }
                }
            }
            RowLayout {
                width: parent.width
                spacing: Theme.space3
                QuickIdeaTextField {
                    Layout.fillWidth: true
                    placeholderText: qsTr("比较基线 revision")
                    text: root.compareRevision
                    onEdited: function(text) { root.compareRevision = text }
                }
                QuickIdeaSmallButton {
                    label: qsTr("比较目录")
                    onActivated: root.git.comparePaths([root.controller.projectRoot],
                        root.compareRevision)
                }
            }
            Repeater {
                model: root.git.compareFiles
                delegate: Rectangle {
                    id: compareRow
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    required property int index
                    width: body.width
                    height: 24
                    radius: Theme.radiusSmall
                    color: compareMouse.containsMouse ? Theme.hover : Theme.hoverOff

                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: Theme.space3
                        anchors.rightMargin: Theme.space3
                        spacing: Theme.space3
                        Text {
                            Layout.preferredWidth: 60
                            text: compareRow.modelData.kind
                            elide: Text.ElideRight
                            font.pixelSize: Theme.ui2xs
                            color: Theme.faint
                        }
                        Text {
                            Layout.fillWidth: true
                            text: compareRow.modelData.path + "  +"
                                + compareRow.modelData.added + " -" + compareRow.modelData.removed
                            elide: Text.ElideMiddle
                            font.pixelSize: Theme.ui2xs
                            color: Theme.foreground
                        }
                    }
                    MouseArea {
                        id: compareMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        onClicked: root.git.openCompareFile(compareRow.index)
                    }
                }
            }
            QuickIdeaSmallButton {
                visible: root.git.compareFiles.length > 0
                label: qsTr("关闭比较")
                onActivated: root.git.closeCompare()
            }

            // ---- 任意目录比较与合并 ----
            Text {
                text: qsTr("目录比较与合并")
                font.pixelSize: Theme.uiXs
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            QuickIdeaTextField {
                width: parent.width
                placeholderText: qsTr("左目录")
                text: root.dirLeft
                onEdited: function(text) { root.dirLeft = text }
            }
            QuickIdeaTextField {
                width: parent.width
                placeholderText: qsTr("右目录")
                text: root.dirRight
                onEdited: function(text) { root.dirRight = text }
            }
            QuickIdeaSmallButton {
                label: qsTr("比较目录对")
                enabled: root.dirLeft.trim().length > 0 && root.dirRight.trim().length > 0
                onActivated: {
                    root.compareLeft = root.dirLeft.trim()
                    root.compareRight = root.dirRight.trim()
                    root.git.compareDirectories(root.compareLeft, root.compareRight)
                }
            }
            Text {
                width: parent.width
                visible: root.git.directoryProgress.length > 0
                text: root.git.directoryProgress
                font.pixelSize: Theme.ui2xs
                color: Theme.mutedForeground
            }
            Repeater {
                model: root.git.directoryEntries
                delegate: Rectangle {
                    id: dirRow
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    required property int index
                    width: body.width
                    height: 26
                    radius: Theme.radiusSmall
                    color: dirMouse.containsMouse ? Theme.hover : Theme.hoverOff

                    RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: Theme.space3
                        anchors.rightMargin: Theme.space2
                        spacing: Theme.space2

                        Text {
                            Layout.preferredWidth: 54
                            text: dirRow.modelData.status
                            elide: Text.ElideRight
                            font.pixelSize: Theme.ui2xs
                            color: Theme.faint
                        }
                        Text {
                            Layout.fillWidth: true
                            text: dirRow.modelData.path
                            elide: Text.ElideMiddle
                            font.pixelSize: Theme.ui2xs
                            color: Theme.foreground
                        }
                        QuickIdeaSmallButton {
                            label: qsTr("→ 覆盖到右")
                            enabled: String(dirRow.modelData.leftKind || "").length > 0
                            onActivated: root.askConfirm("dirMergeRight", dirRow.index, "",
                                qsTr("用左侧目录（%1）的内容覆盖右侧目录（%2）中的 %3？该操作会覆盖目标文件且不可撤销。")
                                    .arg(root.compareLeft).arg(root.compareRight)
                                    .arg(dirRow.modelData.path),
                                String(dirRow.modelData.path))
                        }
                        QuickIdeaSmallButton {
                            label: qsTr("← 覆盖到左")
                            enabled: String(dirRow.modelData.rightKind || "").length > 0
                            onActivated: root.askConfirm("dirMergeLeft", dirRow.index, "",
                                qsTr("用右侧目录（%1）的内容覆盖左侧目录（%2）中的 %3？该操作会覆盖目标文件且不可撤销。")
                                    .arg(root.compareRight).arg(root.compareLeft)
                                    .arg(dirRow.modelData.path),
                                String(dirRow.modelData.path))
                        }
                    }
                    MouseArea {
                        id: dirMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        onClicked: root.git.openDirectoryEntry(dirRow.index)
                    }
                }
            }
            QuickIdeaSmallButton {
                visible: root.git.directoryEntries.length > 0
                label: qsTr("关闭目录比较")
                onActivated: root.git.closeDirectoryCompare()
            }

            // ---- Worktree ----
            Text {
                text: qsTr("Worktree（%1）").arg(root.controller.worktrees.length)
                font.pixelSize: Theme.uiXs
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            QuickIdeaSmallButton {
                label: qsTr("刷新 worktree")
                onActivated: root.controller.refreshWorktrees()
            }
            Repeater {
                model: root.controller.worktrees
                delegate: Rectangle {
                    id: wtRow
                    // BND-1: Qt model delegate payload
                    required property var modelData
                    width: body.width
                    height: 48
                    radius: Theme.radiusSmall
                    color: wtRow.modelData.current ? Theme.accent : Theme.hoverOff
                    border.width: 1
                    border.color: wtRow.modelData.current ? Theme.primary : Theme.line

                    Column {
                        anchors.left: parent.left
                        anchors.leftMargin: Theme.space3
                        anchors.right: actions.left
                        anchors.rightMargin: Theme.space2
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: 1

                        Text {
                            width: parent.width
                            text: wtRow.modelData.branch
                            elide: Text.ElideRight
                            font.pixelSize: Theme.ui2xs
                            font.weight: Theme.weightMedium
                            color: Theme.foreground
                        }
                        Text {
                            width: parent.width
                            text: wtRow.modelData.dir
                            elide: Text.ElideRight
                            font.family: Theme.monoFont
                            font.pixelSize: Theme.ui2xs
                            color: Theme.mutedForeground
                        }
                    }
                    Row {
                        id: actions
                        anchors.right: parent.right
                        anchors.rightMargin: Theme.space2
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: Theme.space2
                        QuickIdeaSmallButton {
                            visible: !wtRow.modelData.current
                            label: qsTr("切换")
                            onActivated: root.controller.switchWorktree(wtRow.modelData.path)
                        }
                        QuickIdeaSmallButton {
                            label: qsTr("新 Sheet")
                            onActivated: root.controller.openWorktreeInNewSheet(wtRow.modelData.path)
                        }
                    }
                }
            }
        }
    }

    function commitNow() {
        if (root.commitMessage.trim().length === 0) return
        root.git.commit(root.commitMessage)
    }

    function createBranchNow() {
        if (root.newBranchName.trim().length === 0) return
        root.git.createBranch(root.newBranchName.trim())
        root.newBranchName = ""
    }
    Popup {
        id: confirmPopup
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: 340
        modal: true
        closePolicy: Popup.CloseOnEscape
        padding: Theme.space7
        background: Rectangle {
            radius: Theme.radiusCard
            color: Theme.popover
            border.width: 1
            border.color: Theme.borderColor
        }
        contentItem: Column {
            spacing: Theme.space5
            Text {
                id: confirmText
                width: parent.width
                wrapMode: Text.Wrap
                font.pixelSize: Theme.uiSm
                color: Theme.foreground
            }
            Row {
                anchors.right: parent.right
                spacing: Theme.space3
                QuickIdeaSmallButton {
                    label: qsTr("取消")
                    onActivated: confirmPopup.close()
                }
                QuickIdeaSmallButton {
                    label: qsTr("确认")
                    primary: true
                    onActivated: root.runConfirm()
                }
            }
        }
    }

}
