pragma ComponentBehavior: Bound
import QtQuick

// sheet 内容物宿主：按 SheetRegistry 的承载方式分派。
// 一个 sheet 的 body 由注册表拥有；宿主只负责把它装进给定的矩形。
Loader {
    id: host

    property string sheetId: ""
    property int sheetIndex: 0
    property int groupIndex: 0

    readonly property var info: ShellStore.sheetInfo(sheetId)
    readonly property var spec: SheetRegistry.spec(info.kind)
    readonly property string bodyKind: spec.kind

    // web/wasm 承载创建较重，异步实例化避免卡帧
    asynchronous: bodyKind === "web" || bodyKind === "wasm"
    sourceComponent: bodyKind === "qml" ? placeholderC : webC

    Component {
        id: placeholderC
        PlaceholderSheet {
            sheetId: host.sheetId
        }
    }

    Component {
        id: webC
        WebSheet {}
    }
}
