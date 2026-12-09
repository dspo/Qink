pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 用户消息右气泡（单列混排口径：assistant 全宽、user 右缘气泡）。
// recap chips（引用摘要）由 userQuoted delegate 在气泡下方渲染（槽在本组件外）。
Rectangle {
    id: root

    required property string text

    width: 400
    height: bubbleText.implicitHeight + 20

    radius: Theme.radiusCard
    color: Theme.muted
    border.width: 1
    border.color: Theme.borderColor

    Text {
        id: bubbleText
        x: 14
        y: 10
        width: parent.width - 28
        text: root.text
        color: Theme.foreground
        font.pixelSize: Theme.readingBase
        font.weight: Theme.weightRegular
        textFormat: Text.PlainText // I-109：用户纯文本，不富文本解析
        wrapMode: Text.Wrap
        lineHeight: 1.6
        lineHeightMode: Text.ProportionalHeight
    }
}
