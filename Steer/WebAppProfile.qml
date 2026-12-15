pragma Singleton
pragma ComponentBehavior: Bound
import QtWebEngine

// WebEngine 承载的子应用 sheet（Steer/WebAppSheet.qml，hosting "web-app"）共用的
// WebEngineProfile（off-the-record）：所有 web-app 类 kind 共用一份，不与浏览器
// sheet（BrowserProfile）共用 cookie、缓存与权限记录——浏览器是上网的，第一方
// 页面不该看见用户在别处的登录态与缓存（坑清单 §2 profile 共用）。
// 用 QML 单例承载（QT_QML_SINGLETON_TYPE）——Qt 6.12 起在 C++ 里
// new QQuickWebEngineProfile 会被警告改用 WebEngineProfilePrototype。
WebEngineProfile {
    offTheRecord: true
}
