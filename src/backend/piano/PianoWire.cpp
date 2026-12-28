#include "PianoWire.h"

#include <QJsonDocument>
#include <QJsonParseError>
#include <QString>
#include <QVariantMap>
#include <algorithm>
#include <cmath>
#include <limits>
#include <utility>
#include <vector>

namespace steer::piano {
namespace {

// 路径段：对象键（串）或数组下标（非负整数）。
struct Seg {
    bool isIndex = false;
    QString key;
    int index = 0;
};

// 线上数字是 double（JSON 解析）或 int（测试直构）；非负整数才作下标。
[[nodiscard]] std::expected<Seg, PianoWireError> toSeg(const QVariant &value) {
    switch (value.typeId()) {
        case QMetaType::QString:
            return Seg{.isIndex = false, .key = value.toString(), .index = 0};
        case QMetaType::Int:
        case QMetaType::UInt:
        case QMetaType::LongLong:
        case QMetaType::ULongLong:
        case QMetaType::Double: {
            const double number = value.toDouble();
            const bool integral = std::floor(number) == number && number >= 0.0 &&
                                  number <= static_cast<double>(std::numeric_limits<int>::max());
            if (!integral) return std::unexpected(PianoWireError::BadPayload);
            return Seg{.isIndex = true, .key = {}, .index = static_cast<int>(number)};
        }
        default:
            return std::unexpected(PianoWireError::BadPayload);
    }
}

[[nodiscard]] bool isNumeric(const QVariant &value) {
    switch (value.typeId()) {
        case QMetaType::Int:
        case QMetaType::UInt:
        case QMetaType::LongLong:
        case QMetaType::ULongLong:
        case QMetaType::Double:
            return true;
        default:
            return false;
    }
}

[[nodiscard]] std::expected<QVector<Seg>, PianoWireError> toSegs(const QVariant &value) {
    if (value.typeId() != QMetaType::QVariantList)
        return std::unexpected(PianoWireError::BadPayload);
    QVector<Seg> segs;
    const QVariantList path = value.toList();
    segs.reserve(path.size());
    for (const QVariant &element : path) {
        auto seg = toSeg(element);
        if (!seg.has_value()) return std::unexpected(seg.error());
        segs.append(*seg);
    }
    return segs;
}

// op 元数与 path 的合法空性（chord：s/d/a/t 空路径非法，p/m 可指向根数组本身）。
struct OpShape {
    char tag = 0;
    int arity = 0;
    bool pathMayBeEmpty = false;
};

[[nodiscard]] std::expected<OpShape, PianoWireError> opShape(const QVariantList &op) {
    if (op.isEmpty()) return std::unexpected(PianoWireError::BadOp);
    if (op.at(0).typeId() != QMetaType::QString) return std::unexpected(PianoWireError::BadOp);
    const QByteArray tag = op.at(0).toString().toUtf8();
    if (tag.size() != 1) return std::unexpected(PianoWireError::BadTag);
    switch (tag.at(0)) {
        case 'r':
            return OpShape{'r', 2, true};
        case 's':
            return OpShape{'s', 3, false};
        case 'd':
            return OpShape{'d', 2, false};
        case 'a':
            return OpShape{'a', 3, false};
        case 't':
            return OpShape{'t', 3, false};
        case 'p':
            return OpShape{'p', 5, true};
        case 'm':
            return OpShape{'m', 3, true};
        default:
            return std::unexpected(PianoWireError::BadTag);
    }
}

// ── 路径行走 ─────────────────────────────────────────────────────
// Qt 6 的 QVariantMap 是 std::map 包装（拷贝即深拷贝，无 Qt5 式 COW），不能把
// 指针留在局部拷贝里等它析构。这里逐层拷贝容器并全部保活到操作结束，槽位指针
// 指向上一层拷贝的内部存储（std::map 节点指针 / QList d 指针在移动后仍稳定，
// QVector<Level> 追加再分配只搬 Level 本体，元素指针随之稳定），最后自底向上
// 一次性写回。
struct Level {
    bool isList = false;
    QVariantMap map;
    QVariantList list;
};

struct Walked {
    QVector<Level> levels;         // 第 i 层容器拷贝（保活）
    QVector<QVariant *> slotList;  // slots[0] = root；slots[i+1] 指向 levels[i] 内子槽
};

enum class WalkMode {
    Strict,         // p/m 目标：缺失即错，不创建
    CreateMaps,     // s/a/t 父链：缺失对象键造空 map；缺失根视作空 map
    LenientDelete,  // d 父链：缺失对象键置 missing 返回 no-op；缺失根视作 no-op
};

// 自底向上把各层拷贝写回树：levels[i] 落到 slotList[i]（i=0 即树根，
// i>0 落进上一层拷贝 slots[i] 指向的子槽），链式传播到根。
std::expected<void, PianoWireError> writeBack(const Walked &walked) {
    for (int i = static_cast<int>(walked.levels.size()) - 1; i >= 0; --i) {
        const Level &level = walked.levels.at(i);
        *walked.slotList.at(i) = level.isList ? QVariant(level.list) : QVariant(level.map);
    }
    return {};
}

[[nodiscard]] std::expected<Walked, PianoWireError> walk(QVariant *root, const QVector<Seg> &segs,
                                                         WalkMode mode, bool *missing) {
    Walked out;
    out.slotList.append(root);
    for (const Seg &seg : segs) {
        QVariant *slot = out.slotList.last();
        Level level;
        if (seg.isIndex) {
            if (slot->typeId() == QMetaType::UnknownType) {
                if (mode == WalkMode::LenientDelete) {
                    *missing = true;
                    return out;
                }
                return std::unexpected(PianoWireError::BadPath);
            }
            if (slot->typeId() != QMetaType::QVariantList)
                return std::unexpected(PianoWireError::BadPath);
            level.isList = true;
            level.list = slot->toList();
            // 中间下标必须已落元素（「末尾后一位」只在最后一段 s 允许）。
            if (seg.index >= level.list.size())
                return std::unexpected(PianoWireError::IndexOutOfRange);
            out.slotList.append(&level.list[seg.index]);
        } else {
            if (slot->typeId() == QMetaType::UnknownType) {
                if (mode == WalkMode::LenientDelete) {
                    *missing = true;
                    return out;
                }
                if (mode != WalkMode::CreateMaps) return std::unexpected(PianoWireError::BadPath);
                *slot = QVariantMap{};  // 缺失根/中间槽视作空 map（CreateMaps 语义）
            }
            if (slot->typeId() != QMetaType::QVariantMap)
                return std::unexpected(PianoWireError::BadPath);
            level.map = slot->toMap();
            auto it = level.map.find(seg.key);
            if (it == level.map.end()) {
                if (mode == WalkMode::LenientDelete) {
                    *missing = true;
                    return out;
                }
                if (mode != WalkMode::CreateMaps) return std::unexpected(PianoWireError::BadPath);
                it = level.map.insert(seg.key, QVariantMap{});
            }
            out.slotList.append(&it.value());
        }
        out.levels.append(std::move(level));
    }
    return out;
}

// 终段写：对象插键 / 数组按下标写（下标可等于长度 = 追加，再大报错）。
// 经父链 Walked 的槽位写入后由调用方 writeBack。
[[nodiscard]] std::expected<void, PianoWireError> writeFinal(QVariant *parent, const Seg &seg,
                                                             QVariant value) {
    if (seg.isIndex) {
        if (parent->typeId() != QMetaType::QVariantList)
            return std::unexpected(PianoWireError::BadPath);
        QVariantList list = parent->toList();
        if (seg.index > list.size()) return std::unexpected(PianoWireError::IndexOutOfRange);
        if (seg.index == list.size())
            list.append(std::move(value));
        else
            list[seg.index] = std::move(value);
        *parent = list;
        return {};
    }
    if (parent->typeId() == QMetaType::UnknownType) {  // 缺失根：按空 map 落键
        *parent = QVariantMap{{seg.key, value}};
        return {};
    }
    if (parent->typeId() != QMetaType::QVariantMap) return std::unexpected(PianoWireError::BadPath);
    QVariantMap map = parent->toMap();
    map.insert(seg.key, value);
    *parent = map;
    return {};
}

[[nodiscard]] PianoWireFailure failure(PianoWireError code, const QVector<Seg> &segs) {
    QVariantList path;
    path.reserve(segs.size());
    for (const Seg &seg : segs) {
        if (seg.isIndex)
            path.append(seg.index);
        else
            path.append(seg.key);
    }
    return PianoWireFailure{.code = code, .path = std::move(path)};
}

}  // namespace

std::expected<void, PianoWireFailure> applyOp(QVariant *root, const QVariantList &op) {
    if (root == nullptr) return std::unexpected(failure(PianoWireError::BadOp, {}));
    const auto shape = opShape(op);
    if (!shape.has_value()) return std::unexpected(failure(shape.error(), {}));
    if (op.size() != shape->arity) return std::unexpected(failure(PianoWireError::BadArity, {}));

    const char tag = shape->tag;
    if (tag == 'r') {
        *root = op.at(1);
        return {};
    }

    const auto segs = toSegs(op.at(1));
    if (!segs.has_value()) return std::unexpected(failure(segs.error(), {}));
    if (segs->isEmpty() && !shape->pathMayBeEmpty)
        return std::unexpected(failure(PianoWireError::BadPath, {}));

    if (tag == 'p' || tag == 'm') {
        // p / m 的目标可以是根本身（path 为空），否则走到路径尽头的数组槽。
        QVariant *targetSlot = root;
        Walked walked;
        if (!segs->isEmpty()) {
            auto stepped = walk(root, *segs, WalkMode::Strict, nullptr);
            if (!stepped.has_value()) return std::unexpected(failure(stepped.error(), *segs));
            walked = std::move(*stepped);
            targetSlot = walked.slotList.last();
        }
        if (targetSlot->typeId() != QMetaType::QVariantList)
            return std::unexpected(failure(PianoWireError::BadPath, *segs));

        if (tag == 'p') {
            const auto index = toSeg(op.at(2));
            const auto removeCount = toSeg(op.at(3));
            if (op.at(4).typeId() != QMetaType::QVariantList || !index.has_value() ||
                !index->isIndex || !removeCount.has_value() || !removeCount->isIndex)
                return std::unexpected(failure(PianoWireError::BadPayload, *segs));
            const QVariantList list = targetSlot->toList();
            const qsizetype at = index->index;
            if (at > list.size())
                return std::unexpected(failure(PianoWireError::IndexOutOfRange, *segs));
            // removeCount 超出部分按 JS splice 钳制。
            const qsizetype removed = std::min<qsizetype>(removeCount->index, list.size() - at);
            const QVariantList values = op.at(4).toList();
            QVariantList out;
            out.reserve(list.size() - removed + values.size());
            for (qsizetype i = 0; i < at; ++i) out.append(list.at(i));
            for (qsizetype i = at + removed; i < list.size(); ++i) out.append(list.at(i));
            for (qsizetype i = 0; i < values.size(); ++i) out.insert(at + i, values.at(i));
            *targetSlot = out;
        } else {
            if (op.at(2).typeId() != QMetaType::QVariantList)
                return std::unexpected(failure(PianoWireError::BadPayload, *segs));
            const QVariantList permutation = op.at(2).toList();
            const QVariantList list = targetSlot->toList();
            if (permutation.size() != list.size())
                return std::unexpected(failure(PianoWireError::BadPermutation, *segs));
            std::vector<bool> seen(static_cast<size_t>(list.size()), false);
            for (const QVariant &entry : permutation) {
                const auto position = toSeg(entry);
                if (!position.has_value() || !position->isIndex || position->index >= list.size() ||
                    seen[static_cast<size_t>(position->index)])
                    return std::unexpected(failure(PianoWireError::BadPermutation, *segs));
                seen[static_cast<size_t>(position->index)] = true;
            }
            QVariantList out;
            out.reserve(list.size());
            for (const QVariant &entry : permutation) out.append(list.at(entry.toLongLong()));
            *targetSlot = out;
        }
        if (!segs->isEmpty()) {
            auto back = writeBack(walked);
            if (!back.has_value()) return std::unexpected(failure(back.error(), *segs));
        }
        return {};
    }

    // s / d / a / t 不能指向根（空路径上面已拦）：父链与终段分开处理。
    const QVector<Seg> parentSegs = segs->mid(0, segs->size() - 1);
    const Seg &finalSeg = segs->last();

    if (tag == 'd') {
        bool missing = false;
        auto stepped = walk(root, parentSegs, WalkMode::LenientDelete, &missing);
        if (!stepped.has_value()) return std::unexpected(failure(stepped.error(), *segs));
        if (missing) return {};  // 缺失键整链不存在：no-op
        Walked walked = std::move(*stepped);
        QVariant *slot = walked.slotList.last();
        if (slot->typeId() == QMetaType::UnknownType) return {};  // 空根无可删：no-op
        if (finalSeg.isIndex) {
            if (slot->typeId() != QMetaType::QVariantList)
                return std::unexpected(failure(PianoWireError::BadPath, *segs));
            QVariantList list = slot->toList();
            if (finalSeg.index >= list.size())
                return std::unexpected(failure(PianoWireError::IndexOutOfRange, *segs));
            list.removeAt(finalSeg.index);
            *slot = list;
        } else {
            if (slot->typeId() != QMetaType::QVariantMap)
                return std::unexpected(failure(PianoWireError::BadPath, *segs));
            QVariantMap map = slot->toMap();
            map.remove(finalSeg.key);  // 缺失键 remove 本身就是 no-op
            *slot = map;
        }
        auto back = writeBack(walked);
        if (!back.has_value()) return std::unexpected(failure(back.error(), *segs));
        return {};
    }

    // s / a / t：父链缺失的对象键造空 map（契约：s 造缺失中间对象）。
    auto stepped = walk(root, parentSegs, WalkMode::CreateMaps, nullptr);
    if (!stepped.has_value()) return std::unexpected(failure(stepped.error(), *segs));
    Walked walked = std::move(*stepped);
    QVariant *slot = walked.slotList.last();

    if (tag == 's') {
        auto written = writeFinal(slot, finalSeg, op.at(2));
        if (!written.has_value()) return std::unexpected(failure(written.error(), *segs));
        auto back = writeBack(walked);
        if (!back.has_value()) return std::unexpected(failure(back.error(), *segs));
        return {};
    }

    if (tag == 'a') {
        if (op.at(2).typeId() != QMetaType::QString)
            return std::unexpected(failure(PianoWireError::BadPayload, *segs));
        const QString delta = op.at(2).toString();
        QVariant current;
        if (finalSeg.isIndex) {
            if (slot->typeId() != QMetaType::QVariantList)
                return std::unexpected(failure(PianoWireError::BadPath, *segs));
            const QVariantList list = slot->toList();
            if (finalSeg.index < list.size()) current = list.at(finalSeg.index);
        } else if (slot->typeId() == QMetaType::QVariantMap ||
                   slot->typeId() == QMetaType::UnknownType) {
            current = slot->toMap().value(finalSeg.key);
        } else {
            return std::unexpected(failure(PianoWireError::BadPath, *segs));
        }
        if (!current.isValid()) current = QString();  // 缺失 = 空串起点
        if (current.typeId() != QMetaType::QString)
            return std::unexpected(failure(PianoWireError::BadPath, *segs));
        auto written = writeFinal(slot, finalSeg, current.toString() + delta);
        if (!written.has_value()) return std::unexpected(failure(written.error(), *segs));
        auto back = writeBack(walked);
        if (!back.has_value()) return std::unexpected(failure(back.error(), *segs));
        return {};
    }

    // tag == 't'：双模——现值是字符串按 chord 截断（丢前 n 个 UTF-16 单元），
    // 是数字按累加，缺失按 0 累加再设；n 须为非负整数（chord 校验同款）。
    const auto amount = toSeg(op.at(2));
    if (!amount.has_value() || !amount->isIndex)
        return std::unexpected(failure(PianoWireError::BadPayload, *segs));
    QVariant current;
    if (finalSeg.isIndex) {
        if (slot->typeId() != QMetaType::QVariantList)
            return std::unexpected(failure(PianoWireError::BadPath, *segs));
        const QVariantList list = slot->toList();
        if (finalSeg.index < list.size()) current = list.at(finalSeg.index);
    } else if (slot->typeId() == QMetaType::QVariantMap ||
               slot->typeId() == QMetaType::UnknownType) {
        current = slot->toMap().value(finalSeg.key);
    } else {
        return std::unexpected(failure(PianoWireError::BadPath, *segs));
    }
    QVariant next;
    if (current.typeId() == QMetaType::QString) {
        const QString text = current.toString();
        const int cut = std::min(amount->index, static_cast<int>(text.size()));
        next = text.mid(cut);
    } else {
        double base = 0.0;
        if (current.isValid()) {
            if (!isNumeric(current))
                return std::unexpected(failure(PianoWireError::BadPath, *segs));
            base = current.toDouble();
        }
        next = QVariant(base + static_cast<double>(amount->index));
    }
    auto written = writeFinal(slot, finalSeg, next);
    if (!written.has_value()) return std::unexpected(failure(written.error(), *segs));
    auto back = writeBack(walked);
    if (!back.has_value()) return std::unexpected(failure(back.error(), *segs));
    return {};
}

const char *pianoWireErrorName(PianoWireError code) noexcept {
    switch (code) {
        case PianoWireError::BadOp:
            return "BadOp";
        case PianoWireError::BadTag:
            return "BadTag";
        case PianoWireError::BadArity:
            return "BadArity";
        case PianoWireError::BadPayload:
            return "BadPayload";
        case PianoWireError::BadPath:
            return "BadPath";
        case PianoWireError::IndexOutOfRange:
            return "IndexOutOfRange";
        case PianoWireError::BadPermutation:
            return "BadPermutation";
        case PianoWireError::JsonParse:
            return "JsonParse";
    }
    return "Unknown";
}

std::expected<void, PianoWireFailure> applyOps(QVariant *root, const QVariantList &ops) {
    int index = 0;
    for (const QVariant &entry : ops) {
        auto result = applyOp(root, entry.toList());
        if (!result.has_value()) {
            result.error().opIndex = index;
            return result;
        }
        ++index;
    }
    return {};
}

std::expected<QVariant, PianoWireError> parseJsonPayload(const QByteArray &payload) {
    QJsonParseError parseError{};
    const QJsonDocument doc = QJsonDocument::fromJson(payload, &parseError);
    if (parseError.error != QJsonParseError::NoError || doc.isNull())
        return std::unexpected(PianoWireError::JsonParse);
    return doc.toVariant();
}

}  // namespace steer::piano
