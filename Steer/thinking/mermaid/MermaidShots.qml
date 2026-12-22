pragma ComponentBehavior: Bound
import QtQuick
import Steer

// mermaid 块验收页（bench-only，不进应用 qrc）：6 个用例整页截图，浅/深
// 两态各一张（mermaid6-light.png / mermaid6-dark.png）＋深色 cjk 特写。
// 产物落 build/shots/mathmermaid/（进程 CWD 相对路径）。
// 取证口径（评审 th_7G85D9）：块 dark 绑 Theme.dark，与产品消费面
// （StreamHostMarkdown）同接线——两态各张忠实于该态；服务 SVG 墨色随 job
// 缓存键、原生 Shapes 随 Theme，同态内两者必须一致。
Window {
    id: root

    width: 960
    height: pageColumn.implicitHeight + 64
    visible: true
    title: qsTr("Mermaid Native Blocks")
    color: Theme.background

    Component.onCompleted: {
        // I-5 兜底计时无条件启动（照 SuggestBench）：服务终态若不发 rendered
        // （worker 异常/异步宏任务未落 done 表），wait-poll 永挂——30s 强制退出
        forceGuard.restart()
        Theme.dark = false
    }

    Timer {
        id: forceGuard
        interval: 30000
        onTriggered: {
            console.warn("MERMAID6 force-guard 超时：服务块未落定（servicePending cjk="
                + cjkBlock.servicePending + " service=" + serviceBlock.servicePending + "）")
            Qt.exit(1)
        }
    }

    function shotPath(name) {
        return "build/shots/mathmermaid/" + name
    }

    Item {
        id: page

        width: root.width
        height: root.height

        Rectangle {
            anchors.fill: parent
            color: Theme.background
        }

        Column {
            id: pageColumn

            x: 32
            y: 32
            width: page.width - 64
            spacing: 26

            Column {
                width: pageColumn.width
                spacing: 8
                Text {
                    text: qsTr("① 简单三节点 TD（含空格/引号标签）")
                    color: Theme.mutedForeground
                    font.pixelSize: 12
                }
                MermaidBlock {
                    dark: Theme.dark
                    width: parent.width
                    height: implicitHeight
                    maxLayoutWidth: parent.width
                    source: "flowchart TD\n  A[\"开始 Start\"] --> B[\"处理 \"\"数据\"\"\"] --> C[\"完成 Done\"]"
                }
            }

            Column {
                width: pageColumn.width
                spacing: 8
                Text {
                    id: cjkCaseTitle

                    text: qsTr("② 菱形分支 + 边标签 + CJK")
                    color: Theme.mutedForeground
                    font.pixelSize: 12
                }
                MermaidBlock {
                    id: cjkBlock
                    dark: Theme.dark

                    width: parent.width
                    height: implicitHeight
                    maxLayoutWidth: parent.width
                    source: "flowchart TD\n  A[用户提交请求] --> B{校验是否通过}\n  B -->|是| C[写入数据库]\n  B -->|否| D[返回错误提示]\n  C --> E[发送通知]\n  D --> E"
                }
            }

            Column {
                width: pageColumn.width
                spacing: 8
                Text {
                    text: qsTr("③ LR 五节点链")
                    color: Theme.mutedForeground
                    font.pixelSize: 12
                }
                MermaidBlock {
                    dark: Theme.dark
                    width: parent.width
                    height: implicitHeight
                    maxLayoutWidth: parent.width
                    source: "flowchart LR\n  A[接收来自客户端的请求] --> B[解析并校验请求有效] --> C[验证访问令牌与权限] --> D[执行后台批处理任务] --> E[汇报执行结果与耗时]"
                }
            }

            Column {
                width: pageColumn.width
                spacing: 8
                Text {
                    text: qsTr("④ 圆角 / 体育场 / 圆形 / 菱形混合")
                    color: Theme.mutedForeground
                    font.pixelSize: 12
                }
                MermaidBlock {
                    dark: Theme.dark
                    width: parent.width
                    height: implicitHeight
                    maxLayoutWidth: parent.width
                    source: "flowchart TD\n  A([开始]) --> B(准备阶段)\n  B -.-> C((就绪))\n  C ==> D{可以执行?}\n  D --- E[完成]"
                }
            }

            Column {
                width: pageColumn.width
                spacing: 8
                Text {
                    text: qsTr("⑤ 含环图（回边绕行）")
                    color: Theme.mutedForeground
                    font.pixelSize: 12
                }
                MermaidBlock {
                    dark: Theme.dark
                    width: parent.width
                    height: implicitHeight
                    maxLayoutWidth: parent.width
                    source: "flowchart TD\n  A[请求] --> B[处理]\n  B --> C[校验]\n  C -- 通过 --> D[成功]\n  C -->|不通过| B\n  D --> A"
                }
            }

            Column {
                width: pageColumn.width
                spacing: 8
                Text {
                    text: qsTr("⑥ 全语法服务渲染（sequenceDiagram）")
                    color: Theme.mutedForeground
                    font.pixelSize: 12
                }
                MermaidBlock {
                    id: serviceBlock
                    dark: Theme.dark

                    width: parent.width
                    height: implicitHeight
                    maxLayoutWidth: parent.width
                    source: "sequenceDiagram\n  participant A\n  A->>B: Hello"
                }
            }
        }
    }

    // 就绪编排（I-307）：原生块布局先稳一拍，再轮询服务块 servicePending
    // 归假（SVG 落位或降级），最后留一拍余量抓帧——服务首载约 0.6s+，
    // 固定 1500ms 会抢跑出白板/占位帧
    Timer {
        id: settle
        interval: 1500
        running: true
        repeat: false
        onTriggered: waitService.start()
    }

    Timer {
        id: waitService
        interval: 250
        repeat: true
        onTriggered: {
            if (cjkBlock.servicePending || serviceBlock.servicePending)
                return
            stop()
            grabTimer.start()
        }
    }

    Timer {
        id: grabTimer
        interval: 300
        repeat: false
        onTriggered: {
            page.grabToImage(function (result) {
                const lightPath = root.shotPath("mermaid6-light.png")
                console.log("MERMAID6 light saved:", result.saveToFile(lightPath), lightPath)
                Theme.dark = true
                darkWait.start()
            })
        }
    }

    // 深色态：Theme.dark 变化触发 MermaidBlock 重渲（缓存命中即刻回，clean
    // 机器走新渲染）——先轮询服务块落定，再留一拍让 Theme 绑定重绘落定。
    Timer {
        id: darkWait
        interval: 50
        repeat: true
        onTriggered: {
            if (serviceBlock.servicePending)
                return
            stop()
            darkSettle.restart()
        }
    }

    Timer {
        id: darkSettle
        interval: 500
        repeat: false
        onTriggered: {
            page.grabToImage(function (result) {
                const darkPath = root.shotPath("mermaid6-dark.png")
                console.log("MERMAID6 dark saved:", result.saveToFile(darkPath), darkPath)
                cjkBlock.grabToImage(function (result2) {
                    const cjkPath = root.shotPath("mermaid6-cjk.png")
                    console.log("MERMAID6 cjk saved:", result2.saveToFile(cjkPath), cjkPath)
                    Qt.exit(0)
                })
            })
        }
    }
}
