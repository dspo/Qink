import QtQuick

// 文档 §6.2 方案的最小同构：注入靠 parent 绑定默认值，required 去掉
Item {
    id: self
    property string sheetId: parent.sheetId
    property var seed: parent.seed
    property bool shown: parent.shown
    property int seedChanges: 0
    property int shownChanges: 0
    readonly property url initialUrl: seed && seed.url ? seed.url : ""
    onSeedChanged: seedChanges++
    onShownChanged: shownChanges++
    Component.onCompleted: console.log("PARENT-BODY onCompleted parentNull=" + (parent === null)
        + " parentIsLoader=" + (parent !== null && parent.objectName === "bodyLoader")
        + " sheetId=" + sheetId + " seed=" + JSON.stringify(seed) + " shown=" + shown
        + " initialUrl=" + initialUrl)
}
