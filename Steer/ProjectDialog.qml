pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Dialogs

// 新建项目对话框：名称 + 原生多选目录（NativeFolderPicker，一次可选 N 根），
// 无手输路径。创建写 projects.json（Workspaces.createProject 多根签名）。
Rectangle {
    id: dialogRoot

    // 全屏 scrim
    anchors.fill: parent
    color: Theme.scrim
    z: 500

    property var onCreated: null

    // 草稿：根目录列表 [{path, primary}]
    property var rootsDraft: []
    property string nameDraft: ""
    property string errorText: ""

    // 开合唯一事实源是 ShellStore.projectDialogOpen（Main.qml 的 visible 绑定它）：
    // 这里只写状态位，绝不命令式写 visible——命令式写会销毁绑定，
    // 首次取消/创建之后「新建项目」入口将永久无反应
    function close() {
        ShellStore.projectDialogOpen = false
    }
    // 显示时重置草稿并聚焦（visible 由状态位绑定驱动，无命令式 open）
    onVisibleChanged: {
        if (!visible)
            return
        nameDraft = ""
        rootsDraft = []
        errorText = ""
        nameInput.text = ""
        nameInput.forceActiveFocus()
    }
    function urlToPath(u) {
        let s = String(u)
        if (s.indexOf("file://") === 0) {
            s = decodeURIComponent(s.slice(7))
            while (s.length > 1 && s.charAt(s.length - 1) === "/")
                s = s.slice(0, -1)
        }
        return s
    }

    function addRoot(path) {
        for (let i = 0; i < rootsDraft.length; i++)
            if (rootsDraft[i].path === path)
                return
        let list = rootsDraft.slice()
        list.push({ path: path, primary: list.length === 0 })
        rootsDraft = list
    }
    function setPrimary(path) {
        let list = []
        for (let i = 0; i < rootsDraft.length; i++)
            list.push({ path: rootsDraft[i].path, primary: rootsDraft[i].path === path })
        rootsDraft = list
    }
    function removeRoot(path) {
        let list = []
        for (let i = 0; i < rootsDraft.length; i++)
            if (rootsDraft[i].path !== path)
                list.push({ path: rootsDraft[i].path, primary: false })
        if (list.length > 0)
            list[0].primary = true
        rootsDraft = list
    }
    readonly property bool canCreate: rootsDraft.length > 0

    function create() {
        if (!canCreate) {
            errorText = qsTr("还没有根目录；至少选择一个文件夹。")
            return
        }
        // 全 rootsDraft 传后端（曾经截断 [0] 只落主根，其余根静默丢失）
        let rec = Workspaces.createProject(nameDraft, rootsDraft)
        if (rec.error !== undefined) {
            errorText = rec.error
            return
        }
        if (dialogRoot.onCreated)
            dialogRoot.onCreated(rec)
        close()
    }

    MouseArea {
        anchors.fill: parent
        onClicked: dialogRoot.close()   // 点击遮罩 = 取消
    }

    // 居中卡片
    Rectangle {
        id: card
        anchors.centerIn: parent
        width: 480
        height: cardColumn.implicitHeight + 40
        radius: Theme.radiusCard
        color: Theme.card
        border.width: 1
        border.color: Theme.borderColor

        MouseArea { anchors.fill: parent }   // 阻断透传

        FolderDialog {
            id: folderDialog
            // 降级路径：Linux 无 GTK 也无 portal 时单选逐个添加（能力降级不报错）
            onAccepted: dialogRoot.addRoot(dialogRoot.urlToPath(folderDialog.selectedFolder))
        }

        // 原生多选目录（macOS/Windows/Linux）：一次 N 根按序并入草稿，
        // 重复选择经 addRoot 去重；全链不可用回退上面的 FolderDialog
        Connections {
            target: NativeFolderPicker
            function onFoldersReady(paths) {
                for (let i = 0; i < paths.length; i++)
                    dialogRoot.addRoot(String(paths[i]))
            }
            function onNativeUnavailable() {
                folderDialog.open()
            }
        }

        Column {
            id: cardColumn
            anchors.fill: parent
            anchors.margins: Theme.space7
            spacing: Theme.space5

            Text {
                text: qsTr("新建项目")
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }

            Text {
                text: qsTr("名称")
                font.pixelSize: Theme.uiSm
                color: Theme.mutedForeground
            }

            Rectangle {
                width: parent.width
                height: 36
                radius: Theme.radiusControl
                color: Theme.background
                border.width: 1
                border.color: nameInput.activeFocus ? Theme.primary : Theme.borderColor

                TextInput {
                    id: nameInput
                    anchors.fill: parent
                    anchors.leftMargin: Theme.space5
                    anchors.rightMargin: Theme.space5
                    anchors.verticalCenter: parent.verticalCenter
                    font.pixelSize: Theme.uiBase
                    color: Theme.foreground
                    clip: true
                    onTextChanged: dialogRoot.nameDraft = text

                    Text {
                        visible: nameInput.text === ""
                        anchors.verticalCenter: parent.verticalCenter
                        text: qsTr("默认跟随主目录")
                        font.pixelSize: Theme.uiBase
                        color: Theme.faint
                    }
                }
            }

            Item {
                width: parent.width
                height: 28

                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: qsTr("根目录")
                    font.pixelSize: Theme.uiSm
                    color: Theme.mutedForeground
                }
                Rectangle {
                    id: pickButton
                    anchors.verticalCenter: parent.verticalCenter
                    anchors.right: parent.right
                    width: pickRow.implicitWidth + 20
                    height: 28
                    radius: Theme.radiusControl
                    color: pickMouse.containsMouse ? Theme.hover : Theme.card
                    border.width: 1
                    border.color: Theme.line
                    opacity: pickMouse.pressed ? 0.7 : 1
                    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                    Row {
                        id: pickRow
                        anchors.centerIn: parent
                        spacing: Theme.space3
                        leftPadding: 10
                        rightPadding: 10

                        Glyph {
                            anchors.verticalCenter: parent.verticalCenter
                            name: "folder"
                            size: 11
                            tint: Theme.mutedForeground
                        }
                        Text {
                            anchors.verticalCenter: parent.verticalCenter
                            text: qsTr("选择文件夹…")
                            font.pixelSize: Theme.uiSm
                            font.weight: Theme.weightMedium
                            color: Theme.foreground
                        }
                    }
                    MouseArea {
                        id: pickMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: NativeFolderPicker.pickFolders(qsTr("选择文件夹"))
                    }
                }
            }

            // 根目录列表
            Repeater {
                model: dialogRoot.rootsDraft

                delegate: Rectangle {
                    id: rootRow
                    required property var modelData
                    required property int index
                    width: cardColumn.width
                    height: 44
                    radius: Theme.radiusControl
                    color: Theme.background
                    border.width: 1
                    border.color: Theme.line

                    Glyph {
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.left: parent.left
                        anchors.leftMargin: Theme.space5
                        name: "folder"
                        size: 12
                        tint: Theme.mutedForeground
                    }

                    Column {
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.left: parent.left
                        anchors.leftMargin: Theme.space9
                        anchors.right: parent.right
                        anchors.rightMargin: 150 // tuned: row-action reservation
                        spacing: Theme.space1

                        Text {
                            text: {
                                let parts = String(rootRow.modelData.path).split("/").filter(function(s) { return s !== "" })
                                return parts.length ? parts[parts.length - 1] : rootRow.modelData.path
                            }
                            font.pixelSize: Theme.uiSm
                            font.weight: Theme.weightMedium
                            color: Theme.foreground
                            elide: Text.ElideRight
                            width: parent.width
                        }
                        Text {
                            text: rootRow.modelData.path
                            font.pixelSize: Theme.ui2xs
                            color: Theme.faint
                            elide: Text.ElideMiddle
                            width: parent.width
                        }
                    }

                    // 主目录徽标 / 设为主目录
                    Rectangle {
                        visible: rootRow.modelData.primary
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.right: parent.right
                        anchors.rightMargin: Theme.space9
                        width: primaryLabel.implicitWidth + 16
                        height: 18
                        radius: Theme.radiusFull
                        color: Theme.brandTint
                        Text {
                            id: primaryLabel
                            anchors.centerIn: parent
                            text: qsTr("主目录")
                            font.pixelSize: Theme.ui2xs
                            font.weight: Theme.weightMedium
                            color: Theme.brand
                        }
                    }
                    Item {
                        visible: !rootRow.modelData.primary
                        width: 52
                        height: 24
                        opacity: setPrimaryMouse.pressed ? 0.7 : 1
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.right: parent.right
                        anchors.rightMargin: Theme.space9
                        Text {
                            anchors.centerIn: parent
                            text: qsTr("设为主目录")
                            font.pixelSize: Theme.uiXs
                            color: setPrimaryMouse.containsMouse ? Theme.foreground : Theme.mutedForeground
                        }
                        MouseArea {
                            id: setPrimaryMouse
                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: Qt.PointingHandCursor
                            onClicked: dialogRoot.setPrimary(rootRow.modelData.path)
                        }
                    }

                    IconButton {
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.right: parent.right
                        anchors.rightMargin: Theme.space2
                        width: 20
                        baseSize: 24
                        name: "close"
                        iconSize: 10
                        onActivated: dialogRoot.removeRoot(rootRow.modelData.path)
                    }
                }
            }

            Text {
                text: qsTr("一次可选多个文件夹；首个入选为主目录，列表内可改设或移除。")
                font.pixelSize: Theme.uiSm
                color: Theme.faint
                wrapMode: Text.WordWrap
                width: parent.width
            }

            Text {
                visible: dialogRoot.errorText !== ""
                text: dialogRoot.errorText
                font.pixelSize: Theme.uiXs
                color: Theme.destructive
                wrapMode: Text.WordWrap
                width: parent.width
            }

            Row {
                anchors.right: parent.right
                spacing: Theme.space4

                // 取消
                Rectangle {
                    width: cancelLabel.implicitWidth + 24
                    height: 32
                    radius: Theme.radiusControl
                    color: cancelMouse.containsMouse ? Theme.hover : Theme.hoverOff
                    border.width: 1
                    border.color: Theme.line
                    opacity: cancelMouse.pressed ? 0.7 : 1
                    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                    Text {
                        id: cancelLabel
                        anchors.centerIn: parent
                        text: qsTr("取消")
                        font.pixelSize: Theme.uiSm
                        font.weight: Theme.weightMedium
                        color: Theme.foreground
                    }
                    MouseArea {
                        id: cancelMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        onClicked: dialogRoot.close()
                    }
                }

                // 创建
                Rectangle {
                    width: createLabel.implicitWidth + 24
                    height: 32
                    radius: Theme.radiusControl
                    color: Theme.primary
                    opacity: dialogRoot.canCreate ? (createMouse.pressed ? 0.8 : (createMouse.containsMouse ? 0.9 : 1)) : 0.4
                    Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                    Text {
                        id: createLabel
                        anchors.centerIn: parent
                        text: qsTr("新建项目")
                        font.pixelSize: Theme.uiSm
                        font.weight: Theme.weightMedium
                        color: Theme.primaryForeground
                    }
                    MouseArea {
                        id: createMouse
                        anchors.fill: parent
                        hoverEnabled: true
                        cursorShape: Qt.PointingHandCursor
                        enabled: dialogRoot.canCreate
                        onClicked: dialogRoot.create()
                    }
                }
            }
        }
    }
}
