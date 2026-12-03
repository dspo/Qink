pragma ComponentBehavior: Bound
import QtQuick
import Steer

// mermaid 块验收页（bench-only，不进应用 qrc）：6 个用例整页截图。
// 产物落 build/shots/mathmermaid/mermaid6.png（进程 CWD 相对路径）。
Window {
    id: win

    width: 960
    height: pageColumn.implicitHeight + 64
    visible: true
    title: qsTr("Mermaid Native Blocks")
    color: Theme.background

    Component.onCompleted: Theme.dark = true

    function shotPath(name) {
        return "build/shots/mathmermaid/" + name
    }

    Item {
        id: page

        width: win.width
        height: win.height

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
                    text: qsTr("⑥ 不支持类型降级（sequenceDiagram）")
                    color: Theme.mutedForeground
                    font.pixelSize: 12
                }
                MermaidBlock {
                    width: parent.width
                    height: implicitHeight
                    maxLayoutWidth: parent.width
                    source: "sequenceDiagram\n  participant A\n  A->>B: Hello"
                }
            }
        }
    }

    Timer {
        interval: 1500
        running: true
        repeat: false
        onTriggered: {
            page.grabToImage(function (result) {
                const pagePath = win.shotPath("mermaid6.png")
                console.log("MERMAID6 page saved:", result.saveToFile(pagePath), pagePath)
                cjkBlock.grabToImage(function (result2) {
                    const cjkPath = win.shotPath("mermaid6-cjk.png")
                    console.log("MERMAID6 cjk saved:", result2.saveToFile(cjkPath), cjkPath)
                    Qt.exit(0)
                })
            })
        }
    }
}
