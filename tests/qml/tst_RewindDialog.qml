// RewindDialog（回卷本轮改动的文件，四期前镜像面）qmltest：
//   1) openWith(at, files) 默认全选「可回卷」行（hasPreImage 且未在轮后被改、无 skipped）；
//      过大无前镜像 / 无轮前记录 / 轮后又改 三类不勾选且各有原因文案（blockedReason 非空）；
//   2) toggle 切换勾选，清单行勾选框随之变色；不可回卷行 toggle 应无效（见用例内说明）；
//   3) accept 上抛 rewindRequested(at, paths, force)：勾了「轮后又改」行 → force=true；
//      applying 置位后不再上抛（确认钮同步禁用）；空选择确认钮禁用；
//   4) 固定提示含 bash；结果行随 restored / skipped 注入显示。
// 本件不接 conversation（清单与恢复调用归宿主 sheet）：清单经 openWith 直灌。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 760
    height: 720

    RewindDialog {
        id: dialog

        x: 150
        y: 80
    }

    SignalSpy { id: rewindSpy; target: dialog; signalName: "rewindRequested" }

    // 五类文件：可回卷 ×2（a/b）、过大无前镜像、无轮前记录（hasPreImage false）、轮后又改
    function sampleFiles() {
        return [
            { path: "src/a.cpp", hasPreImage: true, currentChanged: false },
            { path: "src/b.cpp", hasPreImage: true, currentChanged: false },
            { path: "assets/large.bin", hasPreImage: false, currentChanged: false,
                skipped: "skipped:large" },
            { path: "docs/new.md", hasPreImage: false, currentChanged: false },
            { path: "src/c.cpp", hasPreImage: true, currentChanged: true }
        ]
    }

    // 清单行勾选框探针：qmltest findChild 从 Popup 之上不穿 ListView 委托链，
    // 须从 contentItem 起 search
    function checkOf(tc, index) {
        return tc.findChild(dialog.contentItem, "rewindCheck_" + index)
    }

    // 清单行（delegate Item）：勾选框的祖父
    function rowOf(checkItem) {
        return checkItem.parent.parent
    }

    // 行内可见的原因文案 Text（行原因非空才显）
    // 行内原因 / 警示文案可见（阻塞行显 reason，风险行显 warning）
    function hasVisibleReason(rowItem) {
        const kids = rowItem.children[0].children
        const shown = rowItem.blocked ? rowItem.reason : rowItem.warning
        for (let i = 0; i < kids.length; i++) {
            if (kids[i].text === shown && kids[i].visible)
                return true
        }
        return false
    }

    // 清单ListView 兄弟层里含 needle 的文案（提示 / 结果行无 objectName）
    function siblingText(tc, dialogItem, needle) {
        const sibs = tc.findChild(dialogItem, "rewindFileList").parent.children
        for (let i = 0; i < sibs.length; i++) {
            if (typeof sibs[i].text === "string" && sibs[i].text.indexOf(needle) >= 0)
                return sibs[i].text
        }
        return ""
    }

    TestCase {
        name: "RewindDialog"
        when: windowShown

        function init() {
            dialog.close()
            rewindSpy.clear()
        }

        function cleanup() {
            dialog.close()
        }

        // 开弹 + 等清单行渲染（ListView 委托异步实例化）
        function openSample() {
            const tc = this
            const last = sampleFiles().length - 1
            dialog.openWith("13", sampleFiles())
            tryVerify(function() { return dialog.visible }, 2000, "弹层打开")
            tryVerify(function() { return checkOf(tc, 0) !== null },
                      3000, "清单行渲染")
            tryVerify(function() { return checkOf(tc, last) !== null },
                      3000, "末行渲染")
        }

        function test_openWith_resets_state_and_default_selects_rewindable() {
            openSample()
            compare(dialog.at, "13", "本轮首条 id 原样记录")
            compare(dialog.files.length, 5, "清单注入")
            compare(dialog.applying, false, "开弹复位 applying")
            compare(dialog.selectedPaths().length, 2, "默认只勾可回卷行")
            compare(dialog.isSelected("src/a.cpp"), true, "可回卷 a 默认勾选")
            compare(dialog.isSelected("src/b.cpp"), true, "可回卷 b 默认勾选")
            compare(dialog.isSelected("assets/large.bin"), false, "过大无前镜像不勾")
            compare(dialog.isSelected("docs/new.md"), false, "无轮前记录不勾")
            compare(dialog.isSelected("src/c.cpp"), false, "轮后又改不勾")
            const confirm = findChild(dialog, "rewindConfirm")
            verify(confirm !== null, "Object exists")
            verify(confirm.enabled, "有勾选 → 确认可用")
        }

        function test_blocked_rows_expose_reason() {
            openSample()
            const files = sampleFiles()
            compare(dialog.blockedReason(files[0]), "", "可回卷行无原因")
            compare(dialog.blockedReason(files[2]), "文件过大，未留前镜像", "过大")
            compare(dialog.blockedReason({ path: "x", hasPreImage: false, currentChanged: false,
                                           skipped: "skipped:binary" }),
                    "二进制文件，未留前镜像", "二进制 skipped")
            compare(dialog.blockedReason({ path: "y", hasPreImage: true, currentChanged: false,
                                           skipped: "skipped:not-file" }),
                    "不是普通文件（目录 / 链接 / 管道），不可回卷", "非普通文件 skipped")
            compare(dialog.blockedReason(files[3]), "无轮前记录", "无前镜像")
            // 轮后又改不是阻塞（有前镜像可回卷），而是风险提示
            compare(dialog.blockedReason(files[4]), "", "轮后又改仍可回卷（非阻塞）")
            compare(dialog.warnReason(files[4]), "轮后又有改动，回卷将覆盖", "轮后又改带风险提示")
            const check2 = checkOf(this, 2)
            const check3 = checkOf(this, 3)
            const check4 = checkOf(this, 4)
            verify(check2 !== null && check3 !== null && check4 !== null, "Object exists")
            const blocked = [[check2, "文件过大，未留前镜像"], [check3, "无轮前记录"]]
            for (let i = 0; i < blocked.length; i++) {
                const row = rowOf(blocked[i][0])
                verify(row !== null, "Object exists")
                compare(row.reason, blocked[i][1], "行原因 = blockedReason")
                compare(row.blocked, true, "行置为不可回卷")
                verify(hasVisibleReason(row), "行内原因文案可见")
                compare(row.Accessible.name, row.modelData.path + " — " + blocked[i][1],
                        "a11y 名含原因")
                compare(blocked[i][0].opacity, 0.5, "不可回卷行勾选框置灰")
            }
            const row0 = rowOf(checkOf(this, 0))
            verify(row0 !== null, "Object exists")
            compare(row0.blocked, false, "可回卷行不置灰")
            verify(!hasVisibleReason(row0), "可回卷行不出原因文案")
            compare(row0.Accessible.name, "src/a.cpp", "可回卷行 a11y 名仅路径")
            // 风险行：不置灰、勾选框可用、警示文案可见
            const check5 = checkOf(this, 4)
            const row5 = rowOf(check5)
            verify(row5 !== null, "Object exists")
            compare(row5.blocked, false, "风险行不置灰")
            compare(check5.opacity, 1, "风险行勾选框可用")
            verify(hasVisibleReason(row5), "风险行警示文案可见")
            compare(row5.Accessible.name, "src/c.cpp — 轮后又有改动，回卷将覆盖", "a11y 名含警示")
        }

        function test_toggle_switches_selection_and_check_face() {
            openSample()
            const check0 = checkOf(this, 0)
            verify(check0 !== null, "Object exists")
            compare(check0.color, Theme.primary, "已勾：主色")
            dialog.toggle("src/a.cpp")
            compare(dialog.isSelected("src/a.cpp"), false, "再点取消勾选")
            compare(dialog.selectedPaths().length, 1, "余 1 项")
            compare(check0.color, Theme.inset, "未勾：内衬色")
            dialog.toggle("src/a.cpp")
            compare(dialog.isSelected("src/a.cpp"), true, "再点重新勾选")
            compare(dialog.selectedPaths().length, 2, "恢复 2 项")
            compare(check0.color, Theme.primary, "勾选框随选中回主色")
            // 勾选框点击走 toggle（可用行的 MouseArea 启用）
            mouseClick(check0, check0.width / 2, check0.height / 2)
            compare(dialog.isSelected("src/a.cpp"), false, "点勾选框即切换")
        }

        // 不可回卷行（无前镜像）toggle 无效：守卫在 toggle 本体
        function test_toggle_ignored_on_blocked_rows() {
            openSample()
            dialog.toggle("assets/large.bin")
            compare(dialog.isSelected("assets/large.bin"), false, "过大无前镜像行 toggle 无效")
        }

        // 轮后又改的行可勾选（警示行）；勾选后 accept 的 force=true
        function test_warn_row_selectable_and_forces() {
            openSample()
            const changed = "src/c.cpp"
            compare(dialog.isSelected(changed), false, "风险行默认不勾")
            dialog.toggle(changed)
            compare(dialog.isSelected(changed), true, "风险行可勾选")
            rewindSpy.clear()
            dialog.accept()
            compare(rewindSpy.count, 1)
            compare(rewindSpy.signalArguments[0][2], true, "勾了风险行 → force")
        }

        function test_accept_emits_selected_paths_without_force() {
            openSample()
            dialog.toggle("src/b.cpp")
            dialog.accept()
            compare(rewindSpy.count, 1, "确认上抛 rewindRequested")
            compare(rewindSpy.signalArguments[0][0], "13", "at 原样回传")
            compare(rewindSpy.signalArguments[0][1].length, 1, "只带勾选路径")
            compare(rewindSpy.signalArguments[0][1][0], "src/a.cpp", "路径原样")
            compare(rewindSpy.signalArguments[0][2], false, "未勾轮后又改行 → 不强制")
            compare(dialog.applying, true, "确认后进入恢复中")
            const confirm = findChild(dialog, "rewindConfirm")
            verify(confirm !== null, "Object exists")
            compare(confirm.enabled, false, "恢复中确认钮禁用")
        }

        // 勾了「轮后又改」行 → force=true（清单由 selectedJson 直写：该行在 UI 上
        // 按原因置灰不可点选，无法经勾选框进入选择集）
        function test_accept_with_changed_after_turn_row_forces() {
            openSample()
            dialog.selectedJson = JSON.stringify(["src/a.cpp", "src/c.cpp"])
            compare(dialog.isSelected("src/c.cpp"), true, "直写选择集生效")
            dialog.accept()
            compare(rewindSpy.count, 1, "确认上抛")
            compare(rewindSpy.signalArguments[0][1].length, 2, "带两条路径")
            compare(rewindSpy.signalArguments[0][2], true, "含轮后又改行 → 强制回卷")
        }

        function test_applying_blocks_second_accept() {
            openSample()
            dialog.accept()
            compare(rewindSpy.count, 1, "首次确认上抛")
            dialog.accept()
            compare(rewindSpy.count, 1, "恢复中再确认不上抛")
            dialog.toggle("src/a.cpp")
            dialog.accept()
            compare(rewindSpy.count, 1, "恢复中改勾选再确认仍不上抛")
            dialog.applying = false
            dialog.accept()
            compare(rewindSpy.count, 2, "恢复结束（宿主复位 applying）后可再确认")
        }

        function test_accept_without_at_is_ignored() {
            dialog.at = ""
            dialog.selectedJson = JSON.stringify(["src/a.cpp"])
            dialog.accept()
            compare(rewindSpy.count, 0, "无本轮锚点不确认")
        }

        function test_confirm_disabled_when_nothing_selected() {
            openSample()
            dialog.toggle("src/a.cpp")
            dialog.toggle("src/b.cpp")
            compare(dialog.selectedPaths().length, 0, "全部取消勾选")
            const confirm = findChild(dialog, "rewindConfirm")
            verify(confirm !== null, "Object exists")
            compare(confirm.enabled, false, "空选择确认钮禁用")
            const cancel = findChild(dialog, "rewindCancel")
            verify(cancel !== null, "Object exists")
            verify(cancel.enabled, "取消恒可用")
            cancel.clicked()
            tryVerify(function() { return !dialog.visible }, 2000, "取消即关")
            compare(rewindSpy.count, 0, "取消不上抛")
        }

        function test_fixed_hint_mentions_bash() {
            openSample()
            const hint = siblingText(this, dialog, "bash")
            compare(hint !== "", true, "固定提示在场")
            verify(hint.indexOf("bash 命令改动的文件不在回卷范围") >= 0, "提示说明 bash 不在范围")
        }

        function test_result_row_follows_restored_and_skipped() {
            openSample()
            const result = findChild(dialog, "rewindResult")
            verify(result !== null, "Object exists")
            compare(result.visible, false, "未恢复不出结果行")
            dialog.restored = ["src/a.cpp"]
            compare(result.visible, true, "注入 restored 即显")
            compare(result.text, "已恢复 1 个文件", "恢复计数文案")
            dialog.skipped = [{ path: "src/c.cpp", reason: "changedAfterTurn" }]
            compare(result.text, "已恢复 1 个文件，跳过 1 个", "跳过计数尾段")
            // 重开复位结果
            dialog.close()
            tryVerify(function() { return !dialog.visible }, 2000)
            openSample()
            compare(result.visible, false, "重开后结果行复位")
            compare(dialog.restored.length, 0, "重开清 restored")
            compare(dialog.skipped.length, 0, "重开清 skipped")
        }

        function test_escape_closes() {
            openSample()
            keyClick(Qt.Key_Escape)
            tryVerify(function() { return !dialog.visible }, 2000, "Esc 关闭")
            compare(rewindSpy.count, 0, "Esc 不上抛")
        }
    }
}
