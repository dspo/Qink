pragma ComponentBehavior: Bound
import QtQml
import Steer

// SuggestTriggers — suggest 触发注册表与数据源装配（`/` 斜杠命令 + 参数领地 +
// `@` 文件补全）。
//
// 命令表单一事实源在 C++ SuggestSources.commands()（十一条：model / thinking /
// compact / rename / reset / new / history / graph / export / help / quit，含
// usage/args 规格）；模糊过滤、三段参数补全与本地校验同源（slashItems /
// validateSlashCommand）。参数领地（query 含空白）由 C++ 统一按当前 token 路由：
// /model 第一段为目录路由键 routeKey（接受回填 label + 尾空格进入可选 effort 段）、
// 第二段为统一七档 effort；/thinking 为七档；精确匹配/可选空段返回空 settle；
// 自由文本命令无候选（弹层收起、键道回落发送路径）。本件无状态：不持模型，行每次
// 查询现取。
//
// 目录行提供者（Composer 注入 PianoModelModel 投影行）：{provider, providerName,
// id, name}（ModelRowLabel 同形，routeKey = provider/id 为接受回填文本）。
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

    /** 命令表（label 即命令名，Composer.parseSlash / 候选 / 校验同一份；本地语义） */
    readonly property list<var> commands: SuggestSources.commands()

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

    // 参数领地路由（纯函数，rows 由调用方注入便于 qmltest 桩测）：C++ 同源内核
    // slashItems 统一处理三段 token / 精确 settle / 可选空段。
    function argumentCandidates(q, rows) {
        const sep = q.search(/[ \t]/)
        if (sep < 0) return []
        return SuggestSources.slashItems(q, rows)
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

    // —— `/` 命令源：C++ slashItems 同步应答（无往返）：命令词补全 + 参数段候选
    // （/model 三段、/thinking 七档；精确匹配/可选空段 settle 为空）。——
    // qml-var-exempt（BND-1）：源对象注入面（trigger.source 契约；QML 无 QtObject
    // 类型化属性写法），SuggestWidget 以鸭子类型消费
    property var commandSource: QtObject {
        function query(q, cb) {
            cb(SuggestSources.slashItems(q, root.modelRows))
        }
    }
}
