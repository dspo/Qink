pragma ComponentBehavior: Bound
import QtQuick

// SheetHost：sheet body 的持久层（nsh sheet-host 架构的移植）。
// body 归注册表所有、按 sheetId 常驻；画布只决定它放在哪、是否显示。
// 切容器/切页签只改投影矩形与可见性——Web 页不重载、状态不丢；
// 被关闭或被 LRU 逐出的 sheet 才卸载。
Item {
    id: host

    required property var canvas

    Repeater {
        model: ShellStore.openSheetsModel

        delegate: Item {
            id: frame
            required property string sheetId

            readonly property var proj: host.canvas.projectionFor(frame.sheetId)
            readonly property var info: ShellStore.sheetInfo(frame.sheetId)
            readonly property bool heavy: info.kind === "web" || info.kind === "wasm"

            // 分隔柄拖拽期间 body 尺寸节流跟随（~15fps）：全帧跟随会让 WebEngine
            // 每帧重排（卡顿/闪烁），完全冻结又"界面到 A、内容还在 B"不跟手
            readonly property bool bodyFrozen: host.canvas.sepDragging
            property real frozenW: proj.w
            property real frozenH: proj.h
            onBodyFrozenChanged: if (bodyFrozen) {
                frozenW = proj.w
                frozenH = proj.h
                settleTimer.restart()
            } else {
                settleTimer.stop()
            }

            Timer {
                id: settleTimer
                interval: 80
                repeat: true
                running: frame.bodyFrozen
                onTriggered: {
                    frame.frozenW = frame.proj.w
                    frame.frozenH = frame.proj.h
                }
            }

            x: proj.x
            y: proj.y
            width: proj.w
            height: proj.h
            clip: true
            visible: proj.near
            z: proj.shown ? 1 : 0

            // body 在 frame 内按 offset 平移（换页签时与药丸同滑）
            Loader {
                id: body
                x: frame.proj.offset
                width: frame.bodyFrozen ? frame.frozenW : frame.proj.w
                height: frame.bodyFrozen ? frame.frozenH : frame.proj.h
                asynchronous: frame.heavy
                sourceComponent: frame.heavy ? webC : placeholderC
            }

            Component {
                id: webC
                WebSheet {}
            }

            Component {
                id: placeholderC
                PlaceholderSheet {
                    sheetId: frame.sheetId
                }
            }
        }
    }
}
