pragma ComponentBehavior: Bound
import QtQuick
import StreamDown

// Dispatches one StreamDocument block to the appropriate host-injectable
// component (text / code / math / custom fence).
Item {
    id: root

    property int kind: 0
    property string html: ""
    property string source: ""
    property string text: ""
    property string language: ""
    property bool hasMath: false
    property int status: 0
    property bool streaming: false
    property bool plainTextOnly: false
    property int headingLevel: 0
    property bool selectable: false
    property color foreground: "black"
    property string fontFamily: ""
    property real pixelSize: 15
    property real lineHeightFactor: 1.6
    property bool dark: false
    // 富文本默认样式表（宿主注入；经 StreamMarkdown 逐块透传）
    property string richTextStyle: ""
    property string rowId: ""
    property string blockId: ""
    property QtObject selectionController: null
    property Component textComponent: null
    property Component codeComponent: null
    property Component mathComponent: null
    // ```mermaid fences render with this component when set (host sets `source` /
    // `dark` / `maxLayoutWidth` on it via the `host` item); otherwise they fall back
    // to codeComponent. One named slot per language — a second custom fence gets its
    // own slot rather than a language-keyed map (a map would turn a misspelled
    // language into a silent fallback to the code card).
    property Component mermaidComponent: null
    // ```svg fences render with this component when set (same contract as
    // mermaidComponent: host sets `source` on it via the `host` item).
    property Component svgComponent: null

    readonly property bool incomplete: status === StreamDocument.Incomplete
    readonly property bool completed: !streaming && !incomplete

    implicitWidth: loader.loadedItem ? loader.loadedItem.implicitWidth : 0
    implicitHeight: loader.loadedItem ? loader.loadedItem.implicitHeight : 0

    Loader {
        id: loader
        width: root.width
        // 加载件是 StreamBlock* / 宿主注入件（Item 派生）；显式收窄供 qmllint 静态解析隐式尺寸
        readonly property Item loadedItem: item as Item
        sourceComponent: {
            if (root.kind === StreamDocument.CodeBlock) {
                if (root.language === "mermaid" && root.mermaidComponent !== null)
                    return root.mermaidComponent
                if (root.language === "svg" && root.svgComponent !== null)
                    return root.svgComponent
                return root.codeComponent !== null ? root.codeComponent : defaultCodeComp
            }
            if (root.kind === StreamDocument.MathBlock)
                return root.mathComponent !== null ? root.mathComponent : defaultMathComp
            return root.textComponent !== null ? root.textComponent : defaultTextComp
        }
        onLoaded: {
            if (item !== null) {
                // qmllint disable missing-property
                item.host = root
                // qmllint enable missing-property
            }
        }
    }

    // selectionController stays a single binding because its host-side type is
    // the app-level SelectionController while the library component is generic.
    Binding {
        target: loader.item
        property: "selectionController"
        value: root.selectionController
        when: loader.status === Loader.Ready && root.selectionController !== null
    }

    Component {
        id: defaultTextComp
        StreamBlockText {}
    }
    Component {
        id: defaultCodeComp
        StreamBlockCode {}
    }
    Component {
        id: defaultMathComp
        StreamBlockMath {}
    }
}
