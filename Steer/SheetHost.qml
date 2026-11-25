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

    // web/wasm 承载创建较重，异步实例化避免卡帧；原生占位很轻，同步即可
    asynchronous: spec.kind !== "qml"
    sourceComponent: spec.kind === "web" || spec.kind === "wasm" ? webC : helloC

    Component {
        id: helloC
        HelloSheet {
            sheetId: host.sheetId
        }
    }

    Component {
        id: webC
        WebSheet {
            url: host.spec.url
        }
    }
}
