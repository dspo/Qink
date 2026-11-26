pragma ComponentBehavior: Bound
import QtQuick

// 分隔柄层：必须压在 SheetHost 之上实例化（ContentCard 内兄弟顺序保证）。
// WebEngine body 会吃掉其区域内的按压——柄若在 body 之下，上下分的中缝
// 只剩页签条边缘一小条可按，「上下中缝拖不动」即此。Zed/VS Code 的分隔条
// 同样覆盖在内容之上。
Item {
    id: handles

    required property var canvasRef

    anchors.fill: parent

    Repeater {
        model: handles.canvasRef.flat.seps

        delegate: MouseArea {
            id: sep
            objectName: "sep"

            // 注意：不能用 `index`——Repeater 会把委托序号注入 required index，
            // 第二个柄起与模型里的孩子下标错位（嵌套中缝全部失效即此）
            required property var modelData
            readonly property int child: modelData.child

            readonly property bool horizontal: modelData.axis === "h"
            readonly property var splitNode: ShellStore.nodeByNid(modelData.nid)
            // 所在 split 节点的绝对矩形（子节点坐标需加上节点原点）
            readonly property var nodeRect: handles.canvasRef.nodeGeom(modelData.nid)
            // 悬停出可见细线、按下降为实心 primary：可拖拽提示
            readonly property int lineThickness: pressed ? 3 : (containsMouse ? 2 : 1)

            function childGeomAt(childIndex) {
                var sizes = handles.canvasRef.sizesFor(splitNode)
                var span = horizontal ? nodeRect.w : nodeRect.h
                var total = span - (splitNode.children.length - 1)
                var off = 0
                for (var i = 0; i < childIndex; i++)
                    off += total * sizes[i] + 1
                var s = total * sizes[childIndex]
                return horizontal
                    ? { x: nodeRect.x + off, y: nodeRect.y, w: s, h: nodeRect.h }
                    : { x: nodeRect.x, y: nodeRect.y + off, w: nodeRect.w, h: s }
            }

            x: {
                var before = childGeomAt(sep.child)
                return horizontal ? before.x + before.w : nodeRect.x
            }
            y: {
                var before = childGeomAt(sep.child)
                return horizontal ? nodeRect.y : before.y + before.h
            }
            width: horizontal ? 8 : nodeRect.w
            height: horizontal ? nodeRect.h : 8
            hoverEnabled: true   // containsMouse 驱动悬停细线提示
            cursorShape: horizontal ? Qt.SizeHorCursor : Qt.SizeVerCursor

            Rectangle {
                anchors.centerIn: parent
                width: sep.horizontal ? sep.lineThickness : parent.width
                height: sep.horizontal ? parent.height : sep.lineThickness
                radius: sep.lineThickness / 2
                color: sep.pressed ? Theme.primary
                    : (sep.containsMouse ? Theme.ring : Theme.lineOff)
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }
                Behavior on width {
                    enabled: sep.horizontal
                    NumberAnimation { duration: Theme.motionFast }
                }
                Behavior on height {
                    enabled: !sep.horizontal
                    NumberAnimation { duration: Theme.motionFast }
                }
            }

            property real pressCursor
            property real pressBoundary
            property var pressSizes

            onPressed: function(mouse) {
                handles.canvasRef.sepDragging = true
                // 光标必须映射到画布坐标系再记增量：柄自身会随应用结果移动，
                // 用柄本地坐标会形成反馈环——柄只以约半速跟随、且随事件振荡
                var c = mapToItem(handles.canvasRef, mouse.x, mouse.y)
                pressCursor = horizontal ? c.x : c.y
                var before = childGeomAt(child)
                pressBoundary = horizontal ? before.x + before.w : before.y + before.h
                pressSizes = handles.canvasRef.sizesFor(splitNode).slice()
            }
            onPositionChanged: function(mouse) {
                if (!pressed)
                    return
                var c = mapToItem(handles.canvasRef, mouse.x, mouse.y)
                var cursor = horizontal ? c.x : c.y
                var span = horizontal ? nodeRect.w : nodeRect.h
                var total = span - (splitNode.children.length - 1)
                var off = 0
                for (var i = 0; i < child; i++)
                    off += total * pressSizes[i] + 1
                var target = pressBoundary + (cursor - pressCursor)
                var a = Math.max(0.12, Math.min(0.88, (target - off) / total))
                var pair = pressSizes.slice()
                pair[child] = a
                pair[child + 1] = pressSizes[child] + pressSizes[child + 1] - a
                if (pair[child + 1] < 0.12) {
                    pair[child + 1] = 0.12
                    pair[child] = pressSizes[child] + pressSizes[child + 1] - 0.12
                }
                handles.canvasRef.setOverride(modelData.nid, pair)
            }
            onReleased: {
                handles.canvasRef.sepDragging = false
                handles.canvasRef.commitSplitSizes(modelData.nid, handles.canvasRef.overrideFor(modelData.nid))
            }
            onCanceled: handles.canvasRef.sepDragging = false
        }
    }
}
