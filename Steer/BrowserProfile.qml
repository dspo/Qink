pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick
import QtWebEngine

// 浏览器 sheet 专用 WebEngineProfile（issue_13）——第三方页身份边界：
// Chrome 兼容别名（UA 请求头 / navigator.userAgent）+ window.chrome 最小
// 存在性 shim 只挂本 profile。第一方 web-app 页（WebAppProfile，全应用共用
// 一份）保持引擎默认 UA、零注入，不夹带；cookie/缓存/权限记录同样互不相通
//（坑清单 §2 profile 共用纪律）。
// 与 WebAppProfile 的 off-the-record 不同，本 profile 持久化（storageName）：
// 集成浏览器是真实浏览面，站点登录态须跨启动存续（改前走默认 profile 即持久）。
// QML 单例承载（QT_QML_SINGLETON_TYPE），同 WebAppProfile 模式。
WebEngineProfile {
    id: root

    // 只声明 storageName 即持久化（offTheRecord 默认 false 不显式赋值——
    // 空 storageName 时先落 offTheRecord:false 会触发 Qt「Storage name is
    // empty」告警噪音）
    storageName: "browser"

    function insertBridgeScript(name, point, source) {
        const script = WebEngine.script()
        script.name = name
        script.injectionPoint = point
        script.worldId = WebEngineScript.MainWorld
        script.runsOnSubFrames = false
        script.sourceCode = source
        userScripts.insert(script)
    }

    Component.onCompleted: {
        // Chromium 引导前置（P3 泳道 J，幂等）：WebSheet 的 WebEngineView 是
        // 直挂子项（不在 Loader 里），sheet 根的 Component.onCompleted 晚于
        // 视图 componentComplete，做不了前置；profile 绑定在视图构造期求值，
        // 单例自身 onCompleted 先于视图 componentComplete——浏览器先开
        //（此前无 pi/codespace sheet）也可靠引导。
        WebEngineInit.ensureInitialized()

        // Chrome 兼容别名：unset 的 httpUserAgent getter 返回引擎默认 UA
        //（Qt 6.12 实测），从中剥 QtWebEngine 令牌得 Chrome 形态——平台段与
        // Chrome base 版本天然 truthful（derive 见 BrowserUa）。一次性赋值，
        // 无绑定可保；空串进空串出（仍回落引擎默认），不会误清。
        httpUserAgent = BrowserUa.chromeForm(httpUserAgent)

        // window.chrome 最小存在性 shim 的源码/名称单一事实源在 C++ BrowserUa
        //（守卫式补齐，不伪造 sendMessage/connect/loadTimes/csi 能力）。
        // DocumentCreation 先于页面脚本嗅探；MainWorld 页面 JS 才看得见；
        // runsOnSubFrames 让 iframe 同治。
        const shim = WebEngine.script()
        shim.name = BrowserUa.chromeShimName()
        shim.injectionPoint = WebEngineScript.DocumentCreation
        shim.worldId = WebEngineScript.MainWorld
        shim.runsOnSubFrames = true
        shim.sourceCode = BrowserUa.chromeShimSource()
        userScripts.insert(shim)

        // 浏览器上下文桥（BrowserContext / BrowserPageBridge）：qwebchannel.js 在
        // DocumentCreation 注入（任意来源页面都能连上 WebEngineView.webChannel 的
        // transport）；选区监听 + 元素拾取脚本在 DocumentReady 注入（DOM 就绪后才挂
        // window.__steerElementPicker）。只挂 BrowserProfile，第一方 WebAppProfile
        // 保持零注入。
        insertBridgeScript(BrowserScripts.webChannelScriptName(), WebEngineScript.DocumentCreation,
            BrowserScripts.webChannelClientSource())
        insertBridgeScript(BrowserScripts.contextBridgeScriptName(), WebEngineScript.DocumentReady,
            BrowserScripts.contextBridgeSource())
    }
}
