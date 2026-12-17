#include "Workspaces.h"
#include "boundary/qt_ownership.h"

#include "host/StateRoot.h"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QRandomGenerator>
#include <QSaveFile>
#include <QDateTime>
#include <QThreadPool>

#include <optional>

namespace {

QJsonObject readJson(const QString &path)
{
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly))
        return {};
    return QJsonDocument::fromJson(file.readAll()).object();
}

bool writeJson(const QString &path, const QJsonObject &obj)
{
    // 事务性写出：临时文件写全再原子换名。布局要「实时」落盘，半截文件
    // （进程被杀在 write 与 rename 之间）对用户是整块布局的丢失，必须防
    QDir().mkpath(QFileInfo(path).absolutePath());
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate))
        return false;
    file.write(QJsonDocument(obj).toJson(QJsonDocument::Compact));
    return file.commit();
}

// 铸持久 id：<prefix>-<时间36>-<随机36>（createProject 同款，跨启动唯一）
QString mintId(const char *prefix)
{
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    return QString("%1-%2-%3")
        .arg(QLatin1String(prefix),
             QString::number(now, 36),
             QString::number(QRandomGenerator::global()->bounded(46656), 36));
}

// 多根归一（createProject 入口）：条目可为 {path, primary} 或裸路径字符串。
// 路径校验存在性（不存在/为空整体拒绝，与旧单根签名同一报错口径）、先到先得
// 去重、恰一 primary——多声明取先声明者、零声明首根顶上（与对话框
// setPrimary/removeRoot「删主根第一根顶上」语义闭环）。失败返回 nullopt，
// error 带面向用户的报错文案。
std::optional<QJsonArray> normalizeRoots(const QVariantList &rootsIn, QString *primaryPath,
                                         QString *error)
{
    struct Collected
    {
        QString path;
        bool primary = false;
    };
    QList<Collected> collected;
    for (const QVariant &entry : rootsIn) {
        const QVariantMap entryMap = entry.toMap();
        const QString path = entryMap.contains("path") ? entryMap.value("path").toString().trimmed()
                                                       : entry.toString().trimmed();
        if (path.isEmpty() || !QFileInfo::exists(path)) {
            *error = QString("根目录不存在：%1").arg(path);
            return std::nullopt;
        }
        bool duplicate = false;
        for (const Collected &c : collected)
            duplicate = duplicate || c.path == path;
        if (duplicate)
            continue;
        collected.append({path, entryMap.contains("primary") ? entryMap.value("primary").toBool()
                                                             : false});
    }
    if (collected.isEmpty()) {
        *error = QStringLiteral("至少需要一个根目录");
        return std::nullopt;
    }

    QJsonArray roots;
    primaryPath->clear();
    for (const Collected &c : collected) {
        const bool primary = primaryPath->isEmpty() && c.primary;
        if (primary)
            *primaryPath = c.path;
        roots.append(QJsonObject{{"path", c.path}, {"primary", primary}});
    }
    if (primaryPath->isEmpty()) {   // 零声明：首根顶上
        *primaryPath = collected.front().path;
        QJsonObject firstRoot = roots.at(0).toObject();
        firstRoot["primary"] = true;
        roots.replace(0, firstRoot);
    }
    return roots;
}

int indexOfContainer(const QJsonArray &containers, const QString &id)
{
    for (int i = 0; i < containers.size(); i++) {
        if (containers.at(i).toObject().value("id").toString() == id)
            return i;
    }
    return -1;
}

int indexOfProject(const QJsonArray &projects, const QString &id)
{
    for (int i = 0; i < projects.size(); i++) {
        if (projects.at(i).toObject().value("id").toString() == id)
            return i;
    }
    return -1;
}

// v1 布局树按序收集 tabs 节点的 sheet（投影树保证 tabs 不空），顺带取首个
// sheet 的 titleCache——侧栏容器行在容器未装载进本轮会话时也有真标题可显
void walkV1Sheets(const QJsonObject &node, QStringList *sheets,
                  QString *firstTitle, const QJsonObject &descriptors)
{
    if (node.value("type").toString() == QLatin1String("tabs")) {
        const QJsonArray arr = node.value("sheets").toArray();
        for (const QJsonValue &sv : arr) {
            const QString id = sv.toString();
            if (id.isEmpty())
                continue;
            sheets->append(id);
            if (firstTitle && firstTitle->isEmpty()) {
                *firstTitle = descriptors.value(id).toObject()
                                  .value("titleCache").toString();
            }
        }
        return;
    }
    const QJsonArray kids = node.value("children").toArray();
    for (const QJsonValue &kv : kids)
        walkV1Sheets(kv.toObject(), sheets, firstTitle, descriptors);
}

// 项目：projects.json 的 projects（按 position 排序）。roots 数组全量投影进
// 行（[{path, primary}...]），path 取 primary root；旧单根文件（只有 path
// 字段，Zu 同源）读侧兼容投影成单根 primary
QVariantList loadProjects(const QJsonObject &projectsFile)
{
    QVariantList rows;
    const QJsonArray projects = projectsFile.value("projects").toArray();
    for (const QJsonValue &pv : projects) {
        const QJsonObject p = pv.toObject();
        QVariantList roots;
        QString primary;
        const QJsonArray rootObjs = p.value("roots").toArray();
        for (const QJsonValue &rv : rootObjs) {
            const QJsonObject r = rv.toObject();
            const QString path = r.value("path").toString();
            const bool primaryFlag = r.value("primary").toBool();
            roots.append(QVariantMap{{"path", path}, {"primary", primaryFlag}});
            if (primaryFlag || primary.isEmpty())
                primary = path;
        }
        if (roots.isEmpty()) {
            const QString legacy = p.value("path").toString();
            if (!legacy.isEmpty()) {
                roots.append(QVariantMap{{"path", legacy}, {"primary", true}});
                primary = legacy;
            }
        }
        rows.append(QVariantMap{
            {"id", p.value("id").toString()},
            {"name", p.value("name").toString()},
            {"path", primary},
            {"roots", roots},
            {"position", p.value("position").toInt()},
            // 软删除标记：Sidebar 不渲染已删除项目，归档数据仍可回溯到它
            {"deleted", p.value("deleted").toBool()},
            {"deletedAt", p.value("deletedAt").toVariant().toLongLong()},
        });
    }
    std::stable_sort(rows.begin(), rows.end(), [](const QVariant &a, const QVariant &b) {
        return a.toMap().value("position").toInt() < b.toMap().value("position").toInt();
    });
    return rows;
}

// 容器：registry.json 的非 archived 容器，projectId 由 projects.json 的 membership 给出；
// 面板集合与面板数优先取 v1 布局树（持久化投影的真实面板），否则 layouts/<id>.json
// 的旧版扁平 center.panels，再退 registry 的 sheetOrder
QVariantList loadContainers(const QString &root,
                            const QJsonObject &registryFile,
                            const QJsonObject &projectsFile,
                            bool wantArchived = false)
{
    const QJsonObject membership = projectsFile.value("membership").toObject();

    QVariantList rows;
    const QJsonArray containers = registryFile.value("containers").toArray();
    for (const QJsonValue &cv : containers) {
        const QJsonObject c = cv.toObject();
        const QString id = c.value("id").toString();
        if (id.isEmpty() || c.value("archived").toBool() != wantArchived)
            continue;

        int sheetCount = 0;
        QString panelsJson = "[]";
        int activeIndex = 0;
        QString rowTitle;
        const QJsonObject layoutFile = readJson(QDir(root).filePath("layouts/" + id + ".json"));
        if (layoutFile.value("v").toInt() == 1) {
            QStringList v1Sheets;
            QString firstTitle;
            walkV1Sheets(layoutFile.value("root").toObject(), &v1Sheets, &firstTitle,
                         layoutFile.value("sheets").toObject());
            sheetCount = static_cast<int>(v1Sheets.size());
            panelsJson = QString::fromUtf8(
                QJsonDocument(QJsonArray::fromStringList(v1Sheets)).toJson(QJsonDocument::Compact));
            // 激活态在 payload.active（nid → 下标）里，这里只取任一值作侧栏展示，
            // 权威在 QML 装载时按树逐节点还原
            const QJsonObject activeMap = layoutFile.value("active").toObject();
            for (const QString &key : activeMap.keys()) {
                activeIndex = activeMap.value(key).toInt();
                break;
            }
            rowTitle = firstTitle;
        } else if (!layoutFile.isEmpty()) {
            const QJsonObject center = layoutFile.value("layout").toObject()
                                           .value("center").toObject();
            const QJsonArray panels = center.value("panels").toArray();
            sheetCount = static_cast<int>(panels.size());
            panelsJson = QString::fromUtf8(QJsonDocument(panels).toJson(QJsonDocument::Compact));
            activeIndex = center.value("activeIndex").toInt();
        } else {
            const QJsonArray sheetOrder = c.value("sheetOrder").toArray();
            sheetCount = static_cast<int>(sheetOrder.size());
            panelsJson = QString::fromUtf8(
                QJsonDocument(sheetOrder).toJson(QJsonDocument::Compact));
        }

        const QFileInfo cwdInfo(c.value("cwd").toString());
        rows.append(QVariantMap{
            {"id", id},
            {"projectId", membership.value(id).toString()},
            // 行标题：未装载容器用 titleCache（v1），否则退 cwd 尾段
            {"title", rowTitle.isEmpty() ? cwdInfo.fileName() : rowTitle},
            {"cwd", c.value("cwd").toString()},
            {"updatedAt", c.value("updatedAt").toVariant().toLongLong()},
            {"sheetCount", sheetCount},
            {"panelsJson", panelsJson},
            {"layoutActive", activeIndex},
        });
    }
    return rows;
}

// 在 QThreadPool 上跑一段工作，结果经排队调用送回 this 所在线程；
// this 若在结果送达前析构，Qt 会丢弃这次排队调用，无需额外防护。
template<typename Compute, typename Deliver>
void runAsync(Workspaces *target, Compute compute, Deliver deliver)
{
    QThreadPool::globalInstance()->start([target, compute, deliver]() {
        auto result = compute();
        QMetaObject::invokeMethod(target, [deliver, result = std::move(result)]() {
            deliver(result);
        }, Qt::QueuedConnection);
    });
}

} // namespace

Workspaces::Workspaces(QObject *parent)
    : QObject(parent)
    , m_root(steer::host::stateRoot())
{
    const QString root = m_root;
    runAsync(this,
             [root]() -> QVariantMap {
                 const QDir dir(root);
                 const QJsonObject registryFile = readJson(dir.filePath("registry.json"));
                 const QJsonObject projectsFile = readJson(dir.filePath("projects.json"));
                 return QVariantMap{
                     {"projects", loadProjects(projectsFile)},
                     {"containers", loadContainers(root, registryFile, projectsFile)},
                     {"archivedContainers", loadContainers(root, registryFile, projectsFile, true)},
                     {"activeContainerId", registryFile.value("activeContainerId").toString()},
                 };
             },
             [this](const QVariantMap &state) {
                 emit stateReady(state);
             });
}

QObject *Workspaces::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine)
{
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<Workspaces>();
}

QVariantMap Workspaces::createProject(const QString &name, const QVariantList &rootsIn)
{
    const QDir dir(m_root);
    QString primaryPath;
    QString error;
    const std::optional<QJsonArray> roots = normalizeRoots(rootsIn, &primaryPath, &error);
    if (!roots)
        return QVariantMap{{"error", error}};

    const QJsonObject projectsFile = readJson(dir.filePath("projects.json"));
    QJsonArray projects = projectsFile.value("projects").toArray();

    const QString id = mintId("p");
    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    const QString trimmed = name.trimmed();

    QJsonObject project;
    project["id"] = id;
    project["name"] = trimmed.isEmpty() ? QFileInfo(primaryPath).fileName() : trimmed;
    project["nameOverridden"] = !trimmed.isEmpty();
    project["roots"] = *roots;
    project["position"] = projects.size();
    project["createdAt"] = double(now);
    project["updatedAt"] = double(now);
    projects.append(project);

    QJsonObject out;
    out["v"] = 1;
    out["projects"] = projects;
    out["membership"] = projectsFile.value("membership").toObject();
    if (!writeJson(dir.filePath("projects.json"), out))
        return QVariantMap{{"error", QString("无法写入 projects.json")}};

    return QVariantMap{
        {"id", id},
        {"name", project["name"].toString()},
        {"path", primaryPath},
        {"roots", roots->toVariantList()},
    };
}

QVariantMap Workspaces::createProject(const QString &name, const QString &rootPath)
{
    return createProject(name, QVariantList{QVariantMap{{"path", rootPath}, {"primary", true}}});
}

QVariantMap Workspaces::deleteProject(const QString &projectId)
{
    const QDir dir(m_root);
    QJsonObject projectsFile = readJson(dir.filePath("projects.json"));
    const QJsonArray projectsBefore = projectsFile.value("projects").toArray();
    const int projectAt = indexOfProject(projectsBefore, projectId);
    if (projectAt < 0)
        return QVariantMap{{"error", QString("项目不存在：%1").arg(projectId)}};

    const qint64 now = QDateTime::currentMSecsSinceEpoch();

    // 1) registry 先行：归档该项目下全部容器（已归档的重复置位幂等）。布局
    //    文件保留——归档数据可回溯，彻底删除留给设置页。
    const QJsonObject registryBefore = readJson(dir.filePath("registry.json"));
    QJsonArray containers = registryBefore.value("containers").toArray();
    const QJsonObject membership = projectsFile.value("membership").toObject();
    QVariantList archivedIds;
    bool registryChanged = false;
    for (int i = 0; i < containers.size(); i++) {
        QJsonObject container = containers.at(i).toObject();
        const QString cid = container.value("id").toString();
        if (cid.isEmpty() || membership.value(cid).toString() != projectId)
            continue;
        container["archived"] = true;
        container["updatedAt"] = double(now);
        containers.replace(i, container);
        archivedIds.append(cid);
        registryChanged = true;
    }
    if (registryChanged) {
        QJsonObject registryOut = registryBefore;
        registryOut["containers"] = containers;
        if (!writeJson(dir.filePath("registry.json"), registryOut))
            return QVariantMap{{"error", QString("无法写入 registry.json")}};
    }

    // 2) projects 后行：软删除标记。membership 原样保留（容器归属不受影响）。
    //    这里失败要把 registry 回滚，避免「容器已归档、项目仍在」的半截态。
    QJsonObject project = projectsBefore.at(projectAt).toObject();
    project["deleted"] = true;
    project["deletedAt"] = double(now);
    project["updatedAt"] = double(now);
    QJsonArray projects = projectsBefore;
    projects.replace(projectAt, project);
    QJsonObject projectsOut = projectsFile;
    projectsOut["projects"] = projects;
    if (!writeJson(dir.filePath("projects.json"), projectsOut)) {
        if (registryChanged)
            writeJson(dir.filePath("registry.json"), registryBefore);
        return QVariantMap{{"error", QString("无法写入 projects.json")}};
    }

    return QVariantMap{{"ok", true}, {"archivedContainerIds", archivedIds}};
}

QVariantMap Workspaces::createContainer(const QString &projectId, const QString &cwd)
{
    const QDir dir(m_root);
    const QJsonObject registryFile = readJson(dir.filePath("registry.json"));
    QJsonArray containers = registryFile.value("containers").toArray();

    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    QJsonObject container;
    container["id"] = mintId("c");
    container["cwd"] = cwd;
    container["createdAt"] = double(now);
    container["updatedAt"] = double(now);
    container["archived"] = false;
    containers.append(container);

    // membership 先行：membership 多出的悬挂键无害（loadContainers 只认
    // registry 里的容器），而「容器已入库、归属却缺失」的中间态会让重启后
    // 身份与用户意图不符——两文件写非原子，把坏结局留给代价小的一侧
    if (!projectId.isEmpty()) {
        QJsonObject projectsFile = readJson(dir.filePath("projects.json"));
        QJsonObject membership = projectsFile.value("membership").toObject();
        membership[container["id"].toString()] = projectId;
        projectsFile["membership"] = membership;
        if (!writeJson(dir.filePath("projects.json"), projectsFile))
            return QVariantMap{{"error", QString("无法写入 projects.json")}};
    }

    QJsonObject out = registryFile;
    out["containers"] = containers;
    if (!writeJson(dir.filePath("registry.json"), out))
        return QVariantMap{{"error", QString("无法写入 registry.json")}};

    return QVariantMap{
        {"id", container["id"].toString()},
        {"projectId", projectId},
        {"cwd", cwd},
        {"createdAt", double(now)},
        {"updatedAt", double(now)},
    };
}

QVariantMap Workspaces::archiveContainer(const QString &containerId)
{
    const QDir dir(m_root);
    QJsonObject registryFile = readJson(dir.filePath("registry.json"));
    QJsonArray containers = registryFile.value("containers").toArray();
    const int at = indexOfContainer(containers, containerId);
    if (at < 0)
        return QVariantMap{{"error", QString("容器不存在：%1").arg(containerId)}};

    QJsonObject container = containers.at(at).toObject();
    container["archived"] = true;
    container["updatedAt"] = double(QDateTime::currentMSecsSinceEpoch());
    containers.replace(at, container);
    registryFile["containers"] = containers;
    if (!writeJson(dir.filePath("registry.json"), registryFile))
        return QVariantMap{{"error", QString("无法写入 registry.json")}};

    // 布局文件保留：归档可逆，取消归档后原布局原样回来
    return QVariantMap{{"ok", true}, {"id", containerId}};
}

QVariantMap Workspaces::unarchiveContainer(const QString &containerId)
{
    const QDir dir(m_root);
    QJsonObject registryFile = readJson(dir.filePath("registry.json"));
    QJsonArray containers = registryFile.value("containers").toArray();
    const int at = indexOfContainer(containers, containerId);
    if (at < 0)
        return QVariantMap{{"error", QString("容器不存在：%1").arg(containerId)}};

    QJsonObject container = containers.at(at).toObject();
    container["archived"] = false;
    container["updatedAt"] = double(QDateTime::currentMSecsSinceEpoch());
    containers.replace(at, container);
    registryFile["containers"] = containers;
    if (!writeJson(dir.filePath("registry.json"), registryFile))
        return QVariantMap{{"error", QString("无法写入 registry.json")}};

    // 布局文件归档时保留，恢复即原样回来（QML 侧 openContainer 从磁盘重建）
    return QVariantMap{{"ok", true}, {"id", containerId}};
}

void Workspaces::touchContainer(const QString &containerId)
{
    const QDir dir(m_root);
    QJsonObject registryFile = readJson(dir.filePath("registry.json"));
    QJsonArray containers = registryFile.value("containers").toArray();
    const int at = indexOfContainer(containers, containerId);
    if (at >= 0) {
        QJsonObject container = containers.at(at).toObject();
        container["updatedAt"] = double(QDateTime::currentMSecsSinceEpoch());
        containers.replace(at, container);
        registryFile["containers"] = containers;
    }
    registryFile["activeContainerId"] = containerId;
    writeJson(dir.filePath("registry.json"), registryFile);
}

void Workspaces::touchActivity(const QString &containerId)
{
    if (containerId.isEmpty())
        return;
    const QDir dir(m_root);
    QJsonObject registryFile = readJson(dir.filePath("registry.json"));
    QJsonArray containers = registryFile.value("containers").toArray();
    const int at = indexOfContainer(containers, containerId);
    if (at < 0)
        return;
    QJsonObject container = containers.at(at).toObject();
    container["updatedAt"] = double(QDateTime::currentMSecsSinceEpoch());
    containers.replace(at, container);
    registryFile["containers"] = containers;
    // 只推进 updatedAt：activeContainerId 原样保留（不复用 touchContainer，
    // 否则后台容器的活动会把前台容器抢走）
    writeJson(dir.filePath("registry.json"), registryFile);
}

void Workspaces::setActiveContainer(const QString &containerId)
{
    const QDir dir(m_root);
    QJsonObject registryFile = readJson(dir.filePath("registry.json"));
    registryFile["activeContainerId"] = containerId;
    writeJson(dir.filePath("registry.json"), registryFile);
}

bool Workspaces::saveContainerLayout(const QString &containerId, const QVariantMap &payload)
{
    if (containerId.isEmpty())
        return false;
    QJsonObject obj = QJsonObject::fromVariantMap(payload);
    if (!obj.contains("v"))
        obj["v"] = 1;
    return writeJson(QDir(m_root).filePath("layouts/" + containerId + ".json"), obj);
}

QVariantMap Workspaces::loadContainerLayout(const QString &containerId)
{
    const QJsonObject obj = readJson(
        QDir(m_root).filePath("layouts/" + containerId + ".json"));
    if (obj.isEmpty() || obj.value("v").toInt() != 1)
        return {};
    return obj.toVariantMap();
}

QString Workspaces::expandPath(const QString &path) const
{
    const QString home = QDir::homePath();
    if (path == QLatin1String("~"))
        return home;
    if (path.startsWith(QLatin1String("~/")))
        return home + path.mid(1);
    return path;
}
