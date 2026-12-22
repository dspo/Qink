pragma ComponentBehavior: Bound
import QtQuick
import Steer

// SuggestTriggers — suggest 触发注册表与数据源装配（`/` 命令 · `@` 文件 · `#` 预留）。
//
// 源接会话端点（sheet 注入的 ThinkingSession；契约见 ThinkingSession.h）——应答只收
// 本会话的 commandsReady / filesReady，多 sheet 常驻不串线：
//   `/` 源 = 命令领地（query 无空格）：requestCommands → commandsReady：real 模式合并
//          「本地五条（宿主语义）+ 会话广告命令」按名去重（本地优先）后走同一模糊排序；
//          参数领地（query 含空格 "/cmd arg"）：同步应答、不走往返——按命令名路由：
//          model → Composer 绑入的 modelRows（会话真清单，与 ModelPicker 同一份）走
//          modelItemsFrom（label 为路由键 provider/id）；thinking → 七档 thinkingItems；
//          其余命令（会话广告命令）无参数表，诚实返回空。
//   `@` 源 = requestFiles → filesReady：200ms debounce 保留（键停才发，期间
//          widget 旧列表原样保留——防闪空靠 widget 代际号）；应答按 query 匹配，
//          迟到的旧 query 丢弃。
//   mock 模式（bench / P1 UI 期）回退 C++ SuggestSources 单例的 lab mock 源，
//   行为与实验一致（命令/参数领地同步、文件源 200ms debounce + 200 行虚拟化表）。
//
// widget 侧单源形状分支/代际防闪空/高度帽语义见 SuggestWidget.qml 头注。
QtObject {
    id: root

    // 会话端点（Composer 注入；台架独跑 Composer 时为 null → 全部走 mock 源）
    property ThinkingSession session: null
    readonly property bool mockMode: session === null || session.mockMode
    /** Composer 绑定：当前源的会话真模型清单（/model 参数候选真源，与 ModelPicker 同一份） */
    property list<var> modelRows: []

    /** Composer 直接绑定 SuggestWidget.triggers 的注册表 */
    readonly property var triggers: [
        { trigger: "/", match: (before) => SuggestSources.matchSlash(before), source: commandSource },
        { trigger: "@", match: (before) => SuggestSources.matchFile(before), source: fileSource },
        { trigger: "#", match: () => null, source: null } // 注册表预留位
    ]

    Component.onCompleted: SuggestSources.init(String(Theme.info)) // 匹配高亮随主题现取

    // 高亮色随 Theme 双套切换（浅/深）联动
    property Connections themeLink: Connections {
        target: Theme
        function onInfoChanged() { SuggestSources.init(String(Theme.info)) }
    }

    // —— `/` 命令源：单源形状分支（命令领地/参数领地同源）——
    property var commandSource: QtObject {

        property var pendingCb: null
        property string pendingQuery: ""

        // mock 模式：命令/参数领地同源走 C++ mock 表
        function mockItems(q) {
            return q.search(/[ \t]/) >= 0 ? (SuggestSources.argumentItems(q) || []) : SuggestSources.commandItems(q)
        }

        function query(q, cb) {
            if (root.mockMode) { cb(mockItems(q)); return }
            // matchSlash 的分隔符是 [ \t] 且其后可再多空格：按首个空白切、参数去前导空白
            const sep = q.search(/[ \t]/)
            if (sep >= 0) { cb(argumentItems(q, sep)); return }
            pendingQuery = q
            pendingCb = cb
            root.session.requestCommands()
        }

        // real 参数领地：按命令名路由真源，同步应答（无参数表的命令诚实为空）
        function argumentItems(q, sep) {
            const cmd = q.substring(0, sep)
            const argq = q.substring(sep).replace(/^[ \t]+/, "")
            if (cmd === "model") return SuggestSources.modelItemsFrom(root.modelRows, argq)
            if (cmd === "thinking") return SuggestSources.thinkingItems(argq)
            return []
        }

        // real 命令领地表：本地五条在前 + 会话广告补入，按名去重（本地优先，
        // 宿主命令语义压过同名广告）；args 以 detail 附注呈现
        function mergedTable(list) {
            const table = []
            const seen = {}
            const commands = SuggestSources.commands()
            for (let i = 0; i < commands.length; i++) {
                const c = commands[i]
                if (!c.local) continue
                seen[c.label] = true
                table.push({ label: c.label, detail: c.detail, icon: c.icon, local: true })
            }
            for (let i = 0; i < list.length; i++) {
                const c = list[i] || {}
                const name = String(c.name || "")
                if (name === "" || seen[name]) continue
                seen[name] = true
                const base = String(c.detail || "")
                const args = String(c.args || "")
                table.push({
                    label: name,
                    detail: args !== "" ? (base !== "" ? base + " · " + args : args) : base,
                    icon: "\u25C7", local: false,
                })
            }
            return table
        }

        function onCommandsReady(list) {
            if (pendingCb === null) return
            const cb = pendingCb
            pendingCb = null
            // 走到这里的 pendingQuery 必为命令领地（参数领地已在 query 同步应答）
            cb(SuggestSources.commandItemsFrom(mergedTable(list), pendingQuery))
        }
    }

    // —— `@` 文件源：200ms debounce（mock/real 同拍）——
    property var fileSource: QtObject {

        property var pendingCb: null
        property string pendingQuery: ""
        property Timer debounce: Timer {
            interval: 200
            onTriggered: {
                if (root.mockMode) {
                    if (root.fileSource.pendingCb !== null)
                        root.fileSource.pendingCb(SuggestSources.fileItems(root.fileSource.pendingQuery, 200))
                } else {
                    root.session.requestFiles(root.fileSource.pendingQuery)
                }
            }
        }

        function query(q, cb) {
            pendingQuery = q
            pendingCb = cb
            debounce.restart()
        }

        function onFilesReady(query, list) {
            // 仅最近 query 的应答生效；迟到的旧 query 丢弃（widget 代际号兜底防串话）
            if (pendingCb === null || query !== pendingQuery) return
            const cb = pendingCb
            pendingCb = null
            const rows = []
            for (let i = 0; i < list.length; i++) {
                const r = list[i] || {}
                rows.push({
                    label: String(r.path || ""),
                    detail: String(r.kind || "file") === "dir" ? "目录" : "文件",
                })
            }
            cb(SuggestSources.fileItemsFrom(rows, pendingQuery, 200))
        }
    }

    // —— 会话端点应答路由（冻结契约五信号中的两支）——
    // QtObject 无子对象属性，以 property 持有（兼防 GC）；target 为 null（台架独跑）
    // 时静默不连
    property Connections portLink: Connections {
        target: root.session
        function onCommandsReady(list) { root.commandSource.onCommandsReady(list) }
        function onFilesReady(query, list) { root.fileSource.onFilesReady(query, list) }
    }
}
