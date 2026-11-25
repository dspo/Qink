pragma ComponentBehavior: Bound
import QtQuick

// CountBadge：brand-tint 圆角胶囊数字
Rectangle {
    id: root

    property int count: 0

    implicitWidth: Math.max(18, label.implicitWidth + 10)
    implicitHeight: 18
    radius: 9
    color: Theme.brandTint

    Text {
        id: label
        anchors.centerIn: parent
        text: String(root.count)
        font.pixelSize: 10
        font.weight: Font.DemiBold
        color: Theme.brand
    }
}
