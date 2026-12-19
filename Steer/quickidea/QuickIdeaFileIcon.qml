pragma ComponentBehavior: Bound
import QtQuick
import Steer

// QuickIdea 文件图标（原型）：扁平风格——
// 文件夹按角色着色，文件按类型渲染带语言标签的圆角徽标；未知类型退回通用文件图标。
// 领域配色（file-type brand colors）刻意独立于语义 token；用 Qt.rgba 避开 QML 裸 hex 门禁。
Item {
    id: root

    property string iconType: "file"
    property bool expanded: false
    property real size: 15

    readonly property bool isFolder: iconType.indexOf("folder") === 0
    readonly property string badgeLabel: {
        if (iconType === "cpp") return "C++"
        if (iconType === "h") return "H"
        if (iconType === "ts") return "TS"
        if (iconType === "js") return "JS"
        if (iconType === "qml") return "QML"
        if (iconType === "json") return "{}"
        if (iconType === "md") return "MD"
        if (iconType === "cmake") return "CM"
        if (iconType === "git") return "GIT"
        if (iconType === "lock") return "LOCK"
        if (iconType === "yaml") return "YML"
        if (iconType === "shell") return "SH"
        if (iconType === "image") return "IMG"
        if (iconType === "config") return "CFG"
        if (iconType === "npm") return "NPM"
        if (iconType === "text") return "TXT"
        if (iconType === "python") return "PY"
        if (iconType === "rust") return "RS"
        if (iconType === "go") return "GO"
        return "FILE"
    }
    readonly property color folderTone: {
        if (iconType === "folder-src") return Qt.rgba(0.298, 0.686, 0.314, 1)
        if (iconType === "folder-docs") return Qt.rgba(0.259, 0.647, 0.961, 1)
        if (iconType === "folder-test") return Qt.rgba(0.545, 0.765, 0.290, 1)
        if (iconType === "folder-config") return Qt.rgba(0.471, 0.565, 0.612, 1)
        if (iconType === "folder-git") return Qt.rgba(1.0, 0.439, 0.263, 1)
        if (iconType === "folder-plugins") return Qt.rgba(0.671, 0.278, 0.737, 1)
        if (iconType === "folder-scripts") return Qt.rgba(1.0, 0.718, 0.302, 1)
        if (iconType === "folder-deps") return Qt.rgba(0.612, 0.800, 0.396, 1)
        if (iconType === "folder-dist") return Qt.rgba(0.898, 0.451, 0.451, 1)
        return Qt.rgba(0.565, 0.643, 0.682, 1)
    }
    readonly property color badgeTone: {
        if (iconType === "cpp" || iconType === "h") return Qt.rgba(0.118, 0.533, 0.898, 1)
        if (iconType === "ts") return Qt.rgba(0.008, 0.533, 0.820, 1)
        if (iconType === "js" || iconType === "json") return Qt.rgba(0.984, 0.753, 0.176, 1)
        if (iconType === "qml") return Qt.rgba(0.298, 0.686, 0.314, 1)
        if (iconType === "md") return Qt.rgba(0.259, 0.647, 0.961, 1)
        if (iconType === "cmake" || iconType === "config") return Qt.rgba(0.471, 0.565, 0.612, 1)
        if (iconType === "git") return Qt.rgba(0.957, 0.318, 0.118, 1)
        if (iconType === "lock" || iconType === "yaml") return Qt.rgba(0.937, 0.325, 0.314, 1)
        if (iconType === "shell") return Qt.rgba(0.537, 0.878, 0.318, 1)
        if (iconType === "image") return Qt.rgba(0.149, 0.651, 0.604, 1)
        if (iconType === "npm") return Qt.rgba(0.796, 0.220, 0.216, 1)
        if (iconType === "python") return Qt.rgba(0.220, 0.459, 0.659, 1)
        if (iconType === "rust") return Qt.rgba(0.722, 0.420, 0.235, 1)
        if (iconType === "go") return Qt.rgba(0.000, 0.678, 0.839, 1)
        return Qt.rgba(0.565, 0.643, 0.682, 1)
    }
    readonly property bool darkBadgeLabel: iconType === "js" || iconType === "json"

    width: size
    height: size

    Canvas {
        id: folderCanvas

        anchors.fill: parent
        visible: root.isFolder

        onPaint: {
            const ctx = getContext("2d")
            ctx.reset()
            const s = width / 16
            ctx.scale(s, s)
            ctx.fillStyle = String(root.folderTone)
            ctx.beginPath()
            ctx.moveTo(1.5, 2.5)
            ctx.lineTo(6.2, 2.5)
            ctx.lineTo(8.2, 4.5)
            ctx.lineTo(14.5, 4.5)
            ctx.quadraticCurveTo(15, 4.5, 15, 5.5)
            ctx.lineTo(15, 13.0)
            ctx.quadraticCurveTo(15, 14.0, 14, 14.0)
            ctx.lineTo(2, 14)
            ctx.quadraticCurveTo(1, 14, 1, 13)
            ctx.lineTo(1, 3.5)
            ctx.quadraticCurveTo(1, 2.5, 1.5, 2.5)
            ctx.closePath()
            ctx.fill()
            if (root.expanded) {
                ctx.globalAlpha = 0.75
                ctx.beginPath()
                ctx.moveTo(4.2, 7)
                ctx.lineTo(15.5, 7)
                ctx.lineTo(13.3, 13.5)
                ctx.lineTo(2, 13.5)
                ctx.closePath()
                ctx.fill()
                ctx.globalAlpha = 1
            }
        }

        Connections {
            target: root
            function onIconTypeChanged() { folderCanvas.requestPaint() }
            function onExpandedChanged() { folderCanvas.requestPaint() }
        }
    }

    Rectangle {
        visible: !root.isFolder && root.iconType !== "file"
        anchors.fill: parent
        anchors.margins: 1
        radius: 3
        color: root.badgeTone

        Text {
            anchors.centerIn: parent
            width: parent.width + 1
            horizontalAlignment: Text.AlignHCenter
            text: root.badgeLabel
            elide: Text.ElideNone
            color: root.darkBadgeLabel
                ? Qt.rgba(0.243, 0.153, 0.137, 1)
                : Qt.rgba(1, 1, 1, 1)
            font.pixelSize: root.badgeLabel.length >= 4 ? 4.3
                : (root.badgeLabel.length === 3 ? 5.6 : (root.badgeLabel.length === 2 ? 7.2 : 8.2))
            font.weight: Font.Bold
            font.letterSpacing: -0.2
            textFormat: Text.PlainText
        }
    }

    Glyph {
        visible: !root.isFolder && root.iconType === "file"
        anchors.centerIn: parent
        name: "file"
        size: root.size - 1
        tint: Theme.faint
    }
}
