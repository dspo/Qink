pragma ComponentBehavior: Bound
import QtQuick

Item {
    id: root
    width: 400
    height: 300
    property string hostOnlyValue: "host-file-property"

    // 情形 A（文档方案）：source 绑定 + 异步 + parent 绑定注入
    Loader {
        id: body
        objectName: "bodyLoader"
        property string sheetId: "session:abc"
        property var seed: ({ url: "https://example.test/first" })
        property bool shown: true
        asynchronous: true
        source: "ParentBody.qml"
        onStatusChanged: console.log("A-LOADER status=" + status + " itemNull=" + (item === null))
        onLoaded: console.log("A-LOADER loaded item.parent===loader=" + (item.parent === body)
            + " sheetId=" + item.sheetId + " seed=" + JSON.stringify(item.seed))
    }

    // 情形 B：required 属性 + source 绑定（文档方案必须去掉 required 的原因）
    Loader {
        id: reqLoader
        objectName: "reqLoader"
        property string sheetId: "session:req"
        asynchronous: true
        source: "RequiredBody.qml"
        onStatusChanged: console.log("B-LOADER(required+source) status=" + status + " itemNull=" + (item === null))
        onLoaded: console.log("B-LOADER(required+source) loaded sheetId=" + item.sheetId)
    }

    // 情形 C：required 属性 + setSource(url, {initial props}) + 异步
    Loader {
        id: setLoader
        objectName: "setLoader"
        asynchronous: true
        onStatusChanged: console.log("C-LOADER(required+setSource) status=" + status + " itemNull=" + (item === null))
        onLoaded: console.log("C-LOADER(required+setSource) loaded sheetId=" + item.sheetId + " seed=" + JSON.stringify(item.seed))
    }

    // 情形 D：作用域探针（同步加载便于确定性）
    Loader {
        id: scopeLoader
        objectName: "scopeLoader"
        property var seed: ({ url: "loader-prop" })
        source: "ScopeProbe.qml"
    }

    Component.onCompleted: setLoader.setSource("RequiredBody.qml", { sheetId: "session:set", seed: ({ url: "init" }) })

    // 加载完成后改宿主值：验证经 parent 的绑定是否仍活
    Timer {
        interval: 300
        running: true
        onTriggered: {
            body.seed = ({ url: "https://example.test/second" })
            body.shown = false
            if (setLoader.item) setLoader.item.sheetId = "session:mutated-after-load"
        }
    }
    Timer {
        interval: 700
        running: true
        onTriggered: {
            console.log("FINAL A(parent-binding) seed=" + JSON.stringify(body.item.seed) + " shown=" + body.item.shown
                + " seedChanges=" + body.item.seedChanges + " shownChanges=" + body.item.shownChanges
                + " parentStillLoader=" + (body.item.parent === body))
            console.log("FINAL B(required+source) itemNull=" + (reqLoader.item === null))
            console.log("FINAL C(required+setSource) sheetId=" + setLoader.item.sheetId + " seed=" + JSON.stringify(setLoader.item.seed))
            Qt.quit()
        }
    }
}
