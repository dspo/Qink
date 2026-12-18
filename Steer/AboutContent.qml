pragma ComponentBehavior: Bound
import QtQuick

// 关于 Steer 的内容面：应用图标 + 「Steer.app <version>(+<short commit>)」标题行
//（复制控件随行）+ provenance 纵轴——label 列右对齐贴中缝细线、value 列左
// 对齐离线，行行同轴线（布局语义 clean-room 吸纳自 manox-app about.rs /
// nsh-pi about-ui.tsx）。事实源 = AboutInfo C++ 单例（编译期 CMake 注入 +
// 运行时 API）。复制把结构化信息块写剪贴板，按钮闪「已复制」两秒。
// 外壳是独立顶窗 AboutWindow.qml（manox 形态）；本组件只负责内容，关闭/
// 居中/单实例归外壳与 ShellStore.aboutOpen。
Item {
    id: aboutRoot

    // 复制按钮闪态：仅复制后两秒内为真；重开归零（外壳 onVisibleChanged 重置）
    property bool copied: false

    // 标题行：版本串自带 v 前缀（CMake 注入，git tag 单一事实源，见根
    // CMakeLists 版本事实源段）；工作区构建的版本已嵌短 commit，不重复追加
    // +commit；无 git 元数据的构建停留在裸版本
    readonly property string headline: AboutInfo.gitCommit !== "" && !AboutInfo.appVersion.includes(AboutInfo.gitCommit)
        ? qsTr("Steer.app %1+%2").arg(AboutInfo.appVersion).arg(AboutInfo.gitCommit)
        : qsTr("Steer.app %1").arg(AboutInfo.appVersion)

    // provenance 行（显示顺序）。label 是产品标识不译；OS 行带架构，
    // WebEngine 行并陈 Chromium 内核版本
    readonly property var provenanceRows: [
        { label: "OS", value: AboutInfo.osName + " · " + AboutInfo.cpuArchitecture },
        { label: "Qt", value: AboutInfo.qtVersion },
        { label: "Pi SDK", value: AboutInfo.piSdkVersion },
        { label: "WebEngine", value: AboutInfo.webEngineVersion + " · Chromium " + AboutInfo.chromiumVersion }
    ]

    // 剪贴块：标题行 + 完整 commit（标题只露 short）+ 每行 label: value。
    // 行格式保持 `label: value` 稳定可 grep，不做翻译（对标 manox structured
    // about 的意图：粘贴进 issue 的每一行都能被检索）
    function clipboardBlock() {
        let lines = [aboutRoot.headline]
        if (AboutInfo.gitCommitFull !== "")
            lines.push("commit: " + AboutInfo.gitCommitFull)
        for (let i = 0; i < aboutRoot.provenanceRows.length; i++)
            lines.push(aboutRoot.provenanceRows[i].label + ": "
                       + aboutRoot.provenanceRows[i].value)
        return lines.join("\n")
    }

    Timer {
        id: copyFlash

        interval: 2000
        onTriggered: aboutRoot.copied = false
    }

    Column {
        id: contentCol

        anchors.centerIn: parent
        spacing: Theme.space7

        Image {
            id: icon

            anchors.horizontalCenter: parent.horizontalCenter
            source: "qrc:/steer/brand/app-icon.svg"
            sourceSize: Qt.size(64, 64)
            width: 64
            height: 64
            fillMode: Image.PreserveAspectFit
            // 品牌图标是装饰物，不进读屏树
            Accessible.ignored: true
        }

        Row {
            anchors.horizontalCenter: parent.horizontalCenter
            spacing: Theme.space4

            Text {
                anchors.verticalCenter: parent.verticalCenter
                text: aboutRoot.headline
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }

            ActionButton {
                anchors.verticalCenter: parent.verticalCenter
                label: aboutRoot.copied ? qsTr("已复制") : qsTr("复制")
                onActivated: {
                    AboutInfo.copyToClipboard(aboutRoot.clipboardBlock())
                    aboutRoot.copied = true
                    copyFlash.restart()
                }
            }
        }

        Row {
            anchors.horizontalCenter: parent.horizontalCenter
            spacing: Theme.space4

            ActionButton {
                objectName: "checkUpdateButton"
                anchors.verticalCenter: parent.verticalCenter
                label: UpdateController.phase === "checking" ? qsTr("检查中…") : qsTr("检查更新")
                enabled: UpdateController.supported && UpdateController.phase !== "checking" &&
                    UpdateController.phase !== "downloading" && UpdateController.phase !== "installing"
                onActivated: UpdateController.checkNow()
            }

            Text {
                width: 280
                anchors.verticalCenter: parent.verticalCenter
                text: {
                    if (UpdateController.phase === "error") return UpdateController.errorMessage
                    if (!UpdateController.supported) return qsTr("当前构建未启用自动更新")
                    if (UpdateController.phase === "up-to-date") return qsTr("已是最新版本")
                    if (UpdateController.phase === "available") return qsTr("发现新版本 %1").arg(UpdateController.targetVersion)
                    if (UpdateController.phase === "downloading") return qsTr("正在下载 %1%").arg(Math.round(UpdateController.progress * 100))
                    if (UpdateController.phase === "ready") return qsTr("更新已就绪，可重启安装")
                    if (UpdateController.phase === "installing") return qsTr("正在安装更新")
                    return ""
                }
                font.pixelSize: Theme.uiSm
                color: UpdateController.phase === "error" ? Theme.destructive : Theme.mutedForeground
                wrapMode: Text.WordWrap
            }
        }

        // provenance 纵轴：两列夹一条中缝细线。列宽 = 最宽元素的自然宽
        //（Grid 单列 + 格内对齐：Text 保持自然宽，不绑列宽——绑显示 width
        // 会与 positioner 自适应尺寸成环，列宽归零、整列消失）。label 列
        // 全体右对齐贴中缝、value 列左对齐离线，行行同轴线
        Item {
            id: axis

            anchors.horizontalCenter: parent.horizontalCenter
            width: labelsGrid.width + rule.width + 24 + valuesGrid.width
            height: Math.max(labelsGrid.height, valuesGrid.height)

            Grid {
                id: labelsGrid

                columns: 1
                horizontalItemAlignment: Grid.AlignRight
                spacing: Theme.space3
                anchors.right: rule.left
                anchors.rightMargin: Theme.space6
                anchors.verticalCenter: parent.verticalCenter

                Repeater {
                    model: aboutRoot.provenanceRows

                    delegate: Text {
                        required property var modelData

                        text: modelData.label
                        font.pixelSize: Theme.uiSm
                        color: Theme.mutedForeground
                    }
                }
            }

            Rectangle {
                id: rule

                width: 1
                color: Theme.line
                anchors.top: parent.top
                anchors.bottom: parent.bottom
            }

            Grid {
                id: valuesGrid

                columns: 1
                spacing: Theme.space3
                anchors.left: rule.right
                anchors.leftMargin: Theme.space6
                anchors.verticalCenter: parent.verticalCenter

                Repeater {
                    model: aboutRoot.provenanceRows

                    delegate: Text {
                        required property var modelData

                        text: modelData.value
                        font.pixelSize: Theme.uiSm
                        color: Theme.foreground
                    }
                }
            }
        }
    }
}