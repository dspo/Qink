pragma ComponentBehavior: Bound
import QtQuick
import Steer

// 浮点数字步进输入（SettingsField number 控件）：value/from/to/decimals/stepSize
// 与 valueModified 契约；支持键盘上下、加减按钮、失焦/回车提交、Esc 还原。
Item {
    id: root

    property real value: 0
    property real from: 0
    property real to: 100
    property int decimals: 0
    property real stepSize: 1
    property bool editable: true
    property font font
    readonly property bool visualFocus: input.activeFocus
    readonly property alias inputItem: input
    readonly property int decimalPlaces: Math.max(0, Math.min(10, Math.trunc(root.decimals)))

    signal valueModified()

    implicitWidth: 120
    implicitHeight: 26

    Accessible.role: Accessible.SpinBox
    Accessible.editable: root.editable
    Accessible.onIncreaseAction: root.stepBy(1)
    Accessible.onDecreaseAction: root.stepBy(-1)

    function clampValue(v) { return Math.max(root.from, Math.min(root.to, v)) }
    function roundValue(v) {
        if (root.decimalPlaces <= 0) return Math.round(v)
        return Number(v.toFixed(root.decimalPlaces))
    }
    function formatValue(v) {
        return Number(v).toFixed(root.decimalPlaces)
    }
    function parseInput(raw) {
        const trimmed = String(raw).trim()
        if (trimmed.length === 0) return NaN
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return NaN
        const parsed = Number(trimmed)
        return Number.isFinite(parsed) ? parsed : NaN
    }
    function setUserValue(raw) {
        if (!Number.isFinite(raw)) return
        const rounded = root.roundValue(root.clampValue(raw))
        input.text = root.formatValue(rounded)
        if (rounded === root.value) return
        root.value = rounded
        root.valueModified()
    }
    function stepBy(delta) {
        const step = root.stepSize > 0 ? root.stepSize : 1
        root.setUserValue(root.value + delta * step)
    }
    function stepFromInput(delta) {
        const parsed = root.parseInput(input.text)
        if (Number.isFinite(parsed)) root.setUserValue(parsed)
        else input.text = root.formatValue(root.value)
        root.stepBy(delta)
    }
    function commitInput() {
        const parsed = root.parseInput(input.text)
        if (Number.isFinite(parsed)) root.setUserValue(parsed)
        else input.text = root.formatValue(root.value)
    }

    onValueChanged: input.text = root.formatValue(root.value)
    onDecimalsChanged: input.text = root.formatValue(root.value)
    Component.onCompleted: input.text = root.formatValue(root.value)

    Rectangle {
        anchors.fill: parent
        radius: Theme.radiusControl
        color: Theme.background
        border.width: 1
        border.color: root.visualFocus ? Theme.primary : Theme.borderColor
    }

    Rectangle {
        id: minusButton

        anchors.left: parent.left
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        width: 22
        color: minusMouse.containsMouse ? Theme.hover : "transparent"

        Accessible.role: Accessible.Button
        Accessible.name: qsTr("减少")
        Accessible.onPressAction: root.stepBy(-1)
        activeFocusOnTab: root.editable
        Keys.onReturnPressed: root.stepBy(-1)
        Keys.onEnterPressed: root.stepBy(-1)
        Keys.onSpacePressed: root.stepBy(-1)

        Text {
            anchors.centerIn: parent
            text: "-"
            font.pixelSize: Theme.uiSm
            color: root.editable ? Theme.mutedForeground : Theme.faint
        }
        MouseArea {
            id: minusMouse
            anchors.fill: parent
            hoverEnabled: true
            enabled: root.editable
            onClicked: root.stepBy(-1)
        }
    }

    Rectangle {
        id: plusButton

        anchors.right: parent.right
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        width: 22
        color: plusMouse.containsMouse ? Theme.hover : "transparent"

        Accessible.role: Accessible.Button
        Accessible.name: qsTr("增加")
        Accessible.onPressAction: root.stepBy(1)
        activeFocusOnTab: root.editable
        Keys.onReturnPressed: root.stepBy(1)
        Keys.onEnterPressed: root.stepBy(1)
        Keys.onSpacePressed: root.stepBy(1)

        Text {
            anchors.centerIn: parent
            text: "+"
            font.pixelSize: Theme.uiSm
            color: root.editable ? Theme.mutedForeground : Theme.faint
        }
        MouseArea {
            id: plusMouse
            anchors.fill: parent
            hoverEnabled: true
            enabled: root.editable
            onClicked: root.stepBy(1)
        }
    }

    TextInput {
        id: input

        anchors.left: minusButton.right
        anchors.right: plusButton.left
        anchors.top: parent.top
        anchors.bottom: parent.bottom
        horizontalAlignment: TextInput.AlignHCenter
        verticalAlignment: TextInput.AlignVCenter
        clip: true
        readOnly: !root.editable
        selectByMouse: true
        validator: DoubleValidator {
            bottom: root.from
            top: root.to
            decimals: root.decimalPlaces
            notation: DoubleValidator.StandardNotation
            locale: "C"
        }
        text: root.formatValue(root.value)
        font: root.font
        color: Theme.foreground
        selectionColor: Theme.accent
        selectedTextColor: Theme.primaryForeground

        onActiveFocusChanged: {
            if (activeFocus) selectAll()
            else root.commitInput()
        }
        onAccepted: root.commitInput()
        Keys.onUpPressed: root.stepFromInput(1)
        Keys.onDownPressed: root.stepFromInput(-1)
        Keys.onEscapePressed: {
            input.text = root.formatValue(root.value)
            input.focus = false
        }

        Accessible.ignored: true
    }
}
