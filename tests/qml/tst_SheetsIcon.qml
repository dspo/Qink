// issue_5 sheets 计数 icon 的 QML 用例（qmltestrunner）：四格四色直角几何、
// 等亮度色板明暗两套、身份色不随状态变单色。容器行集成（icon 落地、裸数字、
// 蓝圈/红点不变量）依赖 ShellStore/Workspaces（C++ 单例，qmltestrunner 注不了），
// 由 STEER_SELFTEST 的 STATUS 组承跑（src/selftest.cpp）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 120
    height: 60

    SheetsIcon {
        id: icon
        size: 11
    }

    TestCase {
        name: "SheetsIcon"

        function test_four_quads_square_identity_palette() {
            // 2×2 四格拼合：每格一色、直角 radius 0；四色互异（非单色 tint）
            const quads = icon.children
            compare(quads.length, 4)
            const want = [Theme.sheetsQuad1, Theme.sheetsQuad2, Theme.sheetsQuad3, Theme.sheetsQuad4]
            for (let i = 0; i < 4; i++) {
                compare(quads[i].radius, 0)
                verify(Qt.colorEqual(quads[i].color, want[i]))
            }
            for (let i = 0; i < 4; i++)
                for (let j = i + 1; j < 4; j++)
                    verify(!Qt.colorEqual(want[i], want[j]))
        }

        function test_palette_hex_light_and_dark() {
            // 定稿等亮度色板（OKLCH 同 L/C）明暗两套；icon 随 Theme.dark 换套
            const saved = Theme.dark
            Theme.dark = false
            verify(Qt.colorEqual(Theme.sheetsQuad1, "#1f74bf"))
            verify(Qt.colorEqual(Theme.sheetsQuad2, "#795dba"))
            verify(Qt.colorEqual(Theme.sheetsQuad3, "#1c8742"))
            verify(Qt.colorEqual(Theme.sheetsQuad4, "#a06200"))
            verify(Qt.colorEqual(icon.children[0].color, "#1f74bf"))
            Theme.dark = true
            verify(Qt.colorEqual(Theme.sheetsQuad1, "#7abdff"))
            verify(Qt.colorEqual(Theme.sheetsQuad2, "#bda8fc"))
            verify(Qt.colorEqual(Theme.sheetsQuad3, "#7ccd8e"))
            verify(Qt.colorEqual(Theme.sheetsQuad4, "#e4ac59"))
            verify(Qt.colorEqual(icon.children[3].color, "#e4ac59"))
            Theme.dark = saved
        }

        function test_geometry_pixel_aligned_at_1x() {
            // offscreen dpr=1：11px 下 viewBox 12 比例吸附为格 5 / gap 1 整数边
            compare(icon.cell, 5)
            compare(icon.split, 6)
            const q = icon.children
            compare(q[0].x, 0)
            compare(q[0].y, 0)
            compare(q[0].width, 5)
            compare(q[0].height, 5)
            compare(q[1].x, 6)
            compare(q[1].y, 0)
            compare(q[1].width, 5)
            compare(q[1].height, 5)
            compare(q[2].x, 0)
            compare(q[2].y, 6)
            compare(q[2].width, 5)
            compare(q[2].height, 5)
            compare(q[3].x, 6)
            compare(q[3].y, 6)
            compare(q[3].width, 5)
            compare(q[3].height, 5)
            compare(icon.width, 11)
            compare(icon.height, 11)
        }

        function test_size_scales_viewbox() {
            // viewBox 12 比例随尺寸缩放（16px 格 7 / gap 2；12px 格 5 / gap 2）
            const saved = icon.size
            icon.size = 16
            compare(icon.cell, 7)
            compare(icon.split, 9)
            compare(icon.children[3].width, 7)
            compare(icon.children[3].height, 7)
            icon.size = 12
            compare(icon.cell, 5)
            compare(icon.split, 7)
            icon.size = saved
            compare(icon.cell, 5)
            compare(icon.split, 6)
        }
    }
}