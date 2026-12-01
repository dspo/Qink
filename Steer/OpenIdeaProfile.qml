pragma Singleton
pragma ComponentBehavior: Bound
import QtWebEngine

// OpenIDEA 窗口共用的 WebEngineProfile：持久化（storageName 隔离）。
// 直例化 WebEngineProfile 在 Qt 6.12 起预告弃用（迁 WebEngineProfilePrototype
// 见 docs/pi-harness-decisions.md「仍然待定」与并行 PR feat/pr_profile-prototype）；
// 本件随该 PR 统一迁移，不单独先行以免形态分叉。
// 刻意不同于 PiSessionProfile 的 off-the-record——OpenIDEA 用 localStorage
// 存最近项目与客户端设置，重启后必须还在。用 QML 单例承载
//（QT_QML_SINGLETON_TYPE，Qt 6.12 起 C++ new QQuickWebEngineProfile 会被警告）。
WebEngineProfile {
    storageName: "openidea"
    offTheRecord: false
    // locale 对齐系统语言（独立安装的 OpenIDEA 走 WKWebView 的 OS locale；
    // WebEngine 的 navigator.language 跟 httpAcceptLanguage，默认 en-US 会
    // 使页面落英文）
    httpAcceptLanguage: OpenIdeaLink.systemLocale
}