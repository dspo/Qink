pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Window

// 设置独立顶窗（docs/subapp-framework.md §6.4，AboutWindow 同款先例）：应用级
// 配置面，独立窗口脱离主窗遮挡/最小化语境。内容面按 AppRegistry.settingsSections()
// 列分区，字段经通用 schema 渲染器 SettingsField 统一渲染（宿主统一渲染，子应用
// 不自画配置页，§10.2）；读写经 SettingsStore（get 权威快照 / set 校验+原子写，
// settingsChanged → 刷新）。首批分区：pi 扩展开关（disabledExtensions，topLevel
// 写 settings.json 根键，消费方 pi-harness 下次建会话直读）。
// 开合唯一事实源 ShellStore.settingsOpen（Main.qml 绑定 visible）：标题栏关闭
// 经 onClosing 写回状态位，绝不命令式写 visible（绑定断裂教训同 ProjectDialog）。
Window {
    id: settingsWindow

    title: qsTr("设置")
    // 固定尺寸：配置面不需要 resize；分区增多时内容面滚动
    width: 520
    height: 560
    minimumWidth: 520
    minimumHeight: 560
    maximumWidth: 520
    maximumHeight: 560
    color: Theme.card
    // Dialog 旗标：标题栏只留关闭（无最小化/最大化），各平台原生惯例
    flags: Qt.Dialog

    // 分区声明（启动后静态，AppRegistry 单例）：{appId, id, title, fields}。
    // 宿主外观分区（appId host）的显示串经 qsTr 映射——schema 源串归 AppRegistry
    // 声明（SettingsStore 校验权威），应用分区沿用 manifest 自带串。
    readonly property var sections: {
        const raw = AppRegistry.settingsSections()
        const out = []
        for (let i = 0; i < raw.length; i++) {
            const sec = raw[i]
            out.push(String(sec.appId) === "host" ? settingsWindow.hostSection(sec) : sec)
        }
        return out
    }

    function hostText(source) {
        switch (String(source)) {
        case "外观": return qsTr("外观")
        case "配色方案": return qsTr("配色方案")
        case "跟随系统时按操作系统外观自动切换": return qsTr("跟随系统时按操作系统外观自动切换")
        case "浅色": return qsTr("浅色")
        case "深色": return qsTr("深色")
        case "跟随系统": return qsTr("跟随系统")
        default: return String(source)
        }
    }

    function hostSection(sec) {
        const fields = []
        for (let i = 0; i < sec.fields.length; i++) {
            const f = sec.fields[i]
            const ev = []
            for (let j = 0; j < f.enumValues.length; j++) {
                ev.push({ value: f.enumValues[j].value,
                          label: settingsWindow.hostText(f.enumValues[j].label) })
            }
            fields.push({ key: f.key, type: f.type, default: f.default,
                          label: settingsWindow.hostText(f.label),
                          description: settingsWindow.hostText(f.description),
                          enumValues: ev })
        }
        return { appId: sec.appId, id: sec.id,
                 title: settingsWindow.hostText(sec.title), fields: fields }
    }
    // appId → 扁平 key→value 现值快照（SettingsStore.get，schema 校验后的权威值）
    property var valuesByApp: ({})

    function refreshValues() {
        const next = {}
        const secs = settingsWindow.sections
        for (let i = 0; i < secs.length; i++) {
            const appId = String(secs[i].appId)
            next[appId] = SettingsStore.get(appId)
        }
        valuesByApp = next
    }

    Component.onCompleted: settingsWindow.refreshValues()

    // 外部写者/本窗提交落盘后刷新快照（set 成功 emit settingsChanged）
    Connections {
        target: SettingsStore
        function onSettingsChanged() {
            settingsWindow.refreshValues()
        }
    }

    // 打开时居中于所在屏幕可用区（多显示器取窗口落点屏），并重读现值
    //（关窗期间的手工编辑也是合理输入，打开即对账）
    onVisibleChanged: {
        if (!visible)
            return
        const s = settingsWindow.screen
        settingsWindow.x = s.virtualX + (s.desktopAvailableWidth - settingsWindow.width) / 2
        settingsWindow.y = s.virtualY + (s.desktopAvailableHeight - settingsWindow.height) / 2
        settingsWindow.refreshValues()
    }

    // 标题栏关闭 / 系统关闭事件：写回状态位，绑定随之隐藏（单实例由
    // Main.qml 唯一挂载 + 状态位保证）
    onClosing: function(close) {
        ShellStore.settingsOpen = false
        close.accepted = true
    }

    // Escape 关闭（窗内任意焦点处生效）
    Shortcut {
        sequence: "Escape"
        onActivated: ShellStore.settingsOpen = false
    }

    Flickable {
        anchors.fill: parent
        anchors.margins: Theme.space7
        contentWidth: width
        contentHeight: contentCol.implicitHeight
        clip: true
        boundsBehavior: Flickable.StopAtBounds

        Column {
            id: contentCol
            objectName: "settingsContent"
            width: parent.width
            spacing: Theme.space7

            Text {
                visible: settingsWindow.sections.length === 0
                text: qsTr("暂无可配置项。")
                font.pixelSize: Theme.uiSm
                color: Theme.faint
            }

            Repeater {
                model: settingsWindow.sections

                delegate: Column {
                    id: sectionCol
                    required property var modelData
                    width: contentCol.width
                    spacing: Theme.space5

                    Text {
                        text: String(sectionCol.modelData.title)
                        font.pixelSize: Theme.uiBase
                        font.weight: Theme.weightSemibold
                        color: Theme.foreground
                    }

                    Repeater {
                        model: sectionCol.modelData.fields

                        delegate: SettingsField {
                            required property var modelData
                            width: sectionCol.width
                            appId: String(sectionCol.modelData.appId)
                            field: modelData
                            value: settingsWindow.valuesByApp[appId] !== undefined
                                ? settingsWindow.valuesByApp[appId][modelData.key] : undefined
                        }
                    }
                }
            }
        }
    }
}
