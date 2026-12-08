pragma ComponentBehavior: Bound
import QtQuick

// 夹具同款场景（tests/qml、script/*Shots.qml、*Bench.qml 的写法）：
// body 直接声明在普通 Item 下，parent 不暴露 shown/seed/sheetId
Item {
    id: root
    width: 400
    height: 300
    ParentBody { id: fx; sheetId: "fixture-explicit" }
    Timer {
        interval: 200
        running: true
        onTriggered: {
            console.log("FIXTURE-CASE shown=" + fx.shown + " (迁移前默认 true) seed=" + JSON.stringify(fx.seed)
                + " sheetId=" + fx.sheetId + " initialUrl=" + fx.initialUrl)
            Qt.quit()
        }
    }
}
