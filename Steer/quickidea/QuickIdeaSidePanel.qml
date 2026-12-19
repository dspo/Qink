pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import Steer

// QuickIdea 右侧面板容器：header（图标 + 标题 + 关闭）+ 按 controller.panelMode
// 切换 Search / Git / Problems / Navigation；与编辑区之间 1px 分隔线。
Rectangle {
    id: panel

    required property QuickIdeaController controller

    signal focusContextRequested()

    property bool searchLoaded: false
    property bool gitLoaded: false
    property bool problemsLoaded: false
    property bool navigationLoaded: false

    visible: controller.panelMode !== ""
    color: Theme.background

    function syncLoaded() {
        const mode = panel.controller.panelMode
        if (mode === "search") panel.searchLoaded = true
        else if (mode === "git") panel.gitLoaded = true
        else if (mode === "problems") panel.problemsLoaded = true
        else if (mode === "navigation") panel.navigationLoaded = true
    }

    Component.onCompleted: panel.syncLoaded()

    Connections {
        target: panel.controller
        function onUiStateChanged() { panel.syncLoaded() }
    }

    function modeTitle(mode) {
        if (mode === "search") return qsTr("项目搜索")
        if (mode === "git") return qsTr("Git 变更")
        if (mode === "problems") return qsTr("问题")
        if (mode === "navigation") return qsTr("导航")
        return qsTr("QuickIdea")
    }

    function modeIcon(mode) {
        if (mode === "git") return "branch"
        if (mode === "problems") return "alert"
        if (mode === "navigation") return "list"
        return "search"
    }

    function focusActiveMode() {
        panel.focusContextRequested()
        if (panel.controller.panelMode === "search" && searchLoader.item) {
            // qmllint disable missing-property
            searchLoader.item.focusQuery()
            // qmllint enable missing-property
        }
    }

    function focusReplaceMode() {
        panel.focusContextRequested()
        if (panel.controller.panelMode === "search" && searchLoader.item) {
            // qmllint disable missing-property
            searchLoader.item.focusReplace()
            // qmllint enable missing-property
        }
    }

    Component {
        id: searchPanelComp
        QuickIdeaSearchPanel {
            anchors.fill: parent
            controller: panel.controller
            onFocusContextRequested: panel.focusContextRequested()
        }
    }
    Component {
        id: gitPanelComp
        QuickIdeaGitPanel {
            anchors.fill: parent
            controller: panel.controller
        }
    }
    Component {
        id: problemsPanelComp
        QuickIdeaProblemsPanel {
            anchors.fill: parent
            controller: panel.controller
        }
    }
    Component {
        id: navigationPanelComp
        QuickIdeaNavigationPanel {
            anchors.fill: parent
            controller: panel.controller
        }
    }

    Rectangle {
        anchors.left: parent.left
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        width: 1
        color: Theme.line
    }

    Item {
        id: header

        anchors.top: parent.top
        anchors.left: parent.left
        anchors.right: parent.right
        height: 36

        RowLayout {
            anchors.fill: parent
            anchors.leftMargin: Theme.space5
            anchors.rightMargin: Theme.space3
            spacing: Theme.space3

            Glyph {
                name: panel.modeIcon(panel.controller.panelMode)
                size: 13
                tint: Theme.mutedForeground
            }
            Text {
                Layout.fillWidth: true
                text: panel.modeTitle(panel.controller.panelMode)
                elide: Text.ElideRight
                font.pixelSize: Theme.uiSm
                font.weight: Theme.weightSemibold
                color: Theme.foreground
            }
            IconButton {
                Layout.preferredWidth: 24
                Layout.preferredHeight: 24
                baseSize: 24
                name: "close"
                iconSize: 11
                onActivated: panel.controller.panelMode = ""
            }
        }
    }

    Item {
        anchors.top: header.bottom
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.bottom: parent.bottom

        Loader {
            id: searchLoader
            anchors.fill: parent
            active: panel.searchLoaded
            visible: panel.controller.panelMode === "search"
            sourceComponent: searchPanelComp
        }
        Loader {
            anchors.fill: parent
            active: panel.gitLoaded
            visible: panel.controller.panelMode === "git"
            sourceComponent: gitPanelComp
        }
        Loader {
            anchors.fill: parent
            active: panel.problemsLoaded
            visible: panel.controller.panelMode === "problems"
            sourceComponent: problemsPanelComp
        }
        Loader {
            anchors.fill: parent
            active: panel.navigationLoaded
            visible: panel.controller.panelMode === "navigation"
            sourceComponent: navigationPanelComp
        }
    }
}
