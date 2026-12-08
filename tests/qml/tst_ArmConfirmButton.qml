// 归档二次确认按钮（ArmConfirmButton）的态机用例：首次点击原地武装、
// 二次点击才发 confirmed、超时/点击他处/Esc/隐藏回退。容器行接线与
// drain busy 忽略依赖 ShellStore/Workspaces（C++ 单例，qmltestrunner 注不了），
// 由 STEER_SELFTEST_TERMINATE 组承跑（src/selftest_pi.cpp）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 240
    height: 120

    ArmConfirmButton {
        id: btn
        x: 180
        y: 40
        name: "archive"
        normalWidth: 20
        baseSize: 24
        iconSize: 11
    }

    SignalSpy {
        id: spy
        target: btn
        signalName: "confirmed"
    }

    TestCase {
        name: "ArmConfirmButton"
        when: windowShown

        function init() {
            btn.disarm()
            btn.timeoutMs = 3000
            btn.visible = true
            spy.clear()
        }

        function test_first_click_arms_in_place() {
            compare(btn.armed, false)
            mouseClick(btn)
            compare(btn.armed, true)
            compare(spy.count, 0)
            // 原地变形：宽度随确认文案自适应展开（等宽度过渡落定）
            wait(200)
            verify(btn.width > 20)
        }

        function test_second_click_confirms_and_disarms() {
            mouseClick(btn)
            compare(btn.armed, true)
            mouseClick(btn)
            compare(spy.count, 1)
            compare(btn.armed, false)
        }

        function test_timeout_reverts_without_confirm() {
            btn.timeoutMs = 120
            mouseClick(btn)
            compare(btn.armed, true)
            tryCompare(btn, "armed", false, 2000)
            compare(spy.count, 0)
        }

        function test_click_elsewhere_reverts() {
            mouseClick(btn)
            compare(btn.armed, true)
            mouseClick(root, 5, 5)
            compare(btn.armed, false)
            compare(spy.count, 0)
        }

        function test_escape_reverts() {
            mouseClick(btn)
            compare(btn.armed, true)
            keyClick(Qt.Key_Escape)
            compare(btn.armed, false)
            compare(spy.count, 0)
        }

        function test_hide_disarms() {
            mouseClick(btn)
            compare(btn.armed, true)
            btn.visible = false
            compare(btn.armed, false)
            compare(spy.count, 0)
        }
    }
}