pragma Singleton
pragma ComponentBehavior: Bound
import QtWebEngine

// 会话页共用的 WebEngineProfile（off-the-record）：
// 不与浏览器 sheet 共用 cookie、缓存与权限记录（坑清单 §2 profile 共用）。
// 用 QML 单例承载（QT_QML_SINGLETON_TYPE）——Qt 6.12 起在 C++ 里
// new QQuickWebEngineProfile 会被警告改用 WebEngineProfilePrototype。
WebEngineProfile {
    offTheRecord: true
}
