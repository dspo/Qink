#include "host/AppRegistry.h"

#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSet>
#include <cmath>

#include "boundary/qt_ownership.h"

namespace steer::host {
namespace {

// —— 运行时 fail-safe 校验（深度校验在 configure 期 TypeBox 已做，这里只兜
// 「缺必填/类型错」：单份应用非法即禁用，不拖垮外壳）——

bool isNonEmptyString(const QJsonValue &v) { return v.isString() && !v.toString().isEmpty(); }

bool isOneOf(const QJsonValue &v, const QStringList &allowed) {
    return v.isString() && allowed.contains(v.toString());
}

// JSON 数字一律 double；整数值校验（schema 的 Type.Integer）
bool isIntegral(const QJsonValue &v, bool nonNegative) {
    if (!v.isDouble()) return false;
    const double d = v.toDouble();
    return std::floor(d) == d && (!nonNegative || d >= 0);
}

// 可选字符串字段：缺省合法，present 必须是 string（null 也算类型错）
bool optionalString(const QJsonValue &v) { return v.isUndefined() || v.isString(); }

// 可选字符串数组字段：缺省合法，present 必须是 string 数组（元素 null/数字都算类型错）
bool optionalStringArray(const QJsonValue &v) {
    if (v.isUndefined()) return true;
    if (!v.isArray()) return false;
    for (const auto &e : v.toArray()) {
        if (!e.isString()) return false;
    }
    return true;
}

// sidecar 旁件声明（随包 wasm / 技能目录，相对 distDir）：缺省合法；present 必须是对象，
// files/dirs 为可选字符串数组。打包脚本按此拷贝（script/bundle/macho.ts placeSidecar），
// 形状错了拷贝就会拿错路径——与 binary 一样按 fail-safe 禁用
bool validSidecarBundle(const QJsonValue &v) {
    if (v.isUndefined()) return true;
    if (!v.isObject()) return false;
    const QJsonObject b = v.toObject();
    return optionalStringArray(b.value(QLatin1String("files"))) &&
           optionalStringArray(b.value(QLatin1String("dirs")));
}

bool validSurface(const QJsonObject &s, QString *reason) {
    if (!isNonEmptyString(s.value(QLatin1String("kind")))) {
        *reason = QStringLiteral("surface kind missing or not a string");
        return false;
    }
    if (!isOneOf(s.value(QLatin1String("hosting")),
                 {QStringLiteral("qml"), QStringLiteral("web"), QStringLiteral("web-app")})) {
        *reason = QStringLiteral("surface hosting invalid");
        return false;
    }
    if (!isOneOf(s.value(QLatin1String("restore")),
                 {QStringLiteral("auto"), QStringLiteral("manual"), QStringLiteral("never")})) {
        *reason = QStringLiteral("surface restore invalid");
        return false;
    }
    if (!isOneOf(s.value(QLatin1String("termination")),
                 {QStringLiteral("immediate"), QStringLiteral("graceful")})) {
        *reason = QStringLiteral("surface termination invalid");
        return false;
    }
    if (!isIntegral(s.value(QLatin1String("graceMs")), true)) {
        *reason = QStringLiteral("surface graceMs missing or not a non-negative integer");
        return false;
    }
    if (!optionalString(s.value(QLatin1String("title"))) ||
        !optionalString(s.value(QLatin1String("glyph")))) {
        *reason = QStringLiteral("surface title/glyph not a string");
        return false;
    }
    // 只读旗标：缺省合法，present 必须是 bool（与 TypeBox 的 Optional(Boolean) 同口径）
    const QJsonValue readOnly = s.value(QLatin1String("readOnly"));
    if (!readOnly.isUndefined() && !readOnly.isBool()) {
        *reason = QStringLiteral("surface readOnly not a bool");
        return false;
    }
    return true;
}

// web app 入口声明：可缺省（没有 web-app surface 的应用不声明）；present 必须是
// { entry: 非空 string }——空串没有可加载的页面，与 TypeBox 的 minLength(1) 同口径
bool validWebApp(const QJsonValue &v) {
    if (v.isUndefined()) return true;
    if (!v.isObject()) return false;
    return isNonEmptyString(v.toObject().value(QLatin1String("entry")));
}

bool validApp(const QJsonObject &a, QString *reason) {
    const QJsonValue schemaVersion = a.value(QLatin1String("schemaVersion"));
    if (!schemaVersion.isDouble() || schemaVersion.toDouble() != 1) {
        *reason = QStringLiteral("schemaVersion must be 1");
        return false;
    }
    if (!isNonEmptyString(a.value(QLatin1String("id")))) {
        *reason = QStringLiteral("id missing or not a string");
        return false;
    }
    if (!a.value(QLatin1String("version")).isString()) {
        *reason = QStringLiteral("version missing or not a string");
        return false;
    }
    const QJsonValue surfaces = a.value(QLatin1String("surfaces"));
    if (!surfaces.isArray()) {
        *reason = QStringLiteral("surfaces missing or not an array");
        return false;
    }
    for (const auto &s : surfaces.toArray()) {
        if (!s.isObject() || !validSurface(s.toObject(), reason)) return false;
    }
    // webApp 入口：缺省合法；present 必须是 entry 非空的对象（WebAppSheet 据此取 url）
    if (!validWebApp(a.value(QLatin1String("webApp")))) {
        *reason = QStringLiteral("webApp not an object with a non-empty entry");
        return false;
    }
    const QJsonValue capabilities = a.value(QLatin1String("capabilities"));
    if (!capabilities.isArray()) {
        *reason = QStringLiteral("capabilities missing or not an array");
        return false;
    }
    for (const auto &c : capabilities.toArray()) {
        if (!c.isString()) {
            *reason = QStringLiteral("capabilities entry not a string");
            return false;
        }
    }
    // runtime 可缺省（monitor：纯消费方）；present 必须是合法声明对象
    const QJsonValue runtime = a.value(QLatin1String("runtime"));
    if (!runtime.isUndefined()) {
        if (!runtime.isObject()) {
            *reason = QStringLiteral("runtime not an object");
            return false;
        }
        const QJsonObject r = runtime.toObject();
        const QString type = r.value(QLatin1String("type")).toString();
        if (type == QLatin1String("sidecar")) {
            if (!isNonEmptyString(r.value(QLatin1String("binary"))) ||
                !isNonEmptyString(r.value(QLatin1String("distDir"))) ||
                !isNonEmptyString(r.value(QLatin1String("envOverride"))) ||
                !isIntegral(r.value(QLatin1String("protocolVersion")), false)) {
                *reason = QStringLiteral(
                    "sidecar runtime missing binary/distDir/envOverride/protocolVersion");
                return false;
            }
            if (!optionalString(r.value(QLatin1String("controlRoute")))) {
                *reason = QStringLiteral("sidecar controlRoute not a string");
                return false;
            }
            const QJsonValue loginShellEnv = r.value(QLatin1String("loginShellEnv"));
            if (!loginShellEnv.isUndefined() && !loginShellEnv.isBool()) {
                *reason = QStringLiteral("sidecar loginShellEnv not a bool");
                return false;
            }
            // 单实例（宿主监管）/ 多实例（前端 spawn）两种模型的所有权与退出语义截然不同，
            // 没有安全缺省：缺 singleton 与类型错同样禁用（与 TypeBox 必填一致）
            if (!r.value(QLatin1String("singleton")).isBool()) {
                *reason = QStringLiteral("sidecar runtime missing singleton or not a bool");
                return false;
            }
            // 分帧词汇表与 TypeBox 的 framing 字面量并集同步（docs/subapp-framework.md §5.2）
            const QJsonValue framing = r.value(QLatin1String("framing"));
            if (!framing.isUndefined() &&
                !isOneOf(framing, {QStringLiteral("newline"), QStringLiteral("length-prefix")})) {
                *reason = QStringLiteral("sidecar framing invalid");
                return false;
            }
            const QJsonValue devOnly = r.value(QLatin1String("devOnly"));
            if (!devOnly.isUndefined() && !devOnly.isBool()) {
                *reason = QStringLiteral("sidecar devOnly not a bool");
                return false;
            }
            if (!validSidecarBundle(r.value(QLatin1String("bundle")))) {
                *reason =
                    QStringLiteral("sidecar bundle not an object with string-array files/dirs");
                return false;
            }
        } else if (type == QLatin1String("in-process-engine")) {
            if (!isNonEmptyString(r.value(QLatin1String("engine")))) {
                *reason = QStringLiteral("in-process-engine runtime missing engine");
                return false;
            }
        } else if (type != QLatin1String("native") && type != QLatin1String("webengine")) {
            *reason = QStringLiteral("runtime type invalid");
            return false;
        }
    }
    // settings 可缺省；present 必须是 sections/fields 形状（§10.1）
    const QJsonValue settings = a.value(QLatin1String("settings"));
    if (!settings.isUndefined()) {
        if (!settings.isObject()) {
            *reason = QStringLiteral("settings not an object");
            return false;
        }
        const QJsonValue sections = settings.toObject().value(QLatin1String("sections"));
        if (!sections.isArray()) {
            *reason = QStringLiteral("settings.sections missing or not an array");
            return false;
        }
        for (const auto &sec : sections.toArray()) {
            if (!sec.isObject()) {
                *reason = QStringLiteral("settings section not an object");
                return false;
            }
            const QJsonObject so = sec.toObject();
            if (!isNonEmptyString(so.value(QLatin1String("id"))) ||
                !so.value(QLatin1String("title")).isString() ||
                !so.value(QLatin1String("fields")).isArray()) {
                *reason = QStringLiteral("settings section missing id/title/fields");
                return false;
            }
        }
    }
    // metrics 可缺省；present 必须是声明数组（§9.1）
    const QJsonValue metrics = a.value(QLatin1String("metrics"));
    if (!metrics.isUndefined()) {
        if (!metrics.isArray()) {
            *reason = QStringLiteral("metrics not an array");
            return false;
        }
        for (const auto &m : metrics.toArray()) {
            if (!m.isObject()) {
                *reason = QStringLiteral("metric decl not an object");
                return false;
            }
            const QJsonObject mo = m.toObject();
            if (!isNonEmptyString(mo.value(QLatin1String("name"))) ||
                !isOneOf(mo.value(QLatin1String("kind")),
                         {QStringLiteral("gauge"), QStringLiteral("counter")}) ||
                !mo.value(QLatin1String("help")).isString()) {
                *reason = QStringLiteral("metric decl missing name/kind/help");
                return false;
            }
        }
    }
    return true;
}

}  // namespace

ManifestData parseManifests(const QByteArray &json) {
    ManifestData data;
    QJsonParseError err{};
    const QJsonDocument doc = QJsonDocument::fromJson(json, &err);
    if (err.error != QJsonParseError::NoError || !doc.isObject()) {
        qWarning() << "AppRegistry: manifests.json 整体解析失败（" << err.errorString()
                   << "），注册表为空，全部 kind 走兜底";
        return data;
    }
    const QJsonObject top = doc.object();
    const QJsonValue schemaVersion = top.value(QLatin1String("schemaVersion"));
    if (!schemaVersion.isDouble() || schemaVersion.toDouble() != 1) {
        qWarning()
            << "AppRegistry: manifests.json schemaVersion 非 1，注册表为空，全部 kind 走兜底";
        return data;
    }
    const QJsonValue apps = top.value(QLatin1String("apps"));
    if (!apps.isArray()) {
        qWarning() << "AppRegistry: manifests.json apps 非数组，注册表为空，全部 kind 走兜底";
        return data;
    }
    for (const auto &av : apps.toArray()) {
        if (!av.isObject()) {
            qWarning() << "AppRegistry: app 条目非对象，禁用";
            continue;
        }
        const QJsonObject a = av.toObject();
        const QString appId = a.value(QLatin1String("id")).toString();
        QString reason;
        if (!validApp(a, &reason)) {
            qWarning() << "AppRegistry: 应用" << appId << "manifest 非法（" << reason << "），禁用";
            continue;
        }
        // kind 全局唯一（configure 期 gen 脚本已校验；运行时撞名 → 禁用该应用，
        // 先到先得，不让后到者悄悄盖掉先注册者的 spec）
        bool clash = false;
        QSet<QString> ownKinds;
        for (const auto &s : a.value(QLatin1String("surfaces")).toArray()) {
            const QString kind = s.toObject().value(QLatin1String("kind")).toString();
            if (data.surfaceByKind.contains(kind) || ownKinds.contains(kind)) {
                clash = true;
                break;
            }
            ownKinds.insert(kind);
        }
        if (clash) {
            qWarning() << "AppRegistry: 应用" << appId << "surface kind 撞名，禁用";
            continue;
        }
        data.apps.append(a.toVariantMap());
        for (const auto &s : a.value(QLatin1String("surfaces")).toArray()) {
            const QJsonObject surface = s.toObject();
            QVariantMap spec = surface.toVariantMap();
            spec.insert(QStringLiteral("appId"), appId);
            data.surfaceByKind.insert(surface.value(QLatin1String("kind")).toString(), spec);
        }
        const QJsonValue settings = a.value(QLatin1String("settings"));
        if (settings.isObject()) {
            for (const auto &sec : settings.toObject().value(QLatin1String("sections")).toArray()) {
                QVariantMap section = sec.toObject().toVariantMap();
                section.insert(QStringLiteral("appId"), appId);
                data.settingsSections.append(section);
            }
        }
    }
    return data;
}

// 带默认构造的 QML_SINGLETON，引擎不经过 create() 直接实例化（与引擎自身
// 行为一致）；C++ 侧取单例须向 QML 引擎要，不要 new 第二份（QML 单例通例）
QObject *AppRegistry::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<AppRegistry>();
}

AppRegistry::AppRegistry(QObject *parent) : QObject(parent) {
    // 开发态入口的门：只在 STEER_DEV_MENU=1 时开（与 STEER_PI_NO_LOGIN_ENV=1 同款
    // 「=1 才算」语义，误设为空串/其他值不生效）。release 用户不会设它，菜单不现
    m_devMenu = qEnvironmentVariableIntValue("STEER_DEV_MENU") == 1;
    // 「:/前缀/路径」形态最稳（qrc:/// 在个别线程/时机探测失败过，
    // MermaidService::readQrcText 同款纪律）：同一份 qrc 资源
    QFile f(QStringLiteral(":/steer/apps/manifests.json"));
    if (!f.open(QIODevice::ReadOnly)) {
        qWarning()
            << "AppRegistry: qrc:/steer/apps/manifests.json 缺失，注册表为空，全部 kind 走兜底";
        return;
    }
    m_data = parseManifests(f.readAll());
}

QVariantMap AppRegistry::surfaceSpec(const QString &kind) const {
    const auto it = m_data.surfaceByKind.constFind(kind);
    if (it != m_data.surfaceByKind.constEnd()) return it.value();
    // 未知 kind 兜底：与现 SheetRegistry.qml default 分支逐字一致。title/glyph
    // 不在此兜底——静态标题字形表归 ShellStore（kindSpecs），读侧只管承载语义
    return QVariantMap{
        {QStringLiteral("kind"), kind},
        {QStringLiteral("hosting"), QStringLiteral("qml")},
        {QStringLiteral("restore"), QStringLiteral("manual")},
        {QStringLiteral("termination"), QStringLiteral("immediate")},
        {QStringLiteral("graceMs"), 0},
    };
}

QVariantMap AppRegistry::app(const QString &appId) const {
    for (const auto &a : m_data.apps) {
        const QVariantMap map = a.toMap();
        if (map.value(QStringLiteral("id")).toString() == appId) return map;
    }
    return {};
}

QVariantList AppRegistry::apps() const { return m_data.apps; }

// Host-level appearance section: the schema authority SettingsStore validates
// writes against (appId "host"). Source strings live here; SettingsWindow maps
// them through qsTr for display. Not part of parseManifests — the host is not
// a manifest app.
static QVariantMap hostAppearanceSection() {
    const struct {
        const char *value;
        const char *label;
    } modes[] = {
        {"light", "浅色"},
        {"dark", "深色"},
        {"system", "跟随系统"},
    };
    QVariantList enumValues;
    for (const auto &mode : modes) {
        QVariantMap entry;
        entry.insert(QStringLiteral("value"), QString::fromUtf8(mode.value));
        entry.insert(QStringLiteral("label"), QString::fromUtf8(mode.label));
        enumValues.append(entry);
    }
    QVariantMap field;
    field.insert(QStringLiteral("key"), QStringLiteral("appearance"));
    field.insert(QStringLiteral("type"), QStringLiteral("enum"));
    field.insert(QStringLiteral("label"), QString::fromUtf8("配色方案"));
    field.insert(QStringLiteral("description"),
                 QString::fromUtf8("跟随系统时按操作系统外观自动切换"));
    field.insert(QStringLiteral("default"), QStringLiteral("system"));
    field.insert(QStringLiteral("enumValues"), enumValues);

    QVariantMap section;
    section.insert(QStringLiteral("appId"), QStringLiteral("host"));
    section.insert(QStringLiteral("id"), QStringLiteral("appearance"));
    section.insert(QStringLiteral("title"), QString::fromUtf8("外观"));
    section.insert(QStringLiteral("fields"), QVariantList{field});
    return section;
}

QVariantList AppRegistry::settingsSections() const {
    // Host appearance precedes the app sections (host-first window ordering).
    QVariantList out;
    out.append(hostAppearanceSection());
    out += m_data.settingsSections;
    return out;
}

QVariantList AppRegistry::metricDecls(const QString &appId) const {
    return app(appId).value(QStringLiteral("metrics")).toList();
}

// devSurfaces 的纯过滤（headless 测试直驱，与 parseManifests 同款抽法）：
// qrc 不可运行时注入，正例由合成 manifest 驱动（app_registry_test §4）
QVariantList devSurfaces(const ManifestData &data) {
    // runtime.devOnly === true 的应用：每个 surface 一条，字段取 surface 自身
    // （kind/hosting/title/glyph 原样，可选字段缺席时不凭空出现）+ 归属 appId。
    // 遍历 data.apps 即 manifest 声明序；非法应用已在 parseManifests 禁用，
    // 不会出现在这里（fail-safe：坏声明不进菜单）
    QVariantList out;
    for (const QVariant &entry : data.apps) {
        const QVariantMap app = entry.toMap();
        const QVariantMap runtime = app.value(QStringLiteral("runtime")).toMap();
        if (runtime.value(QStringLiteral("devOnly")).toBool() != true) continue;
        const QString appId = app.value(QStringLiteral("id")).toString();
        for (const QVariant &s : app.value(QStringLiteral("surfaces")).toList()) {
            const QVariantMap surface = s.toMap();
            QVariantMap item;
            item.insert(QStringLiteral("appId"), appId);
            item.insert(QStringLiteral("kind"), surface.value(QStringLiteral("kind")).toString());
            if (surface.contains(QStringLiteral("title")))
                item.insert(QStringLiteral("title"), surface.value(QStringLiteral("title")));
            if (surface.contains(QStringLiteral("glyph")))
                item.insert(QStringLiteral("glyph"), surface.value(QStringLiteral("glyph")));
            item.insert(QStringLiteral("hosting"),
                        surface.value(QStringLiteral("hosting")).toString());
            out.append(item);
        }
    }
    return out;
}

QVariantList AppRegistry::devSurfaces() const { return steer::host::devSurfaces(m_data); }

}  // namespace steer::host