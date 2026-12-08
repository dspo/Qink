import QtQuick

// 现状范式：required 属性注入（契约静态可查）
Item {
    required property string sheetId
    property var seed
    Component.onCompleted: console.log("REQUIRED-BODY onCompleted sheetId=" + sheetId + " seed=" + JSON.stringify(seed))
}
