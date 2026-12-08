import QtQuick
import QtWebEngine

// 同 PiSessionSheet.qml:158-163：视图在内层 Loader，隐藏即卸载
Item {
    id: root
    width: 800
    height: 600

    Loader {
        id: viewLoader
        anchors.fill: parent
        active: probe.shown
        sourceComponent: viewComponent
    }
    Component {
        id: viewComponent
        WebEngineView {
            id: webView
            objectName: "webView"
            url: "data:text/html,<title>renderer lifetime spike</title><h1>hello</h1>"
            onRenderProcessPidChanged: console.log("VIEW renderProcessPid=" + renderProcessPid)
        }
    }
}
