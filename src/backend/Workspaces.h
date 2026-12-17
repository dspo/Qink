#pragma once

#include <QtQml/qqml.h>
#include <QtQml/qqmlengine.h>

#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

// 工作区数据：读取与写入 ~/.steer 的持久化业务数据（与 Zu 同源）——
//   registry.json        容器注册表（ContainerRecord；archived 的不算 live，
//                        另存 activeContainerId）
//   projects.json        项目 + membership（容器 → 项目，缺席即「聊天」）
//   layouts/<cid>.json   容器的画布布局。v1 格式（docs/canvas-persistence.md）：
//                        dock 树 + 该容器全部 sheet 的描述符表 + 激活态/缩放；
//                        识别不出 v1 的旧版（Zu 扁平 panels）由 QML 侧兜底迁移
// 读取在工作线程执行（QThreadPool），结果经排队调用送回主线程发 stateReady()；
// 写入（新建项目/容器、归档、开合写穿、布局落盘）走 Q_INVOKABLE，小文件同步
// 落盘，统一经 QSaveFile 事务性写出（临时文件写全后原子换名，崩溃不留半截）。
class Workspaces : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit Workspaces(QObject *parent = nullptr);

    // 新建项目（多根，对标 nsh/manox create_project）：roots 条目可为
    // {path, primary} 或裸路径字符串。落盘 ProjectRecord.roots 数组恰一
    // primary（用户标了多个取先声明者、一个没标则首根顶上）；路径先到先得
    // 去重；不存在或为空的路径整体拒绝。返回新 ProjectRecord
    // （{id, name, path=主根, roots=[{path, primary}...]}），失败 {error}。
    Q_INVOKABLE QVariantMap createProject(const QString &name, const QVariantList &roots);

    // 旧单根签名（SelfTest 夹具与既有调用沿用）：等价于单根 primary 委派多根版
    Q_INVOKABLE QVariantMap createProject(const QString &name, const QString &rootPath);

    // 移除项目（软删除）：registry 先归档该项目下全部容器（archived=true、
    // updatedAt），再在 projects.json 记 deleted/deletedAt。membership 与
    // layouts/<cid>.json 保留（归档数据供未来设置页查看/彻底删除）；随后仍可
    // 创建同名、同目录项目（id 追加，不做唯一校验）。返回
    // {ok: true, archivedContainerIds: [...]}，失败时 {error}。
    Q_INVOKABLE QVariantMap deleteProject(const QString &projectId);

    // 新建 SessionContainer：铸持久 id，写 registry.json 与 membership
    // （projectId 为空串即「聊天」，membership 缺席）。返回记录
    // {id, projectId, cwd, createdAt, updatedAt}，失败时 {error}。
    Q_INVOKABLE QVariantMap createContainer(const QString &projectId, const QString &cwd);

    // 归档容器：registry 置 archived 位。布局文件保留（归档可逆，恢复即原样
    // 回来）。返回 {ok: true}，容器不存在时 {error}。
    Q_INVOKABLE QVariantMap archiveContainer(const QString &containerId);

    // 取消归档：registry 清 archived 位。布局文件归档时保留，恢复即原样回来。
    // 返回 {ok: true}，容器不存在时 {error}。
    Q_INVOKABLE QVariantMap unarchiveContainer(const QString &containerId);

    // 容器开合写穿：registry 的 updatedAt 与 activeContainerId 一次写出
    Q_INVOKABLE void touchContainer(const QString &containerId);

    // 容器活态心跳：只推进 registry 的 updatedAt，保留 activeContainerId。
    // 会话活动由 ShellStore 按容器节流调用；不要复用 touchContainer——那个
    // 会顺手把 activeContainerId 改成这个容器
    Q_INVOKABLE void touchActivity(const QString &containerId);

    // 只改 activeContainerId（容器全部归档时的兜底路径用）
    Q_INVOKABLE void setActiveContainer(const QString &containerId);

    // 容器画布布局（v1）：payload 原样落盘，缺 v 时补 1。返回是否写出成功
    Q_INVOKABLE bool saveContainerLayout(const QString &containerId, const QVariantMap &payload);

    // 容器画布布局（v1）读回；文件缺失或非 v1（旧版扁平格式）返回空表，
    // 由 QML 侧走 legacy 迁移路径
    Q_INVOKABLE QVariantMap loadContainerLayout(const QString &containerId);

    // registry 路径简写的展开：容器 cwd 落盘可能是 `~/.steer/__chat__`（聊天
    // 分组的缺省），要绝对路径的消费者（sheet 给 sidecar 的工作目录）经此展开；
    // 无前导 `~` 原样返回，空串原样返回空串
    Q_INVOKABLE QString expandPath(const QString &path) const;

signals:
    // { projects: [...], containers: [...], activeContainerId: string }
    void stateReady(const QVariantMap &state);

private:
    QString m_root;
};
