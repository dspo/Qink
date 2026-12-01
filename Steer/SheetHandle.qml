pragma ComponentBehavior: Bound
import QtQuick

// SheetHandle：sheet 的运行时表现元数据句柄，属性上报协议的汇聚点
// （docs/sheet-handle-protocol.md）。
//   - 所有权：ShellStore 按 ensureSheet 创建、随 openSheetsModel 逐出销毁；
//     SheetHost 注入给 body，body 写、读侧只读，依赖单向 body → handle → UI。
//   - 写侧规则：last-writer-wins；来源/兜底/节流是各 body 的语义，留给自己；
//     卫生（控制字符剥离、截断）集中在本对象写入口。
//   - icon（图像 URL）已落地；busy/badge（状态通道）定案未落地（协议 §8）。
QtObject {
    id: handle

    required property string sheetId
    property string kind: ""
    property string title: ""
    property string glyph: ""
    // 页签图标：图像 URL 通道（web 为 favicon 的 provider URL；body 可上报任意
    // url 含 qrc 本地资产）。空则读侧回退 glyph。busy/状态通道已讨论未落地（协议 §8）
    property url icon: ""

    onTitleChanged: {
        const clean = _sanitize(title)
        if (clean !== title)
            title = clean
        else
            ShellStore.handleTitleChanged(sheetId)
    }

    // 卫生：控制字符剥离、去首尾空白、超长截断
    function _sanitize(t) {
        let s = String(t).replace(/[\u0000-\u001f\u007f]/g, "").trim()
        if (s.length > 200)
            s = s.substring(0, 200)
        return s
    }
}
