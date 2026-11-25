pragma ComponentBehavior: Bound
import QtQuick
import QtWebEngine

// web/wasm 承载的 sheet：Qt WebEngine 视图
Item {
    id: root

    property url url

    WebEngineView {
        anchors.fill: parent
        url: root.url
    }
}
