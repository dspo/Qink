#include "host/SheetExposure.h"

#include <QDebug>
#include <QJsonDocument>
#include <QSet>
#include <QVariantList>
#include <utility>

namespace {

constexpr int kMaxApiMethods = 64;
constexpr int kMaxMethodNameChars = 64;
constexpr int kMaxSummaryChars = 200;
constexpr int kMaxDescriptionChars = 2000;
constexpr int kMaxGuideChars = 8000;
constexpr int kMaxStatusSummaryChars = 200;
constexpr int kMaxStatusDataBytes = 4096;
constexpr int kMaxSchemaBytes = 16384;
constexpr int kMaxExamples = 4;
constexpr int kMaxExampleBytes = 4096;

QString clampText(const QString &value, int maxChars) {
    return value.size() <= maxChars ? value : value.left(maxChars);
}

int nonNegativeInt(const QVariant &value, int fallback) {
    const int parsed = value.toInt();
    return parsed > 0 ? parsed : fallback;
}

int jsonBytes(const QVariant &value) {
    return static_cast<int>(
        QJsonDocument::fromVariant(value).toJson(QJsonDocument::Compact).size());
}

QVariantMap sanitizeMethod(const QVariantMap &raw) {
    const QString name =
        clampText(raw.value(QStringLiteral("name")).toString().trimmed(), kMaxMethodNameChars);
    if (name.isEmpty()) return {};
    QVariantMap out;
    out.insert(QStringLiteral("name"), name);
    out.insert(QStringLiteral("summary"),
               clampText(raw.value(QStringLiteral("summary")).toString(), kMaxSummaryChars));
    if (raw.contains(QStringLiteral("description"))) {
        out.insert(
            QStringLiteral("description"),
            clampText(raw.value(QStringLiteral("description")).toString(), kMaxDescriptionChars));
    }
    const auto boundedSchema = [](const QVariant &value) -> QVariant {
        if (!value.isValid()) return QVariantMap{};
        return jsonBytes(value) <= kMaxSchemaBytes ? value : QVariant(QVariantMap{});
    };
    out.insert(QStringLiteral("paramsSchema"),
               boundedSchema(raw.value(QStringLiteral("paramsSchema"))));
    out.insert(QStringLiteral("resultSchema"),
               boundedSchema(raw.value(QStringLiteral("resultSchema"))));

    const QString sideEffect = raw.value(QStringLiteral("sideEffect")).toString();
    out.insert(QStringLiteral("sideEffect"),
               sideEffect == QLatin1String("local") || sideEffect == QLatin1String("external")
                   ? sideEffect
                   : QStringLiteral("none"));
    const QString risk = raw.value(QStringLiteral("risk")).toString();
    out.insert(QStringLiteral("risk"),
               risk == QLatin1String("write") || risk == QLatin1String("dangerous")
                   ? risk
                   : QStringLiteral("read"));

    const QVariantList rawExamples = raw.value(QStringLiteral("examples")).toList();
    QVariantList examples;
    for (const QVariant &example : rawExamples) {
        if (examples.size() >= kMaxExamples) break;
        if (jsonBytes(example) <= kMaxExampleBytes) examples.append(example);
    }
    if (!examples.isEmpty()) out.insert(QStringLiteral("examples"), examples);
    return out;
}

}  // namespace

SheetExposure::SheetExposure(QObject *parent) : QObject(parent) {}

SheetExposure::SheetExposure(QString sheetId, QObject *parent)
    : QObject(parent), m_sheetId(std::move(sheetId)) {}

void SheetExposure::setAvailable(bool available) {
    if (m_available == available) return;
    m_available = available;
    emit availableChanged();
}

void SheetExposure::shutdown() { setAvailable(false); }

void SheetExposure::declareApi(const QVariantMap &declaration) { applyDeclaration(declaration); }

void SheetExposure::applyDeclaration(const QVariantMap &declaration) {
    const QVariantMap api = declaration.value(QStringLiteral("api")).toMap();
    if (api.isEmpty()) {
        qWarning() << "SheetExposure::declareApi: missing api object for" << m_sheetId;
        return;
    }
    const QString name =
        clampText(api.value(QStringLiteral("name")).toString().trimmed(), kMaxMethodNameChars);
    const QString version =
        clampText(api.value(QStringLiteral("version")).toString().trimmed(), kMaxMethodNameChars);
    if (name.isEmpty() || version.isEmpty()) {
        qWarning() << "SheetExposure::declareApi: empty api name/version for" << m_sheetId;
        return;
    }

    QVariantMap normalizedApi;
    normalizedApi.insert(QStringLiteral("name"), name);
    normalizedApi.insert(QStringLiteral("version"), version);
    normalizedApi.insert(QStringLiteral("revision"),
                         nonNegativeInt(api.value(QStringLiteral("revision")), m_apiRevision + 1));
    normalizedApi.insert(
        QStringLiteral("summary"),
        clampText(api.value(QStringLiteral("summary")).toString(), kMaxSummaryChars));
    if (api.contains(QStringLiteral("guide"))) {
        normalizedApi.insert(
            QStringLiteral("guide"),
            clampText(api.value(QStringLiteral("guide")).toString(), kMaxGuideChars));
    }

    QVariantList methods;
    QSet<QString> seenNames;
    const QVariantList rawMethods = api.value(QStringLiteral("methods")).toList();
    for (const QVariant &item : rawMethods) {
        if (methods.size() >= kMaxApiMethods) break;
        const QVariantMap method = sanitizeMethod(item.toMap());
        if (method.isEmpty()) continue;
        const QString methodName = method.value(QStringLiteral("name")).toString();
        if (seenNames.contains(methodName)) continue;
        seenNames.insert(methodName);
        methods.append(method);
    }
    normalizedApi.insert(QStringLiteral("methods"), methods);
    m_apiRevision = normalizedApi.value(QStringLiteral("revision")).toInt();
    m_declaration = QVariantMap{
        {QStringLiteral("protocol"), 1},
        {QStringLiteral("api"), normalizedApi},
    };
    emit declarationChanged();
    if (declaration.contains(QStringLiteral("status")))
        applyStatus(declaration.value(QStringLiteral("status")).toMap());
}

void SheetExposure::reportStatus(const QVariantMap &status) { applyStatus(status); }

void SheetExposure::applyStatus(const QVariantMap &status) {
    QVariantMap normalized;
    const int revision =
        nonNegativeInt(status.value(QStringLiteral("revision")), m_statusRevision + 1);
    normalized.insert(QStringLiteral("revision"), revision);
    normalized.insert(
        QStringLiteral("summary"),
        clampText(status.value(QStringLiteral("summary")).toString(), kMaxStatusSummaryChars));
    if (status.contains(QStringLiteral("data"))) {
        const QVariant data = status.value(QStringLiteral("data"));
        if (jsonBytes(data) <= kMaxStatusDataBytes)
            normalized.insert(QStringLiteral("data"), data);
        else
            normalized.insert(QStringLiteral("data"),
                              QVariantMap{{QStringLiteral("truncated"), true}});
    }
    m_statusRevision = revision;
    m_status = normalized;
    emit statusChanged();
}

void SheetExposure::respond(const QString &requestId, const QVariantMap &result) {
    emit responseReady(requestId, result);
}

void SheetExposure::dispatchInvoke(const QString &requestId, const QString &method,
                                   const QVariantMap &params) {
    emit invokeRequested(requestId, method, params);
}

QVariantMap SheetExposure::methodDeclaration(const QString &method) const {
    const QVariantMap api = m_declaration.value(QStringLiteral("api")).toMap();
    const QVariantList methods = api.value(QStringLiteral("methods")).toList();
    for (const QVariant &item : methods) {
        const QVariantMap entry = item.toMap();
        if (entry.value(QStringLiteral("name")).toString() == method) return entry;
    }
    return {};
}

bool SheetExposure::hasMethod(const QString &method) const {
    return !methodDeclaration(method).isEmpty();
}
