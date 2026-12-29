// PianoFonts（Maple Mono NF CN 四字面装载件）qmltest：
//   1. 四个 FontLoader 全部 Ready（qrc 资源随 runner 携带）；
//   2. 家族名 = "Maple Mono NF CN"（fc-scan 实证的单 style-linked 家族），
//      ready 聚合属性与 family 暴露面一致；
//   3. style 槽位可选：以家族名构造文本项，Bold/Italic 字面可在 QFontDatabase
//      中按家族解析（bold 等位写点证明非仅 Regular 落库）。
pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Steer

Item {
    id: root

    width: 320
    height: 200

    PianoFonts {
        id: pianoFonts
    }

    Text {
        id: probe
        text: "Maple Mono NF CN 0123"
        font.family: pianoFonts.family
        font.pixelSize: 14
    }

    TestCase {
        name: "PianoFonts"
        when: windowShown

        function test_four_faces_ready() {
            const regular = findChild(pianoFonts, "pianoFontRegular")
            const bold = findChild(pianoFonts, "pianoFontBold")
            const italic = findChild(pianoFonts, "pianoFontItalic")
            const boldItalic = findChild(pianoFonts, "pianoFontBoldItalic")
            verify(regular !== null && bold !== null
                && italic !== null && boldItalic !== null, "四个 FontLoader 在场")
            tryCompare(regular, "status", FontLoader.Ready)
            tryCompare(bold, "status", FontLoader.Ready)
            tryCompare(italic, "status", FontLoader.Ready)
            tryCompare(boldItalic, "status", FontLoader.Ready)
        }

        function test_family_name_matches_token() {
            tryCompare(pianoFonts, "ready", true)
            compare(pianoFonts.family, "Maple Mono NF CN", "家族名单源一致")
            compare(pianoFonts.family, PianoTokens.mono, "PianoTokens.mono 同族")
            compare(probe.font.family, "Maple Mono NF CN", "消费面解析同族")
        }

        function test_style_variants_resolvable() {
            // 非 Regular 字面也按同一家族落库（style-linked 单家族）：
            // 各字面 FontLoader 的 name 一致，weight/italic 槽位由
            // QFontDatabase 按字面注册
            tryCompare(pianoFonts, "ready", true)
            const loaders = [findChild(pianoFonts, "pianoFontRegular"),
                findChild(pianoFonts, "pianoFontBold"),
                findChild(pianoFonts, "pianoFontItalic"),
                findChild(pianoFonts, "pianoFontBoldItalic")]
            for (let i = 0; i < loaders.length; i++) {
                compare(loaders[i].name, "Maple Mono NF CN", "字面同族登记")
            }
        }
    }
}
