#include "host/SettingsStore.h"

#include "host/AppRegistry.h"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QHash>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonValue>
#include <QQmlEngine>
#include <QSaveFile>
#include <QStandardPaths>

#include <cmath>

namespace steer::host {
namespace {

QString stateRoot()
{
    // 状态根：与 Workspaces/PiSessionLink 的 stateRoot() 同源
    //（STEER_STATE_ROOT，缺省 ~/.steer）
    QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty()) {
        root = QDir(QStandardPaths::writableLocation(QStandardPaths::HomeLocation))
                   .filePath(".steer");
    }
    return root;
}

// 读宽容（pi-harness/src/settings.ts readRawSettings 同款契约）：文件缺失、
// 坏 JSON、根不是对象一律当空对象——手工编辑也算合理输入，绝不阻止读写
QJsonObject readRaw(const QString &path)
{
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly))
        return {};
    QJsonParseError err {};
    const QJsonDocument doc = QJsonDocument::fromJson(file.readAll(), &err);
    if (err.error != QJsonParseError::NoError) {
        qWarning() << "SettingsStore:" << path << "JSON 解析失败（" << err.errorString()
                   << "），按空对象处理（读者宽容契约）";
        return {};
    }
    if (!doc.isObject())
        return {};
    return doc.object();
}

// 事务性写出（Workspaces::writeJson 同款纪律）：临时文件写全再原子换名，
// 崩溃不留半截——读侧虽然宽容，半截文件对用户仍是整份设置的丢失
bool writeRaw(const QString &path, const QJsonObject &obj)
{
    QDir().mkpath(QFileInfo(path).absolutePath());
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate))
        return false;
    file.write(QJsonDocument(obj).toJson(QJsonDocument::Compact));
    return file.commit();
}

// appId 的全部声明字段（跨该应用各分区，声明序）。无声明 → 空列表
QVariantList fieldsForApp(const QVariantList &sections, const QString &appId)
{
    QVariantList fields;
    for (const auto &s : sections) {
        const QVariantMap section = s.toMap();
        if (section.value(QStringLiteral("appId")).toString() == appId)
            fields.append(section.value(QStringLiteral("fields")).toList());
    }
    return fields;
}

// enum/string-set 的声明值域（configure 期 TypeBox 已保证这两类必填
// enumValues；运行时兜底空值域 = 全拒，fail-closed）
QStringList enumDomain(const QVariantMap &field)
{
    QStringList domain;
    for (const auto &e : field.value(QStringLiteral("enumValues")).toList())
        domain << e.toMap().value(QStringLiteral("value")).toString();
    return domain;
}

// 按 schema 校验单值（读写共用同一口径）：type 严格匹配（不做隐式转换，
// "5"/1 这类跨类型值拒绝）、enum/string-set 元素落 enumValues 值域、
// number 落 min/max（声明了才查，闭区间）。get 对不合现值回落 default，
// 与 pi-harness 忽略坏字段同一解释口径
bool validFieldValue(const QVariantMap &field, const QVariant &value)
{
    const QString type = field.value(QStringLiteral("type")).toString();
    if (type == QLatin1String("boolean"))
        return value.typeId() == QMetaType::Bool;
    if (type == QLatin1String("string"))
        return value.typeId() == QMetaType::QString;
    if (type == QLatin1String("number")) {
        switch (value.typeId()) {
        case QMetaType::Int:
        case QMetaType::UInt:
        case QMetaType::LongLong:
        case QMetaType::ULongLong:
        case QMetaType::Double:
        case QMetaType::Float:
            break;
        default:
            return false;
        }
        const double d = value.toDouble();
        if (!std::isfinite(d))
            return false;
        const QVariant min = field.value(QStringLiteral("min"));
        const QVariant max = field.value(QStringLiteral("max"));
        if (min.isValid() && !min.isNull() && d < min.toDouble())
            return false;
        if (max.isValid() && !max.isNull() && d > max.toDouble())
            return false;
        return true;
    }
    if (type == QLatin1String("enum")) {
        return value.typeId() == QMetaType::QString
            && enumDomain(field).contains(value.toString());
    }
    if (type == QLatin1String("string-set")) {
        if (value.typeId() != QMetaType::QVariantList)
            return false;
        const QStringList domain = enumDomain(field);
        const QVariantList list = value.toList();
        for (const auto &e : list) {
            if (e.typeId() != QMetaType::QString || !domain.contains(e.toString()))
                return false;
        }
        return true;
    }
    // 未知 type（configure 期校验后不应出现）：兜底拒绝
    return false;
}

} // namespace

// 带默认构造的 QML_SINGLETON，引擎不经过 create() 直接实例化（与引擎自身
// 行为一致）；C++ 侧取单例须向 QML 引擎要，不要 new 第二份（AppRegistry 同款）
QObject *SettingsStore::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine)
{
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return new SettingsStore();
}

SettingsStore::SettingsStore(QObject *parent)
    : QObject(parent)
    , m_root(stateRoot())
{
}

SettingsStore::SettingsStore(const QVariantList &sections, const QString &stateRoot, QObject *parent)
    : QObject(parent)
    , m_sections(sections)
    , m_explicitSchema(true)
    , m_root(stateRoot)
{
}

QVariantList SettingsStore::sections() const
{
    if (m_explicitSchema)
        return m_sections;
    // 引擎 AppRegistry 单例懒取（PiSessionBridge::ensureLink 同款纪律）：
    // 构造时 qmlEngine(this) 尚不可用，首次读写时才向引擎要同一份注册表
    if (!m_registry && qmlEngine(this)) {
        m_registry = qmlEngine(this)->singletonInstance<AppRegistry *>(
            QStringLiteral("Steer"), QStringLiteral("AppRegistry"));
    }
    return m_registry ? m_registry->settingsSections() : QVariantList {};
}

QString SettingsStore::filePath() const
{
    return QDir(m_root).filePath(QStringLiteral("settings.json"));
}

QVariantMap SettingsStore::get(const QString &appId) const
{
    const QVariantList fields = fieldsForApp(sections(), appId);
    if (fields.isEmpty())
        return {};
    const QJsonObject raw = readRaw(filePath());
    // 分区现值：topLevel 字段从根键读，其余从 <appId>.<key> 读。
    // raw[appId] 非对象时 toObject() 给空对象（宽容，不抛）
    const QJsonObject section = raw.value(appId).toObject();
    QVariantMap out;
    for (const auto &f : fields) {
        const QVariantMap field = f.toMap();
        const QString key = field.value(QStringLiteral("key")).toString();
        const QJsonValue stored = field.value(QStringLiteral("topLevel")).toBool()
            ? raw.value(key)
            : section.value(key);
        const QVariant value = stored.toVariant();
        out.insert(key, validFieldValue(field, value) ? value : field.value(QStringLiteral("default")));
    }
    return out;
}

bool SettingsStore::set(const QString &appId, const QVariantMap &patch)
{
    const QVariantList fields = fieldsForApp(sections(), appId);
    if (fields.isEmpty())
        return false; // 无 schema 不写（无分区声明的 appId 拒绝）

    QHash<QString, QVariantMap> byKey;
    for (const auto &f : fields) {
        const QVariantMap field = f.toMap();
        byKey.insert(field.value(QStringLiteral("key")).toString(), field);
    }
    // 先整体校验再落盘（原子性：要么全合法要么整体拒绝，无半截提交）；
    // 未声明键拒绝——防笔误把垃圾键写进共享契约
    for (auto it = patch.constBegin(); it != patch.constEnd(); ++it) {
        const auto decl = byKey.constFind(it.key());
        if (decl == byKey.constEnd()) {
            qWarning() << "SettingsStore: 应用" << appId << "未声明字段" << it.key() << "，拒绝写入";
            return false;
        }
        if (!validFieldValue(decl.value(), it.value())) {
            qWarning() << "SettingsStore: 应用" << appId << "字段" << it.key()
                       << "值不合 schema（type/值域/min-max），拒绝写入";
            return false;
        }
    }

    // read-modify-write：未知键（顶层与分区内）原样保留——手工编辑与其他
    // 写者遗留是合理输入（settings.ts 头注同款宽容）
    QJsonObject raw = readRaw(filePath());
    QJsonObject section = raw.value(appId).toObject();
    bool sectionTouched = false;
    for (auto it = patch.constBegin(); it != patch.constEnd(); ++it) {
        const QJsonValue value = QJsonValue::fromVariant(it.value());
        if (byKey.value(it.key()).value(QStringLiteral("topLevel")).toBool()) {
            // topLevel 提升：写根键（读者只认顶层，错位静默失效，§5.5）
            raw.insert(it.key(), value);
        } else {
            section.insert(it.key(), value);
            sectionTouched = true;
        }
    }
    // 只在真写了分区字段时回插分区对象：纯 topLevel 写入不凭空造 <appId> 键，
    // 既有分区（含未知键）原样保留
    if (sectionTouched)
        raw.insert(appId, section);

    if (!writeRaw(filePath(), raw)) {
        qWarning() << "SettingsStore: 写入" << filePath() << "失败";
        return false;
    }
    emit settingsChanged(appId);
    return true;
}

} // namespace steer::host