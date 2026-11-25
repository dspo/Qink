import QtQuick
import QtQuick.Controls
import QtWebEngine

ApplicationWindow {
    id: root

    width: 1280
    height: 800
    visible: true
    title: qsTr("Steer")

    color: "#ffffff"

    WebEngineView {
        id: webView
        anchors.fill: parent
        url: "qrc:/resources/blank.html"
    }
}
