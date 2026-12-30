pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 思考正文按纯文本展示（仅保留换行等基本格式）；流式默认展开、完成后自动折叠
// 为首行。点击正文或聚焦后回车可开合，展开时仍可拖选/引用。
Item {
    id: root
    objectName: "thoughtRow"
    required property string rowId
    required property string text
    required property bool live
    required property bool presenting
    required property SelectionController controller
    property bool detailed: false
    property bool expanded: false
    property string revealTarget: ""
    property int revealCount: 0
    property real revealCredit: 0
    readonly property string revealText: revealTarget.slice(0, revealCount)
    readonly property string previewLine: {
        const lines = String(root.revealText).split("\n")
        if (root.live) {
            for (let i = lines.length - 1; i >= 0; --i)
                if (lines[i].trim() !== "") return lines[i].trim()
            return ""
        }
        for (let i = 0; i < lines.length; ++i)
            if (lines[i].trim() !== "") return lines[i].trim()
        return ""
    }
    readonly property string fontFamily: root.detailed ? PianoTokens.mono : PianoTokens.sans
    width: parent ? parent.width : 0
    implicitWidth: width
    implicitHeight: root.expanded ? Math.max(22, bodyLoader.implicitHeight) : 24
    height: implicitHeight
    activeFocusOnTab: true
    Accessible.role: Accessible.Button
    Accessible.name: root.previewLine
    Accessible.expanded: root.expanded
    Accessible.onPressAction: root.toggle()
    Keys.onReturnPressed: root.toggle()
    Keys.onSpacePressed: root.toggle()
    onLiveChanged: {
        if (!root.live) root.expanded = false
        root.syncTarget()
    }
    onTextChanged: root.syncTarget()
    Component.onCompleted: root.syncTarget()

    function resetReveal() {
        root.revealTarget = ""
        root.revealCount = 0
        root.revealCredit = 0
    }
    function syncFinalTarget() {
        root.revealTarget = root.text
        root.revealCount = root.text.length
        root.revealCredit = 0
    }
    function syncLiveTarget() {
        if (!root.text.startsWith(root.revealTarget.slice(0, root.revealCount)))
            root.resetReveal()
        root.revealTarget = root.text
    }
    function syncTarget() {
        if (root.live) root.syncLiveTarget()
        else root.syncFinalTarget()
    }
    function safeStep(step: int): int {
        const end = root.revealCount + step
        if (end >= root.revealTarget.length) return step
        const code = root.revealTarget.charCodeAt(end)
        return code >= 0xdc00 && code <= 0xdfff ? Math.max(1, step - 1) : step
    }
    function advance(seconds: real) {
        const remain = root.revealTarget.length - root.revealCount
        if (remain <= 0) return
        root.revealCredit += Math.min(seconds, 0.05) * (70 + remain * 7)
        let step = Math.min(remain, Math.floor(root.revealCredit))
        if (step <= 0) return
        step = root.safeStep(step)
        root.revealCount += step
        root.revealCredit -= step
    }
    function toggle() {
        if (root.controller !== null && root.controller.current !== null) return
        root.expanded = !root.expanded
    }

    FrameAnimation {
        running: root.live && root.revealCount < root.revealTarget.length
        onTriggered: root.advance(frameTime > 0 ? frameTime : 1 / 60)
    }

    Text {
        id: collapsedLine
        visible: !root.expanded
        width: parent.width
        height: 24
        verticalAlignment: Text.AlignVCenter
        text: root.previewLine
        textFormat: Text.PlainText
        font.family: root.fontFamily
        font.pixelSize: Theme.uiBase
        color: collapsedMouse.containsMouse ? Theme.foreground : Theme.mutedForeground
        wrapMode: Text.NoWrap
        elide: root.live ? Text.ElideLeft : Text.ElideRight
        maximumLineCount: 1

        MouseArea {
            id: collapsedMouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: root.toggle()
        }
    }

    Loader {
        id: bodyLoader
        width: root.width
        active: root.expanded
        sourceComponent: StreamSelectableTextEdit {
            width: root.width
            rowId: root.rowId
            blockId: root.rowId + ":think"
            plainText: root.revealText
            streaming: root.live
            mathMode: false
            controller: root.controller
            foreground: Theme.mutedForeground
            fontFamily: root.fontFamily
            pixelSize: Theme.uiBase
            onClicked: root.toggle()
        }
    }
}
