pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic

// 通用 schema 字段渲染器（docs/subapp-framework.md §10.1/§10.2）：宿主统一渲染，
// 子应用不自画配置页。五种控件映射——boolean→Switch、enum→ComboBox（enumValues）、
// number→DoubleSpinBox（min/max/decimals/step）、string→TextField、string-set→复选组（值=字符串数组）。
// 受控组件纪律：控件现值恒跟 SettingsStore.get 的权威快照（value 由 SettingsWindow
// 喂入，settingsChanged → 刷新）；用户变更经 commit → SettingsStore.set（schema
// 校验 + 原子写 + topLevel 提升）→ settingsChanged → value 回流，Binding 重写控件。
// 写入被拒（校验/IO 失败）时控件显式回滚到权威现值，不留假态。
// （定制了 indicator/background/contentItem，按规范使用 style 专属导入，
//   StyledMenuItem 同款纪律；ComboBox/TextField 经 palette 随 Theme，DoubleSpinBox 自带 Theme 样式，
//   弹层与委托同链着色）
Column {
    id: fieldRoot
    objectName: "settingsField." + fieldRoot.appId + "." + fieldRoot.fieldKey

    required property string appId
    required property var field
    required property var value

    readonly property string fieldType: String(fieldRoot.field.type)
    readonly property string fieldKey: String(fieldRoot.field.key)
    readonly property string fieldDescription: fieldRoot.field.description !== undefined
        ? String(fieldRoot.field.description) : ""
    readonly property bool fractionalNumber: fieldRoot.fieldType === "number" && (
        fieldRoot.field.decimals !== undefined ? Number(fieldRoot.field.decimals) > 0
        : fieldRoot.field.step !== undefined ? !Number.isInteger(Number(fieldRoot.field.step))
        : !Number.isInteger(Number(fieldRoot.field.default)))
    readonly property int decimalPlaces: fieldRoot.field.decimals !== undefined
        ? Number(fieldRoot.field.decimals) : (fieldRoot.fractionalNumber ? 2 : 0)
    readonly property real numberStep: fieldRoot.field.step !== undefined
        ? Number(fieldRoot.field.step) : (fieldRoot.fractionalNumber ? 0.05 : 1)

    spacing: Theme.space3

    // 提交单字段补丁（set 内部整体校验 + read-modify-write 保留未知键 + 原子落盘）
    function commit(v) {
        const patch = {}
        patch[fieldRoot.fieldKey] = v
        return SettingsStore.set(fieldRoot.appId, patch)
    }

    // string-set 现值是否含某元素（value 是 QVariantList 转来的类数组：有 length
    // 与下标，Array.isArray 为 false——ShellStore.adoptLayout 同款鸭子类型纪律）
    function setContains(v) {
        const cur = fieldRoot.value
        if (!cur || cur.length === undefined)
            return false
        for (let i = 0; i < cur.length; i++) {
            if (String(cur[i]) === v)
                return true
        }
        return false
    }

    // string-set 勾选翻转后的新数组：名册内按 enumValues 声明序重建（落盘序稳定），
    // 只动目标元素；值域外既有元素保留（读者 pi-harness 认它们——改名遗留/名册外项，
    // 勾选名册内项不得静默抹掉，th_PNY7KH 写侧半边），按现值序追加去重。
    function setAfterToggle(entryValue, on) {
        const out = []
        const known = {}
        const ev = fieldRoot.field.enumValues
        for (let i = 0; i < ev.length; i++) {
            const v = String(ev[i].value)
            known[v] = true
            const keep = v === entryValue ? on : fieldRoot.setContains(v)
            if (keep)
                out.push(v)
        }
        const cur = fieldRoot.value
        if (cur && cur.length !== undefined) {
            for (let i = 0; i < cur.length; i++) {
                const v = String(cur[i])
                if (!known[v] && out.indexOf(v) < 0)
                    out.push(v)
            }
        }
        return out
    }

    // ---- 标签行：label + description 居左，紧凑控件（非 string-set）居右 ----
    Item {
        width: parent.width
        height: Math.max(labelCol.implicitHeight, compactLoader.height)

        Column {
            id: labelCol
            anchors.left: parent.left
            anchors.right: compactLoader.visible ? compactLoader.left : parent.right
            anchors.rightMargin: compactLoader.visible ? Theme.space6 : 0
            anchors.verticalCenter: parent.verticalCenter
            spacing: Theme.space1

            // 标签行对读屏忽略（评审 th_DDFDZ5）：名称/描述由各控件的
            // Accessible.name/description 承载，避免重复播报
            Text {
                Accessible.ignored: true
                text: String(fieldRoot.field.label)
                font.pixelSize: Theme.uiBase
                font.weight: Theme.weightMedium
                color: Theme.foreground
            }
            Text {
                Accessible.ignored: true
                visible: fieldRoot.fieldDescription !== ""
                text: fieldRoot.fieldDescription
                font.pixelSize: Theme.uiXs
                color: Theme.faint
                wrapMode: Text.WordWrap
                width: labelCol.width
            }
        }

        Loader {
            id: compactLoader
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            visible: fieldRoot.fieldType !== "string-set"
            sourceComponent: {
                switch (fieldRoot.fieldType) {
                case "boolean": return booleanComp
                case "enum": return enumComp
                case "number": return numberComp
                case "string": return stringComp
                default: return null
                }
            }
        }
    }

    // ---- string-set 复选组（标签行下方整宽）----
    Loader {
        id: setLoader
        visible: fieldRoot.fieldType === "string-set"
        sourceComponent: fieldRoot.fieldType === "string-set" ? setComp : null
    }

    // ---- boolean → Switch ----
    Component {
        id: booleanComp

        Switch {
            id: sw
            objectName: "settingsControl." + fieldRoot.appId + "." + fieldRoot.fieldKey
            // contentItem 换成空 Item 后内置可访问名称消失：显式取字段
            // label/description（qt-qml 技能 custom controls 规则，th_DDFDZ5）
            Accessible.name: String(fieldRoot.field.label)
            Accessible.description: fieldRoot.fieldDescription
            spacing: 0
            padding: 0

            // 受控：现值回流重写 checked；用户拨动经 commit 落权威。
            // 用 onClicked 而非 onToggled：toggled 是状态变更信号，Binding 程序性
            // 回流也触发（启动刷新会把每个已勾选项当用户提交，重写 settings.json
            // 并发 settingsChanged 风暴——评审 th_ZWR4GF）；clicked 只在用户点击/
            // 键盘 Space 时发，且 checkable 按钮 clicked 前已翻转 checked，回滚不递归。
            Binding {
                target: sw
                property: "checked"
                value: fieldRoot.value === true
            }
            onClicked: {
                if (!fieldRoot.commit(sw.checked))
                    sw.checked = fieldRoot.value === true
            }

            contentItem: Item {}
            background: Item {}
            indicator: Rectangle {
                Accessible.ignored: true // 纯装饰（th_DDFDZ5）
                implicitWidth: 36
                implicitHeight: 20
                radius: Theme.radiusFull
                color: sw.checked ? Theme.primary : Theme.track
                border.width: 1
                border.color: sw.checked ? Theme.primary : Theme.borderColor
                Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                Rectangle {
                    Accessible.ignored: true // 装饰旋钮
                    x: sw.checked ? parent.width - width - 2 : 2
                    anchors.verticalCenter: parent.verticalCenter
                    width: 16
                    height: 16
                    radius: Theme.radiusFull
                    color: Theme.card
                    border.width: 1
                    border.color: Theme.borderColor
                    Behavior on x { NumberAnimation { duration: Theme.motionFast } }
                }
            }
        }
    }

    // ---- enum → ComboBox（enumValues 值域，textRole=label / valueRole=value）----
    Component {
        id: enumComp

        ComboBox {
            id: combo
            objectName: "settingsControl." + fieldRoot.appId + "." + fieldRoot.fieldKey
            // label 是兄弟节点 Text：显式关联到控件（th_DDFDZ5）
            Accessible.name: String(fieldRoot.field.label)
            Accessible.description: fieldRoot.fieldDescription
            model: fieldRoot.field.enumValues
            textRole: "label"
            valueRole: "value"
            font.pixelSize: Theme.uiSm
            implicitWidth: 160

            palette.window: Theme.popover
            palette.windowText: Theme.foreground
            palette.base: Theme.background
            palette.text: Theme.foreground
            palette.button: Theme.background
            palette.buttonText: Theme.foreground
            palette.mid: Theme.borderColor
            palette.highlight: Theme.accent
            palette.highlightedText: Theme.foreground

            Binding {
                target: combo
                property: "currentIndex"
                value: combo.indexOfValue(fieldRoot.value)
            }
            onActivated: {
                if (!fieldRoot.commit(combo.currentValue))
                    combo.currentIndex = combo.indexOfValue(fieldRoot.value)
            }

            contentItem: Text {
                text: combo.displayText
                font: combo.font
                color: Theme.foreground
                verticalAlignment: Text.AlignVCenter
                elide: Text.ElideRight
            }
            background: Rectangle {
                radius: Theme.radiusControl
                color: Theme.background
                border.width: 1
                border.color: combo.visualFocus ? Theme.primary : Theme.borderColor
            }
            indicator: Glyph {
                Accessible.ignored: true // 纯装饰箭头（th_DDFDZ5）
                x: combo.width - width - 10
                y: combo.topPadding + (combo.availableHeight - height) / 2
                name: "caret-down"
                size: 10
                tint: Theme.mutedForeground
            }
        }
    }

    // ---- number → DoubleSpinBox（min/max 声明了才约束，缺省 0..100）----
    Component {
        id: numberComp

        DoubleSpinBox {
            id: spin
            objectName: "settingsControl." + fieldRoot.appId + "." + fieldRoot.fieldKey
            Accessible.name: String(fieldRoot.field.label)
            Accessible.description: fieldRoot.fieldDescription
            from: fieldRoot.field.min !== undefined ? Number(fieldRoot.field.min) : 0
            to: fieldRoot.field.max !== undefined ? Number(fieldRoot.field.max) : 100
            decimals: fieldRoot.decimalPlaces
            stepSize: fieldRoot.numberStep
            font.pixelSize: Theme.uiSm
            implicitWidth: 120

            Binding {
                target: spin
                property: "value"
                value: {
                    const n = Number(fieldRoot.value)
                    if (!isFinite(n))
                        return spin.from
                    return fieldRoot.fractionalNumber ? n : Math.round(n)
                }
            }
            onValueModified: {
                if (!fieldRoot.commit(spin.value))
                    spin.value = Number(fieldRoot.value)
            }
        }
    }

    // ---- string → TextField（失焦/回车提交）----
    Component {
        id: stringComp

        TextField {
            id: tf
            objectName: "settingsControl." + fieldRoot.appId + "." + fieldRoot.fieldKey
            Accessible.name: String(fieldRoot.field.label)
            Accessible.description: fieldRoot.fieldDescription
            font.pixelSize: Theme.uiBase
            implicitWidth: 200
            selectByMouse: true
            color: Theme.foreground
            placeholderTextColor: Theme.faint

            palette.base: Theme.background
            palette.text: Theme.foreground
            palette.mid: Theme.borderColor
            palette.highlight: Theme.primary
            palette.highlightedText: Theme.primaryForeground
            palette.placeholderText: Theme.faint

            Binding {
                target: tf
                property: "text"
                value: fieldRoot.value === undefined || fieldRoot.value === null
                    ? "" : String(fieldRoot.value)
            }
            onEditingFinished: {
                if (!fieldRoot.commit(tf.text))
                    tf.text = fieldRoot.value === undefined || fieldRoot.value === null
                        ? "" : String(fieldRoot.value)
            }

            background: Rectangle {
                radius: Theme.radiusControl
                color: Theme.background
                border.width: 1
                border.color: tf.activeFocus ? Theme.primary : Theme.borderColor
            }
        }
    }

    // ---- string-set → 复选组（值=字符串数组，写 disabledExtensions 原位）----
    Component {
        id: setComp

        Column {
            id: setCol
            // 标签行 Text 已忽略：字段名由复选组承载，读屏进组先听到
            // 「禁用的扩展」再逐项听选项名（th_DDFDZ5）
            Accessible.role: Accessible.Grouping
            Accessible.name: String(fieldRoot.field.label)
            spacing: Theme.space2

            Repeater {
                model: fieldRoot.field.enumValues

                delegate: CheckBox {
                    id: box
                    required property var modelData
                    objectName: "settingsSetOption." + fieldRoot.appId + "." + fieldRoot.fieldKey
                        + "." + String(box.modelData.value)
                    text: String(box.modelData.label)
                    // 名称取选项 label（同组各项须可区分；字段名由组承载），
                    // 描述取字段 description（th_DDFDZ5）
                    Accessible.name: String(box.modelData.label)
                    Accessible.description: fieldRoot.fieldDescription
                    font.pixelSize: Theme.uiSm
                    spacing: Theme.space4
                    padding: 0

                    Binding {
                        target: box
                        property: "checked"
                        value: fieldRoot.setContains(String(box.modelData.value))
                    }
                    // onClicked 而非 onToggled：程序性回流不触发提交（th_ZWR4GF）
                    onClicked: {
                        const entry = String(box.modelData.value)
                        const next = fieldRoot.setAfterToggle(entry, box.checked)
                        if (!fieldRoot.commit(next))
                            box.checked = fieldRoot.setContains(entry)
                    }

                    contentItem: Text {
                        text: box.text
                        font: box.font
                        color: Theme.foreground
                        verticalAlignment: Text.AlignVCenter
                        leftPadding: box.indicator.width + box.spacing
                    }
                    indicator: Rectangle {
                        Accessible.ignored: true // 纯装饰（th_DDFDZ5）
                        implicitWidth: 16
                        implicitHeight: 16
                        radius: Theme.radiusSmall
                        color: box.checked ? Theme.primary : Theme.background
                        border.width: 1
                        border.color: box.checked ? Theme.primary : Theme.borderColor
                        Behavior on color { ColorAnimation { duration: Theme.motionFast } }

                        Glyph {
                            Accessible.ignored: true // 装饰对勾
                            anchors.centerIn: parent
                            visible: box.checked
                            name: "check"
                            size: 10
                            tint: Theme.primaryForeground
                        }
                    }
                }
            }
        }
    }
}
