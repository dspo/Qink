#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 侧栏行集构建纯逻辑（原 Steer/Sidebar.qml 内嵌 buildRows/过滤/排序迁 C++）。
// 输入为 ShellStore 容器/项目模型的纯快照数组与侧栏表面状态；输出 ListModel
// 消费行集（type: section/container/noresult/recenthead/project/empty）。
class SidebarLogic : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit SidebarLogic(QObject *parent = nullptr);

    Q_INVOKABLE QVariantList buildRows(const QVariantList &containers, const QVariantList &projects,
                                       const QString &grouping, const QString &query,
                                       bool searchOpen, const QVariantMap &collapsed) const;
    Q_INVOKABLE bool sameIdentity(const QVariantMap &a, const QVariantMap &b) const;
};
