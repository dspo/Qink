pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import Steer

// 右侧项目搜索/替换面板：范围徽标（project/directory/files）+ 流式结果按
// 文件分组 + 跳转 + 取消 + 范围替换（二次确认）；真实查询经 controller 走
// sidecar search_start / onEvent channel。
Rectangle {
    id: root

    required property QuickIdeaController controller

    signal focusContextRequested()

    property string queryText: ""
    property string replaceText: ""
    property string includeText: ""
    property string excludeText: ""
    property bool caseSensitive: false
    property bool regexMode: false
    property bool wholeWord: false

    color: Theme.background

    function focusQuery() {
        queryInput.focusInput()
    }

    function focusReplace() {
        replaceInput.focusInput()
    }

    function activateResult() {
        if (resultsList.currentIndex < 0) return
        if (!root.controller.searchResults.isMatchRow(resultsList.currentIndex)) return
        root.controller.openSearchResultRow(resultsList.currentIndex)
    }

    function moveResult(delta) {
        const next = root.controller.searchResults.nextMatchRow(resultsList.currentIndex, delta)
        if (next < 0) return
        resultsList.currentIndex = next
        resultsList.positionViewAtIndex(next, ListView.Contain)
    }

    function runSearch() {
        root.controller.startSearch(root.queryText, root.caseSensitive,
            root.regexMode, root.wholeWord, root.includeText, root.excludeText)
    }

    function scopeText() {
        const kind = root.controller.searchScopeKind
        const label = root.controller.searchScopeLabel
        if (kind === "directory") return qsTr("目录 · %1").arg(label)
        if (kind === "files") return qsTr("文件 · %1").arg(label)
        return qsTr("项目 · %1").arg(label.length > 0 ? label : root.controller.projectName)
    }

    function openReplaceConfirm() {
        if (root.replaceText.length === 0 && root.controller.searchSummary.length === 0) return
        replaceConfirm.open()
    }

    ColumnLayout {
        anchors.fill: parent
        anchors.margins: Theme.space5
        spacing: Theme.space4

        // 范围徽标 + 清除回项目
        Rectangle {
            Layout.fillWidth: true
            Layout.preferredHeight: 24
            radius: Theme.radiusSmall
            color: Theme.accent
            border.width: 1
            border.color: Theme.primary

            RowLayout {
                anchors.fill: parent
                anchors.leftMargin: Theme.space4
                anchors.rightMargin: Theme.space2
                spacing: Theme.space2

                Glyph {
                    name: root.controller.searchScopeKind === "directory" ? "folder"
                        : (root.controller.searchScopeKind === "files" ? "file" : "folder-open")
                    size: 11
                    tint: Theme.primary
                }
                Text {
                    Layout.fillWidth: true
                    text: root.scopeText()
                    elide: Text.ElideMiddle
                    font.family: Theme.monoFont
                    font.pixelSize: Theme.ui2xs
                    font.weight: Theme.weightMedium
                    color: Theme.foreground
                }
                QuickIdeaSmallButton {
                    visible: root.controller.searchScopeKind !== "project"
                    label: qsTr("全部项目")
                    onActivated: root.controller.clearSearchScope()
                }
            }
        }

        QuickIdeaTextField {
            id: queryInput
            Layout.fillWidth: true
            placeholderText: qsTr("搜索…")
            text: root.queryText
            onEdited: function(text) { root.queryText = text }
            onFocusGained: root.focusContextRequested()
            onAccepted: root.runSearch()
            onEscapePressed: root.controller.panelMode = ""
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: Theme.space3

            QuickIdeaSmallButton {
                label: "Aa"
                primary: root.caseSensitive
                onActivated: root.caseSensitive = !root.caseSensitive
            }
            QuickIdeaSmallButton {
                label: ".*"
                primary: root.regexMode
                onActivated: root.regexMode = !root.regexMode
            }
            QuickIdeaSmallButton {
                label: "W"
                primary: root.wholeWord
                onActivated: root.wholeWord = !root.wholeWord
            }
            Item { Layout.fillWidth: true }
            QuickIdeaSmallButton {
                label: root.controller.searching ? qsTr("取消") : qsTr("搜索")
                primary: !root.controller.searching
                onActivated: {
                    if (root.controller.searching) root.controller.cancelSearch()
                    else root.runSearch()
                }
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: Theme.space3

            QuickIdeaTextField {
                Layout.fillWidth: true
                placeholderText: qsTr("包含 *.cpp,*.h")
                text: root.includeText
                onEdited: function(text) { root.includeText = text }
            }
            QuickIdeaTextField {
                Layout.fillWidth: true
                placeholderText: qsTr("排除 build/**")
                text: root.excludeText
                onEdited: function(text) { root.excludeText = text }
            }
        }

        QuickIdeaTextField {
            id: replaceInput
            Layout.fillWidth: true
            placeholderText: qsTr("替换为…")
            text: root.replaceText
            onEdited: function(text) { root.replaceText = text }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: Theme.space3

            QuickIdeaSmallButton {
                label: qsTr("替换当前文件")
                onActivated: root.controller.replaceAllInActiveFile(root.replaceText)
            }
            QuickIdeaSmallButton {
                label: qsTr("替换全部结果")
                primary: true
                enabled: root.controller.searchSummary.length > 0
                onActivated: root.openReplaceConfirm()
            }
        }

        Text {
            Layout.fillWidth: true
            text: root.controller.searchSummary
            elide: Text.ElideRight
            font.pixelSize: Theme.uiXs
            color: Theme.mutedForeground
        }

        ListView {
            id: resultsList

            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            model: root.controller.searchResults
            boundsBehavior: Flickable.StopAtBounds
            activeFocusOnTab: true
            currentIndex: -1
            focus: false

            Keys.onUpPressed: function(event) {
                root.moveResult(-1)
                event.accepted = true
            }
            Keys.onDownPressed: function(event) {
                root.moveResult(1)
                event.accepted = true
            }
            Keys.onReturnPressed: root.activateResult()
            Keys.onEnterPressed: root.activateResult()
            Keys.onEscapePressed: root.controller.panelMode = ""

            delegate: Rectangle {
                id: resultRow

                required property string kind
                required property string path
                required property string relPath
                required property int line
                required property string text
                required property int colStart
                required property int colEnd
                required property int textOffset
                required property int count
                required property int index

                width: resultsList.width
                height: resultRow.kind === "file" ? 26 : 22
                color: resultRow.index === resultsList.currentIndex ? Theme.accent
                    : (resultRow.kind === "file" ? Theme.muted
                        : (resultMouse.containsMouse ? Theme.hover : Theme.hoverOff))

                Accessible.role: Accessible.ListItem
                Accessible.name: resultRow.kind === "file"
                    ? resultRow.relPath + " (" + resultRow.count + ")"
                    : (resultRow.line + 1) + ":" + (resultRow.colStart + 1) + " " + resultRow.text

                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: resultRow.kind === "file" ? Theme.space3 : Theme.space7
                    anchors.rightMargin: Theme.space3
                    spacing: Theme.space3

                    Text {
                        visible: resultRow.kind === "file"
                        Layout.fillWidth: true
                        text: resultRow.relPath + " (" + resultRow.count + ")"
                        font.weight: Theme.weightMedium
                        elide: Text.ElideMiddle
                        font.pixelSize: Theme.uiXs
                        color: Theme.foreground
                    }
                    Text {
                        visible: resultRow.kind === "match"
                        Layout.preferredWidth: 48
                        text: (resultRow.line + 1) + ":" + (resultRow.colStart + 1)
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.ui2xs
                        color: Theme.faint
                    }
                    Text {
                        visible: resultRow.kind === "match"
                        Layout.fillWidth: true
                        text: resultRow.text
                        elide: Text.ElideRight
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.ui2xs
                        color: Theme.mutedForeground
                    }
                }

                MouseArea {
                    id: resultMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    onClicked: {
                        resultsList.currentIndex = resultRow.index
                        if (resultRow.kind !== "match") return
                        root.controller.openSearchResult(resultRow.path, resultRow.line,
                            resultRow.colStart, resultRow.colEnd, resultRow.textOffset)
                    }
                }
            }
        }
    }

    Popup {
        id: replaceConfirm

        parent: Overlay.overlay
        anchors.centerIn: parent
        width: 380
        padding: 0
        modal: true
        closePolicy: Popup.CloseOnEscape
        background: Rectangle {
            radius: Theme.radiusCard
            color: Theme.popover
            border.width: 1
            border.color: Theme.borderColor
        }

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: Theme.space7
            spacing: Theme.space5

            Text {
                text: qsTr("替换当前范围全部结果")
                font.pixelSize: Theme.uiLg
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            Text {
                Layout.fillWidth: true
                text: qsTr("将对已搜索到的所有命中文件执行替换并即时写盘，是否继续？")
                wrapMode: Text.WordWrap
                font.pixelSize: Theme.uiSm
                color: Theme.mutedForeground
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: Theme.space4
                Item { Layout.fillWidth: true }
                QuickIdeaSmallButton {
                    label: qsTr("取消")
                    onActivated: replaceConfirm.close()
                }
                QuickIdeaSmallButton {
                    label: qsTr("确认替换")
                    primary: true
                    onActivated: {
                        root.controller.replaceAllInSearchResults(root.replaceText)
                        replaceConfirm.close()
                    }
                }
            }
        }
    }
}
