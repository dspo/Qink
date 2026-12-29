pragma ComponentBehavior: Bound
import QtQuick
import Steer
import StreamDown
import "mermaid"

// Host mermaid fence for StreamDown（四期 C3）：```mermaid 围栏经 StreamBlockView 的
// mermaidComponent 槽选中本件，包既有的 MermaidBlock（MermaidService 离线渲染，
// 失败回落原文）。围栏未闭合（Incomplete）或流式中不出图，按代码块显示源码——
// 半截图比源码更难读。
Item {
    id: root

    property StreamBlockView host: null
    property string source: host ? host.text : ""
    property bool incomplete: host ? host.incomplete : false
    property bool streaming: host ? host.streaming : false
    property bool dark: host ? host.dark : false
    property bool selectable: host ? host.selectable : false
    property bool plainTextOnly: host ? host.plainTextOnly : false
    property int headingLevel: host ? host.headingLevel : 0
    property string rowId: host ? host.rowId : ""
    property string blockId: host ? host.blockId : ""
    property QtObject selectionController: null
    property color foreground: host ? host.foreground : Theme.foreground
    property string fontFamily: host ? host.fontFamily : PianoTokens.sans
    property real pixelSize: host ? host.pixelSize : Theme.uiLg
    property real lineHeightFactor: host ? host.lineHeightFactor : 1.6
    width: host ? host.width : 0

    // 出图条件：围栏闭合且非流式
    readonly property bool renderable: root.source !== "" && !root.incomplete && !root.streaming

    implicitWidth: width
    implicitHeight: renderable ? mermaid.implicitHeight : fallback.implicitHeight

    MermaidBlock {
        id: mermaid
        visible: root.renderable
        width: root.width
        height: implicitHeight
        source: root.source
        dark: root.dark
        maxLayoutWidth: root.width
    }

    // 未闭合 / 流式：源码回落（代码卡片同款 StreamHostCode；Loader 不会自动注入
    // host，这里显式转发）
    Loader {
        id: fallback
        visible: !root.renderable
        active: !root.renderable
        width: root.width
        sourceComponent: fallbackComp
        // Loader.item 静态类型未知（StreamHostCode.host 须显式注入）
        // qmllint disable missing-property
        onLoaded: item.host = root.host
        // qmllint enable missing-property
    }

    Component {
        id: fallbackComp
        StreamHostCode {}
    }
}
