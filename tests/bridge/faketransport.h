#pragma once

#include <QJsonDocument>
#include <QJsonObject>
#include <QObject>
#include <QStringList>
#include <QtQml/qqml.h>
#include <QtWebChannel/qwebchannelabstracttransport.h>

// 假传输：捕获宿主发给页面客户端的初始化应答（含各注册对象的 id 与发布面）。
// 评审 r2 附录 A spike 同款最小同构——WebChannel.id 注册发布面是否含继承属性
// 的回归证据面（tst_SheetBridgeBase.qml 经 messages() 读回断言）。
class FakeTransport : public QWebChannelAbstractTransport {
    Q_OBJECT
    QML_ELEMENT
public:
    explicit FakeTransport(QObject *parent = nullptr)
        : QWebChannelAbstractTransport(parent)
    {
    }

    void sendMessage(const QJsonObject &message) override
    {
        m_messages << QString::fromUtf8(QJsonDocument(message).toJson(QJsonDocument::Compact));
    }

    // 模拟页面客户端来信（初始化探测：type 3 + 空 data，触发宿主回初始化应答）
    Q_INVOKABLE void poke(const QString &in)
    {
        emit messageReceived(QJsonDocument::fromJson(in.toUtf8()).object(), this);
    }

    Q_INVOKABLE QStringList messages() const { return m_messages; }

private:
    QStringList m_messages;
};