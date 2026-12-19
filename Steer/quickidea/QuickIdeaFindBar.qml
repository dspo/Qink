pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer

// 编辑器内当前文档查找/替换条：绑定 controller 的 find 状态，操作落到当前
// EditorView 的 find/replace API。Esc 关闭并清理高亮。
Rectangle {
    id: root

    property string query: ""
    property string replacement: ""
    property bool replaceMode: false
    property bool caseSensitive: false
    property bool regexMode: false
    property bool wholeWord: false
    property int matchCount: 0
    property int currentMatch: -1
    property int focusToken: 0

    signal queryEdited(string text)
    signal replacementEdited(string text)
    signal nextRequested()
    signal previousRequested()
    signal replaceRequested()
    signal replaceAllRequested()
    signal closeRequested()
    signal caseToggled()
    signal regexToggled()
    signal wholeWordToggled()

    width: Math.min(420, parent ? parent.width - 20 : 420)
    height: root.replaceMode ? 64 : 34
    radius: Theme.radiusControl
    color: Theme.popover
    border.width: 1
    border.color: Theme.borderColor
    z: 60

    onVisibleChanged: {
        if (visible) {
            root.focusQuery()
        }
    }
    onFocusTokenChanged: {
        if (visible && focusToken > 0) {
            Qt.callLater(root.focusQuery)
        }
    }

    function focusQuery() {
        queryInput.focusInput()
    }

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: Theme.space3
        spacing: Theme.space2

        RowLayout {
            Layout.fillWidth: true
            Layout.preferredHeight: 22
            spacing: Theme.space2

            Glyph {
                name: "search"
                size: 12
                tint: Theme.faint
            }

            QuickIdeaTextField {
                id: queryInput

                Layout.fillWidth: true
                Layout.preferredHeight: 22
                placeholderText: qsTr("在文件中查找…")
                text: root.query
                onEdited: function(text) {
                    if (text !== root.query) root.queryEdited(text)
                }
                onAccepted: root.nextRequested()
                onEscapePressed: root.closeRequested()
            }

            QuickIdeaSmallButton {
                label: "Aa"
                primary: root.caseSensitive
                onActivated: root.caseToggled()
            }
            QuickIdeaSmallButton {
                label: ".*"
                primary: root.regexMode
                onActivated: root.regexToggled()
            }
            QuickIdeaSmallButton {
                label: "W"
                primary: root.wholeWord
                onActivated: root.wholeWordToggled()
            }

            Text {
                Layout.preferredWidth: 48
                horizontalAlignment: Text.AlignHCenter
                text: root.matchCount > 0
                    ? (root.currentMatch + 1) + " / " + root.matchCount
                    : (root.query.length > 0 ? qsTr("无结果") : "")
                font.pixelSize: Theme.ui2xs
                color: root.matchCount > 0 ? Theme.foreground : Theme.faint
            }

            IconButton {
                Layout.preferredWidth: 20
                Layout.preferredHeight: 20
                baseSize: 20
                iconSize: 11
                name: "arrow-up"
                onActivated: root.previousRequested()
            }
            IconButton {
                Layout.preferredWidth: 20
                Layout.preferredHeight: 20
                baseSize: 20
                iconSize: 11
                name: "arrow-down"
                onActivated: root.nextRequested()
            }
            IconButton {
                Layout.preferredWidth: 20
                Layout.preferredHeight: 20
                baseSize: 20
                iconSize: 11
                name: "close"
                onActivated: root.closeRequested()
            }
        }

        RowLayout {
            visible: root.replaceMode
            Layout.fillWidth: true
            Layout.preferredHeight: 22
            spacing: Theme.space2

            QuickIdeaTextField {
                id: replaceInput

                Layout.fillWidth: true
                Layout.preferredHeight: 22
                placeholderText: qsTr("替换为…")
                text: root.replacement
                onEdited: function(text) {
                    if (text !== root.replacement) root.replacementEdited(text)
                }
                onAccepted: root.replaceRequested()
                onEscapePressed: root.closeRequested()
            }

            QuickIdeaSmallButton {
                label: qsTr("替换")
                onActivated: root.replaceRequested()
            }
            QuickIdeaSmallButton {
                label: qsTr("全部")
                onActivated: root.replaceAllRequested()
            }
        }
    }
}
