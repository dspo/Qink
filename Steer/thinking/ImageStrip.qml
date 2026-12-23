// 附件条（issues-1222 #3 段二，D）：待发图片缩略行。挂在 Composer 根 ColumnLayout
// 的引用 chips 行与输入区之间，有附件才占位（visible 由宿主按 images.length 控制）。
// Flow 排布，在 composer 160 列宽帽内不溢出。
//
// 数据形状（宿主 Composer.images 元素，与 ImageAttachment 归一化输出对齐）：
//   { type:"image", data:<base64>, mimeType, width, height, byteLength,
//     thumb:<base64 jpeg>, thumbMime:"image/jpeg", state:"preparing"|"ready"|"failed",
//     error?:<code> }
// 缩略图只碰 thumb（≤128px JPEG），不把原图 base64 塞进 Image 源；QML 不碰字节，
// 显示用 data URL 由 thumbMime + thumb 在此合成（只读展示字段）。
// 状态三态：preparing（占位 + 微光）/ ready（缩略 + 尺寸标签）/ failed（原因 + retry）。
pragma ComponentBehavior: Bound
import QtQuick
import Steer

Flow {
    id: root

    // 附件列表（宿主 Composer.images 的只读镜像；移除/重试经信号上抛，不自改）
    property list<var> images: []
    // 单张卡边长（缩略 + 内衬 + 标签行）
    readonly property int cardSize: 96

    signal removeRequested(int index)
    signal retryRequested(int index)

    spacing: Theme.space2
    clip: true

    Repeater {
        model: root.images

        Rectangle {
            id: card
            required property var modelData
            required property int index

            // 避开 QQuickItem.state（Qt 状态机属性）：附件三态另名 attachState
            readonly property string attachState: String(card.modelData.state || "ready")
            readonly property bool preparing: attachState === "preparing"
            readonly property bool failed: attachState === "failed"
            readonly property bool ready: attachState === "ready"
            readonly property string thumbSource: {
                const b64 = String(card.modelData.thumb || "")
                return b64 === "" ? "" : "data:image/jpeg;base64," + b64
            }
            // 读屏名含序号与尺寸（宽高未知时省略尺寸段）
            readonly property string a11yName: {
                const w = Number(card.modelData.width || 0)
                const h = Number(card.modelData.height || 0)
                const dims = w > 0 && h > 0 ? " · " + w + "×" + h : ""
                const label = failed ? qsTr("附件图片 %1（失败）") : preparing
                    ? qsTr("附件图片 %1（处理中）") : qsTr("附件图片 %1")
                return label.arg(index + 1) + dims
            }

            objectName: "imageStripCard_" + index
            width: root.cardSize
            height: root.cardSize
            radius: Theme.radiusControl
            color: Theme.card
            border.width: 1
            border.color: failed ? Theme.destructive : Theme.line
            opacity: removeMouse.pressed ? 0.6 : 1

            Accessible.role: Accessible.ListItem
            Accessible.name: card.a11yName

            // 缩略图 / 占位
            Item {
                id: thumbBox
                anchors {
                    left: parent.left
                    right: parent.right
                    top: parent.top
                    margins: 6
                }
                height: parent.height - 6 * 2 - 16

                Image {
                    id: thumb
                    anchors.fill: parent
                    source: card.thumbSource
                    fillMode: Image.PreserveAspectFit
                    asynchronous: true
                    cache: false
                    visible: card.ready && source !== ""
                    sourceSize.width: root.cardSize
                    sourceSize.height: root.cardSize
                }

                // preparing 占位：静态淡框（遵守 reduceMotion：不做动效）
                Rectangle {
                    anchors.fill: parent
                    visible: card.preparing
                    color: "transparent"
                    radius: Theme.radiusControl
                    border.width: 1
                    border.color: Theme.line
                    Text {
                        anchors.centerIn: parent
                        text: qsTr("处理中…")
                        color: Theme.faint
                        font.family: ThinkTokens.sans
                        font.pixelSize: Theme.uiXs
                        textFormat: Text.PlainText
                    }
                }

                // failed：原因文字（+ 重试点击区覆盖整卡）
                Text {
                    id: failText
                    anchors.fill: parent
                    visible: card.failed
                    horizontalAlignment: Text.AlignHCenter
                    verticalAlignment: Text.AlignVCenter
                    wrapMode: Text.WordWrap
                    text: {
                        const code = String(card.modelData.error || "")
                        if (code === "unsupported") return qsTr("不支持的格式")
                        if (code === "too_large") return qsTr("图片过大")
                        if (code === "read_failed") return qsTr("读取失败")
                        return qsTr("解码失败")
                    }
                    color: Theme.destructive
                    font.family: ThinkTokens.sans
                    font.pixelSize: Theme.uiXs
                    textFormat: Text.PlainText
                }
            }

            // 移除 ×（右上角，始终可见）
            Rectangle {
                id: removeBtn
                anchors {
                    right: parent.right
                    top: parent.top
                    margins: 4
                }
                width: 18
                height: 18
                radius: 9
                color: removeMouse.containsMouse ? Theme.hover : "transparent"
                Text {
                    anchors.centerIn: parent
                    text: "×"
                    color: Theme.mutedForeground
                    font.pixelSize: Theme.uiBase
                }
                MouseArea {
                    id: removeMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.removeRequested(card.index)
                }
                Accessible.role: Accessible.Button
                Accessible.name: qsTr("移除附件图片 %1").arg(card.index + 1)
                Accessible.onPressAction: root.removeRequested(card.index)
            }

            // failed 重试：点卡身
            MouseArea {
                anchors.fill: parent
                enabled: card.failed
                cursorShape: card.failed ? Qt.PointingHandCursor : Qt.ArrowCursor
                onClicked: root.retryRequested(card.index)
            }
        }
    }
}
