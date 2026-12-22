#include "QueueReorderLogic.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonValue>
#include <QSet>
#include <QStringList>
#include <algorithm>
#include <cmath>

#include "boundary/qt_ownership.h"

namespace {

constexpr double kRowHeight = 32.0;

QString laneOf(const QVariant &item) {
    const QVariantMap map = item.toMap();
    return map.value(QStringLiteral("lane")).toString() == QLatin1String("steering")
               ? QStringLiteral("steering")
               : QStringLiteral("follow_up");
}

QString idOf(const QVariant &item) { return item.toMap().value(QStringLiteral("id")).toString(); }

QStringList parseIds(const QString &json) {
    QStringList out;
    const QJsonDocument doc = QJsonDocument::fromJson(json.toUtf8());
    if (!doc.isArray()) return out;
    for (const auto &value : doc.array()) {
        const QString id = value.toString();
        if (!id.isEmpty()) out.append(id);
    }
    return out;
}

QString idsToJson(const QStringList &ids) {
    QJsonArray arr;
    for (const QString &id : ids) arr.append(id);
    return QString::fromUtf8(QJsonDocument(arr).toJson(QJsonDocument::Compact));
}

}  // namespace

QObject *QueueReorderLogic::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<QueueReorderLogic>();
}

QueueReorderLogic::QueueReorderLogic(QObject *parent) : QObject(parent) {}

QVariantMap QueueReorderLogic::resolveDrop(const QVariantList &items, const QString &dragId,
                                           double pointerY, double rowStride) const {
    QVariantMap out{{QStringLiteral("changed"), false},
                    {QStringLiteral("beforeId"), QString()},
                    {QStringLiteral("indicatorIndex"), -1}};
    int dragIndex = -1;
    for (int i = 0; i < items.size(); ++i) {
        if (idOf(items.at(i)) == dragId) {
            dragIndex = i;
            break;
        }
    }
    if (dragIndex < 0) return out;

    const QString lane = laneOf(items.at(dragIndex));
    QList<int> laneIndices;
    for (int i = 0; i < items.size(); ++i) {
        if (laneOf(items.at(i)) == lane) laneIndices.append(i);
    }
    if (laneIndices.isEmpty()) return out;
    const int laneStart = laneIndices.first();
    const int laneEnd = laneIndices.last() + 1;
    const double stride = rowStride > 0.0 ? rowStride : 34.0;
    const double half = std::max(1.0, std::min(kRowHeight, stride) / 2.0);
    int rawSlot = static_cast<int>(std::floor((pointerY - half) / stride)) + 1;
    rawSlot = std::max(0, std::min(static_cast<int>(items.size()), rawSlot));
    const int clampedSlot = std::max(laneStart, std::min(laneEnd, rawSlot));

    // 移除拖拽条目后的同泳道剩余条目：取平面 index >= 目标槽的第一条作为 beforeId。
    QString beforeId;
    int indicatorIndex = laneEnd;
    for (int i = 0; i < items.size(); ++i) {
        if (i == dragIndex || laneOf(items.at(i)) != lane) continue;
        if (i >= clampedSlot) {
            beforeId = idOf(items.at(i));
            indicatorIndex = i;
            break;
        }
    }
    // 当前原位之后的下一条同泳道条目（尾部 = ""）：beforeId 与之一致即 no-op。
    QString nextAfter;
    for (int i = dragIndex + 1; i < items.size(); ++i) {
        if (laneOf(items.at(i)) == lane) {
            nextAfter = idOf(items.at(i));
            break;
        }
    }
    out.insert(QStringLiteral("beforeId"), beforeId);
    out.insert(QStringLiteral("indicatorIndex"), indicatorIndex);
    out.insert(QStringLiteral("changed"), beforeId != nextAfter);
    return out;
}

QVariantList QueueReorderLogic::applyReorder(const QVariantList &items, const QString &id,
                                             const QString &beforeId) const {
    int dragIndex = -1;
    for (int i = 0; i < items.size(); ++i) {
        if (idOf(items.at(i)) == id) {
            dragIndex = i;
            break;
        }
    }
    if (dragIndex < 0 || beforeId == id) return items;
    const QString lane = laneOf(items.at(dragIndex));
    if (!beforeId.isEmpty()) {
        bool foundSameLane = false;
        for (const QVariant &item : items) {
            if (item.toMap().value(QStringLiteral("id")).toString() != beforeId) continue;
            foundSameLane = laneOf(item) == lane;
            break;
        }
        if (!foundSameLane) return items;
    }

    QVariantList remaining = items;
    const QVariant dragItem = remaining.takeAt(dragIndex);
    int insertAt = -1;
    if (beforeId.isEmpty()) {
        // 泳道尾：同泳道剩余条目之后；无同泳道条目则按 lane 分组落位。
        int lastLaneIndex = -1;
        for (int i = 0; i < remaining.size(); ++i) {
            if (laneOf(remaining.at(i)) == lane) lastLaneIndex = i;
        }
        if (lastLaneIndex >= 0) {
            insertAt = lastLaneIndex + 1;
        } else if (lane == QLatin1String("steering")) {
            insertAt = 0;
        } else {
            insertAt = static_cast<int>(remaining.size());
        }
    } else {
        for (int i = 0; i < remaining.size(); ++i) {
            if (idOf(remaining.at(i)) == beforeId) {
                insertAt = i;
                break;
            }
        }
        if (insertAt < 0) return items;
    }
    remaining.insert(insertAt, dragItem);
    return remaining;
}

QVariantList QueueReorderLogic::snapshotOrder(const QVariantList &items) const {
    QVariantList steering;
    QVariantList followUp;
    for (const QVariant &item : items) {
        if (laneOf(item) == QLatin1String("steering"))
            steering.append(item);
        else
            followUp.append(item);
    }
    steering.append(followUp);
    return steering;
}

QString QueueReorderLogic::stepBeforeId(const QVariantList &items, const QString &id,
                                        int delta) const {
    int dragIndex = -1;
    for (int i = 0; i < items.size(); ++i) {
        if (idOf(items.at(i)) == id) {
            dragIndex = i;
            break;
        }
    }
    if (dragIndex < 0 || delta == 0) return id;
    const QString lane = laneOf(items.at(dragIndex));
    QList<int> laneIndices;
    for (int i = 0; i < items.size(); ++i) {
        if (laneOf(items.at(i)) == lane) laneIndices.append(i);
    }
    const int pos = static_cast<int>(laneIndices.indexOf(dragIndex));
    if (pos < 0) return id;
    const int nextPos = pos + delta;
    if (nextPos < 0 || nextPos >= static_cast<int>(laneIndices.size())) return id;
    if (delta < 0) {
        // 上移一格：插到前一条之前。
        return idOf(items.at(laneIndices.at(nextPos)));
    }
    // 下移一格：插到后一条的下一条之前（尾部 = ""）。
    const int afterPos = nextPos + 1;
    return afterPos < static_cast<int>(laneIndices.size())
               ? idOf(items.at(laneIndices.at(afterPos)))
               : QString();
}

int QueueReorderLogic::laneBoundaryIndex(const QVariantList &items) const {
    int boundary = -1;
    for (int i = 0; i < items.size(); ++i) {
        if (laneOf(items.at(i)) != QLatin1String("steering")) {
            boundary = i;
            break;
        }
    }
    if (boundary <= 0 || boundary >= items.size()) return -1;
    for (int i = boundary; i < items.size(); ++i) {
        if (laneOf(items.at(i)) == QLatin1String("steering")) return -1;
    }
    return boundary;
}

QString QueueReorderLogic::freshIdsJson(const QString &seenIdsJson,
                                        const QVariantList &items) const {
    const QStringList seen = parseIds(seenIdsJson);
    QSet<QString> known;
    for (const QString &id : seen) known.insert(id);
    QStringList fresh;
    for (const QVariant &item : items) {
        const QString id = idOf(item);
        if (!id.isEmpty() && !known.contains(id) && !fresh.contains(id)) fresh.append(id);
    }
    return idsToJson(fresh);
}

QString QueueReorderLogic::mergeSeenIdsJson(const QString &seenIdsJson,
                                            const QVariantList &items) const {
    Q_UNUSED(seenIdsJson)
    // 上一拍已消失的 id 自然过期（清空后同 id 重现仍算新行）；仅保留当前快照 id 集。
    QStringList current;
    QSet<QString> known;
    for (const QVariant &item : items) {
        const QString id = idOf(item);
        if (!id.isEmpty() && !known.contains(id)) {
            known.insert(id);
            current.append(id);
        }
    }
    return idsToJson(current);
}

bool QueueReorderLogic::isFlashing(const QString &flashIdsJson, const QString &id) const {
    return parseIds(flashIdsJson).contains(id);
}

QString QueueReorderLogic::quotesSummary(const QVariantList &quotes) const {
    QStringList parts;
    for (const QVariant &value : quotes) {
        const QVariantMap q = value.toMap();
        const QString text = q.value(QStringLiteral("text")).toString();
        const QString comment = q.value(QStringLiteral("comment")).toString();
        parts.append(comment.isEmpty() ? QStringLiteral("「%1」").arg(text)
                                       : QStringLiteral("「%1」%2").arg(text, comment));
    }
    return parts.join(QLatin1Char(' '));
}
