#include "Workspaces.h"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QRandomGenerator>
#include <QStandardPaths>
#include <QDateTime>
#include <QThreadPool>

namespace {

QString stateRoot()
{
    // 工作区状态根：与 Zu 一致，缺省 ~/.steer
    QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty()) {
        root = QDir(QStandardPaths::writableLocation(QStandardPaths::HomeLocation))
                   .filePath(".steer");
    }
    return root;
}

QJsonObject readJson(const QString &path)
{
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly))
        return {};
    return QJsonDocument::fromJson(file.readAll()).object();
}

bool writeJson(const QString &path, const QJsonObject &obj)
{
    QFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate))
        return false;
    file.write(QJsonDocument(obj).toJson(QJsonDocument::Compact));
    return true;
}

// 项目：projects.json 的 projects（按 position 排序），path 取 primary root
QVariantList loadProjects(const QJsonObject &projectsFile)
{
    QVariantList rows;
    const QJsonArray projects = projectsFile.value("projects").toArray();
    for (const QJsonValue &pv : projects) {
        const QJsonObject p = pv.toObject();
        QString primary;
        const QJsonArray roots = p.value("roots").toArray();
        for (const QJsonValue &rv : roots) {
            const QJsonObject r = rv.toObject();
            if (r.value("primary").toBool() || primary.isEmpty())
                primary = r.value("path").toString();
        }
        rows.append(QVariantMap{
            {"id", p.value("id").toString()},
            {"name", p.value("name").toString()},
            {"path", primary},
            {"position", p.value("position").toInt()},
        });
    }
    std::stable_sort(rows.begin(), rows.end(), [](const QVariant &a, const QVariant &b) {
        return a.toMap().value("position").toInt() < b.toMap().value("position").toInt();
    });
    return rows;
}

// 容器：registry.json 的非 archived 容器，projectId 由 projects.json 的 membership 给出；
// 面板集合与面板数来自 layouts/<id>.json（缺失时用 sheetOrder 计数）
QVariantList loadContainers(const QString &root,
                            const QJsonObject &registryFile,
                            const QJsonObject &projectsFile)
{
    const QJsonObject membership = projectsFile.value("membership").toObject();

    QVariantList rows;
    const QJsonArray containers = registryFile.value("containers").toArray();
    for (const QJsonValue &cv : containers) {
        const QJsonObject c = cv.toObject();
        const QString id = c.value("id").toString();
        if (id.isEmpty() || c.value("archived").toBool())
            continue;

        int sheetCount = 0;
        QString panelsJson = "[]";
        int activeIndex = 0;
        const QJsonObject layoutFile = readJson(QDir(root).filePath("layouts/" + id + ".json"));
        if (!layoutFile.isEmpty()) {
            const QJsonObject center = layoutFile.value("layout").toObject()
                                           .value("center").toObject();
            const QJsonArray panels = center.value("panels").toArray();
            sheetCount = panels.size();
            panelsJson = QString::fromUtf8(QJsonDocument(panels).toJson(QJsonDocument::Compact));
            activeIndex = center.value("activeIndex").toInt();
        } else {
            const QJsonArray sheetOrder = c.value("sheetOrder").toArray();
            sheetCount = sheetOrder.size();
            panelsJson = QString::fromUtf8(
                QJsonDocument(sheetOrder).toJson(QJsonDocument::Compact));
        }

        const QFileInfo cwdInfo(c.value("cwd").toString());
        rows.append(QVariantMap{
            {"id", id},
            {"projectId", membership.value(id).toString()},
            {"title", cwdInfo.fileName()},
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
        QMetaObject::invokeMethod(target, [target, deliver, result = std::move(result)]() {
            deliver(result);
        }, Qt::QueuedConnection);
    });
}

} // namespace

Workspaces::Workspaces(QObject *parent)
    : QObject(parent)
    , m_root(stateRoot())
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
    return new Workspaces();
}

QVariantMap Workspaces::createProject(const QString &name, const QString &rootPath)
{
    const QDir dir(m_root);
    if (rootPath.trimmed().isEmpty() || !QFileInfo::exists(rootPath)) {
        return QVariantMap{{"error", QString("根目录不存在：%1").arg(rootPath)}};
    }

    const QJsonObject projectsFile = readJson(dir.filePath("projects.json"));
    QJsonArray projects = projectsFile.value("projects").toArray();

    const qint64 now = QDateTime::currentMSecsSinceEpoch();
    const QString trimmed = name.trimmed();
    const QString id = QString("p-%1-%2")
                           .arg(QString::number(now, 36),
                                QString::number(QRandomGenerator::global()->bounded(46656), 36));

    QJsonObject project;
    project["id"] = id;
    project["name"] = trimmed.isEmpty() ? QFileInfo(rootPath).fileName() : trimmed;
    project["nameOverridden"] = !trimmed.isEmpty();
    QJsonArray roots;
    roots.append(QJsonObject{{"path", rootPath}, {"primary", true}});
    project["roots"] = roots;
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
        {"path", rootPath},
    };
}
