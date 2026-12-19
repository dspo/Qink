pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer
import QuickMirror.Editor

// Git Diff 查看器（QI-017/QI-019）：并排/统一视图，只读 EditorView + 行装饰；
// 支持跳转首个变更行与保存右侧合并结果。覆盖在 EditorWorkspace 之上，由
// GitController.diffVisible 驱动显隐。
Rectangle {
    id: root

    required property QuickIdeaController controller
    readonly property GitController git: controller.git
    property bool sideBySide: true

    color: Theme.background

    function syncTexts() {
        oldEditor.text = root.git.diffOldText
        newEditor.text = root.git.diffNewText
        unifiedEditor.text = root.git.diffUnifiedText
    }

    function refreshDecorations() {
        root.git.applyDiffDecorations(oldEditor, newEditor)
        root.git.applyUnifiedDiffDecorations(unifiedEditor)
    }

    onVisibleChanged: if (visible) {
        root.syncTexts()
        Qt.callLater(root.refreshDecorations)
    }

    Component.onCompleted: syncTexts()

    Connections {
        target: root.git
        function onDiffChanged() {
            root.syncTexts()
            if (root.visible) Qt.callLater(root.refreshDecorations)
        }
    }

    ColumnLayout {
        anchors.fill: parent
        spacing: 0

        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 34
            color: Theme.sidebar

            RowLayout {
                anchors.fill: parent
                anchors.leftMargin: Theme.space5
                anchors.rightMargin: Theme.space4
                spacing: Theme.space3

                Glyph {
                    name: "diff"
                    size: 13
                    tint: Theme.mutedForeground
                }
                Text {
                    Layout.fillWidth: true
                    text: root.git.diffTitle
                    elide: Text.ElideMiddle
                    font.pixelSize: Theme.uiSm
                    font.weight: Theme.weightSemibold
                    color: Theme.foreground
                }
                QuickIdeaSmallButton {
                    label: root.sideBySide ? qsTr("统一视图") : qsTr("并排视图")
                    onActivated: root.sideBySide = !root.sideBySide
                }
                QuickIdeaSmallButton {
                    label: qsTr("跳到变更行")
                    onActivated: {
                        const line = root.git.firstChangedLine() + 1
                        if (root.sideBySide) {
                            oldEditor.goToLine(line)
                            newEditor.goToLine(line)
                        } else {
                            unifiedEditor.goToLine(line)
                        }
                    }
                }
                QuickIdeaSmallButton {
                    visible: root.git.diffMergeEditable
                    label: qsTr("保存合并结果")
                    onActivated: root.git.saveMergedText(newEditor.text)
                }
                IconButton {
                    Layout.preferredWidth: 22
                    Layout.preferredHeight: 22
                    baseSize: 22
                    name: "close"
                    iconSize: 11
                    onActivated: root.git.closeDiff()
                }
            }
        }

        RowLayout {
            visible: root.sideBySide
            Layout.fillWidth: true
            Layout.fillHeight: true
            spacing: 1

            ColumnLayout {
                Layout.fillWidth: true
                Layout.fillHeight: true
                spacing: 0

                Rectangle {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 26
                    color: Theme.sidebar

                    Text {
                        anchors.left: parent.left
                        anchors.leftMargin: Theme.space4
                        anchors.verticalCenter: parent.verticalCenter
                        text: qsTr("旧版本（HEAD / 暂存前）")
                        font.pixelSize: Theme.uiXs
                        color: Theme.mutedForeground
                    }
                }
                EditorView {
                    id: oldEditor

                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    readOnly: true
                    fontFamily: Theme.monoFont
                    fontSize: root.controller.editorFontSize
                    lineHeight: root.controller.editorLineHeight
                    theme: Theme.dark ? "dark" : "light"
                    clip: true
                }
            }

            ColumnLayout {
                Layout.fillWidth: true
                Layout.fillHeight: true
                spacing: 0

                Rectangle {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 26
                    color: Theme.sidebar

                    Text {
                        anchors.left: parent.left
                        anchors.leftMargin: Theme.space4
                        anchors.verticalCenter: parent.verticalCenter
                        text: qsTr("新版本（工作区 / 合并结果）")
                        font.pixelSize: Theme.uiXs
                        color: Theme.mutedForeground
                    }
                }
                EditorView {
                    id: newEditor

                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    readOnly: !root.git.diffMergeEditable
                    fontFamily: Theme.monoFont
                    fontSize: root.controller.editorFontSize
                    lineHeight: root.controller.editorLineHeight
                    theme: Theme.dark ? "dark" : "light"
                    clip: true

                    onTextChanged: {
                        if (root.visible) root.git.applyDiffDecorations(oldEditor, newEditor)
                    }
                }
            }
        }

        EditorView {
            id: unifiedEditor

            visible: !root.sideBySide
            Layout.fillWidth: true
            Layout.fillHeight: true
            readOnly: true
            fontFamily: Theme.monoFont
            fontSize: root.controller.editorFontSize
            lineHeight: root.controller.editorLineHeight
            theme: Theme.dark ? "dark" : "light"
            clip: true

            onTextChanged: {
                if (root.visible) root.git.applyUnifiedDiffDecorations(unifiedEditor)
            }
        }
    }
}
