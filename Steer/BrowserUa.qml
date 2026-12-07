pragma Singleton
pragma ComponentBehavior: Bound
import QtQuick

// 浏览器 sheet 的 Chrome 兼容别名 derive（issue_13）：从引擎默认 UA 串剥掉
// QtWebEngine 令牌即得 Chrome 形态 UA。平台段与 Chrome base 版本取自引擎
// 实际默认串——天然 truthful（不手写版本号、不随 Qt/WebEngine 升级漂移，
// 不谎报引擎没有的能力）。纯字符串逻辑、零 WebEngine 依赖，qmltestrunner
// 直驱（tests/qml/tst_BrowserUa.qml）。
QtObject {
    // 剥「QtWebEngine/<版本>」令牌及其前导空格；无令牌原样返回（幂等）。
    // 引擎默认串形如「… (KHTML, like Gecko) QtWebEngine/6.x Chrome/<base>
    // Safari/537.36」，剥后为标准 Chrome 形态「… (KHTML, like Gecko)
    // Chrome/<base> Safari/537.36」。版本号不进正则——任意版本同剥。
    function chromeForm(defaultUa) {
        return String(defaultUa).replace(/ ?QtWebEngine\/\S+/, "")
    }
}