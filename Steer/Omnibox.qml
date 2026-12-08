pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// 浏览器 sheet 地址栏 omnibox 判定/拼接（1207 issue_1，旧批 17）：照 Chrome
// 启发式分流——带 scheme / localhost / IP（含端口）/ 含点无空格 → URL 导航，
// 否则 → Google search；AI 模式选中态关键词走 AI Mode 入口。纯字符串逻辑、
// 零 WebEngine 依赖，qmltestrunner 直驱（tests/qml/tst_Omnibox.qml），
// 照 BrowserUa 纯单例先例。
QtObject {
    id: omnibox

    // ---- 常量集中一处（Google 入口可能漂移，改这里即可）----

    // 新建 sheet 落地页；存量描述符 params.url 优先（WebSheet.initialUrl 现状）。
    // 声明式消费（docs/subapp-framework.md §10.2 browser 主页验证性消费方）：
    // 读 SettingsStore.get("browser").home，缺省/空回落 google.com。get() 是
    // Q_INVOKABLE 无 NOTIFY，绑定感知不到落盘变更——settingsRevision 作依赖
    // 锚点，settingsChanged(browser) bump 触发重算。qmltestrunner 注不了 C++
    // 单例（RowActions 的 ThinkingLink 同款纪律）：typeof 守卫回落常量，
    // tst_Omnibox 直驱面不变。
    readonly property string homeUrl: {
        const rev = settingsRevision
        if (typeof SettingsStore === "undefined")
            return "https://google.com"
        const home = SettingsStore.get("browser").home
        return typeof home === "string" && home !== "" ? home : "https://google.com"
    }

    // settingsChanged 刷新锚点（homeUrl 绑定读它建立依赖）
    property int settingsRevision: 0

    // QtObject 无默认属性，Connections 经具名属性持有（ShellStore.ws 同款）
    property Connections settingsConn: Connections {
        target: typeof SettingsStore !== "undefined" ? SettingsStore : null
        function onSettingsChanged(appId) {
            if (appId === "browser")
                omnibox.settingsRevision++
        }
    }

    // 普通搜索入口基址（声明式消费，docs §10.2 / 评审 th_S7TX6P）：读
    // SettingsStore.get("browser").searchBase，缺省/空回落 Google；settingsRevision
    // 锚点 + typeof 守卫同 homeUrl（qmltestrunner 注不了 C++ 单例）。
    readonly property string searchBase: {
        const rev = settingsRevision
        if (typeof SettingsStore === "undefined")
            return "https://www.google.com/search?q="
        const sb = SettingsStore.get("browser").searchBase
        return typeof sb === "string" && sb !== "" ? sb : "https://www.google.com/search?q="
    }

    // AI Mode 入口参数。查证（2026-12-07）：
    // 1) Chromium 源码 components/search_engines/template_url_starter_pack_data.cc
    //    的 ai_mode.search_url =
    //    "https://www.google.com/search?sourceid=chrome&udm=50&aep=48&q={searchTerms}"
    //    注释明示「udm=50 triggers AI mode as opposed to traditional search」；
    //    sourceid=chrome / aep=48 是 Chrome 自家 omnibox 的来源标识，本宿主
    //    不是 Chrome，不携带（照 BrowserUa truthful 边界），udm=50 即触发器。
    // 2) 佐证：scrapfly/scrapfly-scrapers google-scraper/google.py 的
    //    scrape_ai_mode 用 search?q=…&udm=50 抓 AI Mode 答案；
    //    DandelionSprout/adfilt 以 href*="&udm=50&" 识别 AI Mode 链接。
    // 3) 独立入口 google.com/aimode?q=…（elmohq/elmo olostep provider）为
    //    另一形态；取 search+udm 形态与普通搜索同构，回写/降级行为一致。
    // 注：AI Mode 的区域/账号可用性由 Google 侧决定，不可用时其自行回落。
    readonly property string aiModeSuffix: "&udm=50"

    // 显式 scheme：串首 scheme 语法后随 ://（Chrome 同款——scheme 必须在
    // 串首），或 about: 开头（大小写不敏感）。中段出现的「://」不是 scheme
    //（如「what does file:// mean」这类查询），落回 host/搜索分支——子串
    // 匹配会把这类输入整串当 URL 导航（评审修复）。navigate 既有补全边界
    // 同款：串首带 scheme 带空白仍按 URL 尊重用户输入。
    function hasScheme(text) {
        const t = String(text)
        return /^[A-Za-z][A-Za-z0-9+.\-]*:\/\//.test(t)
            || t.toLowerCase().indexOf("about:") === 0
    }

    // host 段是否 localhost / IPv4（各段 0-255）/ IPv6 字面量（可带端口）
    function isLocalHost(host) {
        const h = String(host)
        if (h === "localhost" || h.indexOf("localhost:") === 0)
            return true
        const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(:\d+)?$/)
        if (m)
            return Number(m[1]) <= 255 && Number(m[2]) <= 255
                && Number(m[3]) <= 255 && Number(m[4]) <= 255
        // IPv6 字面量（可带端口）：段数口径——无「::」恰 8 段、有「::」压缩
        // ≤7 段，段长 ≤4 hex，不接受「:::」；端口不限 65535 与 IPv4 道同口径
        //（导航由引擎优雅失败兜底）。
        const m6 = h.match(/^\[([0-9A-Fa-f:]+)\](:\d+)?$/)
        if (m6) {
            const body = m6[1]
            if (body.indexOf(":::") >= 0)
                return false
            const groups = body.split(":").filter((g) => g !== "")
            if (!groups.every((g) => g.length <= 4))
                return false
            return body.indexOf("::") >= 0 ? groups.length <= 7 : groups.length === 8
        }
        return false
    }

    // Chrome 启发式：URL 形 or 搜索关键词。空白 → 搜索（含点也搜，
    // 如「vue.js 教程」）；显式 scheme 优先，带空白也按 URL 尊重用户输入。
    function isUrlLike(text) {
        const t = String(text).trim()
        if (t === "")
            return false
        if (hasScheme(t))
            return true
        if (/\s/.test(t))
            return false
        const host = t.split("/")[0]
        if (isLocalHost(host))
            return true
        // 含点无空格 → 域名形（example.com / vue.js）
        return host.indexOf(".") >= 0
    }

    // scheme 补全：显式 scheme 原样；localhost/IP → http://（Chrome 同语义）；
    // 域名形 → https://
    function toUrl(text) {
        const t = String(text).trim()
        if (hasScheme(t))
            return t
        const host = t.split("/")[0]
        return (isLocalHost(host) ? "http://" : "https://") + t
    }

    // Google search 拼接（查询串 encodeURIComponent）
    function searchUrl(query) {
        return searchBase + encodeURIComponent(String(query).trim())
    }

    // AI Mode 拼接：search 同构 + udm=50（常量见 aiModeSuffix 证据注释）
    function aiModeUrl(query) {
        return searchUrl(query) + aiModeSuffix
    }

    // 地址栏 Enter 语义：空输入 → ""（不导航）；URL 形 → 导航 URL；
    // 关键词 → search / AI Mode。aiMode 只影响关键词道，URL 导航不受模式影响。
    function resolve(input, aiMode) {
        const t = String(input).trim()
        if (t === "")
            return ""
        if (isUrlLike(t))
            return toUrl(t)
        return aiMode ? aiModeUrl(t) : searchUrl(t)
    }
}
