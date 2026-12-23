#include "TranscriptStore.h"

#include <QDateTime>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStringList>
#include <QVariantList>
#include <algorithm>
#include <cmath>
#include <optional>

#include "ImageCache.h"
#include "TranscriptRowModel.h"
#include "boundary/qt_ownership.h"

namespace {

QString compactJson(const QVariant &value);

QString numberToString(double value) {
    if (std::isnan(value)) return QStringLiteral("NaN");
    if (std::isinf(value))
        return value > 0 ? QStringLiteral("Infinity") : QStringLiteral("-Infinity");
    if (std::floor(value) == value && std::abs(value) < 9007199254740992.0)
        return QString::number(static_cast<qlonglong>(value));
    return QString::number(value, 'g', 15);
}

QString variantString(const QVariant &value) {
    if (!value.isValid()) return QStringLiteral("undefined");
    if (value.isNull()) return QStringLiteral("null");
    if (value.typeId() == QMetaType::Bool)
        return value.toBool() ? QStringLiteral("true") : QStringLiteral("false");
    if (value.typeId() == QMetaType::Double || value.typeId() == QMetaType::Float)
        return numberToString(value.toDouble());
    if (value.typeId() == QMetaType::Int || value.typeId() == QMetaType::UInt ||
        value.typeId() == QMetaType::LongLong || value.typeId() == QMetaType::ULongLong)
        return QString::number(value.toLongLong());
    if (value.typeId() == QMetaType::QString) return value.toString();
    if (value.typeId() == QMetaType::QVariantMap) return QStringLiteral("[object Object]");
    if (value.typeId() == QMetaType::QVariantList) {
        QStringList parts;
        const QVariantList list = value.toList();
        for (const QVariant &item : list) {
            if (!item.isValid() || item.isNull()) {
                parts.append(QString());
            } else if (item.typeId() == QMetaType::QVariantMap) {
                parts.append(QStringLiteral("[object Object]"));
            } else if (item.typeId() == QMetaType::QVariantList) {
                parts.append(variantString(item));
            } else if (item.typeId() == QMetaType::Bool) {
                parts.append(item.toBool() ? QStringLiteral("true") : QStringLiteral("false"));
            } else if (item.typeId() == QMetaType::Double || item.typeId() == QMetaType::Float) {
                parts.append(numberToString(item.toDouble()));
            } else {
                parts.append(item.toString());
            }
        }
        return parts.join(QLatin1Char(','));
    }
    return value.toString();
}

bool truthy(const QVariant &value) {
    if (!value.isValid() || value.isNull()) return false;
    if (value.typeId() == QMetaType::Bool) return value.toBool();
    if (value.typeId() == QMetaType::QString) return !value.toString().isEmpty();
    if (value.typeId() == QMetaType::Double || value.typeId() == QMetaType::Float) {
        const double d = value.toDouble();
        return d != 0.0 && !std::isnan(d);
    }
    if (value.typeId() == QMetaType::Int || value.typeId() == QMetaType::UInt ||
        value.typeId() == QMetaType::LongLong || value.typeId() == QMetaType::ULongLong)
        return value.toLongLong() != 0;
    if (value.typeId() == QMetaType::QVariantList || value.typeId() == QMetaType::QVariantMap)
        return true;
    return true;
}

QString truthyString(const QVariant &value) {
    return truthy(value) ? variantString(value) : QString();
}

QString compactJson(const QVariant &value) {
    const QJsonDocument doc = QJsonDocument::fromVariant(value);
    if (doc.isNull()) return QStringLiteral("null");
    return QString::fromUtf8(doc.toJson(QJsonDocument::Compact).trimmed());
}

QVariant parseJsonOr(const QString &text, const QVariant &fallback) {
    if (text.isEmpty()) return fallback;
    const QJsonDocument doc = QJsonDocument::fromJson(text.toUtf8());
    if (doc.isNull()) return fallback;
    if (doc.isArray()) return doc.array().toVariantList();
    if (doc.isObject()) return doc.object().toVariantMap();
    return doc.toVariant();
}

QVariantList parseArrayOrEmpty(const QString &text) {
    const QVariant parsed = parseJsonOr(text, QVariantList{});
    return parsed.typeId() == QMetaType::QVariantList ? parsed.toList() : QVariantList{};
}

QVariantMap parseObjectOrEmpty(const QString &text) {
    const QVariant parsed = parseJsonOr(text, QVariantMap{});
    return parsed.typeId() == QMetaType::QVariantMap ? parsed.toMap() : QVariantMap{};
}

QString jsonStringifyOr(const QVariant &value, const QString &fallback) {
    return truthy(value) ? compactJson(value) : fallback;
}

double eventAt(const QVariantMap &ev) {
    if (ev.contains(QStringLiteral("at")) && ev.value(QStringLiteral("at")).isValid())
        return ev.value(QStringLiteral("at")).toDouble();
    return static_cast<double>(QDateTime::currentMSecsSinceEpoch());
}

QString nowString() {
    return numberToString(static_cast<double>(QDateTime::currentMSecsSinceEpoch()));
}

QVariantMap makeRow(const QString &kind, const QVariantMap &extra = {}) {
    QVariantMap row{
        {QStringLiteral("kind"), kind},
        {QStringLiteral("rowId"), QString()},
        {QStringLiteral("text"), QString()},
        {QStringLiteral("thoughts"), QString()},
        {QStringLiteral("toolName"), QString()},
        {QStringLiteral("toolKind"), QString()},
        {QStringLiteral("toolStatus"), QString()},
        {QStringLiteral("output"), QString()},
        {QStringLiteral("diffText"), QString()},
        {QStringLiteral("metaJson"), QString()},
        {QStringLiteral("imagesJson"), QString()},
        {QStringLiteral("childrenJson"), QString()},
        {QStringLiteral("severity"), QString()},
        {QStringLiteral("pendingApproval"), false},
        {QStringLiteral("approvalId"), QString()},
        {QStringLiteral("approvalMode"), QString()},
        {QStringLiteral("streaming"), false},
        {QStringLiteral("open"), false},
        {QStringLiteral("turnId"), QString()},
        {QStringLiteral("folded"), false},
        {QStringLiteral("pending"), false},
        {QStringLiteral("hit"), false},
        {QStringLiteral("hitSeq"), -1},
        {QStringLiteral("latest"), false},
        {QStringLiteral("turnFinal"), false},
        {QStringLiteral("startAt"), -1.0},
        {QStringLiteral("durationMs"), -1.0},
        {QStringLiteral("loginState"), QString()},
        {QStringLiteral("loginProvider"), QString()},
        {QStringLiteral("loginProvidersJson"), QString()},
        {QStringLiteral("loginUserCode"), QString()},
        {QStringLiteral("loginUri"), QString()},
        {QStringLiteral("loginExpiresAt"), 0.0},
        {QStringLiteral("loginEmail"), QString()},
        {QStringLiteral("loginOrgName"), QString()},
        {QStringLiteral("loginError"), QString()},
    };
    for (auto it = extra.constBegin(); it != extra.constEnd(); ++it)
        row.insert(it.key(), it.value());
    return row;
}

QString lastTurnId(const TranscriptRowModel &model) {
    if (model.count() == 0) return {};
    return model.rowAt(model.count() - 1).value(QStringLiteral("turnId")).toString();
}

// 快照回放只有 message 条目、没有 turn_start；无轮头时把轮身份落到 user 行
// rowId（u<rowSeq>，dispatch::resolveTurnStart 可按此定位轮首）。assistant/
// tool 等后续行经 lastTurnId 继承该轮身份，保证回放会话的 retry/rewind 可用。
QString replayUserTurnId(const TranscriptRowModel &model, const QString &rowId) {
    const bool hasTurnHeader = [&] {
        for (int i = 0; i < model.count(); ++i)
            if (model.rowAt(i).value(QStringLiteral("kind")).toString() ==
                QLatin1String("turnHeader"))
                return true;
        return false;
    }();
    if (hasTurnHeader) return lastTurnId(model);
    return rowId;
}

int openHeaderIndex(const TranscriptRowModel &model) {
    for (int i = model.count() - 1; i >= 0; --i) {
        const QVariantMap r = model.rowAt(i);
        if (r.value(QStringLiteral("kind")).toString() == QLatin1String("turnHeader"))
            return r.value(QStringLiteral("durationMs")).toDouble() < 0 ? i : -1;
    }
    return -1;
}

QString turnIdentityOf(const QVariantMap &ev) {
    const QVariant id = ev.contains(QStringLiteral("id")) ? ev.value(QStringLiteral("id"))
                                                          : ev.value(QStringLiteral("turn"));
    if (!id.isValid() || id.isNull()) return {};
    return variantString(id);
}

QString firstNonEmpty(const QString &a, const QVariant &b, const QString &fallback) {
    if (!a.isEmpty()) return a;
    const QString s = truthyString(b);
    return s.isEmpty() ? fallback : s;
}

int countHeaders(const TranscriptRowModel &model) {
    int n = 0;
    for (int i = 0; i < model.count(); ++i)
        if (model.rowAt(i).value(QStringLiteral("kind")).toString() == QLatin1String("turnHeader"))
            ++n;
    return n;
}

// 轮末记账（issues-1222 #6）：同 turnId 的 assistant 行里只有最后一条 turnFinal=true，
// 其余恒 false。控件行（copy/fork/retry/rewind）只跟轮末行，所以每轮至多一条。
// 轮末记账（issues-1222 #6）：同 turnId 的 assistant 行里只有最后一条 turnFinal=true，
// 其余恒 false。控件行（copy/fork/retry/rewind）只跟轮末行，所以每轮至多一条。
//
// turnFinal 的**唯一写者**是本 helper，但新 assistant 行落模时直接以 turnFinal=true
// append（不经过本 helper），所以写入分两个时机：
//   1) assistant 行落模（live message_start / 回放 role=assistant）：append **之前**先
//      清同轮上一条的 turnFinal，再以 true 落模——追加路径只产生「上一条让位」1 次
//      dataChanged（首条 assistant 行 0 次），新行自身不翻；天然覆盖「迟到补行」
//     （轮已关闭后又来一条同轮 message_start → 上一条被清）；
//   2) 轮收尾（closeTurn / closeOpenTurn）与 openTurn 认领 pending 头：调本 helper
//      「再确认」——回放流（JSONL 快照）没有 turn_end、末轮最后一条 assistant 后无
//      任何事件，末轮 final 靠 1) 落模即成立；认领路径把 header 之后的行重标 turnId
//      后需重算谁末。helper **幂等**：没有值变化时零写入、零 dataChanged。
//
// 空 turnId 的孤儿行（流首即 assistant、紧随 turnId 为空的 login 行）不记，也**不会**
// 被后续认领——openTurn 的认领只重标 header 之后的行，不回溯 header 之前的孤儿行。
// 这类行不属于任何轮，retry/rewind 本就不可用，无控件行是可接受行为。
// 清掉 turnId 轮内 turnFinal=true 的 assistant 行（正常只有末条）；exclude 指定的下标
// 不碰（markTurnFinalAssistant 用它保护 last，避免对同一行「先清后置」）。
// 空串轮身份（孤儿行）不记；没有 true 行时零写入、零 dataChanged。
void yieldTurnFinal(TranscriptRowModel &model, const QString &turnId, int exclude = -1) {
    if (turnId.isEmpty()) return;
    for (int i = 0; i < model.count(); ++i) {
        if (i == exclude) continue;
        const QVariantMap r = model.rowAt(i);
        if (r.value(QStringLiteral("kind")).toString() != QLatin1String("assistant")) continue;
        if (r.value(QStringLiteral("turnId")).toString() != turnId) continue;
        if (!r.value(QStringLiteral("turnFinal")).toBool()) continue;
        model.setRowValue(i, QStringLiteral("turnFinal"), false);
    }
}

void markTurnFinalAssistant(TranscriptRowModel &model, const QString &turnId) {
    if (turnId.isEmpty()) return;
    int last = -1;
    for (int i = 0; i < model.count(); ++i) {
        const QVariantMap r = model.rowAt(i);
        if (r.value(QStringLiteral("kind")).toString() != QLatin1String("assistant")) continue;
        if (r.value(QStringLiteral("turnId")).toString() != turnId) continue;
        last = i;
    }
    if (last < 0) return;
    // 不碰 last：只清其余同轮行；last 仅在它不为 true 时写——不对同一行「先清后置」，
    // 值未变化时整体零写入（轮收尾「再确认」在 live 正常路径上 0 次 dataChanged）。
    yieldTurnFinal(model, turnId, last);
    if (!model.rowAt(last).value(QStringLiteral("turnFinal")).toBool())
        model.setRowValue(last, QStringLiteral("turnFinal"), true);
}

void closeOpenTurn(TranscriptRowModel &model, double at) {
    for (int i = model.count() - 1; i >= 0; --i) {
        const QVariantMap r = model.rowAt(i);
        if (r.value(QStringLiteral("kind")).toString() == QLatin1String("turnHeader") &&
            r.value(QStringLiteral("durationMs")).toDouble() < 0) {
            model.setRowValue(i, QStringLiteral("durationMs"),
                              std::max(0.0, at - r.value(QStringLiteral("startAt")).toDouble()));
            model.setRowValue(i, QStringLiteral("latest"), false);
            markTurnFinalAssistant(model, r.value(QStringLiteral("turnId")).toString());
            return;
        }
    }
}

void closeTurn(TranscriptRowModel &model, const QVariantMap &ev,
               const std::optional<QString> &turnId) {
    const double at = eventAt(ev);
    for (int i = model.count() - 1; i >= 0; --i) {
        const QVariantMap r = model.rowAt(i);
        if (r.value(QStringLiteral("kind")).toString() != QLatin1String("turnHeader")) continue;
        if (turnId && r.value(QStringLiteral("turnId")).toString() != *turnId) continue;
        const bool wasOpen = r.value(QStringLiteral("durationMs")).toDouble() < 0;
        if (wasOpen)
            model.setRowValue(i, QStringLiteral("durationMs"),
                              std::max(0.0, at - r.value(QStringLiteral("startAt")).toDouble()));
        model.setRowValue(i, QStringLiteral("latest"), false);
        // 只对本次真正收尾的轮头重记（已关闭的轮不再触碰，避免无谓 dataChanged）。
        if (wasOpen) markTurnFinalAssistant(model, r.value(QStringLiteral("turnId")).toString());
        if (turnId) break;
    }
}

std::optional<QString> turnIdForEnd(const QVariantMap &ev) {
    const QString key =
        ev.contains(QStringLiteral("id")) ? QStringLiteral("id") : QStringLiteral("turn");
    if (!ev.contains(key)) return std::nullopt;
    const QVariant value = ev.value(key);
    if (!value.isValid() || value.isNull()) return std::nullopt;
    return variantString(value);
}

void openTurn(TranscriptRowModel &model, const QVariantMap &ev, const QString &label) {
    const QString wantId = turnIdentityOf(ev);
    const int at = openHeaderIndex(model);
    if (at >= 0) {
        const QVariantMap head = model.rowAt(at);
        const QString headId = head.value(QStringLiteral("turnId")).toString();
        if (wantId.isEmpty() || headId == wantId) return;
        if (head.value(QStringLiteral("pending")).toBool()) {
            model.setRowValue(at, QStringLiteral("turnId"), wantId);
            model.setRowValue(at, QStringLiteral("rowId"), QStringLiteral("turn:") + wantId);
            model.setRowValue(at, QStringLiteral("text"),
                              firstNonEmpty(label, ev.value(QStringLiteral("label")),
                                            QStringLiteral("轮 ") + wantId));
            model.setRowValue(at, QStringLiteral("pending"), false);
            for (int i = at + 1; i < model.count(); ++i) {
                const QVariantMap r = model.rowAt(i);
                if (r.value(QStringLiteral("kind")).toString() == QLatin1String("turnHeader"))
                    break;
                model.setRowValue(i, QStringLiteral("turnId"), wantId);
            }
            markTurnFinalAssistant(model, wantId);
            return;
        }
        closeOpenTurn(model, eventAt(ev));
    }
    const QString id =
        !wantId.isEmpty() ? wantId : QStringLiteral("T") + QString::number(countHeaders(model) + 1);
    model.append(makeRow(
        QStringLiteral("turnHeader"),
        QVariantMap{
            {QStringLiteral("rowId"), QStringLiteral("turn:") + id},
            {QStringLiteral("turnId"), id},
            {QStringLiteral("text"),
             firstNonEmpty(label, ev.value(QStringLiteral("label")), QStringLiteral("轮 ") + id)},
            {QStringLiteral("startAt"), eventAt(ev)},
            {QStringLiteral("open"), true},
            {QStringLiteral("latest"), true},
            {QStringLiteral("pending"), wantId.isEmpty()},
        }));
}

QString toolKindOf(const QString &name) {
    const QString n = name.toLower();
    if (n.startsWith(QStringLiteral("task"))) return QStringLiteral("agent");
    if (n.contains(QStringLiteral("bash")) || n.contains(QStringLiteral("execute")) ||
        n.contains(QStringLiteral("shell")))
        return QStringLiteral("execute");
    if (n.startsWith(QStringLiteral("read"))) return QStringLiteral("read");
    if (n.contains(QStringLiteral("edit"))) return QStringLiteral("edit");
    if (n.contains(QStringLiteral("write"))) return QStringLiteral("write");
    if (n.contains(QStringLiteral("grep")) || n.contains(QStringLiteral("find")) ||
        n.contains(QStringLiteral("ls")) || n.contains(QStringLiteral("glob")) ||
        n.contains(QStringLiteral("search")))
        return QStringLiteral("search");
    return QStringLiteral("default");
}

QString toolNameFromEvent(const QVariantMap &ev) {
    const QString canonical = truthyString(ev.value(QStringLiteral("toolName")));
    return canonical.isEmpty() ? truthyString(ev.value(QStringLiteral("name"))) : canonical;
}

QString firstLineText(const QString &text) {
    const QString trimmed = text.trimmed();
    const qsizetype nl = trimmed.indexOf(QLatin1Char('\n'));
    return nl >= 0 ? trimmed.left(nl).trimmed() : trimmed;
}

QString toolPreview(const QString &name, const QVariant &argsValue) {
    if (argsValue.typeId() == QMetaType::QVariantMap) {
        const QVariantMap args = argsValue.toMap();
        const QString command = truthyString(args.value(QStringLiteral("command")));
        if (!command.isEmpty()) return firstLineText(command);
        QString path = truthyString(args.value(QStringLiteral("path")));
        if (!path.isEmpty()) return path;
        QString pattern = truthyString(args.value(QStringLiteral("pattern")));
        if (!pattern.isEmpty()) return pattern;
        const QString prompt = truthyString(args.value(QStringLiteral("prompt")));
        if (!prompt.isEmpty()) return firstLineText(prompt);
        const QString description = truthyString(args.value(QStringLiteral("description")));
        if (!description.isEmpty()) return firstLineText(description);
    }
    return name;
}

int draftIndex(const TranscriptRowModel &model) { return model.lastDraftAssistantIndex(); }

int toolIndex(const TranscriptRowModel &model, const QVariant &id) {
    if (!id.isValid() || id.isNull()) return -1;
    const QString wanted = variantString(id);
    for (int i = model.count() - 1; i >= 0; --i) {
        const QVariantMap r = model.rowAt(i);
        if (r.value(QStringLiteral("kind")).toString() == QLatin1String("tool") &&
            r.value(QStringLiteral("rowId")).toString() == wanted)
            return i;
    }
    return -1;
}

int subagentIndex(const TranscriptRowModel &model, const QVariant &id) {
    if (!id.isValid() || id.isNull()) return -1;
    const QString wanted = variantString(id);
    for (int i = model.count() - 1; i >= 0; --i) {
        const QVariantMap r = model.rowAt(i);
        if (r.value(QStringLiteral("kind")).toString() == QLatin1String("subagent") &&
            r.value(QStringLiteral("rowId")).toString() == wanted)
            return i;
    }
    return -1;
}

int lastToolRowByName(const TranscriptRowModel &model, const QString &name) {
    for (int i = model.count() - 1; i >= 0; --i) {
        const QVariantMap r = model.rowAt(i);
        if (r.value(QStringLiteral("kind")).toString() == QLatin1String("tool") &&
            r.value(QStringLiteral("toolName")).toString() == name)
            return i;
    }
    return -1;
}

void appendSubStep(TranscriptRowModel &model, int idx, const QVariantMap &step) {
    const QVariantList steps = [&] {
        const QVariant parsed = parseJsonOr(
            model.rowAt(idx).value(QStringLiteral("childrenJson")).toString(), QVariantList{});
        if (parsed.typeId() != QMetaType::QVariantList) return QVariantList{};
        return parsed.toList();
    }();
    QVariantList next = steps;
    while (next.size() >= 50) next.removeFirst();
    next.append(step);
    model.setRowValue(idx, QStringLiteral("childrenJson"), compactJson(next));
}

QString contentText(const QVariant &content) {
    if (content.typeId() == QMetaType::QString) return content.toString();
    if (content.typeId() != QMetaType::QVariantList) return {};
    QStringList texts;
    for (const QVariant &b : content.toList()) {
        if (b.typeId() != QMetaType::QVariantMap) continue;
        const QVariantMap map = b.toMap();
        if (map.value(QStringLiteral("type")).toString() == QLatin1String("text"))
            texts.append(truthyString(map.value(QStringLiteral("text"))));
    }
    return texts.join(QLatin1Char('\n'));
}

int loginRowIndex(const TranscriptRowModel &model) {
    for (int i = model.count() - 1; i >= 0; --i) {
        if (model.rowAt(i).value(QStringLiteral("kind")).toString() == QLatin1String("login"))
            return i;
    }
    return -1;
}

QString rowIdOr(const QVariantMap &ev, const QString &fallbackPrefix) {
    const QVariant entryId = ev.value(QStringLiteral("entryId"));
    if (truthy(entryId)) return variantString(entryId);
    const QVariant id = ev.value(QStringLiteral("id"));
    if (truthy(id)) return variantString(id);
    return fallbackPrefix + nowString();
}

// user 行图片引用化（issues-1222 #3 段一，D-C）：图片 base64 经 transcriptImageCache 登记
// 为 {id,mimeType,width,height,byteLength} 引用，行快照只存引用数组（imagesJson，同
// metaJson 惯例）；字节不进行。坏 base64 条目跳过（不写坏引用）；空 → 空串（无键语义）。
QString registerImagesToRefs(const QVariantList &images) {
    QVariantList refs;
    steer::thinking::ImageCache &cache = steer::thinking::transcriptImageCache();
    for (const QVariant &v : images) {
        if (v.typeId() != QMetaType::QVariantMap) continue;
        const QVariantMap m = v.toMap();
        if (m.value(QStringLiteral("type")).toString() != QLatin1String("image")) continue;
        if (auto ref = cache.registerImage(m.value(QStringLiteral("data")).toString(),
                                           m.value(QStringLiteral("mimeType")).toString())) {
            refs.append(QVariantMap{{QStringLiteral("id"), ref->id},
                                    {QStringLiteral("mimeType"), ref->mimeType},
                                    {QStringLiteral("width"), ref->width},
                                    {QStringLiteral("height"), ref->height},
                                    {QStringLiteral("byteLength"), ref->byteLength}});
        }
    }
    return steer::thinking::ImageCache::refsToJson(refs);
}

// 回放面：JSONL user message 的 content 块数组里挑 image 块（与 live 事件 images 同形）。
QVariantList imageBlocksOf(const QVariant &content) {
    QVariantList out;
    if (content.typeId() != QMetaType::QVariantList) return out;
    for (const QVariant &b : content.toList()) {
        if (b.typeId() != QMetaType::QVariantMap) continue;
        const QVariantMap m = b.toMap();
        if (m.value(QStringLiteral("type")).toString() == QLatin1String("image")) out.append(m);
    }
    return out;
}

void reduceEvent(TranscriptRowModel &model, const QVariantMap &ev) {
    const QString type = ev.value(QStringLiteral("type")).toString();
    if (type == QLatin1String("turn_start")) {
        openTurn(model, ev, QString());
        return;
    }
    if (type == QLatin1String("turn_end")) {
        closeTurn(model, ev, turnIdForEnd(ev));
        return;
    }
    if (type == QLatin1String("agent_end")) {
        closeTurn(model, ev, std::nullopt);
        return;
    }
    if (type == QLatin1String("aborted")) {
        closeTurn(model, ev, std::nullopt);
        const QString reason = truthyString(ev.value(QStringLiteral("reason")));
        model.append(makeRow(
            QStringLiteral("note"),
            QVariantMap{
                {QStringLiteral("rowId"), QStringLiteral("abort:") + numberToString(eventAt(ev))},
                {QStringLiteral("text"),
                 reason.isEmpty() ? QStringLiteral("已中止") : QStringLiteral("已中止：") + reason},
                {QStringLiteral("severity"), QStringLiteral("warn")},
                {QStringLiteral("turnId"), lastTurnId(model)},
            }));
        return;
    }
    if (type == QLatin1String("error") || type == QLatin1String("fatal") ||
        type == QLatin1String("link_error")) {
        closeTurn(model, ev, std::nullopt);
        const QVariant message = ev.value(QStringLiteral("message"));
        const QString text =
            ev.contains(QStringLiteral("message")) && message.isValid() && !message.isNull()
                ? variantString(message)
                : QStringLiteral("本轮以错误结束");
        model.append(makeRow(
            QStringLiteral("note"),
            QVariantMap{
                {QStringLiteral("rowId"), QStringLiteral("err:") + numberToString(eventAt(ev))},
                {QStringLiteral("text"), text},
                {QStringLiteral("severity"), QStringLiteral("error")},
                {QStringLiteral("turnId"), lastTurnId(model)},
            }));
        return;
    }
    if (type == QLatin1String("user")) {
        QVariantMap synth;
        if (ev.contains(QStringLiteral("at")))
            synth.insert(QStringLiteral("at"), ev.value(QStringLiteral("at")));
        openTurn(model, synth, QString());
        const QString quotesJson = ev.value(QStringLiteral("quotesJson")).toString();
        const bool quoted = !parseArrayOrEmpty(quotesJson).isEmpty();
        // 图片引用化（无图事件 → 空串，行快照与现状逐键一致）
        const QString imagesJson =
            registerImagesToRefs(ev.value(QStringLiteral("images")).toList());
        model.append(
            makeRow(quoted ? QStringLiteral("userQuoted") : QStringLiteral("user"),
                    QVariantMap{
                        {QStringLiteral("rowId"), rowIdOr(ev, QStringLiteral("u"))},
                        {QStringLiteral("text"), truthyString(ev.value(QStringLiteral("text")))},
                        {QStringLiteral("metaJson"), quoted ? quotesJson : QString()},
                        {QStringLiteral("imagesJson"), imagesJson},
                        {QStringLiteral("turnId"), lastTurnId(model)},
                    }));
        return;
    }
    if (type == QLatin1String("message_start")) {
        // 新行即本轮末：先让同轮上一条让位（只在它原为 true 时写），再以 turnFinal=true
        // 落模——新行自身零翻转，追加路径至多 1 次 dataChanged。空 turnId（孤儿行，见
        // yieldTurnFinal 注）不属于任何轮，不记末行、不出控件行。
        const QString turnId = lastTurnId(model);
        yieldTurnFinal(model, turnId);
        model.append(makeRow(QStringLiteral("assistant"),
                             QVariantMap{
                                 {QStringLiteral("rowId"), rowIdOr(ev, QStringLiteral("a"))},
                                 {QStringLiteral("streaming"), true},
                                 {QStringLiteral("turnId"), turnId},
                                 {QStringLiteral("turnFinal"), !turnId.isEmpty()},
                             }));
        return;
    }
    if (type == QLatin1String("message")) {
        const bool hasRowSeq =
            ev.contains(QStringLiteral("rowSeq")) && ev.value(QStringLiteral("rowSeq")).isValid();
        const QString seq =
            hasRowSeq ? variantString(ev.value(QStringLiteral("rowSeq"))) : nowString();
        const QVariant messageValue = ev.value(QStringLiteral("message"));
        const bool nested = ev.contains(QStringLiteral("message")) && messageValue.isValid() &&
                            messageValue.typeId() == QMetaType::QVariantMap;
        const QVariantMap message = nested ? messageValue.toMap() : QVariantMap{};
        const QString role = nested ? truthyString(message.value(QStringLiteral("role")))
                                    : truthyString(ev.value(QStringLiteral("role")));
        const QString text = nested ? contentText(message.value(QStringLiteral("content")))
                                    : truthyString(ev.value(QStringLiteral("text")));
        const QString toolName = nested && truthy(message.value(QStringLiteral("toolName")))
                                     ? variantString(message.value(QStringLiteral("toolName")))
                                     : QString();
        if (role == QLatin1String("user")) {
            const QString rowId = QStringLiteral("u") + seq;
            // 回放面图片引用化：content 块数组里的 image 块（纯图消息 text 为空串，
            // 行仍落——气泡/缩略由 QML 侧按 imagesJson 处理）
            const QString imagesJson =
                registerImagesToRefs(imageBlocksOf(message.value(QStringLiteral("content"))));
            model.append(
                makeRow(QStringLiteral("user"),
                        QVariantMap{{QStringLiteral("rowId"), rowId},
                                    {QStringLiteral("text"), text},
                                    {QStringLiteral("imagesJson"), imagesJson},
                                    {QStringLiteral("turnId"), replayUserTurnId(model, rowId)}}));
        } else if (role == QLatin1String("assistant")) {
            // 同 message_start：先让上一条让位，再以 turnFinal 落模（空 turnId 不记）
            const QString turnId = lastTurnId(model);
            yieldTurnFinal(model, turnId);
            model.append(makeRow(QStringLiteral("assistant"),
                                 QVariantMap{{QStringLiteral("rowId"), QStringLiteral("a") + seq},
                                             {QStringLiteral("text"), text},
                                             {QStringLiteral("turnId"), turnId},
                                             {QStringLiteral("turnFinal"), !turnId.isEmpty()}}));
        } else if (role == QLatin1String("toolResult")) {
            const bool isError =
                nested && message.value(QStringLiteral("isError")).typeId() == QMetaType::Bool &&
                message.value(QStringLiteral("isError")).toBool();
            model.append(
                makeRow(QStringLiteral("tool"),
                        QVariantMap{
                            {QStringLiteral("rowId"), QStringLiteral("t") + seq},
                            {QStringLiteral("text"), toolName},
                            {QStringLiteral("toolName"), toolName},
                            {QStringLiteral("toolKind"), toolKindOf(toolName)},
                            {QStringLiteral("toolStatus"),
                             isError ? QStringLiteral("failed") : QStringLiteral("completed")},
                            {QStringLiteral("output"), text},
                            {QStringLiteral("streaming"), false},
                            {QStringLiteral("turnId"), lastTurnId(model)},
                        }));
        }
        return;
    }
    if (type == QLatin1String("message_update") || type == QLatin1String("reasoning_update")) {
        const int idx = draftIndex(model);
        if (idx < 0) return;
        QVariantMap ae;
        const QVariant aeValue = ev.value(QStringLiteral("assistantMessageEvent"));
        if (truthy(aeValue) && aeValue.typeId() == QMetaType::QVariantMap) {
            ae = aeValue.toMap();
        } else if (ev.contains(QStringLiteral("delta")) &&
                   ev.value(QStringLiteral("delta")).isValid()) {
            ae = QVariantMap{
                {QStringLiteral("type"), type == QLatin1String("reasoning_update")
                                             ? QStringLiteral("thinking_delta")
                                             : QStringLiteral("text_delta")},
                {QStringLiteral("delta"), ev.value(QStringLiteral("delta"))},
            };
        }
        const QString aeType = ae.value(QStringLiteral("type")).toString();
        if (aeType == QLatin1String("text_delta")) {
            const QString textDelta = truthyString(ae.value(QStringLiteral("delta")));
            if (!textDelta.isEmpty()) model.appendText(idx, QStringLiteral("text"), textDelta);
            if (truthy(ae.value(QStringLiteral("thinkingDelta")))) {
                const QString thinkingDelta =
                    variantString(ae.value(QStringLiteral("thinkingDelta")));
                if (!thinkingDelta.isEmpty())
                    model.appendText(idx, QStringLiteral("thoughts"), thinkingDelta);
            }
        } else if (aeType == QLatin1String("thinking_delta")) {
            const QString thinkingDelta = truthyString(ae.value(QStringLiteral("delta")));
            if (!thinkingDelta.isEmpty())
                model.appendText(idx, QStringLiteral("thoughts"), thinkingDelta);
        }
        return;
    }
    if (type == QLatin1String("message_end")) {
        const int idx = draftIndex(model);
        if (idx < 0) return;
        model.setRowValue(idx, QStringLiteral("streaming"), false);
        const QVariant entry = ev.value(QStringLiteral("entryId"));
        if (ev.contains(QStringLiteral("entryId")) && entry.isValid() && !entry.isNull() &&
            !variantString(entry).isEmpty())
            model.setRowValue(idx, QStringLiteral("rowId"), variantString(entry));
        return;
    }
    if (type == QLatin1String("tool_execution_start")) {
        const QString name = toolNameFromEvent(ev);
        const QString title = truthyString(ev.value(QStringLiteral("title")));
        const QString display =
            title.isEmpty() ? toolPreview(name, ev.value(QStringLiteral("args"))) : title;
        const int idx = toolIndex(model, ev.value(QStringLiteral("toolCallId")));
        if (idx >= 0) {
            QVariantMap patch{
                {QStringLiteral("toolName"), name},
                {QStringLiteral("toolKind"), toolKindOf(name)},
                {QStringLiteral("toolStatus"), QStringLiteral("in_progress")},
                {QStringLiteral("streaming"), true},
                {QStringLiteral("pendingApproval"), false},
            };
            if (model.rowAt(idx).value(QStringLiteral("text")).toString().isEmpty() &&
                !display.isEmpty())
                patch.insert(QStringLiteral("text"), display);
            model.set(idx, patch);
            return;
        }
        const QVariant toolCallId = ev.value(QStringLiteral("toolCallId"));
        const QString toolId =
            truthy(toolCallId) ? variantString(toolCallId) : QStringLiteral("t") + nowString();
        model.append(
            makeRow(QStringLiteral("tool"),
                    QVariantMap{
                        {QStringLiteral("rowId"), toolId},
                        {QStringLiteral("text"), display},
                        {QStringLiteral("toolName"), name},
                        {QStringLiteral("toolKind"), toolKindOf(name)},
                        {QStringLiteral("toolStatus"), QStringLiteral("in_progress")},
                        {QStringLiteral("streaming"), true},
                        {QStringLiteral("approvalMode"),
                         ev.value(QStringLiteral("approval")).toString() == QLatin1String("ask")
                             ? QStringLiteral("ask")
                             : QString()},
                        {QStringLiteral("turnId"), lastTurnId(model)},
                    }));
        return;
    }
    if (type == QLatin1String("tool_execution_update")) {
        const int idx = toolIndex(model, ev.value(QStringLiteral("toolCallId")));
        if (idx >= 0)
            model.setRowValue(idx, QStringLiteral("output"),
                              model.rowAt(idx).value(QStringLiteral("output")).toString() +
                                  truthyString(ev.value(QStringLiteral("delta"))));
        return;
    }
    if (type == QLatin1String("tool_execution_end")) {
        const int idx = toolIndex(model, ev.value(QStringLiteral("toolCallId")));
        if (idx < 0) return;
        const bool isError = ev.value(QStringLiteral("isError")).typeId() == QMetaType::Bool &&
                             ev.value(QStringLiteral("isError")).toBool();
        const QString status =
            truthy(ev.value(QStringLiteral("status")))
                ? variantString(ev.value(QStringLiteral("status")))
                : (isError ? QStringLiteral("failed") : QStringLiteral("completed"));
        model.setRowValue(idx, QStringLiteral("toolStatus"), status);
        model.setRowValue(idx, QStringLiteral("streaming"), false);
        model.setRowValue(idx, QStringLiteral("pendingApproval"), false);
        const QVariant resultValue = ev.value(QStringLiteral("result"));
        const QVariantMap resultMap =
            resultValue.typeId() == QMetaType::QVariantMap ? resultValue.toMap() : QVariantMap{};
        if (ev.contains(QStringLiteral("output")) && ev.value(QStringLiteral("output")).isValid())
            model.setRowValue(idx, QStringLiteral("output"), ev.value(QStringLiteral("output")));
        else if (resultMap.contains(QStringLiteral("output")) &&
                 resultMap.value(QStringLiteral("output")).isValid())
            model.setRowValue(idx, QStringLiteral("output"),
                              resultMap.value(QStringLiteral("output")));
        if (ev.contains(QStringLiteral("diffText")) &&
            ev.value(QStringLiteral("diffText")).isValid())
            model.setRowValue(idx, QStringLiteral("diffText"),
                              ev.value(QStringLiteral("diffText")));
        const QVariant metaValue = ev.value(QStringLiteral("meta"));
        if (truthy(metaValue))
            model.setRowValue(idx, QStringLiteral("metaJson"), compactJson(metaValue));
        return;
    }
    if (type == QLatin1String("control_request")) {
        if (ev.value(QStringLiteral("kind")).toString() != QLatin1String("permission")) return;
        const QString toolName = truthyString(ev.value(QStringLiteral("tool")));
        const QVariant idValue = ev.value(QStringLiteral("id"));
        const QString id = truthy(idValue) ? variantString(idValue) : QString();
        QVariantMap patch{
            {QStringLiteral("toolName"), toolName},
            {QStringLiteral("toolKind"), toolKindOf(toolName)},
            {QStringLiteral("toolStatus"), QStringLiteral("in_progress")},
            {QStringLiteral("streaming"), true},
            {QStringLiteral("pendingApproval"), true},
            {QStringLiteral("approvalId"), id},
            {QStringLiteral("approvalMode"), QStringLiteral("ask")},
        };
        if (truthy(ev.value(QStringLiteral("summary"))))
            patch.insert(QStringLiteral("text"), ev.value(QStringLiteral("summary")));
        const int idx = toolIndex(model, idValue);
        if (idx >= 0) {
            model.set(idx, patch);
        } else {
            patch.insert(QStringLiteral("rowId"),
                         id.isEmpty() ? QStringLiteral("t") + nowString() : id);
            patch.insert(QStringLiteral("turnId"), lastTurnId(model));
            model.append(makeRow(QStringLiteral("tool"), patch));
        }
        return;
    }
    if (type == QLatin1String("subagent")) {
        const QVariant idValue = ev.value(QStringLiteral("id"));
        const QString id =
            truthy(idValue) ? variantString(idValue) : QStringLiteral("s") + nowString();
        model.append(makeRow(
            QStringLiteral("subagent"),
            QVariantMap{
                {QStringLiteral("rowId"), id},
                {QStringLiteral("text"), truthyString(ev.value(QStringLiteral("name")))},
                {QStringLiteral("childrenJson"),
                 jsonStringifyOr(ev.value(QStringLiteral("children")), QStringLiteral("[]"))},
                {QStringLiteral("toolStatus"),
                 truthy(ev.value(QStringLiteral("status")))
                     ? variantString(ev.value(QStringLiteral("status")))
                     : QStringLiteral("completed")},
                {QStringLiteral("turnId"), lastTurnId(model)},
            }));
        return;
    }
    if (type == QLatin1String("subagent_start")) {
        const QVariant childValue = ev.value(QStringLiteral("childSessionId"));
        const QString childId =
            truthy(childValue) ? variantString(childValue) : QStringLiteral("s") + nowString();
        const int taskIdx = lastToolRowByName(model, QStringLiteral("task"));
        if (taskIdx >= 0) {
            QVariantMap tm = parseObjectOrEmpty(
                model.rowAt(taskIdx).value(QStringLiteral("metaJson")).toString());
            tm.insert(QStringLiteral("subagentId"), childId);
            model.setRowValue(taskIdx, QStringLiteral("metaJson"), compactJson(tm));
        }
        const QString excerpt = truthyString(ev.value(QStringLiteral("promptExcerpt")));
        const QString subagentType = truthyString(ev.value(QStringLiteral("subagentType")));
        model.append(makeRow(
            QStringLiteral("subagent"),
            QVariantMap{
                {QStringLiteral("rowId"), childId},
                {QStringLiteral("text"),
                 !excerpt.isEmpty()
                     ? excerpt
                     : (!subagentType.isEmpty() ? subagentType : QStringLiteral("subagent"))},
                {QStringLiteral("toolName"), subagentType},
                {QStringLiteral("toolStatus"), QStringLiteral("in_progress")},
                {QStringLiteral("childrenJson"), QStringLiteral("[]")},
                {QStringLiteral("metaJson"),
                 taskIdx >= 0 ? compactJson(QVariantMap{
                                    {QStringLiteral("pairToolCallId"),
                                     model.rowAt(taskIdx).value(QStringLiteral("rowId"))}})
                              : QString()},
                {QStringLiteral("turnId"), lastTurnId(model)},
            }));
        return;
    }
    if (type == QLatin1String("subagent_progress")) {
        const int idx = ev.contains(QStringLiteral("childSessionId")) &&
                                ev.value(QStringLiteral("childSessionId")).isValid()
                            ? subagentIndex(model, ev.value(QStringLiteral("childSessionId")))
                            : -1;
        if (idx < 0) return;
        QVariantMap step{
            {QStringLiteral("tools"),
             ev.value(QStringLiteral("tools")).typeId() == QMetaType::QVariantList
                 ? ev.value(QStringLiteral("tools")).toList()
                 : QVariantList{}},
            {QStringLiteral("text"), truthyString(ev.value(QStringLiteral("textExcerpt")))}};
        if (ev.contains(QStringLiteral("turn")))
            step.insert(QStringLiteral("turn"), ev.value(QStringLiteral("turn")));
        appendSubStep(model, idx, step);
        return;
    }
    if (type == QLatin1String("subagent_end")) {
        const int idx = ev.contains(QStringLiteral("childSessionId")) &&
                                ev.value(QStringLiteral("childSessionId")).isValid()
                            ? subagentIndex(model, ev.value(QStringLiteral("childSessionId")))
                            : -1;
        if (idx < 0) return;
        const bool isError = ev.value(QStringLiteral("isError")).typeId() == QMetaType::Bool &&
                             ev.value(QStringLiteral("isError")).toBool();
        model.setRowValue(idx, QStringLiteral("toolStatus"),
                          isError ? QStringLiteral("failed") : QStringLiteral("completed"));
        QVariantMap step{
            {QStringLiteral("tools"), QVariantList{}},
            {QStringLiteral("text"), truthyString(ev.value(QStringLiteral("summary")))},
            {QStringLiteral("final"), true}};
        if (ev.contains(QStringLiteral("turns")))
            step.insert(QStringLiteral("turn"), ev.value(QStringLiteral("turns")));
        appendSubStep(model, idx, step);
        const QVariantMap subRow = model.rowAt(idx);
        const QVariantMap pm =
            parseObjectOrEmpty(subRow.value(QStringLiteral("metaJson")).toString());
        if (pm.contains(QStringLiteral("pairToolCallId"))) {
            const int pi = toolIndex(model, pm.value(QStringLiteral("pairToolCallId")));
            if (pi >= 0) {
                QVariantMap tm = parseObjectOrEmpty(
                    model.rowAt(pi).value(QStringLiteral("metaJson")).toString());
                tm.insert(QStringLiteral("pairSteps"),
                          parseJsonOr(subRow.value(QStringLiteral("childrenJson")).toString(),
                                      QVariantList{}));
                model.setRowValue(pi, QStringLiteral("metaJson"), compactJson(tm));
            }
        }
        return;
    }
    if (type == QLatin1String("workflow")) {
        const QVariant idValue = ev.value(QStringLiteral("id"));
        const QString id =
            truthy(idValue) ? variantString(idValue) : QStringLiteral("w") + nowString();
        model.append(
            makeRow(QStringLiteral("workflow"),
                    QVariantMap{
                        {QStringLiteral("rowId"), id},
                        {QStringLiteral("text"), truthyString(ev.value(QStringLiteral("name")))},
                        {QStringLiteral("childrenJson"),
                         jsonStringifyOr(ev.value(QStringLiteral("nodes")), QStringLiteral("[]"))},
                        {QStringLiteral("turnId"), lastTurnId(model)},
                    }));
        return;
    }
    if (type == QLatin1String("note")) {
        const QVariant idValue = ev.value(QStringLiteral("id"));
        const QString id =
            truthy(idValue) ? variantString(idValue) : QStringLiteral("n") + nowString();
        model.append(
            makeRow(QStringLiteral("note"),
                    QVariantMap{
                        {QStringLiteral("rowId"), id},
                        {QStringLiteral("text"), truthyString(ev.value(QStringLiteral("text")))},
                        {QStringLiteral("severity"),
                         truthy(ev.value(QStringLiteral("severity")))
                             ? variantString(ev.value(QStringLiteral("severity")))
                             : QStringLiteral("info")},
                        {QStringLiteral("turnId"), lastTurnId(model)},
                    }));
        return;
    }
    if (type == QLatin1String("login")) {
        // 登录卡（OpenCode device flow）：一条登录行策略——已有 login 行则就地
        // set（不重复堆叠），否则 append；rowId 固定 "login" 稳定到本会话。
        const QString state = truthyString(ev.value(QStringLiteral("state")));
        const int idx = loginRowIndex(model);
        const QVariantMap prev = idx >= 0 ? model.rowAt(idx) : QVariantMap{};
        QVariantMap patch{{QStringLiteral("loginState"), state}};
        if (state == QLatin1String("form")) {
            QVariantList providers;
            const QVariant providersValue = ev.value(QStringLiteral("providers"));
            if (providersValue.typeId() == QMetaType::QVariantList)
                providers = providersValue.toList();
            patch.insert(QStringLiteral("loginProvider"), QString());
            patch.insert(QStringLiteral("loginProvidersJson"), compactJson(providers));
            patch.insert(QStringLiteral("loginUserCode"), QString());
            patch.insert(QStringLiteral("loginUri"), QString());
            patch.insert(QStringLiteral("loginExpiresAt"), 0.0);
            patch.insert(QStringLiteral("loginEmail"), QString());
            patch.insert(QStringLiteral("loginOrgName"), QString());
            patch.insert(QStringLiteral("loginError"), QString());
        } else if (state == QLatin1String("code")) {
            patch.insert(QStringLiteral("loginProvider"),
                         truthyString(ev.value(QStringLiteral("provider"))));
            patch.insert(QStringLiteral("loginUserCode"),
                         truthyString(ev.value(QStringLiteral("userCode"))));
            patch.insert(QStringLiteral("loginUri"),
                         truthyString(ev.value(QStringLiteral("verificationUri"))));
            patch.insert(QStringLiteral("loginExpiresAt"),
                         ev.value(QStringLiteral("expiresAt")).toDouble());
            patch.insert(QStringLiteral("loginEmail"), QString());
            patch.insert(QStringLiteral("loginOrgName"), QString());
            patch.insert(QStringLiteral("loginError"), QString());
        } else if (state == QLatin1String("success")) {
            patch.insert(QStringLiteral("loginProvider"),
                         truthyString(ev.value(QStringLiteral("provider"))));
            patch.insert(QStringLiteral("loginEmail"),
                         truthyString(ev.value(QStringLiteral("email"))));
            patch.insert(QStringLiteral("loginOrgName"),
                         truthyString(ev.value(QStringLiteral("orgName"))));
            patch.insert(QStringLiteral("loginUserCode"), QString());
            patch.insert(QStringLiteral("loginUri"), QString());
            patch.insert(QStringLiteral("loginExpiresAt"), 0.0);
            patch.insert(QStringLiteral("loginError"), QString());
        } else if (state == QLatin1String("error")) {
            const QString fallbackProvider = prev.value(QStringLiteral("loginProvider")).toString();
            patch.insert(QStringLiteral("loginProvider"),
                         firstNonEmpty(truthyString(ev.value(QStringLiteral("provider"))),
                                       fallbackProvider, QString()));
            const QString error = truthyString(ev.value(QStringLiteral("error")));
            patch.insert(QStringLiteral("loginError"),
                         error.isEmpty() ? QStringLiteral("登录失败") : error);
            patch.insert(QStringLiteral("loginUserCode"), QString());
            patch.insert(QStringLiteral("loginUri"), QString());
            patch.insert(QStringLiteral("loginExpiresAt"), 0.0);
        } else if (state == QLatin1String("expired")) {
            const QString fallbackProvider = prev.value(QStringLiteral("loginProvider")).toString();
            patch.insert(QStringLiteral("loginProvider"),
                         firstNonEmpty(truthyString(ev.value(QStringLiteral("provider"))),
                                       fallbackProvider, QString()));
            const QString error = truthyString(ev.value(QStringLiteral("error")));
            patch.insert(QStringLiteral("loginError"),
                         error.isEmpty() ? QStringLiteral("登录态已失效，请重新登录") : error);
            patch.insert(QStringLiteral("loginUserCode"), QString());
            patch.insert(QStringLiteral("loginUri"), QString());
            patch.insert(QStringLiteral("loginExpiresAt"), 0.0);
        } else if (state == QLatin1String("cancelled")) {
            const QString fallbackProvider = prev.value(QStringLiteral("loginProvider")).toString();
            patch.insert(QStringLiteral("loginProvider"),
                         firstNonEmpty(truthyString(ev.value(QStringLiteral("provider"))),
                                       fallbackProvider, QString()));
            patch.insert(QStringLiteral("loginUserCode"), QString());
            patch.insert(QStringLiteral("loginUri"), QString());
            patch.insert(QStringLiteral("loginExpiresAt"), 0.0);
            patch.insert(QStringLiteral("loginError"), QString());
        }
        if (idx >= 0) {
            model.set(idx, patch);
        } else {
            patch.insert(QStringLiteral("rowId"), QStringLiteral("login"));
            patch.insert(QStringLiteral("turnId"), QString());
            model.append(makeRow(QStringLiteral("login"), patch));
        }
        return;
    }
}

}  // namespace

QObject *TranscriptStore::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<TranscriptStore>();
}

TranscriptStore::TranscriptStore(QObject *parent) : QObject(parent) {}

void TranscriptStore::reduce(QObject *modelObject, const QVariantMap &event) const {
    auto *model = qobject_cast<TranscriptRowModel *>(modelObject);
    if (!model) return;
    reduceEvent(*model, event);
}
