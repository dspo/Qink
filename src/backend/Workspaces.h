#pragma once

#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <QtQml/qqml.h>
#include <QtQml/qqmlengine.h>

// 工作区数据：读取与写入 ~/.steer 的持久化业务数据（与 Zu 同源）——
//   registry.json   容器注册表（ContainerRecord；archived 的不算 live）
//   projects.json   项目 + membership（容器 → 项目，缺席即「聊天」）
//   layouts/<cid>.json  容器的画布布局（真实 panel 列表）
// 读取在工作线程执行（QThreadPool），结果经排队调用送回主线程发 stateReady()；
// 写入（新建项目）走 Q_INVOKABLE，小文件同步落盘。
class Workspaces : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit Workspaces(QObject *parent = nullptr);

    // 新建项目（对标 nsh createProject）：写 projects.json，返回新 ProjectRecord
    // （{id, name, path, ...}），失败时返回 {error: "..."}。
    Q_INVOKABLE QVariantMap createProject(const QString &name, const QString &rootPath);

signals:
    // { projects: [...], containers: [...], activeContainerId: string }
    void stateReady(const QVariantMap &state);

private:
    QString m_root;
};
