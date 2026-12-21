pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Effects

// 弹层底板（StyledMenu / Popover 共用）：popover 底、radius 12、1pt 边、开态柔和
// 投影。投影走 layer.effect 让 MultiEffect 就地接管底板渲染（1:1，无第二份拷贝），
// autoPadding 把阴影外溢画到逻辑边界之外。作 Popup.background 时随弹层尺寸自适应。
Rectangle {
    id: root

    // 开态：true 才启用投影 FBO（Popup 隐时零成本，PRF 纪律）；宿主绑自己的 visible
    property bool open: true

    radius: Theme.radiusCard
    color: Theme.popover
    border.color: Theme.borderColor
    border.width: 1
    layer.enabled: root.open
    layer.effect: MultiEffect {
        autoPaddingEnabled: true
        shadowEnabled: true
        shadowColor: Theme.shadowStrong
        shadowBlur: 0.32
        shadowVerticalOffset: 2
    }
}
