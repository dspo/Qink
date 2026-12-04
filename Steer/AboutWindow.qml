pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Window

// 关于 Steer 的独立顶窗（manox-app about.rs 形态：440×500 居中浮窗、原生
// 标题栏关闭、单实例）——不是主窗内的浮 dialog：About 是应用级信息面，
// 独立窗口才能脱离主窗遮挡/最小化语境，与 macOS 应用菜单 About 角色项的
// 系统惯例一致。内容面 = AboutContent.qml。
// 开合唯一事实源 ShellStore.aboutOpen（Main.qml 绑定 visible）：标题栏关闭
// 经 onClosing 写回状态位，绝不命令式写 visible（绑定断裂教训同 ProjectDialog）。
Window {
    id: aboutWindow

    title: qsTr("关于 Steer")
    // manox 同款固定尺寸：信息面不需要 resize
    width: 440
    height: 500
    minimumWidth: 440
    minimumHeight: 500
    maximumWidth: 440
    maximumHeight: 500
    color: Theme.card
    // Dialog 旗标：标题栏只留关闭（无最小化/最大化），各平台原生惯例
    flags: Qt.Dialog

    // 打开时居中于所在屏幕可用区（多显示器取窗口落点屏），并重置复制闪态
    onVisibleChanged: {
        if (!visible)
            return
        const s = aboutWindow.screen
        aboutWindow.x = s.virtualX + (s.desktopAvailableWidth - aboutWindow.width) / 2
        aboutWindow.y = s.virtualY + (s.desktopAvailableHeight - aboutWindow.height) / 2
        aboutContent.copied = false
    }

    // 标题栏关闭 / 系统关闭事件：写回状态位，绑定随之隐藏（单实例由
    // Main.qml 唯一挂载 + 状态位保证）
    onClosing: function(close) {
        ShellStore.aboutOpen = false
        close.accepted = true
    }

    // Escape 关闭（窗内任意焦点处生效）
    Shortcut {
        sequence: "Escape"
        onActivated: ShellStore.aboutOpen = false
    }

    AboutContent {
        id: aboutContent

        anchors.fill: parent
    }
}