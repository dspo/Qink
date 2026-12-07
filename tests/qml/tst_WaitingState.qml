// issue_14 待答态 + issue_5 点阵改型的 QML 用例（qmltestrunner）：PixelSpinner
// 的 waiting 变体语义（本家 info 色、动效语言不变）、reduceMotion 静止驻留，
// 以及 3×3 九方点造型（radius 0、三列居中）与三变体动效语义不回归。容器行
// waiting 段与页签琥珀点依赖 ShellStore/Workspaces（C++ 单例，qmltestrunner
// 注不了），由 STEER_SELFTEST 的 STATUS 组承跑（src/selftest.cpp）。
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

        function test_waiting_dots_render_nine() {
            // 3×3 九点阵是造型的一部分（issue_5）：waiting 变体不改点数
            compare(root.dotsOf(waitingSpinner).length, 9)
        }

        function test_square_dots_radius_zero() {
            // 圆点改方点（issue_5 直角策略）：三变体点形一致 radius 0、点 2px
            const spinners = [waitingSpinner, workingSpinner, errorSpinner]
            for (let s = 0; s < spinners.length; s++) {
                const dots = root.dotsOf(spinners[s])
                compare(dots.length, 9)
                for (let i = 0; i < dots.length; i++) {
                    compare(dots[i].radius, 0)
                    compare(dots[i].width, 2)
                    compare(dots[i].height, 2)
                }
            }
        }

        function test_three_by_three_grid_layout() {
            // 16px 框：dot 2 / pitch 4 不变，三列 span 10 → gridX 3 居中；
            // col = index % 3、row = index / 3（waiting 无位移，读格位原值）
            compare(waitingSpinner.dotPx, 2)
            compare(waitingSpinner.pitchPx, 4)
            compare(waitingSpinner.gridXPx, 3)
            compare(waitingSpinner.gridYPx, 3)
            const dots = root.dotsOf(waitingSpinner)
            for (let i = 0; i < dots.length; i++) {
                compare(dots[i].x, 3 + (i % 3) * 4)
                compare(dots[i].y, 3 + Math.floor(i / 3) * 4)
            }
            // working 升起/坠出只动 y，x 格位同布局
            const work = root.dotsOf(workingSpinner)
            for (let i = 0; i < work.length; i++)
                compare(work[i].x, 3 + (i % 3) * 4)
        }

        function test_phase_tables_nine_entries() {
            compare(workingSpinner.gridDots.length, 9)
            compare(waitingSpinner.ringDots.length, 9)
            for (let i = 0; i < 9; i++)
                compare(workingSpinner.gridDots[i].length, 3)
        }

        function test_working_rise_hold_fall_hard_steps() {
            // 首点（delay 0）单周期语义：升起透明 → 进格点亮 → 坠出渐隐 →
            // 框外全隐；段内硬切停靠点（steps 6），周期首尾无缝
            const s = workingSpinner
            compare(s.dotState(6, 0)[0], s.risePx)
            compare(s.dotState(6, 0)[1], 0)
            // 升起段中点吸附到停靠点 0.6（非插值）
            fuzzyCompare(s.dotState(6, 85)[0], -1.6, 0.0001)
            compare(s.dotState(6, 85)[1], 0.6)
            // 升起末进格点亮
            compare(s.dotState(6, 170)[0], 0)
            compare(s.dotState(6, 170)[1], 1)
            // hold 段驻留格内
            compare(s.dotState(6, 1000)[0], 0)
            compare(s.dotState(6, 1000)[1], 1)
            // 坠出段中点停靠 0.4：位移 2.8、透明 0.6
            fuzzyCompare(s.dotState(6, 1250)[0], 2.8, 0.0001)
            compare(s.dotState(6, 1250)[1], 0.6)
            // 坠出末框外全隐
            compare(s.dotState(6, 1341)[0], s.fallPx)
            compare(s.dotState(6, 1341)[1], 0)
            // 周期wrap 回首帧
            compare(s.dotState(6, s.gridPeriodMs)[0], s.risePx)
            compare(s.dotState(6, s.gridPeriodMs)[1], 0)
        }

        function test_waiting_clockwise_sweep() {
            // 顺时针序：外圈八停（左上→上中→右上→右中→右下→下中→左下→左中）
            // + 中心收尾，1200/9 均布
            const order = [0, 1, 2, 5, 8, 7, 6, 3, 4]
            for (let k = 0; k < order.length; k++)
                compare(waitingSpinner.ringDots[order[k]], Math.round(k * 1200 / 9))
            for (let i = 0; i < 9; i++) {
                // 高亮扫到本点：峰值 alpha 1、无位移
                compare(waitingSpinner.dotState(i, waitingSpinner.ringDots[i] + 200)[0], 0)
                compare(waitingSpinner.dotState(i, waitingSpinner.ringDots[i] + 200)[1], 1)
                // 周期末衰回驻留透明度
                fuzzyCompare(waitingSpinner.dotState(i, waitingSpinner.ringDots[i] + 1199)[1],
                             waitingSpinner.ringBaseAlpha, 0.001)
            }
            // 扫描方向：t=200 时首点在峰、下一点尚在升段
            verify(waitingSpinner.dotState(0, 200)[1] > waitingSpinner.dotState(1, 200)[1])
        }

        function test_error_breathe_unison() {
            // 呼吸脉冲：谷 0.35 / 峰 1 / 周期 1200 回谷；九点同相齐呼吸
            compare(errorSpinner.dotState(0, 0)[1], 0.35)
            compare(errorSpinner.dotState(4, 600)[1], 1)
            compare(errorSpinner.dotState(2, 1200)[1], 0.35)
            for (let i = 0; i < 9; i++) {
                compare(errorSpinner.dotState(i, 300)[0], 0)
                compare(errorSpinner.dotState(i, 300)[1], errorSpinner.dotState(0, 300)[1])
            }
        }

        function test_overflow_clip_kept() {
            // 升起/坠出越框裁切是造型的一部分（overflow_hidden 移植）
            compare(waitingSpinner.clip, true)
            compare(workingSpinner.clip, true)
            compare(errorSpinner.clip, true)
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