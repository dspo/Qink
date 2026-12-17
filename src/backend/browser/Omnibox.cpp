#include "browser/Omnibox.h"

#include <QByteArray>
#include <QChar>
#include <QList>
#include <QQmlEngine>
#include <QRegularExpression>
#include <QStringList>
#include <QVariantMap>

#include "boundary/qt_ownership.h"
#include "host/SettingsStore.h"

namespace steer::browser {
namespace {

constexpr QLatin1StringView kDefaultHome("https://google.com");
constexpr QLatin1StringView kDefaultSearchBase("https://www.google.com/search?q=");
constexpr QLatin1StringView kAiModeSuffix("&udm=50");

QString encodeUriComponent(const QString &input) {
    static constexpr QLatin1StringView kUnreserved("-_.!~*'()");
    const QByteArray utf8 = input.toUtf8();
    QString out;
    out.reserve(utf8.size());
    for (const char raw : utf8) {
        const auto c = static_cast<unsigned char>(raw);
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
            kUnreserved.contains(QLatin1Char(static_cast<char>(c)))) {
            out += QChar(static_cast<char>(c));
        } else {
            out += QLatin1Char('%');
            out += QStringLiteral("%1").arg(c, 2, 16, QLatin1Char('0')).toUpper();
        }
    }
    return out;
}

bool isAsciiHexOrColon(QChar ch) {
    const ushort c = ch.unicode();
    return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f') || c == ':';
}

}  // namespace

QObject *Omnibox::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<Omnibox>();
}

Omnibox::Omnibox(QObject *parent) : QObject(parent) {}

steer::host::SettingsStore *Omnibox::settingsStore() {
    if (m_store) return m_store;
    QQmlEngine *engine = qmlEngine(this);
    if (!engine) return nullptr;
    m_store = engine->singletonInstance<steer::host::SettingsStore *>(
        QStringLiteral("Steer"), QStringLiteral("SettingsStore"));
    if (m_store && !m_storeConnected) {
        m_storeConnected = true;
        connect(m_store, &steer::host::SettingsStore::settingsChanged, this,
                [this](const QString &appId) {
                    if (appId != QLatin1String("browser")) return;
                    emit homeUrlChanged();
                    emit searchBaseChanged();
                });
    }
    return m_store;
}

QString Omnibox::settingsString(const QString &key, const QString &fallback) {
    steer::host::SettingsStore *store = settingsStore();
    if (!store) return fallback;
    const QString value = store->get(QStringLiteral("browser")).value(key).toString();
    return value.isEmpty() ? fallback : value;
}

QString Omnibox::homeUrl() { return settingsString(QStringLiteral("home"), kDefaultHome); }

QString Omnibox::searchBase() {
    return settingsString(QStringLiteral("searchBase"), kDefaultSearchBase);
}

QString Omnibox::aiModeSuffix() const { return kAiModeSuffix; }

bool Omnibox::hasScheme(const QString &text) const {
    static const QRegularExpression kSchemeRe(QStringLiteral("^[A-Za-z][A-Za-z0-9+.\\-]*://"));
    return kSchemeRe.match(text).hasMatch() || text.toLower().startsWith(QLatin1String("about:"));
}

bool Omnibox::isLocalHost(const QString &host) const {
    if (host == QLatin1String("localhost") || host.startsWith(QLatin1String("localhost:")))
        return true;

    static const QRegularExpression kIpv4Re(
        QStringLiteral("^([0-9]{1,3})\\.([0-9]{1,3})\\.([0-9]{1,3})\\.([0-9]{1,3})(:[0-9]+)?$"));
    const QRegularExpressionMatch ipv4 = kIpv4Re.match(host);
    if (ipv4.hasMatch()) {
        for (int i = 1; i <= 4; ++i) {
            if (ipv4.captured(i).toInt() > 255) return false;
        }
        return true;
    }

    // IPv6 字面量（可带端口）：无「::」恰 8 段、有「::」压缩 ≤7 段，段长 ≤4 hex；
    // 与旧 JavaScript 口径逐条一致（不接受 :::）。
    static const QRegularExpression kIpv6Re(QStringLiteral("^\\[([0-9A-Fa-f:]+)\\](:[0-9]+)?$"));
    const QRegularExpressionMatch ipv6 = kIpv6Re.match(host);
    if (!ipv6.hasMatch()) return false;
    const QString body = ipv6.captured(1);
    if (body.contains(QLatin1String(":::"))) return false;
    const QStringList groups = body.split(QLatin1Char(':'), Qt::KeepEmptyParts);
    int count = 0;
    for (const QString &group : groups) {
        if (group.isEmpty()) continue;
        if (group.size() > 4) return false;
        for (const QChar ch : group) {
            if (!isAsciiHexOrColon(ch)) return false;
        }
        ++count;
    }
    return body.contains(QLatin1String("::")) ? count <= 7 : count == 8;
}

bool Omnibox::isUrlLike(const QString &text) const {
    const QString t = text.trimmed();
    if (t.isEmpty()) return false;
    if (hasScheme(t)) return true;
    for (const QChar ch : t) {
        if (ch.isSpace()) return false;
    }
    const QString host = t.split(QLatin1Char('/'), Qt::KeepEmptyParts).value(0);
    if (isLocalHost(host)) return true;
    return host.contains(QLatin1Char('.'));
}

QString Omnibox::toUrl(const QString &text) const {
    QString t = text.trimmed();
    if (hasScheme(t)) return t;
    const QString host = t.split(QLatin1Char('/'), Qt::KeepEmptyParts).value(0);
    return (isLocalHost(host) ? QStringLiteral("http://") : QStringLiteral("https://")) + t;
}

QString Omnibox::searchUrl(const QString &query) {
    return searchBase() + encodeUriComponent(query.trimmed());
}

QString Omnibox::aiModeUrl(const QString &query) { return searchUrl(query) + kAiModeSuffix; }

QString Omnibox::resolve(const QString &input, bool aiMode) {
    const QString t = input.trimmed();
    if (t.isEmpty()) return {};
    if (isUrlLike(t)) return toUrl(t);
    return aiMode ? aiModeUrl(t) : searchUrl(t);
}

QString Omnibox::navigationTarget(const QString &target) const {
    QString t = target.trimmed();
    if (t.isEmpty()) return {};
    if (t.indexOf(QLatin1String("://")) < 0 && t.indexOf(QLatin1String("about:")) < 0)
        return QStringLiteral("https://") + t;
    return t;
}

}  // namespace steer::browser
