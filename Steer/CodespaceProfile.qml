pragma Singleton
pragma ComponentBehavior: Bound
import QtWebEngine

// 代码空间页共用的 WebEngineProfile（off-the-record）：不与浏览器 sheet 共用
// cookie/缓存/权限记录（同 PiSessionProfile 的隔离纪律）。QML 单例承载
//（QT_QML_SINGLETON_TYPE）——Qt 6.12 起 C++ new QQuickWebEngineProfile 被警告。
WebEngineProfile {
    id: root
    offTheRecord: true
}