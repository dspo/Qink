// RowActions 分叉菜单：自适应宽度、点击外部收起、无 hover 蓝框（StyledMenuItem 底色反馈）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 520
    height: 360

    // 不注入 overlayHost，走生产缺省路径（Overlay.overlay 宿主）
    RowActions {
        id: ra
        x: 30
        y: 30
        row: ({ kind: "user", rowId: "u1", text: "**原始** Markdown", turnId: "t1" })
    }

    // 剪贴板回读探针：验证真正写入系统剪贴板的是原始 Markdown
    TextEdit {
        id: clipProbe
        visible: false
        width: 0
        height: 0
    }

    TestCase {
        name: "RowActionsMenu"
        when: windowShown

        function test_fork_menu_fits_and_closes_on_outside_press() {
            const menu = findChild(root, "forkMenu")
            verify(menu !== null, "forkMenu exists")
            compare(menu.opened, false)
            ra.openForkMenu()
            tryVerify(function() { return menu.opened }, 500)
            verify(menu.width > 60 && menu.width < 200, "menu width fits content: " + menu.width)
            compare(menu.count, 2)
            // 点击菜单外的空白区域收起
            mouseClick(root, 450, 320)
            tryVerify(function() { return !menu.opened }, 500)
            // 点击分叉按钮重开（生产入口）后 Esc 也可收起
            const forkBtn = findChild(ra, "rowActionFork")
            verify(forkBtn !== null && forkBtn.visible)
            mouseClick(forkBtn, 12, 12)
            tryVerify(function() { return menu.opened }, 500)
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !menu.opened }, 500)
        }

        function test_copy_copies_raw_markdown() {
            const copyBtn = findChild(ra, "rowActionCopy")
            const clip = findChild(ra, "rowActionClip")
            verify(copyBtn !== null && copyBtn.visible)
            verify(clip !== null)
            compare(ra.copied, false)
            mouseClick(copyBtn, 12, 12)
            compare(ra.copied, true, "copy flashes check")
            compare(clip.text, "**原始** Markdown", "copy payload is raw markdown")
            clipProbe.text = ""
            clipProbe.paste()
            compare(clipProbe.text, "**原始** Markdown",
                "clipboard actually receives raw markdown")
            wait(950)
            compare(ra.copied, false)
        }

        function test_empty_text_assistant_keeps_noncopy_actions() {
            ra.row = { kind: "assistant", rowId: "a-empty", text: "", turnId: "u0" }
            verify(!findChild(ra, "rowActionCopy").visible, "empty text hides copy")
            verify(findChild(ra, "rowActionFork").visible)
            verify(findChild(ra, "rowActionRetry").visible)
            verify(findChild(ra, "rowActionRewind").visible)
            verify(findChild(ra, "rowActionRetry").enabled)
            ra.row = ({ kind: "user", rowId: "u1", text: "**原始** Markdown", turnId: "t1" })
        }

        function test_menu_items_have_no_blue_border() {
            const menu = findChild(root, "forkMenu")
            ra.openForkMenu()
            tryVerify(function() { return menu.opened }, 500)
            const item = menu.itemAt(0)
            verify(item !== null)
            // StyledMenuItem 的 background 只有 hover 底色，无描边子件
            let bordered = 0
            for (let i = 0; i < item.children.length; i++) {
                if (item.children[i].border !== undefined && item.children[i].border.width > 0)
                    bordered++
            }
            compare(bordered, 0)
            menu.close()
        }
    }
}
