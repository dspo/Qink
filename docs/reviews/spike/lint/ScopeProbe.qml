import QtQuick

// 作用域探针：URL 加载的 body 能否看到宿主文件的 id / Loader 自身属性（裸名）
Item {
    property string viaBare: { try { return String(seed && seed.url) } catch (e) { return "ERR " + e } }
    property string viaParent: parent ? String(parent["seed"] && parent["seed"].url) : "no-parent"
    property string viaLoaderId: { try { return String(body.sheetId) } catch (e) { return "ERR " + e } }
    property string viaHostId: { try { return String(hostOnlyValue) } catch (e) { return "ERR " + e } }
    Component.onCompleted: console.log("SCOPE-PROBE viaBare(loaderProp)=" + viaBare
        + " viaParent=" + viaParent + " viaLoaderId=" + viaLoaderId + " viaHostFileProperty=" + viaHostId)
}
