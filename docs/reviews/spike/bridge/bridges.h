#pragma once

#include <QObject>
#include <QQmlEngine>
#include <QJSEngine>
#include <QString>
#include <QStringList>
#include <QJsonDocument>
#include <QJsonObject>
#include <QtQmlIntegration/qqmlintegration.h>
#include <QtWebChannel/qwebchannelabstracttransport.h>

// 文档 v2 §5.3 的最小同构：QML_UNCREATABLE 基类（仅 dark/title）+ QML_ELEMENT 子类
class SheetBridgeBase : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("sheet bridges are created through their concrete subclasses")
    Q_PROPERTY(bool dark READ dark WRITE setDark NOTIFY darkChanged)
    Q_PROPERTY(QString title READ title WRITE setTitle NOTIFY titleChanged)
public:
    explicit SheetBridgeBase(QObject *parent = nullptr) : QObject(parent) {}
    bool dark() const { return m_dark; }
    void setDark(bool v) { if (v != m_dark) { m_dark = v; emit darkChanged(); } }
    QString title() const { return m_title; }
    void setTitle(const QString &v) { if (v != m_title) { m_title = v; emit titleChanged(); } }
signals:
    void darkChanged();
    void titleChanged();
private:
    bool m_dark = false;
    QString m_title;
};

class SessionBridge : public SheetBridgeBase {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(QString sessionId READ sessionId WRITE setSessionId NOTIFY sessionIdChanged)
public:
    explicit SessionBridge(QObject *parent = nullptr) : SheetBridgeBase(parent) {}
    QString sessionId() const { return m_sessionId; }
    void setSessionId(const QString &v) { if (v != m_sessionId) { m_sessionId = v; emit sessionIdChanged(); } }
    Q_INVOKABLE void send(const QString &line) { emit lineReceived(line); }
    Q_INVOKABLE void pageLoaded() {}
    Q_INVOKABLE void pageUnloaded() {}
signals:
    void lineReceived(const QString &line);
    void sessionIdChanged();
private:
    QString m_sessionId;
};

// 假传输：捕获宿主发给页面客户端的初始化应答（含各注册对象的 id 与发布面）
class FakeTransport : public QWebChannelAbstractTransport {
    Q_OBJECT
    QML_ELEMENT
public:
    explicit FakeTransport(QObject *parent = nullptr) : QWebChannelAbstractTransport(parent) {}
    void sendMessage(const QJsonObject &message) override
    { m_messages << QString::fromUtf8(QJsonDocument(message).toJson(QJsonDocument::Compact)); }
    Q_INVOKABLE void poke(const QString &in)
    { emit messageReceived(QJsonDocument::fromJson(in.toUtf8()).object(), this); }
    QStringList messages() const { return m_messages; }
private:
    QStringList m_messages;
};
