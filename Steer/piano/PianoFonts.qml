pragma ComponentBehavior: Bound
import QtQuick

// Piano 对话面等宽字体装载件：Maple Mono NF CN 四字面（OFL-1.1，资产与
// 许可见 theme/assets/fonts/maple-mono-nf-cn/README.md）。非可视组件——
// PianoSheet 实例化 `PianoFonts { id: pianoFonts }` 后，家族名经
// PianoTokens.mono 单源在 Steer/piano 子树生效；外壳其余部分仍是
// Theme.monoFont = JetBrains Mono（design-language.md §5）。家族名
// "Maple Mono NF CN" 为四字面 style-linked 单家族（fc-scan 实证，
// weight/italic 由 QFontDatabase 按字面槽位选择）。objectName 供 qmltest
// 探针（tst_PianoFonts）。
Item {
    id: root

    objectName: "pianoFonts"
    width: 0
    height: 0

    readonly property url regularSource:
        "qrc:///steer/fonts/maple-mono-nf-cn/MapleMono-NF-CN-Regular.ttf"
    readonly property url boldSource:
        "qrc:///steer/fonts/maple-mono-nf-cn/MapleMono-NF-CN-Bold.ttf"
    readonly property url italicSource:
        "qrc:///steer/fonts/maple-mono-nf-cn/MapleMono-NF-CN-Italic.ttf"
    readonly property url boldItalicSource:
        "qrc:///steer/fonts/maple-mono-nf-cn/MapleMono-NF-CN-BoldItalic.ttf"

    // 四字面全就绪（任一装载失败为 false；qmltest 断言面）
    readonly property bool ready: regularLoader.status === FontLoader.Ready
        && boldLoader.status === FontLoader.Ready
        && italicLoader.status === FontLoader.Ready
        && boldItalicLoader.status === FontLoader.Ready

    readonly property string family: regularLoader.name

    FontLoader {
        id: regularLoader
        objectName: "pianoFontRegular"
        source: root.regularSource
    }
    FontLoader {
        id: boldLoader
        objectName: "pianoFontBold"
        source: root.boldSource
    }
    FontLoader {
        id: italicLoader
        objectName: "pianoFontItalic"
        source: root.italicSource
    }
    FontLoader {
        id: boldItalicLoader
        objectName: "pianoFontBoldItalic"
        source: root.boldItalicSource
    }
}
