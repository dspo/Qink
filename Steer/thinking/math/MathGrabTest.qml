pragma ComponentBehavior: Bound
import QtQuick
import Steer

// grab 黑图缺陷隔离验证页（bench-only，不进应用 qrc）。
// ≥20px 分式/根号/围栏逐项离屏抓图：页级 + 每块 item.grabToImage 各存一张，
// 文件名带 config 后缀（grab-<suffix>*.png），修复前后各跑一次对照。
// 配置：同目录 grab-config.json（{"suffix":"before"|"after"}），
// 需 QML_XHR_ALLOW_FILE_READ=1；运行平台 QT_QPA_PLATFORM=offscreen。
Window {
    id: root

    property string suffix: "run"

    width: 720
    height: column.implicitHeight + 64
    visible: true
    title: qsTr("Math Grab Defect Isolation")
    color: Theme.background

    Component.onCompleted: {
        Theme.dark = true
        const xhr = new XMLHttpRequest()
        xhr.onreadystatechange = function () {
            if (xhr.readyState === XMLHttpRequest.DONE) {
                try {
                    const cfg = JSON.parse(xhr.responseText)
                    if (cfg && typeof cfg.suffix === "string")
                        root.suffix = cfg.suffix
                } catch (e) {
                    console.warn("grab config 解析失败，用默认后缀")
                }
                boot.restart()
            }
        }
        xhr.open("GET", Qt.resolvedUrl("grab-config.json"))
        xhr.send()
    }

    Timer {
        id: boot

        interval: 200
        onTriggered: settle.restart()
    }

    // 等字体与布局落定再抓
    Timer {
        id: settle

        interval: 1500
        onTriggered: grabAll()
    }

    function grabAll() {
        const dir = "build/shots/mathmermaid/"
        page.grabToImage(function (result) {
            console.log("GRAB page " + dir + "grab-" + root.suffix + ".png = " + result.saveToFile(dir + "grab-" + root.suffix + ".png"))
            fracCase.grabToImage(function (r2) {
                console.log("GRAB frac = " + r2.saveToFile(dir + "grab-" + root.suffix + "-frac.png"))
                sqrtCase.grabToImage(function (r3) {
                    console.log("GRAB sqrt = " + r3.saveToFile(dir + "grab-" + root.suffix + "-sqrt.png"))
                    rootCase.grabToImage(function (r4) {
                        console.log("GRAB root = " + r4.saveToFile(dir + "grab-" + root.suffix + "-root.png"))
                        fenceCase.grabToImage(function (r5) {
                            console.log("GRAB fence = " + r5.saveToFile(dir + "grab-" + root.suffix + "-fence.png"))
                            Qt.exit(0)
                        })
                    })
                })
            })
        })
    }

    Rectangle {
        id: page

        anchors.fill: parent
        color: Theme.background

        Column {
            id: column

            x: 32
            y: 32
            width: root.width - 64
            spacing: 14

            Text {
                text: qsTr("fontSize 24 / 32 离屏抓图隔离（分数线 · 根号 · 次数根号 · 多段围栏）")
                color: Theme.mutedForeground
                font.pixelSize: 12
            }

            MathBlock {
                id: fracCase

                tex: "\\frac{a}{b} + \\frac{\\sqrt{\\pi}}{2}"
                displayMode: true
                fontSize: 24
                dark: true
            }

            MathBlock {
                id: sqrtCase

                tex: "\\sqrt{b^2-4ac}"
                displayMode: true
                fontSize: 24
                dark: true
            }

            MathBlock {
                id: rootCase

                tex: "\\sqrt[3]{x + 1}"
                displayMode: true
                fontSize: 32
                dark: true
            }

            MathBlock {
                id: fenceCase

                tex: "\\left(\\frac{a}{b}\\right)^2"
                displayMode: true
                fontSize: 24
                dark: true
            }
        }
    }
}
