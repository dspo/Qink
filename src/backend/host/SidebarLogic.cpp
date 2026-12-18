#include "SidebarLogic.h"

#include <QCoreApplication>
#include <QMetaType>
#include <algorithm>
#include <cmath>

#include "boundary/qt_ownership.h"

namespace {

QString trText(const char *text) { return QCoreApplication::translate("Sidebar", text); }

bool truthy(const QVariant &value) {
    if (!value.isValid() || value.isNull()) return false;
    const int type = value.metaType().id();
    if (type == QMetaType::Bool) return value.toBool();
    if (type == QMetaType::QString) return !value.toString().isEmpty();
    if (type == QMetaType::Double || type == QMetaType::Float) {
        const double number = value.toDouble();
        return number != 0.0 && !std::isnan(number);
    }
    if (type == QMetaType::Int || type == QMetaType::UInt || type == QMetaType::LongLong ||
        type == QMetaType::ULongLong)
        return value.toLongLong() != 0;
    return true;
}

QVariantMap makeRow(const QString &type, const QVariantMap &extra = {}) {
    QVariantMap out{
        {QStringLiteral("type"), type},        {QStringLiteral("name"), QString()},
        {QStringLiteral("count"), 0},          {QStringLiteral("open"), false},
        {QStringLiteral("path"), QString()},   {QStringLiteral("topGap"), 0},
        {QStringLiteral("title"), QString()},  {QStringLiteral("cwd"), QString()},
        {QStringLiteral("sheetCount"), 0},     {QStringLiteral("containerId"), QString()},
        {QStringLiteral("label"), QString()},  {QStringLiteral("detail"), QString()},
        {QStringLiteral("archived"), false},   {QStringLiteral("grouped"), false},
        {QStringLiteral("groupFirst"), false}, {QStringLiteral("groupLast"), false},
        {QStringLiteral("runningCount"), 0},   {QStringLiteral("waitingCount"), 0},
        {QStringLiteral("unreadCount"), 0},    {QStringLiteral("errorCount"), 0},
        {QStringLiteral("lastActiveAt"), 0},
    };
    for (auto it = extra.constBegin(); it != extra.constEnd(); ++it)
        out.insert(it.key(), it.value());
    return out;
}

QVariantMap containerRowExtra(const QVariantMap &c) {
    const QVariant lastActive = c.value(QStringLiteral("lastActiveAt"));
    return QVariantMap{
        {QStringLiteral("title"), c.value(QStringLiteral("title")).toString()},
        {QStringLiteral("cwd"), c.value(QStringLiteral("cwd")).toString()},
        {QStringLiteral("sheetCount"), c.value(QStringLiteral("sheetCount")).toInt()},
        {QStringLiteral("containerId"), c.value(QStringLiteral("id")).toString()},
        {QStringLiteral("runningCount"), c.value(QStringLiteral("runningCount")).toInt()},
        {QStringLiteral("waitingCount"), c.value(QStringLiteral("waitingCount")).toInt()},
        {QStringLiteral("unreadCount"), c.value(QStringLiteral("unreadCount")).toInt()},
        {QStringLiteral("errorCount"), c.value(QStringLiteral("errorCount")).toInt()},
        {QStringLiteral("lastActiveAt"), truthy(lastActive) ? lastActive : QVariant(0)},
    };
}

QVariantMap containerRow(const QVariantMap &c, bool grouped, bool groupFirst, bool groupLast) {
    QVariantMap row = makeRow(QStringLiteral("container"), containerRowExtra(c));
    row.insert(QStringLiteral("grouped"), grouped);
    row.insert(QStringLiteral("groupFirst"), groupFirst);
    row.insert(QStringLiteral("groupLast"), groupLast);
    return row;
}

QString projectNameOf(const QVariantList &projects, const QVariant &pathValue) {
    const QString path = pathValue.toString();
    if (path.isEmpty()) return trText("聊天");
    for (const QVariant &pv : projects) {
        const QVariantMap p = pv.toMap();
        if (p.value(QStringLiteral("id")).toString() == path)
            return p.value(QStringLiteral("name")).toString();
    }
    return {};
}

bool matchesQuery(const QVariantMap &c, const QString &projectName, const QString &lowerQuery) {
    if (lowerQuery.isEmpty()) return true;
    const QString title = truthy(c.value(QStringLiteral("title")))
                              ? c.value(QStringLiteral("title")).toString()
                              : QString();
    const QString cwd = truthy(c.value(QStringLiteral("cwd")))
                            ? c.value(QStringLiteral("cwd")).toString()
                            : QString();
    const QString branch = truthy(c.value(QStringLiteral("branch")))
                               ? c.value(QStringLiteral("branch")).toString()
                               : QString();
    const QString haystack = (title + QLatin1Char(' ') + cwd + QLatin1Char(' ') + branch +
                              QLatin1Char(' ') + projectName)
                                 .toLower();
    return haystack.contains(lowerQuery);
}

qint64 activityOf(const QVariantMap &c) {
    const QVariant lastActive = c.value(QStringLiteral("lastActiveAt"));
    if (truthy(lastActive)) return lastActive.toLongLong();
    return c.value(QStringLiteral("updatedAt")).toLongLong();
}

bool isDeletedProject(const QVariantMap &p) {
    const QVariant deleted = p.value(QStringLiteral("deleted"));
    return deleted.metaType().id() == QMetaType::Bool && deleted.toBool();
}

bool isChatContainer(const QVariantMap &c) {
    const QVariant projectId = c.value(QStringLiteral("projectId"));
    return projectId.metaType().id() == QMetaType::QString && projectId.toString().isEmpty();
}

}  // namespace

QObject *SidebarLogic::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<SidebarLogic>();
}

SidebarLogic::SidebarLogic(QObject *parent) : QObject(parent) {}

QVariantList SidebarLogic::buildRows(const QVariantList &containers, const QVariantList &projects,
                                     const QString &grouping, const QString &query, bool searchOpen,
                                     const QVariantMap &collapsed) const {
    QVariantList out;
    const QString q = query.toLower();
    const QString chatLabel = trText("聊天");
    const QString emptyDetail = trText("这个项目还没有容器。");

    QVariantList all;
    all.reserve(containers.size());
    for (const QVariant &cv : containers) all.append(cv.toMap());

    auto pushContainerGroup = [&out](const QVariantList &list) {
        for (qsizetype idx = 0; idx < list.size(); ++idx) {
            out.append(containerRow(list.at(idx).toMap(), true, idx == 0, idx == list.size() - 1));
        }
    };

    if (searchOpen && !q.isEmpty()) {
        QVariantList hits;
        for (const QVariant &cv : all) {
            const QVariantMap c = cv.toMap();
            if (matchesQuery(c, projectNameOf(projects, c.value(QStringLiteral("projectId"))), q))
                hits.append(c);
        }
        if (!hits.isEmpty()) {
            out.append(
                makeRow(QStringLiteral("section"),
                        QVariantMap{{QStringLiteral("label"), trText("容器")},
                                    {QStringLiteral("count"), static_cast<int>(hits.size())}}));
            pushContainerGroup(hits);
        } else {
            out.append(makeRow(QStringLiteral("noresult")));
        }
        return out;
    }

    if (grouping == QLatin1String("recent")) {
        QVariantList rec = all;
        std::stable_sort(rec.begin(), rec.end(), [](const QVariant &a, const QVariant &b) {
            return activityOf(b.toMap()) > activityOf(a.toMap());
        });
        QVariantList recHits;
        for (const QVariant &cv : rec) {
            const QVariantMap c = cv.toMap();
            if (matchesQuery(c, projectNameOf(projects, c.value(QStringLiteral("projectId"))), q))
                recHits.append(c);
        }
        out.append(
            makeRow(QStringLiteral("recenthead"),
                    QVariantMap{{QStringLiteral("count"), static_cast<int>(recHits.size())}}));
        for (const QVariant &cv : recHits)
            out.append(containerRow(cv.toMap(), false, false, false));
        return out;
    }

    for (const QVariant &pv : projects) {
        const QVariantMap p = pv.toMap();
        if (isDeletedProject(p)) continue;
        const QString pId = p.value(QStringLiteral("id")).toString();
        const QString pName = p.value(QStringLiteral("name")).toString();
        QVariantList list;
        for (const QVariant &cv : all) {
            const QVariantMap c = cv.toMap();
            if (c.value(QStringLiteral("projectId")).toString() != pId) continue;
            if (matchesQuery(c, pName, q)) list.append(c);
        }
        if (!q.isEmpty() && list.isEmpty()) continue;
        const bool isOpen = !truthy(collapsed.value(pId));
        out.append(makeRow(QStringLiteral("project"),
                           QVariantMap{{QStringLiteral("name"), pName},
                                       {QStringLiteral("count"), static_cast<int>(list.size())},
                                       {QStringLiteral("open"), isOpen},
                                       {QStringLiteral("path"), pId},
                                       {QStringLiteral("topGap"), out.isEmpty() ? 0 : 12}}));
        if (!isOpen) continue;
        if (list.isEmpty()) {
            out.append(makeRow(QStringLiteral("empty"),
                               QVariantMap{{QStringLiteral("detail"), emptyDetail}}));
        } else {
            pushContainerGroup(list);
        }
    }

    QVariantList chats;
    for (const QVariant &cv : all) {
        const QVariantMap c = cv.toMap();
        if (isChatContainer(c) && matchesQuery(c, chatLabel, q)) chats.append(c);
    }
    const bool chatsOpen = !truthy(collapsed.value(QStringLiteral("__chats__")));
    out.append(makeRow(QStringLiteral("project"),
                       QVariantMap{{QStringLiteral("name"), chatLabel},
                                   {QStringLiteral("count"), static_cast<int>(chats.size())},
                                   {QStringLiteral("open"), chatsOpen},
                                   {QStringLiteral("path"), QStringLiteral("__chats__")},
                                   {QStringLiteral("topGap"), out.isEmpty() ? 0 : 12}}));
    if (chatsOpen) {
        if (chats.isEmpty()) {
            out.append(makeRow(QStringLiteral("empty"),
                               QVariantMap{{QStringLiteral("detail"), emptyDetail}}));
        } else {
            pushContainerGroup(chats);
        }
    }
    return out;
}

bool SidebarLogic::sameIdentity(const QVariantMap &a, const QVariantMap &b) const {
    const QString typeA = a.value(QStringLiteral("type")).toString();
    const QString typeB = b.value(QStringLiteral("type")).toString();
    if (typeA != typeB) return false;
    if (typeA == QLatin1String("container"))
        return a.value(QStringLiteral("containerId")).toString() ==
               b.value(QStringLiteral("containerId")).toString();
    if (typeA == QLatin1String("project"))
        return a.value(QStringLiteral("path")).toString() ==
               b.value(QStringLiteral("path")).toString();
    return true;
}
