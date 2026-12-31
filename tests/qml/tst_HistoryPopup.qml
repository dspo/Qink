// HistoryPopup（历史会话重开弹层内容件）qmltest：纯函数面 + 几何单源 + 开弹复位。
//   1) rowTitle：空标题回落「无标题」；
//   2) abbreviateCwd：家目录前缀换 ~（仅展示），非家目录 / 非路径边界前缀原样；
//   3) rowModelLabel / modelMetaSuffix：provider · modelId，缺一段只显另一段；
//   4) matchesFilter：大小写不敏感子串（标题 / cwd 并集），空词全收；
//   5) isCurrent：当前会话命中（id 相等且非空）；
//   6) targetForRow：未登记键 → open + 已有键作 sheetId（无键空串）；
//   7) reset 清空搜索框与过滤词；
//   8) 无 sidecar：空态隐高公式（常量 + columnSpacing）、行高由 TextMetrics 推导、
//      clampedViewport / scrollTargetFor / 开态视口按 parent.height 收缩（隐高不随
//      parent.height 变）。
pragma ComponentBehavior: Bound
import QtQuick
import QtCore
import QtTest
import Steer

Item {
    id: root

    width: 420
    height: 360

    readonly property string home: StandardPaths.writableLocation(StandardPaths.HomeLocation)

    HistoryPopup {
        id: popup

        width: 380
        height: 200
    }

    // 小窗（上方净空不足）：开态视口按此容器高度收缩，隐高公式不变
    Item {
        id: smallHost
        x: 500
        width: 380
        height: 70

        HistoryPopup {
            id: smallPopup
            width: 380
            height: 70
        }
    }

    TestCase {
        name: "HistoryPopup"
        when: windowShown

        function init() {
            popup.currentConversationId = ""
            popup.reset()
        }

        function test_rowTitle_falls_back_to_untitled() {
            compare(popup.rowTitle(""), "无标题", "空标题回落")
            compare(popup.rowTitle("会话甲"), "会话甲", "非空标题原样")
            // 纯空白标题不是空串：原样显示（行数据 title 恒为 string 角色）
            compare(popup.rowTitle(" "), " ")
        }

        function test_abbreviateCwd_replaces_home_prefix() {
            verify(root.home !== "", "家目录可得")
            compare(popup.abbreviateCwd(root.home), "~", "整段家目录")
            compare(popup.abbreviateCwd(root.home + "/proj"), "~/proj", "家目录子路径")
            compare(popup.abbreviateCwd(root.home + "/a/b/c"), "~/a/b/c", "深层子路径")
            compare(popup.abbreviateCwd("/opt/data"), "/opt/data", "非家目录原样")
            // 同前缀但非路径边界（家目录 /Users/x 与 /Users/xyz）不缩略
            compare(popup.abbreviateCwd(root.home + "x/other"), root.home + "x/other",
                    "前缀须落在路径边界")
            compare(popup.abbreviateCwd(""), "", "空 cwd 原样")
        }

        function test_rowModelLabel_joins_provider_and_model() {
            compare(popup.rowModelLabel("", "m"), "m", "缺 provider 只显 model")
            compare(popup.rowModelLabel("p", ""), "p", "缺 model 只显 provider")
            compare(popup.rowModelLabel("", ""), "", "双空不占位")
            compare(popup.rowModelLabel("p", "m"), "p \u00b7 m", "双全 = provider · model")
        }

        function test_modelMetaSuffix_appends_label_after_cwd() {
            compare(popup.modelMetaSuffix({ modelProvider: "p", modelId: "m" }),
                    " \u00b7 p \u00b7 m", "标签非空随 cwd 展示")
            compare(popup.modelMetaSuffix({ modelProvider: "", modelId: "" }), "",
                    "标签为空不占位")
        }

        function test_matchesFilter_is_case_insensitive_substring() {
            compare(popup.matchesFilter("", "标题", "/w"), true, "空词全收")
            compare(popup.matchesFilter("   ", "标题", "/w"), true, "纯空白词全收")
            compare(popup.matchesFilter("标", "会话标题", "/w"), true, "标题子串")
            compare(popup.matchesFilter("PROJ", "标题", "/home/proj"), true, "cwd 子串、大小写不敏感")
            compare(popup.matchesFilter("会话标题", "会话标题", "/w"), true, "整词命中")
            compare(popup.matchesFilter("会话标题x", "会话标题", "/w"), false, "超长词不命中")
            compare(popup.matchesFilter("zzz", "标题", "/w"), false, "两处皆无")
            compare(popup.matchesFilter(" 会话 ", "会话标题", "/w"), true, "词首尾空白忽略")
        }

        function test_isCurrent_matches_non_empty_conversation_id() {
            popup.currentConversationId = "5"
            compare(popup.isCurrent({ conversationId: "5" }), true, "id 相等命中")
            compare(popup.isCurrent({ conversationId: "6" }), false, "id 不等")
            popup.currentConversationId = ""
            compare(popup.isCurrent({ conversationId: "5" }), false, "空当前 id 不命中")
            compare(popup.isCurrent({ conversationId: "" }), false, "双空不命中")
        }

        function test_targetForRow_opens_when_key_not_registered() {
            const t = popup.targetForRow("", "9", "/w")
            compare(t.action, "open", "无键 → 重开")
            compare(t.sheetId, "", "无键不指定 sheetId（由宿主铸新键）")
            compare(t.workspaceRoot, "/w")
            compare(t.conversationId, "9")
            const t2 = popup.targetForRow("unregistered-key", "9", "/w")
            compare(t2.action, "open", "未登记键 → 重开（页签不在场）")
            compare(t2.sheetId, "unregistered-key",
                    "已有会话键直接作为新 sheetId（sheetId == piano.meta.key）")
        }

        function test_reset_clears_search_and_filter() {
            const search = findChild(popup, "historySearch")
            verify(search !== null, "Object exists")
            search.text = "关键"
            compare(popup.filter, "关键", "搜索框写入过滤词")
            popup.reset()
            compare(search.text, "", "reset 清搜索框")
            compare(popup.filter, "", "reset 清过滤词")
        }

        function test_long_title_stays_single_line_with_elide() {
            // 标题 Text 恒单行：wrapMode NoWrap + maximumLineCount 1 + elide 右侧，
            // 高度钉在 TextMetrics 单行高（不随标题长度撑高行）。
            popup.revision++  // 触发一次重投影，让 delegate 子树就位（空清单只建结构）
            const probe = Qt.createQmlObject(
                'import QtQuick; import Steer; Text { font.family: PianoTokens.sans; font.pixelSize: Theme.uiLg; '
                + 'font.weight: Theme.weightMedium; wrapMode: Text.NoWrap; maximumLineCount: 1; elide: Text.ElideRight; '
                + 'width: 120; text: "在独立 git worktree 对 piano sheet ui 实施零星优化" }', root)
            compare(probe.lineCount, 1, "长标题单行")
            compare(probe.truncated, true, "超宽部分用 … 收尾")
            compare(probe.implicitHeight, popup.titleLineHeight, "单行高度与行高常量同源")
            probe.destroy()
            compare(popup.rowHeight,
                    popup.titleLineHeight + Theme.space1 + popup.metaLineHeight + popup.rowPaddingV * 2,
                    "行高不随标题长度变化")
        }

        function test_geometry_is_derived_from_text_metrics() {
            verify(popup.searchHeight >= 30, "搜索框高由行高推导且不矮于 30")
            compare(popup.rowHeight,
                    popup.titleLineHeight + Theme.space1 + popup.metaLineHeight
                        + popup.rowPaddingV * 2,
                    "行高 = title + space1 + meta + 上下 padding（44 旧常量不再写死）")
            verify(popup.rowHeight > 44, "14px 单字号下行高应高于旧 44 常量")
            verify(popup.busyBadgeHeight >= 20, "徽标高度随 TextMetrics 不裁字")
            verify(popup.emptyHeight >= 64, "空态高由 TextMetrics 推导")
            compare(popup.columnSpacing, Theme.space3, "搜索框与列表显式 spacing")
        }

        function test_empty_list_without_sidecar_implicit_vs_viewport() {
            compare(popup.rows.length, 0, "无 sidecar 清单为空")
            compare(popup.visibleRows.length, 0, "可见行为空")
            const list = findChild(popup, "historyList")
            verify(list !== null, "Object exists")
            compare(list.visible, false, "空清单不显列表")
            compare(popup.implicitHeight,
                    popup.searchHeight + popup.columnSpacing + popup.emptyHeight,
                    "关闭态隐高 = 搜索框 + spacing + 空态块（无 parent.height）")
            // 隐高不随 parent.height 变；开态视口随 parent.height 收缩
            compare(popup.implicitHeight, smallPopup.implicitHeight,
                    "隐高是关闭态可读常量（与容器高度无关）")
            compare(popup.availableListHeight,
                    Math.max(0, root.height - popup.searchHeight - popup.columnSpacing),
                    "开态可用高按 parent.height 计算")
            const smallAvailable = Math.max(0, smallHost.height - smallPopup.searchHeight
                                            - smallPopup.columnSpacing)
            compare(smallPopup.emptyViewportHeight,
                    Math.max(0, Math.min(smallPopup.emptyHeight, smallAvailable)),
                    "小窗空态视口按父高收缩并夹取")
            const emptyItem = findChild(smallPopup, "historyEmpty")
            verify(emptyItem !== null, "emptyBlock 可达")
            compare(emptyItem.height, smallPopup.emptyViewportHeight,
                    "空态块实际高度跟随收缩后的视口")
            // 过滤无命中也是空态（可见行随过滤词变化）
            popup.currentConversationId = "5"
            compare(popup.visibleRowsOf("x").length, 0)
        }

        function test_clampedViewport_and_scrollTargetFor() {
            compare(popup.clampedViewport(500, 400, 1000), 400, "自然高超过帽 → 取帽")
            compare(popup.clampedViewport(300, 400, 1000), 300, "自然高在本内 → 取自然高")
            compare(popup.clampedViewport(500, 400, 100), 100, "可用高不足 → 取可用高")
            compare(popup.clampedViewport(500, 400, -10), 0, "可用高为负 → 夹到 0")

            const rowH = popup.rowHeight
            const contentH = rowH * 12
            compare(popup.scrollTargetFor(0, 0, rowH * 2, contentH), 0,
                    "选中行已在视口内 → 不动")
            compare(popup.scrollTargetFor(5, 0, rowH * 2, contentH),
                    rowH * 5 + rowH - rowH * 2, "向下越界 → 滚到行底贴合视口底")
            compare(popup.scrollTargetFor(1, rowH * 4, rowH * 2, contentH), rowH,
                    "向上越界 → 滚到行顶")
            compare(popup.scrollTargetFor(9, rowH * 4, rowH * 2, contentH),
                    rowH * 9 + rowH - rowH * 2, "选中最底行 → 滚到行底贴视口底")
            compare(popup.scrollTargetFor(-1, 77, rowH * 2, contentH), 77,
                    "无效 index 保持原 contentY")
        }

        function test_nextSheetId_never_reuses_issued_or_open_ids() {
            const cid = "tst-issued"
            const handles = {}
            handles["web:" + cid + "-1"] = { kind: "web" }
            const first = ShellDeriveLogic.nextSheetId(handles, "web", cid)
            compare(first, "web:" + cid + "-2", "避开当前活 handle id")
            const second = ShellDeriveLogic.nextSheetId(handles, "web", cid)
            verify(second !== first && second !== "web:" + cid + "-1",
                   "已发放 sheet id 关闭后也永不复用")
        }

        function test_focusSearch_puts_focus_on_field() {
            const search = findChild(popup, "historySearch")
            verify(search !== null, "Object exists")
            popup.focusSearch()
            verify(search.activeFocus, "焦点落搜索框")
            popup.moveSelection(1)
            compare(popup.currentIndex, 0, "空清单移动选中越界夹取")
        }
    }
}
