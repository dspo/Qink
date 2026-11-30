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
            // 运行时表现句柄（属性上报协议），注入给 body；承载方式由注册表按 kind 给出
            readonly property SheetHandle handle: ShellStore.handleFor(frame.sheetId)
            // 终止契约对象（控制通道），注入给 body——docs/sheet-termination-protocol.md
            readonly property SheetLifecycle lifecycle: ShellStore.lifecycleFor(frame.sheetId)
            readonly property string hosting: SheetRegistry.spec(handle.kind).hosting
            readonly property bool heavy: hosting === "web" || hosting === "web-app"
            // 恢复门控（docs/canvas-persistence.md）：装载恢复的 manual 策略 sheet
            // 先落 RestoreGateSheet，liftGate 解除后 Loader 换真 body；qml 承载
            // 不挂门（终端 restore never 本就不恢复；未实现 kind 的占位无需真装载）
            readonly property bool gated: hosting !== "qml" && ShellStore.isGated(frame.sheetId)
            // 恢复种子：描述符 params 注入给 body（web 用 url 起航等）
            readonly property var seed: {
                var d = ShellStore.descriptorFor(frame.sheetId)
                return (d && d.params) ? d.params : {}
            }

            // ---- 换页签滑动 ----
            // place（页签位差）变化才滑，与药丸同款缓动（motionSlide OutCubic）；
            // 纯几何变化（窗口/分屏 resize、分隔柄拖拽）瞬时跟随，否则整窗发糊。
            // live→live 才算真换页签：停靠（切容器）与回场瞬时归位，不做「归位旅行」。
            // 声明须在 Loader 之前：投影重算时 onPlaceChanged 先于 body.x 重求值，
            // 滑动开关才来得及武装
            readonly property int place: proj.place
            readonly property bool live: proj.live
            property bool prevLive: live
            property bool sliding: false
            onPlaceChanged: {
                sliding = live && prevLive && (proj.shown || proj.near)
                prevLive = live
                if (sliding)
                    slideGuard.restart()
            }
            Timer {
                id: slideGuard
                interval: Theme.motionSlide + 40
                onTriggered: frame.sliding = false
            }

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

            // body 在 frame 内按 offset 平移：换页签滑过去，resize 瞬时跟手
            Loader {
                id: body
                x: frame.proj.offset
                Behavior on x {
                    enabled: frame.sliding
                    NumberAnimation { duration: Theme.motionSlide; easing.type: Easing.OutCubic }
                }
                width: frame.bodyFrozen ? frame.frozenW : frame.proj.w
                height: frame.bodyFrozen ? frame.frozenH : frame.proj.h
                asynchronous: frame.heavy
                sourceComponent: frame.gated ? gateC
                    : frame.hosting === "web-app" ? sessionC
                    : frame.hosting === "web" ? webC
                    : frame.hosting === "qml" && frame.handle.kind === "terminal" ? terminalC
                    : placeholderC
            }

            Component {
                id: gateC
                RestoreGateSheet {
                    sheetId: frame.sheetId
                    handle: frame.handle
                }
            }

            Component {
                id: webC
                WebSheet {
                    handle: frame.handle
                    initialUrl: frame.seed.url || ""
                }
            }

            // 对话（Pi 会话）：sheetId 与是否正被显示由宿主注入；cwd 由
            // PiSessionSheet 按 sheetId 查容器得到
            Component {
                id: sessionC
                PiSessionSheet {
                    sheetId: frame.sheetId
                    shown: frame.proj.shown
                    handle: frame.handle
                    lifecycle: frame.lifecycle
                }
            }

            // 集成终端：sheetId 与是否正被显示由宿主注入；cwd/shell 由
            // TerminalSheet 按 sheetId 查容器与描述符得到（docs/terminal-architecture.md §7.2）
            Component {
                id: terminalC
                TerminalSheet {
                    sheetId: frame.sheetId
                    shown: frame.proj.shown
                    handle: frame.handle
                    lifecycle: frame.lifecycle
                }
            }

            Component {
                id: placeholderC
                PlaceholderSheet {
                    sheetId: frame.sheetId
                    handle: frame.handle
                }
            }
        }
    }
}
