#include "browser/BrowserUa.h"

#include "boundary/qt_ownership.h"

namespace steer::browser {
namespace {

constexpr QLatin1StringView kToken("QtWebEngine/");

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

}  // namespace steer::browser
