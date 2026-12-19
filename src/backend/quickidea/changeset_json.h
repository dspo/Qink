// quickmirror ChangeSet ↔ CM6 JSON 形状（UTF-16 坐标）：
//   { "changes": [ { "from": 0, "to": 0, "insert": "..." }, ... ] }
// doc_edit 的参数是 ChangeSet{changes:[...]}；DocPatched 事件的 changes 是
// TextChange 数组（同一元素形状）。
#pragma once

#include <quickmirror/core/changeset.h>

#include <QJsonArray>
#include <QJsonObject>
#include <optional>

namespace quickidea {

[[nodiscard]] QJsonObject changesToEditArg(const quickmirror::ChangeSet &changes);
[[nodiscard]] std::optional<quickmirror::ChangeSet> changesFromJson(const QJsonArray &changes,
                                                                    int docLength);

}  // namespace quickidea
