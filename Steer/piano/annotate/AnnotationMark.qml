pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls
import QtQuick.Shapes
import Steer

// 正文里的批注标记：选区下划线 + 末行编号气泡。几何由 SelectionController
// 按文字锚点从真实 TextEdit 布局还原（contentItem 坐标，随内容滚动）；行未
// 挂载或文字对不上时安静跳过（不画错位）。气泡只露在文字行上方的 14px 可点。
Item {
    id: root

    property SelectionController controller: null
    property string markId: ""
    property string spansJson: "[]"
    property int number: 0
    property string variant: "quote"
    property bool sent: false
    property string quoteText: ""
    property string comment: ""
    property int revision: 0
    property list<var> primitives: []
    property bool highlighted: false

    signal hoverEntered()
    signal hoverExited()
    signal activated()

    readonly property bool solid: root.variant === "comment" || root.variant === "sent-comment"
    readonly property color lineColor: root.sent ? Theme.mutedForeground : Theme.info

    anchors.fill: parent

    onControllerChanged: root._refreshGeometry()
    onSpansJsonChanged: root._refreshGeometry()
    onRevisionChanged: root._refreshGeometry()
    Component.onCompleted: root._refreshGeometry()

    function _refreshGeometry() {
        const next = root.controller ? root.controller.markGeometry(root.spansJson, root.revision) : []
        if (JSON.stringify(next) !== JSON.stringify(root.primitives)) root.primitives = next
    }

    Repeater {
        model: root.primitives

        delegate: Item {
            id: primitive
            required property var modelData

            readonly property bool isLine: modelData.kind === "line"
            x: Number(modelData.x)
            y: Number(modelData.y)
            width: primitive.isLine ? Number(modelData.width) : 18
            height: primitive.isLine ? Number(modelData.height) : 18

            Rectangle {
                visible: primitive.isLine && root.solid
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.bottom: parent.bottom
                height: 2
                color: root.lineColor
            }
            Shape {
                id: dashLine
                visible: primitive.isLine && !root.solid
                width: parent.width
                height: 2
                anchors.bottom: parent.bottom
                ShapePath {
                    strokeColor: root.lineColor
                    strokeWidth: 1.5
                    strokeStyle: ShapePath.DashLine
                    dashPattern: [2, 2]
                    fillColor: "transparent"
                    startX: 0
                    startY: 1
                    PathLine { x: dashLine.width; y: 1 }
                }
            }

            Item {
                visible: !primitive.isLine
                anchors.fill: parent

                AnnotationBadge {
                    anchors.fill: parent
                    value: root.number
                    variant: root.variant
                    marked: true
                    highlighted: root.highlighted || bubbleHit.activeFocus
                }

                MouseArea {
                    id: bubbleHit
                    anchors.left: parent.left
                    anchors.right: parent.right
                    anchors.top: parent.top
                    height: 14
                    hoverEnabled: true
                    activeFocusOnTab: !root.sent
                    cursorShape: root.sent ? Qt.ArrowCursor : Qt.PointingHandCursor
                    onEntered: if (!root.sent) root.hoverEntered()
                    onExited: if (!root.sent) root.hoverExited()
                    onClicked: if (!root.sent) root.activated()
                    Keys.onReturnPressed: if (!root.sent) root.activated()
                    Keys.onEnterPressed: if (!root.sent) root.activated()
                    Keys.onSpacePressed: if (!root.sent) root.activated()
                    Accessible.role: Accessible.Button
                    Accessible.name: root.sent
                        ? qsTr("已发送批注 %1").arg(root.number)
                        : qsTr("批注 %1").arg(root.number)
                    Accessible.onPressAction: if (!root.sent) root.activated()
                }
                ToolTip.visible: bubbleHit.containsMouse && root.sent
                ToolTip.delay: 400
                ToolTip.text: qsTr("已随消息发送") + "\n" + root.quoteText
                    + (root.comment.trim() !== "" ? "\n——\n" + root.comment : "")
            }
        }
    }
}
