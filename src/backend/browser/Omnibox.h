#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QPointer>
#include <QString>

class QQmlEngine;
class QJSEngine;

namespace steer::host {
class SettingsStore;
}

namespace steer::browser {

// 浏览器地址栏 omnibox 判定/拼接单例（原 QML JS 迁入 C++，保持 QML API）。
//
// Chrome 启发式分流：显式 scheme / localhost / IPv4 / IPv6 字面量 / 含点无空格
// → URL 导航（localhost/IP 补 http://，域名补 https://）；其余关键词 →
// Google search 或 AI Mode（query/searchBase + &udm=50）。
//
// homeUrl / searchBase 从 SettingsStore("browser") 读取并监听 settingsChanged；
// 引擎/单例不可用（无 QML 引擎的 headless 场景）回落 Google 默认。
class Omnibox : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    Q_PROPERTY(QString homeUrl READ homeUrl NOTIFY homeUrlChanged)
    Q_PROPERTY(QString searchBase READ searchBase NOTIFY searchBaseChanged)
    Q_PROPERTY(QString aiModeSuffix READ aiModeSuffix CONSTANT)

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit Omnibox(QObject *parent = nullptr);

    // 新建浏览器 sheet 的默认主页 / 搜索基址（非空落盘值优先，否则默认）。
    QString homeUrl();
    QString searchBase();
    QString aiModeSuffix() const;

    Q_INVOKABLE bool hasScheme(const QString &text) const;
    Q_INVOKABLE bool isLocalHost(const QString &host) const;
    Q_INVOKABLE bool isUrlLike(const QString &text) const;
    Q_INVOKABLE QString toUrl(const QString &text) const;
    Q_INVOKABLE QString searchUrl(const QString &query);
    Q_INVOKABLE QString aiModeUrl(const QString &query);
    Q_INVOKABLE QString resolve(const QString &input, bool aiMode);
    // WebSheet.navigate 的目标归一：trim；空串不导航；缺 :// 且非 about: 补 https://。
    Q_INVOKABLE QString navigationTarget(const QString &target) const;

signals:
    void homeUrlChanged();
    void searchBaseChanged();

private:
    QString settingsString(const QString &key, const QString &fallback);
    steer::host::SettingsStore *settingsStore();

    QPointer<steer::host::SettingsStore> m_store;
    bool m_storeConnected = false;
};

}  // namespace steer::browser
