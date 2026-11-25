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
                width: frame.proj.w
                height: frame.proj.h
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
