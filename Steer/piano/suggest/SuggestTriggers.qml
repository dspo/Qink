pragma ComponentBehavior: Bound
import QtQml
import Steer

// SuggestTriggers — suggest 触发注册表与数据源装配（`/` 斜杠命令 + 参数领地 +
// `@` 文件补全）。
//
// 命令表静态九条（model / thinking / compact / rename / reset / new / history /
// graph / help），无 @ 文件。模糊过滤与高亮走 C++ SuggestSources 同一内核
//（commandItemsFrom：label 模糊子序列命中、rich 高亮、applyText = "/cmd "，接受后
// 进参数领地等待补字）。matchSlash 触发形状同源 SuggestSources（分隔符 [ \t]，其
// 后可再多空格；参数领地 replaceFrom = 命令词后）。
//
// 参数领地（query 含空白）：/model 候选 = 宿主注入的目录行提供者现读的
// {provider, providerName, id, name} 行（ModelRowLabel 同形，routeKey = provider/id
// 为接受回填文本；Composer 以其 modelRows Instantiator 投影 PianoLink.models），
// /thinking 候选为档位表；其余命令（compact / rename / reset）为自由文本无候选，
// 弹层收起、键道回落发送路径。本件无状态：不持模型，行每次查询现取。
//
// widget 侧单源形状分支/代际防闪空/高度帽语义见 SuggestWidget.qml 头注。
QtObject {
    id: root

    /** Composer 直接绑定 SuggestWidget.triggers 的注册表（`/` 命令 + `@` 文件） */
    readonly property list<var> triggers: [
        { trigger: "/", match: (before) => SuggestSources.matchSlash(before),
          source: commandSource },
        { trigger: "@", match: (before) => SuggestSources.matchFile(before),
          source: fileSource }
    ]

    /** 命令表（label 即命令名，Composer.parseSlash 与候选同一份；本地语义） */
    readonly property list<var> commands: [
        { label: "model", detail: qsTr("切换模型"), icon: "\u25C8", local: true },
        { label: "thinking", detail: qsTr("思考档位"), icon: "\u25C8", local: true },
        { label: "compact", detail: qsTr("压缩会话上下文"), icon: "\u25C8", local: true },
        { label: "rename", detail: qsTr("重命名会话"), icon: "\u25C8", local: true },
        { label: "reset", detail: qsTr("重置上下文（同会话）"), icon: "\u25C8", local: true },
        { label: "new", detail: qsTr("开新会话"), icon: "\u25C8", local: true },
        { label: "history", detail: qsTr("重开历史会话"), icon: "\u25C8", local: true },
        { label: "graph", detail: qsTr("查看会话分叉图"), icon: "\u25C8", local: true },
        { label: "help", detail: qsTr("显示命令帮助"), icon: "\u25C8", local: true }
    ]

    // 高亮色随 Theme 双套切换（浅/深）联动
    property Connections themeLink: Connections {
        target: Theme
        function onInfoChanged() { SuggestSources.init(String(Theme.info)) }
    }

    Component.onCompleted: SuggestSources.init(String(Theme.info))

    // 目录行（宿主注入 PianoModelModel 投影后的行；qmltest 桩给常量）：
    // qml-var-exempt（BND-1）——宿主→本件的注入契约，本件只读透传给内核
    property var modelRows: []
    // 工作区文件索引（宿主注入 WorkspaceFileIndex 实例；@ 文件补全真源；qmltest 可缺）
    property WorkspaceFileIndex fileIndex: null

    // 参数领地路由（纯函数，rows 由调用方注入便于 qmltest 桩测）：首空白切命令段，
    // 参数段只去前导空白（尾空白保留）；/model /thinking 出候选，余者自由文本
    function argumentCandidates(q, rows) {
        const sep = q.search(/[ \t]/)
        if (sep < 0) return []
        const cmd = q.slice(0, sep)
        const argq = q.slice(sep).replace(/^[ \t]+/, "")
        if (cmd === "model") return SuggestSources.modelItemsFrom(rows, argq)
        if (cmd === "thinking") return SuggestSources.thinkingItems(argq)
        return []
    }

    // 路径含空白时加引号（接受回填到输入框，模型侧按带引号路径理解）
    function quotePath(path) {
        const p = String(path)
        return /[ \t]/.test(p) ? '"' + p + '"' : p
    }

    // —— `@` 文件源：WorkspaceFileIndex（会话 cwd）同步查询；空查询不出候选（避免
    // 两万文件的巨列表）。——
    property QtObject fileSource: QtObject {
        function query(q, cb) {
            if (root.fileIndex === null || q === "") { cb([]); return }
            const hits = root.fileIndex.query(q, 12)
            for (let i = 0; i < hits.length; i++) hits[i].applyText = root.quotePath(hits[i].label)
            cb(hits)
        }
    }

    // —— `/` 命令源：静态表 + 同一模糊内核，同步应答（无往返）。——
    // query 含空白 = 参数领地：/model 以目录投影行为源、/thinking 为档位表，其余
    // 空候选（键道自然回落发送路径，"/model gpt" 整体经 Composer.parseSlash 上抛）。
    // qml-var-exempt（BND-1）：源对象注入面（trigger.source 契约；QML 无 QtObject
    // 类型化属性写法），SuggestWidget 以鸭子类型消费
    property var commandSource: QtObject {
        function query(q, cb) {
            if (q.search(/[ \t]/) >= 0) {
                cb(root.argumentCandidates(q, root.modelRows))
                return
            }
            cb(SuggestSources.commandItemsFrom(root.commands, q))
        }
    }
}
