#pragma once

#include <QObject>
#include <QVariantList>
#include <QtQml/qqml.h>
#include <QtQml/qqmlengine.h>

// 工作区数据装载：读取 ~/.steer 的持久化业务数据（与 Zu 同源）——
//   registry.json   容器注册表（ContainerRecord；archived 的不算 live）
//   projects.json   项目 + membership（容器 → 项目，缺席即「聊天」）
//   layouts/<cid>.json  容器的画布布局（真实 panel 列表）
// 扫描在工作线程执行（QThreadPool），结果经排队调用送回主线程发 stateReady()。
// 本次迭代只读；写回（新建/归档容器）留待接线阶段。
class Workspaces : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit Workspaces(QObject *parent = nullptr);

signals:
    // { projects: [...], containers: [...], activeContainerId: string }
    void stateReady(const QVariantMap &state);

private:
};
