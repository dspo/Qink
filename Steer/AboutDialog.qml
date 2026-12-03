pragma ComponentBehavior: Bound
import QtQuick

// 关于 Steer 对话框：应用图标 + 「Steer.app v<version>+<short commit>」标题行
//（复制控件随行）+ provenance 纵轴——label 列右对齐贴中缝细线、value 列左
// 对齐离线，行行同轴线（布局语义 clean-room 吸纳自 manox-app about.rs /
// nsh-pi about-ui.tsx）。事实源 = AboutInfo C++ 单例（编译期 CMake 注入 +
// 运行时 API）。复制把结构化信息块写剪贴板，按钮闪「已复制」两秒；关闭走
// Escape / 点遮罩。挂载与可见性归 Main.qml（visible: ShellStore.aboutOpen）。
Rectangle {
    id: aboutRoot

    // 全屏 scrim（ConfirmDialog 同款形态）
    anchors.fill: parent
    color: Theme.scrim
    z: 500

    // 复制按钮闪态：仅复制后两秒内为真；重开归零
    property bool copied: false

    // 标题行：无 git 元数据的构建停留在裸版本
    readonly property string headline: AboutInfo.gitCommit !== ""
        ? qsTr("Steer.app v%1+%2").arg(AboutInfo.appVersion).arg(AboutInfo.gitCommit)
        : qsTr("Steer.app v%1").arg(AboutInfo.appVersion)

    // provenance 行（显示顺序）。label 是产品标识不译；OS 行带架构，
    // WebEngine 行并陈 Chromium 内核版本
    readonly property var provenanceRows: [
        { label: "OS", value: AboutInfo.osName + " · " + AboutInfo.cpuArchitecture },
        { label: "Qt", value: AboutInfo.qtVersion },
        { label: "Pi SDK", value: AboutInfo.piSdkVersion },
        { label: "WebEngine", value: AboutInfo.webEngineVersion + " · Chromium " + AboutInfo.chromiumVersion }
    ]

    function close() {
        ShellStore.aboutOpen = false
    }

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

    onVisibleChanged: {
        if (visible) {
            copied = false
            aboutRoot.forceActiveFocus()
        }
    }

    // Escape 关闭
    Keys.onEscapePressed: aboutRoot.close()

    MouseArea {
        anchors.fill: parent
        onClicked: aboutRoot.close()   // 点击遮罩 = 关闭
    }

    Rectangle {
        id: card

        anchors.centerIn: parent
        width: 440
        height: contentCol.implicitHeight + 48
        radius: Theme.radiusCard
        color: Theme.card
        border.width: 1
        border.color: Theme.borderColor

        MouseArea { anchors.fill: parent }   // 阻断透传

        Timer {
            id: copyFlash

            interval: 2000
            onTriggered: aboutRoot.copied = false
        }

        Column {
            id: contentCol

            anchors.centerIn: parent
            spacing: 18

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
                spacing: 8

                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    text: aboutRoot.headline
                    font.pixelSize: 16
                    font.weight: Font.DemiBold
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
                    spacing: 6
                    anchors.right: rule.left
                    anchors.rightMargin: 12
                    anchors.verticalCenter: parent.verticalCenter

                    Repeater {
                        model: aboutRoot.provenanceRows

                        delegate: Text {
                            required property var modelData

                            text: modelData.label
                            font.pixelSize: 12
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
                    spacing: 6
                    anchors.left: rule.right
                    anchors.leftMargin: 12
                    anchors.verticalCenter: parent.verticalCenter

                    Repeater {
                        model: aboutRoot.provenanceRows

                        delegate: Text {
                            required property var modelData

                            text: modelData.value
                            font.pixelSize: 12
                            color: Theme.foreground
                        }
                    }
                }
            }
        }
    }
}
