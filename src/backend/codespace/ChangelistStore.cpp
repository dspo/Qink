#include "ChangelistStore.h"

#include <QCryptographicHash>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSaveFile>
#include <QStandardPaths>
#include <QUuid>

namespace {
QString stateRoot()
{
    QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty())
        root = QDir(QStandardPaths::writableLocation(QStandardPaths::HomeLocation)).filePath(QStringLiteral(".steer"));
    return root;
}

QString storePath(const QString &root)
{
    const QString hash = QString::fromUtf8(
        QCryptographicHash::hash(root.toUtf8(), QCryptographicHash::Sha1).toHex());
    return QDir(stateRoot()).filePath(QStringLiteral("codespace/") + hash + QStringLiteral("/changelists.json"));
}

const QString kDefaultId = QStringLiteral("default");
const QString kDefaultName = QStringLiteral("Changes");

QJsonObject readModel(const QString &root)
{
    QFile f(storePath(root));
    QJsonObject model;
    if (f.open(QIODevice::ReadOnly))
        model = QJsonDocument::fromJson(f.readAll()).object();
    QJsonArray cls = model.value(QStringLiteral("changelists")).toArray();
    bool hasDefault = false;
    for (const auto &v : cls) {
        if (v.toObject().value(QStringLiteral("id")).toString() == kDefaultId)
            hasDefault = true;
    }
    if (!hasDefault)
        cls.prepend(QJsonObject{{QStringLiteral("id"), kDefaultId}, {QStringLiteral("name"), kDefaultName}});
    model[QStringLiteral("changelists")] = cls;
    if (!model.value(QStringLiteral("assignments")).isObject())
        model[QStringLiteral("assignments")] = QJsonObject{};
    return model;
}

bool writeModel(const QString &root, const QJsonObject &model)
{
    const QString path = storePath(root);
    QDir().mkpath(QFileInfo(path).absolutePath());
    QSaveFile f(path);
    if (!f.open(QIODevice::WriteOnly))
        return false;
    f.write(QJsonDocument(model).toJson(QJsonDocument::Compact));
    return f.commit();
}

bool hasChangelist(const QJsonObject &model, const QString &id)
{
    for (const auto &v : model.value(QStringLiteral("changelists")).toArray()) {
        if (v.toObject().value(QStringLiteral("id")).toString() == id)
            return true;
    }
    return false;
}

QVariantMap err(const QString &message)
{
    return {{"ok", false}, {"error", message}};
}
} // namespace

QVariantMap ChangelistStore::load(const QString &root)
{
    const QJsonObject model = readModel(root);
    return {{"ok", true},
            {"changelists", model.value(QStringLiteral("changelists")).toArray().toVariantList()},
            {"assignments", model.value(QStringLiteral("assignments")).toObject().toVariantMap()}};
}

QVariantMap ChangelistStore::create(const QString &root, const QString &name)
{
    const QString trimmed = name.trimmed();
    if (trimmed.isEmpty())
        return err(QStringLiteral("empty changelist name"));
    QJsonObject model = readModel(root);
    const QString id = QUuid::createUuid().toString(QUuid::Id128).left(12);
    QJsonArray cls = model.value(QStringLiteral("changelists")).toArray();
    cls.append(QJsonObject{{QStringLiteral("id"), id}, {QStringLiteral("name"), trimmed}});
    model[QStringLiteral("changelists")] = cls;
    if (!writeModel(root, model))
        return err(QStringLiteral("cannot save changelists"));
    return {{"ok", true}, {"id", id}};
}

QVariantMap ChangelistStore::rename(const QString &root, const QString &id, const QString &name)
{
    const QString trimmed = name.trimmed();
    if (trimmed.isEmpty())
        return err(QStringLiteral("empty changelist name"));
    QJsonObject model = readModel(root);
    QJsonArray cls = model.value(QStringLiteral("changelists")).toArray();
    bool found = false;
    for (int i = 0; i < cls.size(); ++i) {
        QJsonObject cl = cls[i].toObject();
        if (cl.value(QStringLiteral("id")).toString() == id) {
            cl[QStringLiteral("name")] = trimmed;
            cls[i] = cl;
            found = true;
        }
    }
    if (!found)
        return err(QStringLiteral("changelist not found"));
    model[QStringLiteral("changelists")] = cls;
    if (!writeModel(root, model))
        return err(QStringLiteral("cannot save changelists"));
    return {{"ok", true}};
}

QVariantMap ChangelistStore::remove(const QString &root, const QString &id)
{
    if (id == kDefaultId)
        return err(QStringLiteral("cannot remove default changelist"));
    QJsonObject model = readModel(root);
    QJsonArray cls = model.value(QStringLiteral("changelists")).toArray();
    QJsonArray kept;
    bool found = false;
    for (const auto &v : cls) {
        if (v.toObject().value(QStringLiteral("id")).toString() == id)
            found = true;
        else
            kept.append(v);
    }
    if (!found)
        return err(QStringLiteral("changelist not found"));
    model[QStringLiteral("changelists")] = kept;
    // 该分组的文件归 default（即取消归类）
    QJsonObject assignments = model.value(QStringLiteral("assignments")).toObject();
    for (auto it = assignments.begin(); it != assignments.end();) {
        if (it.value().toString() == id)
            it = assignments.erase(it);
        else
            ++it;
    }
    model[QStringLiteral("assignments")] = assignments;
    if (!writeModel(root, model))
        return err(QStringLiteral("cannot save changelists"));
    return {{"ok", true}};
}

QVariantMap ChangelistStore::assign(const QString &root, const QString &path, const QString &changelistId)
{
    if (path.isEmpty())
        return err(QStringLiteral("empty path"));
    QJsonObject model = readModel(root);
    if (!hasChangelist(model, changelistId))
        return err(QStringLiteral("changelist not found"));
    QJsonObject assignments = model.value(QStringLiteral("assignments")).toObject();
    if (changelistId == kDefaultId)
        assignments.remove(path);
    else
        assignments[path] = changelistId;
    model[QStringLiteral("assignments")] = assignments;
    if (!writeModel(root, model))
        return err(QStringLiteral("cannot save changelists"));
    return {{"ok", true}};
}