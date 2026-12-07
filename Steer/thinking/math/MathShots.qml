pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 数学块验收页（bench-only，不进应用 qrc）：16 个 TeX 用例整页截图。
// 运行方式见 script/thinking-shots.sh 同款 bench 拷贝 + qml 工具直跑；
// 产物落 build/shots/mathmermaid/math16.png（进程 CWD 相对路径）。
Window {
    id: root

    width: 1040
    height: list.y + list.implicitHeight + 40
    visible: true
    title: qsTr("Native Math Blocks")
    color: Theme.background

    Component.onCompleted: Theme.dark = true

    readonly property var cases: [
        "E=mc^2",
        "\\frac{a}{b}",
        "x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}",
        "\\sum_{i=1}^{n} i^2",
        "\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}",
        "\\sqrt[3]{x}",
        "\\alpha+\\beta=\\gamma",
        "\\text{中文文本} + x^2",
        "\\frac{\\frac{a}{b}}{c}",
        "\\left(\\frac{a}{b}\\right)^2",
        "\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}",
        "\\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}",
        "\\begin{cases} x^2 & x > 0 \\\\ 0 & x \\le 0 \\end{cases}",
        "\\left(\\frac{\\frac{a}{b}}{c}\\right)",
        "x^{x^{x}}",
        "\\hat{a} \\quad \\vec{v}"
    ]

    Rectangle {
        id: page

        anchors.fill: parent
        color: Theme.background

        Column {
            id: list

            x: 32
            y: 32
            width: root.width - 64
            spacing: 10

            Repeater {
                model: root.cases

                delegate: Rectangle {
                    id: card

                    required property int index
                    required property string modelData

                    width: list.width
                    height: Math.max(64, mathBlock.implicitHeight + 28)
                    radius: Theme.radiusCard
                    color: Theme.card
                    border.width: 1
                    border.color: Theme.borderColor

                    Text {
                        x: 16
                        y: 10
                        text: (card.index < 9 ? "0" : "") + (card.index + 1)
                        color: Theme.faint
                        font.pixelSize: 11
                        font.family: Theme.monoFont
                    }

                    MathBlock {
                        id: mathBlock

                        anchors.centerIn: parent
                        tex: card.modelData
                        displayMode: true
                        fontSize: 21
                        dark: true
                    }
                }
            }
        }

        Timer {
            interval: 1500
            running: true
            onTriggered: {
                page.grabToImage(function (result) {
                    const saved = result.saveToFile("build/shots/mathmermaid/math16.png")
                    console.log("MATH16_SAVED=" + saved)
                    Qt.exit(saved ? 0 : 1)
                })
            }
        }
    }
}
