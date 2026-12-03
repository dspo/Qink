pragma ComponentBehavior: Bound
import QtQuick

// SheetHost：sheet body 的持久层（nsh sheet-host 架构的移植）。
// body 归注册表所有、按 sheetId 常驻；画布只决定它放在哪、是否显示。
// 切容器/切页签只改投影矩形与可见性——Web 页不重载、状态不丢、工作不终止；
// 只有被真正关闭（页签关闭/容器归档/项目移除）的 sheet 才卸载。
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
                const d = ShellStore.descriptorFor(frame.sheetId)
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

            // body 在 frame 内按 offset 平移：换页签滑过去，resize 瞬时跟手。
            // 尺寸绑定读 baseW/baseH（净尺寸）；width 上叠加视口重同步的 nudge
            Loader {
                id: body
                x: frame.proj.offset
                Behavior on x {
                    enabled: frame.sliding
                    NumberAnimation { duration: Theme.motionSlide; easing.type: Easing.OutCubic }
                }
                readonly property real baseW: frame.bodyFrozen ? frame.frozenW : frame.proj.w
                readonly property real baseH: frame.bodyFrozen ? frame.frozenH : frame.proj.h
                // 重同步的当前位移（0＝无）：只由下方 Timer 出→回命令式写
                property real nudge: 0
                // 位移必须是整 1 逻辑像素。【源码】渲染进程视口是 QRectF::toRect()
                // 取整后的整数 DIP（render_widget_host_view_qt_delegate_client.cpp
                // 的 visualPropertiesChanged），整数视口不变就不下发 resize；亚像素
                // 位移会被这次取整吞掉——【实测】offscreen 夹具改宽 600→600.5，
                // 全局 x 带小数时 innerWidth 纹丝不动，dpr=2 约半数无效、dpr=3
                // 几乎恒无效。页面看到的视口本就是整 CSS px，1 逻辑像素不多花
                // 一次重排：亚像素买不到收益，只买到失效概率
                readonly property real nudgeStep: 1
                // 换屏（dpr 变化）时逻辑尺寸不变、整数 DIP 视口仍可能失配，同法兜底
                readonly property real screenDpr: Screen.devicePixelRatio
                width: baseW + nudge
                height: baseH
                asynchronous: frame.heavy
                sourceComponent: frame.gated ? gateC
                    : frame.hosting === "web-app" ? (frame.handle.kind === "codespace" ? codespaceC : sessionC)
                    : frame.hosting === "web" ? webC
                    : frame.hosting === "qml" && frame.handle.kind === "terminal" ? terminalC
                    : frame.hosting === "qml" && frame.handle.kind === "thinking" ? thinkingC
                    : placeholderC

                // ---- 视口重同步（viewport re-sync）----
                // 尺寸突变（拖柄松手 frozenW→proj.w 的大跳、窗口/分屏 resize、
                // 程序化改宽、换屏）后，渲染进程的整数 DIP 视口偶尔停在旧值，
                // 继续按旧视口出帧，合成纹理被按 item 尺寸算出的 sourceRect 拉伸
                // （【源码】render_widget_host_view_qt_delegate_item.cpp 的
                // setSourceRect）——表现为发糊，滚动/点击救不回来，唯有让整数
                // DIP 视口变一位、重新下发 visual properties 才行（【实测】微调
                // 宽度即愈；宽度轴没有魔力，高度变化同样能触发）。多 sheet 并排
                // 时各视图独立掷骰，单次盲挪未必兜住，故做成闭环：落定后先对账
                // 页面 innerWidth 与视图净宽（dpr 一并对账），不收敛才挪一个
                // nudgeStep 再复位、复测重试（上限 5 轮）；耗尽仍不收敛把双侧
                // 数值打进日志——「尺寸已对、显示仍糊」的另一种模式靠这份日志
                // 甄别。1 逻辑像素位移肉眼不可见。仅 heavy body 需要：终端是
                // 本地 QSG 渲染，尺寸即时生效无竞态（pageView 缺省即跳过）。
                // 拖拽节流期间不校验不挪，松手落定才兜
                property int probeRound: 0
                readonly property int maxProbeRounds: 5
                // 静默期：几何停稳多久后开始对账（拖拽步进 80ms，取 1.5 倍留裕量）
                readonly property int settleQuietMs: 120
                // 位移回位前的停留（≈2 帧）：保证出→回两轮 visual properties 落在
                // 不同的 scenegraph 同步批次，不在批内合并成净零
                readonly property int nudgeHoldMs: 32
                // 复测前给渲染进程留的重排窗口
                readonly property int probeRetryMs: 80

                function kickSettle() {
                    // gated：RestoreGateSheet 阶段没有 WebEngine；item 未装载：
                    // 视图装载完成即按当前尺寸创建，无失配可言——都跳过，省掉
                    // 门控期与构造期的空转
                    if (!frame.heavy || frame.bodyFrozen || frame.gated || !body.item)
                        return
                    settleNudge.restart()
                }
                onBaseWChanged: kickSettle()
                onBaseHChanged: kickSettle()
                onScreenDprChanged: kickSettle()

                function verify() {
                    if (frame.bodyFrozen)
                        return
                    // body.item 是动态装载的，qmllint 无法识别装载组件的成员；
                    // pageView 约定由两个 web body（PiSessionSheet / WebSheet）暴露
                    // qmllint disable missing-property
                    const v = body.item ? body.item["pageView"] : null
                    // qmllint enable missing-property
                    if (!v)
                        return
                    const round = probeRound
                    v.runJavaScript(
                        "JSON.stringify({iw: window.innerWidth, dpr: window.devicePixelRatio})",
                        function(result) {
                            if (round !== probeRound || result === undefined)
                                return
                            const page = JSON.parse(String(result))
                            const dpr = Screen.devicePixelRatio
                            if (Math.abs(page.iw - body.baseW) <= 1 && Math.abs(page.dpr - dpr) < 0.01)
                                return
                            if (round >= maxProbeRounds) {
                                console.warn("[sheet-resync] WebEngine 视口不收敛 sheet="
                                    + frame.sheetId + " view=" + body.baseW + "x" + body.baseH
                                    + " dpr=" + dpr + " page=" + page.iw + " dpr=" + page.dpr)
                                return
                            }
                            probeRound++
                            body.nudge = body.nudgeStep
                            nudgeRestore.restart()
                        })
                }

                Timer {
                    id: settleNudge
                    interval: body.settleQuietMs
                    onTriggered: {
                        body.probeRound = 1
                        body.verify()
                    }
                }
                Timer {
                    id: nudgeRestore
                    interval: body.nudgeHoldMs
                    onTriggered: {
                        body.nudge = 0
                        retryProbe.restart()
                    }
                }
                Timer {
                    id: retryProbe
                    interval: body.probeRetryMs
                    onTriggered: body.verify()
                }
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

            // 代码空间：sheetId/shown/root 由宿主注入（root 取描述符 params.root）
            Component {
                id: codespaceC
                CodespaceSheet {
                    sheetId: frame.sheetId
                    shown: frame.proj.shown
                    handle: frame.handle
                    root: frame.seed.root || ""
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

            // thinking 会话（P0b-2）：ThinkingLink QML 单例驱动（进程内 harness 会话，
            // 接线篇 §2/§5）。【总装替换点——U1 并行交付 Steer/thinking/ThinkingSheet.qml
            // 后，本占位整体换 ThinkingSheet { sheetId/shown/handle/lifecycle }】：接口
            // 面已在此定形——种子（seed.sessionId/seed.workspaceRoot）→ open，
            // shown → notifyShown（unread 判定），stateChanged → handle 三态映射，
            // 终止契约（requested 先表态 needsTime；proceed = RequestAbort("sheet_close")
            // + close 命令，busy 落定即 done；宽限到点 forceHook 强释：Spawn 台账
            // kill + 引擎停机回收）。
            Component {
                id: thinkingC
                Item {
                    id: thinkingBody

                    Component.onCompleted: {
                        lifecycle.forceHook = () => ThinkingLink.forceClose()
                        ThinkingLink.open(frame.seed.sessionId || "", frame.seed.workspaceRoot || "")
                        ThinkingLink.notifyShown(frame.proj.shown)
                    }
                    readonly property bool bodyShown: frame.proj.shown
                    onBodyShownChanged: ThinkingLink.notifyShown(bodyShown)

                    // 表现三态（docs/sheet-handle-protocol.md §9）：busy=agent_start..agent_end、
                    // unread=后台收尾、failed=error/fatal 分类——ThinkingLink 单出口。
                    Connections {
                        target: ThinkingLink
                        function onStateChanged(busy, unread, failed) {
                            frame.handle.busy = busy
                            frame.handle.unread = unread
                            frame.handle.failed = failed
                            // 终止编排：proceed 后（draining）busy 落定即后事办完
                            if (thinkingBody.draining && !busy) {
                                thinkingBody.draining = false
                                closeWatch.stop()
                                lifecycle.done()
                            }
                        }
                    }

                    // 终止契约（docs/sheet-termination-protocol.md）：graceful——不问用户
                    //（进程内会话，工作落 JSONL 可恢复，没有「误杀外部进程组」的问询面），
                    // requested 先表态 needsTime；proceed 后 abort+close，宽限兜底到点 done。
                    property bool draining: false
                    Connections {
                        target: lifecycle
                        function onRequested(reason) {
                            lifecycle.needsTime()
                        }
                        function onProceed(graceMs) {
                            thinkingBody.draining = true
                            ThinkingLink.close()
                            closeWatch.interval = graceMs
                            closeWatch.restart()
                        }
                        function onAborted() {
                            thinkingBody.draining = false
                            closeWatch.stop()
                        }
                    }
                    Timer {
                        id: closeWatch
                        interval: 8000
                        onTriggered: {
                            thinkingBody.draining = false
                            lifecycle.done()
                        }
                    }

                    // 占位可视：U1 ThinkingSheet 交付前的最小内容物（qmllint 干净、无交互）
                    Rectangle {
                        anchors.fill: parent
                        color: "transparent"
                        Text {
                            anchors.centerIn: parent
                            text: qsTr("Thinking 会话（body 待 U1 ThinkingSheet 总装）")
                            color: Theme.mutedForeground
                        }
                    }
                }
            }
        }
    }
}
