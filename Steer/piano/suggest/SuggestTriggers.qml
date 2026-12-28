pragma ComponentBehavior: Bound
import QtQml
import Steer

// SuggestTriggers — suggest 触发注册表与数据源装配（Phase 1：仅 `/` 斜杠命令）。
//
// Phase 1（pi-durable 自有能力）：命令表是静态六条（model / thinking / compact /
// rename / new / help），无 @ 文件、无参数领地候选表（Phase 2 随会话端点回归）。
// 模糊过滤与高亮仍走 C++ SuggestSources 同一内核（commandItemsFrom：label 模糊
// 子序列命中、rich 高亮、applyText = "/cmd "，接受后进参数领地等待补字）。
// matchSlash 触发形状同源 SuggestSources（分隔符 [ \t]，其后可再多空格）。
//
// widget 侧单源形状分支/代际防闪空/高度帽语义见 SuggestWidget.qml 头注。
QtObject {
    id: root

    /** Composer 直接绑定 SuggestWidget.triggers 的注册表（Phase 1 单触发符） */
    readonly property list<var> triggers: [
        { trigger: "/", match: (before) => SuggestSources.matchSlash(before),
          source: commandSource }
    ]

    /** Phase 1 命令表（label 即命令名，Composer.parseSlash 与候选同一份；本地语义） */
    readonly property list<var> commands: [
        { label: "model", detail: qsTr("切换模型"), icon: "\u25C8", local: true },
        { label: "thinking", detail: qsTr("思考档位"), icon: "\u25C8", local: true },
        { label: "compact", detail: qsTr("压缩会话上下文"), icon: "\u25C8", local: true },
        { label: "rename", detail: qsTr("重命名会话"), icon: "\u25C8", local: true },
        { label: "new", detail: qsTr("开新会话"), icon: "\u25C8", local: true },
        { label: "help", detail: qsTr("显示命令帮助"), icon: "\u25C8", local: true }
    ]

    // 高亮色随 Theme 双套切换（浅/深）联动
    property Connections themeLink: Connections {
        target: Theme
        function onInfoChanged() { SuggestSources.init(String(Theme.info)) }
    }

    Component.onCompleted: SuggestSources.init(String(Theme.info))

    // —— `/` 命令源：静态表 + 同一模糊内核，同步应答（无往返）。——
    // qml-var-exempt（BND-1）：源对象注入面（trigger.source 契约；QML 无
    // QtObject 类型化属性写法），SuggestWidget 以鸭子类型消费。参数领地
    //（query 含空白）诚实为空——Phase 1 无参数候选，键道自然回落发送路径
    //（"/model gpt" 整体经 Composer.parseSlash 上抛 commandRequested）——
    // qml-var-exempt（BND-1）：源对象注入面（trigger.source 契约，QML 无 QtObject
    // 类型化属性写法），SuggestWidget 以鸭子类型消费
    property var commandSource: QtObject {
        function query(q, cb) {
            cb(q.search(/[ \t]/) >= 0 ? [] : SuggestSources.commandItemsFrom(root.commands, q))
        }
    }
}
