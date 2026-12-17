pragma ComponentBehavior: Bound
pragma Singleton
import QtQuick

// quickmirror_editor_test 的 Steer 模块 Theme 最小夹具（EditorInput.qml 真实文件
// 的 tokens 面；生产 Theme 在 Steer/Theme.qml，测试不依赖主应用模块）。
QtObject {
    property bool dark: false
    readonly property string monoFont: "JetBrains Mono"
    readonly property color foreground: "#000000"
    readonly property color card: "#ffffff"
    readonly property color accent: "#f1eefc"
    readonly property color faint: "#8b8b91"
    readonly property int uiLg: 14
}
