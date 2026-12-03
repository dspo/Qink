pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import Steer
import "Highlight.js" as Highlight

// 代码块卡：语言标签 + 复制 + 换行切换 + 预着色 RichText 正文。
// P1 用 lab 词法器（Highlight.js 移植），P2 换 tree-sitter（MIT）。
// 着色 HTML 按 (hash, lang, theme) 缓存在词法器内——流式尾块反复 set 文本
// 只重着色内容真变的块，其余命中缓存直接返回。
Rectangle {
    id: root

    required property string code
    required property string lang

    readonly property var hlPalette: ({
        keyword: Theme.primary,
        string: Theme.up,
        number: Theme.warn,
        comment: Theme.faint,
        func: Theme.info
    })
    // 主题轴入缓存键：双套主题各自的着色结果互不污染
    readonly property string html: code === "" ? "" : Highlight.highlight(code, lang, hlPalette, Theme.dark ? "dark" : "light")
    property bool wrap: false

    implicitWidth: 400
    implicitHeight: header.height + bodyFlick.height + 20
    radius: Theme.radiusControl
    color: Theme.inset
    border.width: 1
    border.color: Theme.borderColor

    Row {
        id: header
        x: 10
        y: 6
        height: 24
        spacing: 8

        Text {
            text: root.lang
            color: Theme.faint
            font.family: Theme.monoFont
            font.pixelSize: 11
            anchors.verticalCenter: parent.verticalCenter
        }
        Button {
            text: root.wrap ? qsTr("不换行") : qsTr("换行")
            flat: true
            font.pixelSize: 11
            anchors.verticalCenter: parent.verticalCenter
            onClicked: root.wrap = !root.wrap
        }
        Button {
            text: qsTr("复制")
            flat: true
            font.pixelSize: 11
            anchors.verticalCenter: parent.verticalCenter
            onClicked: {
                clipEdit.text = root.code
                clipEdit.selectAll()
                clipEdit.copy()
            }
        }
    }

    Flickable {
        id: bodyFlick
        x: 10
        y: header.height + 10
        width: parent.width - 20
        height: Math.min(codeText.implicitHeight, 480)
        contentWidth: root.wrap ? width : codeText.implicitWidth
        contentHeight: codeText.implicitHeight
        interactive: !root.wrap
        boundsBehavior: Flickable.StopAtBounds

        Text {
            id: codeText
            width: root.wrap ? bodyFlick.width : implicitWidth
            text: root.html
            textFormat: Text.RichText
            color: Theme.code
            font.family: Theme.monoFont
            font.pixelSize: 13
            wrapMode: root.wrap ? Text.WrapAnywhere : Text.NoWrap
            lineHeight: 1.45
            lineHeightMode: Text.ProportionalHeight
        }
    }

    // 剪贴板桥（隐藏）：QML 侧无独立剪贴板 API，借用 TextEdit 的复制通道
    TextEdit {
        id: clipEdit
        visible: false
        width: 0
        height: 0
    }
}
