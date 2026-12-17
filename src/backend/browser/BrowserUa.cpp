#include "browser/BrowserUa.h"

#include "boundary/qt_ownership.h"

namespace steer::browser {
namespace {

constexpr QLatin1StringView kToken("QtWebEngine/");
constexpr QLatin1StringView kChromeShimName("steerChromeShim");
// 守卫式补齐：对象缺失才建 { runtime: {} }；对象已在只补缺失的空 runtime，
// 绝不覆盖已存在的真实对象或真实 runtime（存在性 gating 边界，不伪造能力）。
constexpr QLatin1StringView kChromeShimSource(
    "if (!window.chrome) { window.chrome = { runtime: {} }; }"
    " else if (!window.chrome.runtime) { window.chrome.runtime = {}; }");

}  // namespace

QObject *BrowserUa::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<BrowserUa>();
}

BrowserUa::BrowserUa(QObject *parent) : QObject(parent) {}

QString BrowserUa::chromeForm(const QString &defaultUa) const {
    const qsizetype tokenStart = defaultUa.indexOf(kToken);
    if (tokenStart < 0) return defaultUa;

    qsizetype tokenEnd = tokenStart + kToken.size();
    // 与 JS / ?QtWebEngine\/\S+/ 对齐：令牌后必须至少有一个非空白字符。
    if (tokenEnd >= defaultUa.size() || defaultUa.at(tokenEnd).isSpace()) return defaultUa;
    while (tokenEnd < defaultUa.size() && !defaultUa.at(tokenEnd).isSpace()) ++tokenEnd;

    qsizetype cutStart = tokenStart;
    if (cutStart > 0 && defaultUa.at(cutStart - 1) == QLatin1Char(' ')) --cutStart;
    return defaultUa.left(cutStart) + defaultUa.mid(tokenEnd);
}

QString BrowserUa::chromeShimName() const { return kChromeShimName; }

QString BrowserUa::chromeShimSource() const { return kChromeShimSource; }

}  // namespace steer::browser
