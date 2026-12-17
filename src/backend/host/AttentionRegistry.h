#pragma once

#include <QtQml/qqmlregistration.h>

#include <QList>
#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

namespace steer::host {

// 宿主注意力投影（原 Steer/AttentionRegistry.qml 迁入 C++，QML API 保持）。
//
// 事实来源是 EventBus 的 steer.attention / steer.attentionCleared 框架事件；
// 写入方只有 ShellStore（解析 sheetId/频道地址）；toast / 系统通知 / dock badge
// 只读本对象并订阅 raised/cleared。条目字段：{ key, appId, sheetId, address }，
// key = sheetId 非空 ? "sheet:" + sheetId : "channel:" + address；无来源不入表。
// 当前条目以 QVariantMap 暴露给既有 QML 消费面（动态信号契约边界）。
class AttentionRegistry : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    struct Entry {
        QString key;
        QString appId;
        QString sheetId;
        QString address;

        [[nodiscard]] QVariantMap toVariantMap() const;
    };

    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit AttentionRegistry(QObject *parent = nullptr);

    Q_INVOKABLE QString keyOf(const QString &sheetId, const QString &address) const;
    Q_INVOKABLE bool has(const QString &sheetId, const QString &address) const;
    Q_INVOKABLE void raise(const QString &appId, const QString &sheetId, const QString &address);
    Q_INVOKABLE void clear(const QString &sheetId, const QString &address);
    Q_INVOKABLE void dropSheet(const QString &sheetId);
    Q_INVOKABLE void dropAddress(const QString &address);
    Q_INVOKABLE int count() const;
    Q_INVOKABLE QVariantList entriesList() const;
    Q_INVOKABLE QVariantList entriesOfApp(const QString &appId) const;

signals:
    void raised(const QVariantMap &entry);
    void cleared(const QVariantMap &entry);
    void changed();

private:
    QList<Entry>::const_iterator find(const QString &key) const;
    QList<Entry>::iterator find(const QString &key);

    QList<Entry> m_entries;
};

}  // namespace steer::host
