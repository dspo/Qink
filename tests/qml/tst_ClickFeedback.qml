// 全 app 点击反馈审计（issues-1208 issue_3 / issues-1207 issue_6）的 QML
// 注入级回归：可实例化控件（不依赖 C++ 单例）的 hover/pressed 视觉响应。
// 依赖 ShellStore/Workspaces 的面（SidebarContainerRow/SidebarProjectHeader/
// TabGroup/Sidebar/ProjectDialog/WebSheet）由 STEER_SELFTEST 与构建门禁承跑，
// 审计清单见 docs/ui-feedback-audit.md。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 600
    height: 400

    // 递归收集满足谓词的子项（委托/内联组件没有 objectName 时的定位道）
    function findAll(obj, pred, acc) {
        const out = acc || []
        if (pred(obj))
            out.push(obj)
        for (let i = 0; i < obj.children.length; i++)
            findAll(obj.children[i], pred, out)
        return out
    }

    // 对话框按钮行：高 32 圆角 8 的矩形按声明序 [取消, 确认/仍要终止]
    // （不依赖 border.width 读值——QML 分组属性经 JS 泛型访问读值不稳）
    function dialogButtons(dlg) {
        return findAll(dlg, function(o) {
            return o.height === 32 && o.radius === 8
        })
    }

    ActionButton {
        id: outlineBtn
        label: "outline"
    }

    ActionButton {
        id: primaryBtn
        y: 40
        label: "primary"
        primary: true
    }

    IconButton {
        id: iconBtn
        y: 80
        name: "close"
    }

    ConfirmDialog {
        id: confirmDlg
        anchors.fill: parent
        title: "t"
        message: "m"
        visible: false
    }

    TerminationDialog {
        id: termDlg
        anchors.fill: parent
        title: "t"
        reasons: []
        visible: false
    }

    // TitleBar 的 win 桩：红绿灯点击只调 close/showMinimized/toggleMaximize
    QtObject {
        id: winStub
        property real x: 0
        property real y: 0
        function close() {}
        function showMinimized() {}
        function toggleMaximize() {}
    }

    TitleBar {
        id: titleBar
        width: 300
        win: winStub
        visible: false
    }

    TestCase {
        name: "ClickFeedback"
        when: windowShown

        // 用例隔离：对话框/标题栏默认隐藏，失败也不留遮罩吞掉后续用例的鼠标事件
        function cleanup() {
            confirmDlg.visible = false
            termDlg.visible = false
            titleBar.visible = false
        }

        function test_outline_action_button_hover_and_press() {
            compare(outlineBtn.opacity, 1)
            mouseMove(outlineBtn, outlineBtn.width / 2, outlineBtn.height / 2)
            tryCompare(outlineBtn, "color", Theme.hover)
            mousePress(outlineBtn, outlineBtn.width / 2, outlineBtn.height / 2)
            compare(outlineBtn.opacity, 0.7)
            mouseRelease(outlineBtn, outlineBtn.width / 2, outlineBtn.height / 2)
            compare(outlineBtn.opacity, 1)
        }

        function test_primary_action_button_hover_and_press() {
            // 实心钮 hover 降透明度（issue_3 修复：此前 primary 无 hover 响应）
            compare(primaryBtn.opacity, 1)
            mouseMove(primaryBtn, primaryBtn.width / 2, primaryBtn.height / 2)
            compare(primaryBtn.opacity, 0.9)
            mousePress(primaryBtn, primaryBtn.width / 2, primaryBtn.height / 2)
            compare(primaryBtn.opacity, 0.8)
            mouseRelease(primaryBtn, primaryBtn.width / 2, primaryBtn.height / 2)
            mouseMove(primaryBtn, -5, -5)
        }

        function test_icon_button_press() {
            compare(iconBtn.opacity, 1)
            mousePress(iconBtn, iconBtn.width / 2, iconBtn.height / 2)
            compare(iconBtn.opacity, 0.6)
            mouseRelease(iconBtn, iconBtn.width / 2, iconBtn.height / 2)
            compare(iconBtn.opacity, 1)
        }

        function test_confirm_dialog_buttons() {
            confirmDlg.visible = true
            const buttons = root.dialogButtons(confirmDlg)
            compare(buttons.length, 2)
            const cancel = buttons[0]
            const confirm = buttons[1]
            // 取消钮：hover 既有，补按压反馈
            mousePress(cancel, cancel.width / 2, cancel.height / 2)
            compare(cancel.opacity, 0.7)
            mouseRelease(cancel, cancel.width / 2, cancel.height / 2)
            compare(cancel.opacity, 1)
            // 确认钮（实心）：按压变深既有，补 hover 反馈
            mouseMove(confirm, confirm.width / 2, confirm.height / 2)
            compare(confirm.opacity, 0.9)
            mousePress(confirm, confirm.width / 2, confirm.height / 2)
            compare(confirm.opacity, 1)
            mouseRelease(confirm, confirm.width / 2, confirm.height / 2)
        }

        function test_termination_dialog_buttons() {
            termDlg.visible = true
            const buttons = root.dialogButtons(termDlg)
            compare(buttons.length, 2)
            const cancel = buttons[0]
            const cont = buttons[1]
            mousePress(cancel, cancel.width / 2, cancel.height / 2)
            compare(cancel.opacity, 0.7)
            mouseRelease(cancel, cancel.width / 2, cancel.height / 2)
            mouseMove(cont, cont.width / 2, cont.height / 2)
            compare(cont.opacity, 0.9)
            mousePress(cont, cont.width / 2, cont.height / 2)
            compare(cont.opacity, 1)
            mouseRelease(cont, cont.width / 2, cont.height / 2)
        }

        function test_title_bar_light_press_and_hover_reveal_layout() {
            titleBar.visible = true
            const light = root.findAll(titleBar, function(o) {
                return o.width === 12 && o.height === 12 && o.face !== undefined
            })[0]
            verify(light !== null && light !== undefined)
            const face = root.findAll(light, function(o) {
                return o.radius === 6 || o.radius === Theme.radiusFull
            })[0]
            verify(face !== null && face !== undefined)
            // hover 揭示的符号 Canvas 绝对居中、不占布局槽：灯尺寸 hover 前后恒等
            const symbol = root.findAll(light, function(o) {
                return o instanceof Canvas
            })[0]
            verify(symbol !== null && symbol !== undefined)
            compare(symbol.visible, false)
            const w0 = light.width
            const h0 = light.height
            mouseMove(light, 6, 6)
            compare(symbol.visible, true)
            compare(light.width, w0)
            compare(light.height, h0)
            // 按压反馈（issue_3 修复：此前红绿灯无 pressed 响应）
            const idle = light.face
            mousePress(light, 6, 6)
            verify(face.color !== idle)
            mouseRelease(light, 6, 6)
            compare(face.color, idle)
        }
    }
}