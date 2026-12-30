pragma ComponentBehavior: Bound
import QtQuick

// 自动更新提示/进度/安装面板：Main.qml 顶层单实例，状态事实源 UpdateController。
// 只在 checking/available/downloading/ready/installing/error 或上次 apply 结果
// 未关闭时出现；显式按 phase 渲染，不拼多个布尔态。
Rectangle {
    id: root

    objectName: "updatePanel"
    z: 650
    width: 380
    height: column.implicitHeight + Theme.space7 * 2
    radius: Theme.radiusCard
    color: Theme.card
    border.width: 1
    border.color: Theme.line
    visible: UpdateController.promptVisible &&
        ((UpdateController.phase !== "idle" && UpdateController.phase !== "disabled" &&
          UpdateController.phase !== "up-to-date") || UpdateController.installResultMessage !== "")

    readonly property string heading: {
        if (UpdateController.installResultMessage !== "" && UpdateController.installResultOk)
            return qsTr("更新完成")
        switch (UpdateController.phase) {
        case "checking": return qsTr("正在检查更新")
        case "available": return qsTr("发现新版本 %1").arg(UpdateController.targetVersion)
        case "downloading": return qsTr("正在下载更新 %1").arg(UpdateController.targetVersion)
        case "ready": return qsTr("更新已就绪 %1").arg(UpdateController.targetVersion)
        case "installing": return qsTr("正在安装更新 %1").arg(UpdateController.targetVersion)
        default: return qsTr("更新")
        }
    }

    MouseArea { anchors.fill: parent }

    Column {
        id: column

        x: Theme.space7
        y: Theme.space7
        width: root.width - Theme.space7 * 2
        spacing: Theme.space5

        Text {
            width: parent.width
            text: root.heading
            font.pixelSize: Theme.uiLg
            font.weight: Theme.weightSemibold
            color: Theme.foreground
            wrapMode: Text.WordWrap
        }

        Text {
            width: parent.width
            visible: UpdateController.phase === "checking"
            text: qsTr("正在从更新源读取版本信息…")
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
            wrapMode: Text.WordWrap
        }

        Text {
            width: parent.width
            visible: UpdateController.phase === "available"
            text: qsTr("当前版本 %1，可更新至 %2。")
                .arg(UpdateController.currentVersion)
                .arg(UpdateController.targetVersion)
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
            wrapMode: Text.WordWrap
        }

        Text {
            width: parent.width
            visible: UpdateController.notes !== "" &&
                (UpdateController.phase === "available" || UpdateController.phase === "ready")
            text: qsTr("更新说明")
            font.pixelSize: Theme.uiSm
            font.weight: Theme.weightSemibold
            color: Theme.foreground
            wrapMode: Text.WordWrap
        }

        Text {
            width: parent.width
            visible: UpdateController.notes !== "" &&
                (UpdateController.phase === "available" || UpdateController.phase === "ready")
            text: UpdateController.notes
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
            wrapMode: Text.WordWrap
            maximumLineCount: 12
            elide: Text.ElideRight
        }

        Rectangle {
            width: parent.width
            height: 6
            radius: Theme.radiusSmall
            color: Theme.muted
            visible: UpdateController.phase === "downloading"

            Rectangle {
                width: Math.max(0, Math.min(parent.width,
                    parent.width * UpdateController.progress))
                height: parent.height
                radius: parent.radius
                color: Theme.primary
            }
        }

        Text {
            width: parent.width
            visible: UpdateController.phase === "downloading"
            text: qsTr("下载中… %1%").arg(Math.round(UpdateController.progress * 100))
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
        }

        Text {
            width: parent.width
            visible: UpdateController.phase === "ready"
            text: qsTr("更新包已下载并校验通过，重启后将自动完成替换并重新打开 Steer。")
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
            wrapMode: Text.WordWrap
        }

        Text {
            width: parent.width
            visible: UpdateController.phase === "installing"
            text: qsTr("应用将退出并启动更新助手，完成后自动重新打开。")
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
            wrapMode: Text.WordWrap
        }

        Text {
            width: parent.width
            visible: UpdateController.phase === "error"
            text: UpdateController.errorMessage
            font.pixelSize: Theme.uiSm
            color: Theme.destructive
            wrapMode: Text.WordWrap
        }

        Text {
            width: parent.width
            visible: UpdateController.installResultMessage !== "" &&
                UpdateController.phase !== "error"
            text: UpdateController.installResultMessage
            font.pixelSize: Theme.uiSm
            color: Theme.mutedForeground
            wrapMode: Text.WordWrap
        }

        Row {
            spacing: Theme.space4

            ActionButton {
                visible: UpdateController.phase === "available"
                label: qsTr("稍后")
                onActivated: UpdateController.dismissPrompt()
            }

            ActionButton {
                visible: UpdateController.phase === "available"
                label: qsTr("跳过此版本")
                onActivated: UpdateController.skipVersion()
            }

            ActionButton {
                visible: UpdateController.phase === "available"
                primary: true
                label: qsTr("下载更新")
                onActivated: UpdateController.download()
            }

            ActionButton {
                visible: UpdateController.phase === "downloading"
                label: qsTr("取消下载")
                onActivated: UpdateController.cancelDownload()
            }

            ActionButton {
                visible: UpdateController.phase === "ready"
                label: qsTr("稍后")
                onActivated: UpdateController.dismissPrompt()
            }

            ActionButton {
                visible: UpdateController.phase === "ready"
                primary: true
                label: qsTr("重启以更新")
                onActivated: UpdateController.restartAndInstall()
            }

            ActionButton {
                visible: UpdateController.phase === "error"
                label: qsTr("关闭")
                onActivated: UpdateController.dismissPrompt()
            }

            ActionButton {
                visible: UpdateController.phase === "error" && UpdateController.canRetryInstall
                primary: true
                label: qsTr("重试安装")
                onActivated: UpdateController.restartAndInstall()
            }

            ActionButton {
                visible: UpdateController.phase === "error" && !UpdateController.canRetryInstall
                primary: true
                label: UpdateController.targetVersion !== "" ? qsTr("重试下载") : qsTr("重试检查")
                onActivated: {
                    if (UpdateController.targetVersion !== "")
                        UpdateController.download()
                    else
                        UpdateController.checkNow()
                }
            }

            ActionButton {
                visible: (UpdateController.phase === "idle" ||
                    UpdateController.phase === "disabled") &&
                    UpdateController.installResultMessage !== ""
                primary: true
                label: qsTr("知道了")
                onActivated: UpdateController.dismissPrompt()
            }
        }
    }
}
