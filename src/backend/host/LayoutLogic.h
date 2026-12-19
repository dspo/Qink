#pragma once

#include <QtQml/qqmlregistration.h>

#include <QJSValue>
#include <QObject>
#include <QString>
#include <QVariant>
#include <QVariantMap>
#include <functional>

class QQmlEngine;
class QJSEngine;

// 宿主布局持久化纯投影（原 Steer/ShellStore.qml projectTree/persistContainer
// 载荷构建迁 C++）。输入活动/搁置树、activeMap、zoom 与描述符/标题回调；
// 输出 v1 载荷片段：{rootValid, root, active, zoom, sheets}，不触碰 QML 状态。
class LayoutLogic : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit LayoutLogic(QObject *parent = nullptr);

    QVariantMap buildPersistPayloadWith(
        const QVariant &rootTree, const QVariant &activeMap, const QString &zoom,
        const std::function<QVariantMap(const QString &)> &descriptorFor,
        const std::function<QVariantMap(const QString &)> &synthesizeFor,
        const std::function<QVariant(const QString &)> &sheetTitleFor) const;
    Q_INVOKABLE QVariantMap buildPersistPayload(const QVariant &rootTree, const QVariant &activeMap,
                                                const QString &zoom, const QJSValue &descriptorFor,
                                                const QJSValue &synthesizeFor,
                                                const QJSValue &sheetTitleFor) const;
    QVariantMap adoptLayoutWith(
        const QVariant &payload, const std::function<QString()> &nextNid,
        const std::function<QVariantMap(const QVariantMap &, const QString &)> &normalizeFor,
        const std::function<QVariantMap(const QString &)> &synthesizeFor) const;
    Q_INVOKABLE QVariantMap adoptLayout(const QVariant &payload, const QJSValue &newNid,
                                        const QJSValue &normalizeFor,
                                        const QJSValue &synthesizeFor) const;

private:
    QJSEngine *engine() const;

    QJSEngine *m_engine = nullptr;
};
