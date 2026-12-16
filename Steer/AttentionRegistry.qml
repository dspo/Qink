pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// 宿主注意力投影（issues-1208 issue_7）：来源当前需要用户注意的单一登记。
//
// 事实来源是 EventBus 的框架级事件 steer.attention / steer.attentionCleared
// （可对账边沿：对应持久电平 waiting 的进入/离开，成对）。写入方只有 ShellStore
// ——它持有来源解析（sheetId / 频道地址 → sheetId）与存活事实；本对象只是宿主
// 唯一的那份投影状态（不依赖事件与 ShellStore，避免环）。
// 消费者（toast、系统通知、dock badge）只读这里 + 订阅 raised/cleared，
// 各自只做呈现策略，不各自维护 source→sheet 映射与对账。
//
// 条目：{ key, appId, sheetId, address }
//   key = sheetId 非空 ? "sheet:" + sheetId : "channel:" + address
// 无来源（sheetId 与 address 都空）的 attention 不进登记（无法与 cleared 配对）。
QtObject {
    id: registry

    // key → entry（不可变写：整对象重赋值，绑定可感知）
    property var entries: ({})

    // 一条来源进入/离开注意力；entry 即下表中的条目副本
    signal raised(var entry)
    signal cleared(var entry)
    signal changed()

    function keyOf(sheetId, address) {
        if (sheetId !== undefined && String(sheetId) !== "")
            return "sheet:" + String(sheetId)
        if (address !== undefined && String(address) !== "")
            return "channel:" + String(address)
        return ""
    }

    function has(sheetId, address) {
        const key = keyOf(sheetId, address)
        return key !== "" && entries[key] !== undefined
    }

    // 登记一条注意（已有同 key 则忽略：attention 边沿去重）
    function raise(appId, sheetId, address) {
        const sid = sheetId !== undefined ? String(sheetId) : ""
        const addr = address !== undefined ? String(address) : ""
        const key = keyOf(sid, addr)
        if (key === "" || entries[key] !== undefined)
            return
        const entry = { key: key, appId: String(appId), sheetId: sid, address: addr }
        entries = Object.assign({}, entries, { [key]: entry })
        raised(entry)
        changed()
    }

    // 解除一条注意（幂等；无记录忽略）
    function clear(sheetId, address) {
        const key = keyOf(sheetId, address)
        if (key === "" || entries[key] === undefined)
            return
        const entry = entries[key]
        const next = Object.assign({}, entries)
        delete next[key]
        entries = next
        cleared(entry)
        changed()
    }

    // 该 sheet 的登记删除（句柄销毁 / failed / 真关闭的兜底对账）
    function dropSheet(sheetId) {
        clear(sheetId, "")
    }

    // 该频道地址（无 sheet 可解析的条）删除（频道注销兜底对账）
    function dropAddress(address) {
        clear("", address)
    }

    function count() {
        return Object.keys(entries).length
    }

    function entriesList() {
        const out = []
        const keys = Object.keys(entries)
        for (let i = 0; i < keys.length; i++)
            out.push(entries[keys[i]])
        return out
    }

    // 某应用的注意条目（如 dock badge 按应用计数可用）
    function entriesOfApp(appId) {
        const out = []
        const id = String(appId)
        const keys = Object.keys(entries)
        for (let i = 0; i < keys.length; i++) {
            if (entries[keys[i]].appId === id)
                out.push(entries[keys[i]])
        }
        return out
    }
}