#include "changeset_json.h"

#include <quickmirror/core/text.h>

#include <QJsonValue>
#include <vector>

#include "boundary/system.h"

namespace quickidea {

QJsonObject changesToEditArg(const quickmirror::ChangeSet &changes) {
    QJsonArray array;
    changes.iterChanges(
        [&array](int fromA, int toA, int /*fromB*/, int /*toB*/,
                 const quickmirror::Text &inserted) {
            QJsonObject change;
            change.insert(QStringLiteral("from"), fromA);
            change.insert(QStringLiteral("to"), toA);
            change.insert(QStringLiteral("insert"), inserted.toString());
            array.append(change);
        },
        true);
    return QJsonObject{{QStringLiteral("changes"), array}};
}

std::optional<quickmirror::ChangeSet> changesFromJson(const QJsonArray &changes, int docLength) {
    std::vector<quickmirror::ChangeSpec> specs;
    specs.reserve(static_cast<std::size_t>(changes.size()));
    for (const auto &value : changes) {
        if (!value.isObject()) {
            return std::nullopt;
        }
        const QJsonObject object = value.toObject();
        const QJsonValue fromValue = object.value(QStringLiteral("from"));
        const QJsonValue toValue = object.value(QStringLiteral("to"));
        const QJsonValue insertValue = object.value(QStringLiteral("insert"));
        if (!fromValue.isDouble() || !toValue.isDouble() || !insertValue.isString()) {
            return std::nullopt;
        }
        const double fromDouble = fromValue.toDouble();
        const double toDouble = toValue.toDouble();
        if (fromDouble < 0 || toDouble < 0 || fromDouble > docLength || toDouble > docLength ||
            fromDouble != static_cast<double>(static_cast<int>(fromDouble)) ||
            toDouble != static_cast<double>(static_cast<int>(toDouble))) {
            return std::nullopt;
        }
        quickmirror::SingleChangeSpec spec;
        spec.from = static_cast<int>(fromDouble);
        spec.to = static_cast<int>(toDouble);
        spec.insert = quickmirror::Text::fromString(insertValue.toString());
        specs.emplace_back(std::move(spec));
    }
    const auto built = steer::boundary::sys::invokeCatching([&]() {
        return quickmirror::ChangeSet::of(quickmirror::ChangeSpec(std::move(specs)), docLength);
    });
    if (!built.has_value()) {
        return std::nullopt;
    }
    return *built;
}

}  // namespace quickidea
