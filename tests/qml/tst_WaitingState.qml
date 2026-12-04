// issue_14 待答态的 QML 用例（qmltestrunner）：PixelSpinner 的 waiting 变体
// 语义（本家 info 色、动效语言不变）与 reduceMotion 静止驻留。容器行 waiting
// 段与页签琥珀点依赖 ShellStore/Workspaces（C++ 单例，qmltestrunner 注不了），
// 由 STEER_SELFTEST 的 STATUS 组承跑（src/selftest.cpp）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 200
    height: 120

    // 点阵子项（Repeater 自身也是 Item 子对象，按 color 属性筛掉）
    function dotsOf(spinner) {
        const dots = []
        for (let i = 0; i < spinner.children.length; i++) {
            const child = spinner.children[i]
            if (child.color !== undefined)
                dots.push(child)
        }
        return dots
    }

    PixelSpinner {
        id: waitingSpinner
        variant: "waiting"
        size: 16
        running: true
    }

    PixelSpinner {
        id: workingSpinner
        y: 24
        variant: "working"
        size: 16
        running: true
    }

    PixelSpinner {
        id: errorSpinner
        y: 48
        variant: "error"
        size: 16
        running: true
    }

    TestCase {
        name: "WaitingSpinner"

        function test_waiting_variant_keeps_info_tint() {
            // waiting 用 PixelSpinner 本家 info 色（页签/描边的 warn 是另一层，
            // 不混用）；working/error 的点色语言不变
            compare(waitingSpinner.tint, Theme.info)
            compare(workingSpinner.tint, Theme.brand)
            compare(errorSpinner.tint, Theme.destructive)
        }

        function test_waiting_dots_render_six() {
            // 六点阵是造型的一部分：waiting 变体不改点数
            compare(root.dotsOf(waitingSpinner).length, 6)
        }

        function test_reduce_motion_waiting_still() {
            const saved = Theme.reduceMotion
            Theme.reduceMotion = true
            tryVerify(function() { return waitingSpinner.waitingStill })
            // 静止驻留：首点常亮作方位锚，其余驻留透明度；working/error 不受影响
            const dots = root.dotsOf(waitingSpinner)
            compare(dots[0].color.a, 1.0)
            for (let i = 1; i < dots.length; i++)
                fuzzyCompare(dots[i].color.a, waitingSpinner.ringBaseAlpha, 0.001)
            compare(waitingSpinner.waitingStill, true)
            compare(workingSpinner.waitingStill, false)
            compare(errorSpinner.waitingStill, false)
            // 静止帧不随时间漂：记一帧 alpha，等两拍再比
            const before = dots[1].color.a
            wait(200)
            fuzzyCompare(dots[1].color.a, before, 0.001)
            Theme.reduceMotion = saved
            tryVerify(function() { return !waitingSpinner.waitingStill })
        }
    }
}