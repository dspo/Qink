pragma ComponentBehavior: Bound
import QtQuick
import QtWebChannel

// SheetHost：sheet body 的持久层（nsh sheet-host 架构的移植）。
// body 归注册表所有、按 sheetId 常驻；画布只决定它放在哪、是否显示。
// 切容器/切页签只改投影矩形与可见性——Web 页不重载、状态不丢、工作不终止；
// 只有被真正关闭（页签关闭/容器归档/项目移除）的 sheet 才卸载。
Item {
    id: host

    required property var canvas

    Component.onCompleted: SheetBroker.registerCanvas(host.canvas)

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
            // Sheet 自描述能力端点（SheetExposure / SheetBroker）：每 sheet 一个，
            // body 声明 API/状态并响应调用；未接入的 kind 保持 api 空缺
            readonly property SheetExposure exposure: SheetBroker.exposureFor(frame.sheetId)
            readonly property bool sheetShown: proj.shown
            readonly property string hosting: AppRegistry.surfaceSpec(handle.kind).hosting

            objectName: "sheetFrame"
            Component.onDestruction: SheetBroker.releaseExposure(frame.sheetId)
            readonly property bool heavy: hosting === "web" || hosting === "web-app"
            // 恢复门控（docs/canvas-persistence.md）：装载恢复的 manual 策略 sheet
            // 先落 RestoreGateSheet，liftGate 解除后 Loader 换真 body；qml 承载
            // 不挂门（终端 restore never 本就不恢复；未实现 kind 的占位无需真装载）
            readonly property bool gated: hosting !== "qml" && ShellStore.isGated(frame.sheetId)
            // 恢复种子：描述符 params 注入给 body（web 用 url 起航等）
            readonly property var seed: {
                const d = ShellStore.descriptorFor(frame.sheetId)
                return (d && d.params) ? d.params : {}
            }

            // 显式 kind→Component 分派表（docs/subapp-framework.md §6.2）：
            // 每 kind 一个条目，session/subsession 共享 webAppC、web/wasm 共享
            // webC；未知 kind 落 placeholderC。漂移守卫
            // script/check-surface-dispatch.ts 断言 manifest kinds ≡ 本表键。
            readonly property var bodyByKind: ({
                session: webAppC,
                subsession: webAppC,
                codespace: webAppCodespaceC,
                web: webC,
                wasm: webC,
                terminal: terminalC,
                thinking: thinkingC,
                quickidea: quickIdeaC,
                browsercontext: browserContextC
            })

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

            // body 在 frame 内按 offset 平移：换页签滑过去，resize 瞬时跟手。
            // 尺寸绑定读 baseW/baseH（净尺寸）；矩形已由画布吸附到设备像素
            // 网格（CanvasView.snap），WebEngine 纹理 1:1 采样，无需宿主侧补偿
            Loader {
                id: body
                x: frame.proj.offset
                Behavior on x {
                    enabled: frame.sliding
                    NumberAnimation { duration: Theme.motionSlide; easing.type: Easing.OutCubic }
                }
                readonly property real baseW: frame.bodyFrozen ? frame.frozenW : frame.proj.w
                readonly property real baseH: frame.bodyFrozen ? frame.frozenH : frame.proj.h
                width: baseW
                height: baseH
                asynchronous: frame.heavy
                sourceComponent: frame.gated ? gateC : (frame.bodyByKind[frame.handle.kind] || placeholderC)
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
                    exposure: frame.exposure
                    initialUrl: frame.seed.url || ""
                }
            }

            // WebEngine 承载的子应用（hosting "web-app"，浏览器除外）：通用
            // WebAppSheet 按 manifest 工作（入口 URL、runtime、surface 策略全在
            // subapps/<id>.ts），Pi 的对话与子代理只读页签都是它，宿主 QML 里没有
            // 应用的专属文件；sheetId 与是否正被显示由宿主注入，工作目录由
            // WebAppSheet 按 sheetId 查容器得到
            Component {
                id: webAppC
                WebAppSheet {
                    sheetId: frame.sheetId
                    shown: frame.proj.shown
                    handle: frame.handle
                    lifecycle: frame.lifecycle
                    seed: frame.seed
                }
            }

            // 代码空间：同一个 WebAppSheet，差异只剩「经扩展槽挂自己的 fs 桥」——
            // 桥在调用方声明并挂 WebChannel.id（QWebChannel 只能注册带附加属性的
            // 对象），root 取描述符 params.root；dark/title/attached 归 sheet 桥管，
            // 这里不绑。QML 不能在三元式里声明对象，故单独一个 Component
            Component {
                id: webAppCodespaceC
                WebAppSheet {
                    sheetId: frame.sheetId
                    shown: frame.proj.shown
                    handle: frame.handle
                    lifecycle: frame.lifecycle
                    seed: frame.seed
                    extraBridges: [
                        CodespaceBridge {
                            root: frame.seed.root || ""
                            WebChannel.id: "codespace"
                        }
                    ]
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
                    exposure: frame.exposure
                }
            }

            // 浏览器上下文回显（demo）：浏览器侧选区/元素点选的紧凑 JSON 快照；
            // 读全局 BrowserContext 单例，不持有浏览器 sheet 的引用。
            Component {
                id: browserContextC
                BrowserContextSheet {
                    handle: frame.handle
                }
            }

            Component {
                id: placeholderC
                PlaceholderSheet {
                    sheetId: frame.sheetId
                    handle: frame.handle
                }
            }

            // thinking 会话（P1 总装）：U1 的 ThinkingSheet body 直挂注入面
            // （thinkingjs 接线篇 §11 的 mock→real 互换在此落点——数据面是 body
            // 自取的每会话端点 ThinkingSession（ThinkingPort.attach：mock 返回单例，
            // real 返回 ThinkingLink 端点），多容器 / 分屏常驻的 body 各持各的端点
            // 互不串台；open/forceHook/表现三态/终止编排都在 body 内自带，宿主只注入
            // sheetId/shown/handle/lifecycle 与种子 workspaceRoot，与 WebAppSheet
            // 同款）。objectName 是自检的 UI 探针（转录行数等），不参与任何协议。
            // ThinkingSheet 在 thinking/ 子目录经 import Steer 解析
            // SheetHandle/SheetLifecycle（后者已迁 C++ QML_ELEMENT）；多文件
            // lint 下子目录 import 与根局部类型解析不同步（运行时同一类型，
            // thinking 总装自检全绿）——工具局限，局部豁免
            // 子目录 QML 组件在 qmllint 6.12.1 多文件检查下的属性类型解析局限：
            // 需同时豁免 incompatible-type 与 missing-type（两组件共用此配对区间）。
            // qmllint disable incompatible-type
            // qmllint disable missing-type
            Component {
                id: thinkingC
                ThinkingSheet {
                    objectName: "thinkingBody"
                    sheetId: frame.sheetId
                    shown: frame.proj.shown
                    handle: frame.handle
                    lifecycle: frame.lifecycle
                    workspaceRoot: frame.seed.workspaceRoot || ""
                }
            }

            // QuickIdea 子应用：原生 QML Sheet + C++ 后端（单 sidecar 多 window）。
            // seed.root / seed.worktree 作为初始化根与工作树标签种子注入。
            // QuickIdeaSheet 在 quickidea/ 子目录经 import Steer 解析，与 thinking 块同款
            // 局部类型解析局限（运行时同一类型），共用上方豁免区间。
            Component {
                id: quickIdeaC
                QuickIdeaSheet {
                    sheetId: frame.sheetId
                    shown: frame.proj.shown
                    handle: frame.handle
                    lifecycle: frame.lifecycle
                    initialRoot: frame.seed.root || ""
                    initialWorktree: frame.seed.worktreeName || frame.seed.worktree || ""
                }
            }
            // qmllint enable missing-type
            // qmllint enable incompatible-type
        }
    }
}
