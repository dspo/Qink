// app_registry_test：AppRegistry manifest 运行时读侧 headless 回归
//（sub-app 框架 PR1 任务 2b，docs/subapp-framework.md §5.1/§4.3）。
// 纯控制台 QCoreApplication，绝不打开 GUI。覆盖：
//   1. 已知 kind 的 surfaceSpec 逐字段等于 manifests.json（golden 锁现状 +
//      对 qrc 原始 JSON 逐字段交叉核对，含 appId 注入与 title/glyph/readOnly
//      可选性）
//   2. 未知 kind 兜底逐字等于现 SheetRegistry.qml default 分支（无 title/glyph）
//   3. app()/apps()/settingsSections()/metricDecls() 读面（含 webApp.entry 入口）
//   4. parseManifests fail-safe：整体非法 → 空注册表；单份应用非法（缺必填/
//      类型错/kind 撞名/sidecar 声明字段 distDir/singleton/framing/devOnly/bundle、
//      surface readOnly 非布尔、webApp 形状错）
//      → 该应用禁用 + qWarning，其余应用不受影响；合法新字段原样保留
//   5. QML 单例纪律：create() 经引擎注册后 singletonInstance 取同一实例
//   6. 开发态入口（issues-1210 issue_2 §5「仅开发态」）：devMenu 门（env
//      STEER_DEV_MENU=1，构造时读一次）与 devSurfaces（runtime.devOnly 应用的
//      surface，声明序，含可选 title/glyph）
// 验证：ctest -R app_registry 或 ./build/app_registry_test
#include <QtQml/qqml.h>

#include <QCoreApplication>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QQmlEngine>
#include <cstdio>
#include <optional>

#include "host/AppRegistry.h"

using steer::host::AppRegistry;
using steer::host::devSurfaces;
using steer::host::ManifestData;
using steer::host::parseManifests;

namespace {

int s_failures = 0;
QStringList s_warnings;

void check(bool ok, const QString &what) {
    if (ok) {
        qDebug().noquote() << "PASS" << what;
    } else {
        qDebug().noquote() << "FAIL" << what;
        ++s_failures;
    }
}

// 收集 qWarning（fail-safe 必须告警）；其余级别原样转 stderr
void messageHandler(QtMsgType type, const QMessageLogContext &, const QString &msg) {
    if (type == QtWarningMsg) s_warnings << msg;
    fprintf(stderr, "%s\n", msg.toUtf8().constData());
}

// 最小合法应用（fail-safe 夹具的变异基底）
QJsonObject goodApp(const QString &id = QStringLiteral("good"),
                    const QString &kind = QStringLiteral("goodkind")) {
    return QJsonObject{
        {QStringLiteral("schemaVersion"), 1},
        {QStringLiteral("id"), id},
        {QStringLiteral("version"), QStringLiteral("0.0.1")},
        {QStringLiteral("surfaces"),
         QJsonArray{QJsonObject{
             {QStringLiteral("kind"), kind},
             {QStringLiteral("hosting"), QStringLiteral("qml")},
             {QStringLiteral("restore"), QStringLiteral("auto")},
             {QStringLiteral("termination"), QStringLiteral("immediate")},
             {QStringLiteral("graceMs"), 0},
         }}},
        {QStringLiteral("capabilities"), QJsonArray{}},
    };
}

QByteArray aggregate(const QJsonArray &apps) {
    return QJsonDocument(QJsonObject{
                             {QStringLiteral("schemaVersion"), 1},
                             {QStringLiteral("apps"), apps},
                         })
        .toJson(QJsonDocument::Compact);
}

// 单份应用变异后聚合：坏应用 + 好应用同锅，验证「禁用坏的、保住好的」
ManifestData parseWithBad(const QJsonObject &bad) {
    s_warnings.clear();
    return parseManifests(aggregate(QJsonArray{bad, goodApp()}));
}

void checkBadAppDisabled(const QJsonObject &bad, const QString &what) {
    const ManifestData data = parseWithBad(bad);
    check(data.apps.size() == 1 && data.surfaceByKind.contains(QStringLiteral("goodkind")) &&
              !data.surfaceByKind.contains(QStringLiteral("badkind")),
          what + QStringLiteral("：坏应用禁用、好应用存活"));
    check(!s_warnings.isEmpty(), what + QStringLiteral("：伴随 qWarning"));
}

// 合法 sidecar runtime（新字段齐备的基线：fail-safe 夹具的变异基底）
QJsonObject goodSidecar() {
    return QJsonObject{
        {QStringLiteral("type"), QStringLiteral("sidecar")},
        {QStringLiteral("binary"), QStringLiteral("zu")},
        {QStringLiteral("distDir"), QStringLiteral("pi-harness/dist")},
        {QStringLiteral("envOverride"), QStringLiteral("STEER_X")},
        {QStringLiteral("protocolVersion"), 2},
        {QStringLiteral("singleton"), true},
    };
}

// 坏应用挂上给定 runtime 后走「禁用坏的、保住好的」
void checkSidecarRuntimeDisabled(const QJsonObject &runtime, const QString &what) {
    QJsonObject bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
    bad.insert(QStringLiteral("runtime"), runtime);
    checkBadAppDisabled(bad, what);
}

// golden 锁现状：spec 逐字段比对（title/glyph 传空 QString 表示「必须缺席」；
// readOnly 有值表示「在场且等于」，nullopt 表示「必须缺席」）
void checkSpec(const AppRegistry &reg, const QString &kind, const QString &hosting,
               const QString &restore, const QString &termination, double graceMs,
               const QString &title, const QString &glyph, const QString &appId,
               std::optional<bool> readOnly = std::nullopt) {
    const QVariantMap spec = reg.surfaceSpec(kind);
    int expectedKeys = 6;  // kind/hosting/restore/termination/graceMs/appId
    if (!title.isNull()) ++expectedKeys;
    if (!glyph.isNull()) ++expectedKeys;
    if (readOnly.has_value()) ++expectedKeys;
    bool ok = spec.size() == expectedKeys &&
              spec.value(QStringLiteral("kind")).toString() == kind &&
              spec.value(QStringLiteral("hosting")).toString() == hosting &&
              spec.value(QStringLiteral("restore")).toString() == restore &&
              spec.value(QStringLiteral("termination")).toString() == termination &&
              spec.value(QStringLiteral("graceMs")).toDouble() == graceMs &&
              spec.value(QStringLiteral("appId")).toString() == appId;
    if (!title.isNull())
        ok = ok && spec.value(QStringLiteral("title")).toString() == title;
    else
        ok = ok && !spec.contains(QStringLiteral("title"));
    if (!glyph.isNull())
        ok = ok && spec.value(QStringLiteral("glyph")).toString() == glyph;
    else
        ok = ok && !spec.contains(QStringLiteral("glyph"));
    // 只读旗标在场才出现（与 title/glyph 同款可选性）：WebAppSheet 按 contains 判
    if (readOnly.has_value())
        ok = ok && spec.value(QStringLiteral("readOnly")).toBool() == *readOnly;
    else
        ok = ok && !spec.contains(QStringLiteral("readOnly"));
    check(ok, QStringLiteral("surfaceSpec(%1) golden 逐字段").arg(kind));
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    qInstallMessageHandler(messageHandler);

    // ---- 1/2. 构造读 qrc：已知 kind golden + 未知 kind 兜底 ----
    const AppRegistry reg;
    checkSpec(reg, QStringLiteral("web"), QStringLiteral("web"), QStringLiteral("manual"),
              QStringLiteral("immediate"), 0, QStringLiteral("Web 浏览器"), QStringLiteral("globe"),
              QStringLiteral("browser"));
    checkSpec(reg, QStringLiteral("wasm"), QStringLiteral("web"), QStringLiteral("manual"),
              QStringLiteral("immediate"), 0, QString(), QString(), QStringLiteral("browser"));
    checkSpec(reg, QStringLiteral("browsercontext"), QStringLiteral("qml"), QStringLiteral("never"),
              QStringLiteral("immediate"), 0, QStringLiteral("浏览器上下文"),
              QStringLiteral("file-text"), QStringLiteral("browser"));
    checkSpec(reg, QStringLiteral("codespace"), QStringLiteral("web-app"), QStringLiteral("auto"),
              QStringLiteral("immediate"), 0, QStringLiteral("代码空间"), QStringLiteral("file"),
              QStringLiteral("codespace"));
    checkSpec(reg, QStringLiteral("session"), QStringLiteral("web-app"), QStringLiteral("auto"),
              QStringLiteral("graceful"), 10000, QStringLiteral("对话"), QStringLiteral("chat"),
              QStringLiteral("pi"));
    // 子代理只读页签：readOnly 在场（terminal 等其余 kind 必须缺席，逐条经 checkSpec）
    checkSpec(reg, QStringLiteral("subsession"), QStringLiteral("web-app"), QStringLiteral("never"),
              QStringLiteral("graceful"), 2000, QStringLiteral("子代理会话"),
              QStringLiteral("branch"), QStringLiteral("pi"), std::optional<bool>(true));
    checkSpec(reg, QStringLiteral("terminal"), QStringLiteral("qml"), QStringLiteral("never"),
              QStringLiteral("graceful"), 5000, QStringLiteral("终端"), QStringLiteral("terminal"),
              QStringLiteral("terminal"));
    checkSpec(reg, QStringLiteral("piano"), QStringLiteral("qml"), QStringLiteral("auto"),
              QStringLiteral("immediate"), 0, QStringLiteral("Piano"), QStringLiteral("pulse"),
              QStringLiteral("piano"));
    // QuickIdea 正式：qml 承载 / auto 恢复 / graceful 2000（flush 自动保存后释放）
    checkSpec(reg, QStringLiteral("quickidea"), QStringLiteral("qml"), QStringLiteral("auto"),
              QStringLiteral("graceful"), 2000, QStringLiteral("QuickIdea"),
              QStringLiteral("braces"), QStringLiteral("quickidea"));

    // 未知 kind 兜底：逐字等于现 SheetRegistry.qml default 分支（5 键，无 title/glyph/appId）
    const QVariantMap fallback = reg.surfaceSpec(QStringLiteral("no-such-kind"));
    check(fallback.size() == 5 &&
              fallback.value(QStringLiteral("kind")).toString() == QStringLiteral("no-such-kind") &&
              fallback.value(QStringLiteral("hosting")).toString() == QStringLiteral("qml") &&
              fallback.value(QStringLiteral("restore")).toString() == QStringLiteral("manual") &&
              fallback.value(QStringLiteral("termination")).toString() ==
                  QStringLiteral("immediate") &&
              fallback.value(QStringLiteral("graceMs")).toInt() == 0,
          QStringLiteral("未知 kind 兜底逐字等于 SheetRegistry default 分支"));

    // ---- 1b. 对 qrc 原始 manifests.json 逐字段交叉核对（映射不漂移）----
    // 「:/」原生形态（qrc:/// 探测在本机 Qt 失败过，readQrcText 同款纪律）
    QFile f(QStringLiteral(":/steer/apps/manifests.json"));
    check(f.open(QIODevice::ReadOnly), QStringLiteral("测试目标内嵌 qrc manifests.json 可读"));
    const QJsonDocument doc = QJsonDocument::fromJson(f.readAll());
    int crossChecked = 0;
    bool crossOk = true;
    for (const auto &av : doc.object().value(QStringLiteral("apps")).toArray()) {
        const QJsonObject a = av.toObject();
        const QString appId = a.value(QStringLiteral("id")).toString();
        for (const auto &sv : a.value(QStringLiteral("surfaces")).toArray()) {
            const QJsonObject surface = sv.toObject();
            const QVariantMap spec =
                reg.surfaceSpec(surface.value(QStringLiteral("kind")).toString());
            ++crossChecked;
            for (auto it = surface.begin(); it != surface.end(); ++it) {
                if (spec.value(it.key()) != it.value().toVariant()) {
                    crossOk = false;
                    qDebug().noquote() << "  cross mismatch:" << appId << it.key();
                }
            }
            if (spec.value(QStringLiteral("appId")).toString() != appId) crossOk = false;
        }
    }
    check(crossChecked == 9 && crossOk, QStringLiteral("9 kind 对 qrc JSON 逐字段交叉核对"));

    // ---- 3. app()/apps()/settingsSections()/metricDecls() ----
    const QVariantList apps = reg.apps();
    check(apps.size() == 7, QStringLiteral("apps() 共 7 应用"));
    check(reg.app(QStringLiteral("pi"))
                  .value(QStringLiteral("runtime"))
                  .toMap()
                  .value(QStringLiteral("type"))
                  .toString() == QStringLiteral("sidecar"),
          QStringLiteral("app(pi).runtime.type == sidecar"));
    check(reg.app(QStringLiteral("mermaid")).value(QStringLiteral("surfaces")).toList().isEmpty(),
          QStringLiteral("app(mermaid).surfaces 为空（无 surface 的 runtime 锚点）"));
    check(reg.app(QStringLiteral("no-such-app")).isEmpty(),
          QStringLiteral("未知 appId 返回空 map"));
    // web-app 入口：Pi 迁移 qink-plugin-shell 后通用 WebAppSheet 按 manifest 取 url；
    // 没有 web-app surface 的应用不声明（不凭空出现）
    check(reg.app(QStringLiteral("pi"))
                  .value(QStringLiteral("webApp"))
                  .toMap()
                  .value(QStringLiteral("entry"))
                  .toString() == QStringLiteral("qrc:///steer/pi-app/index.html"),
          QStringLiteral("app(pi).webApp.entry == pi-app 入口"));
    check(reg.app(QStringLiteral("codespace"))
                  .value(QStringLiteral("webApp"))
                  .toMap()
                  .value(QStringLiteral("entry"))
                  .toString() == QStringLiteral("qrc:///steer/codespace-app/index.html"),
          QStringLiteral("app(codespace).webApp.entry == codespace-app 入口"));
    check(!reg.app(QStringLiteral("terminal")).contains(QStringLiteral("webApp")),
          QStringLiteral("app(terminal) 无 webApp（可选键缺席不凭空出现）"));

    const QVariantList sections = reg.settingsSections();
    // Host appearance section is built in (appId host, host-first ordering);
    // app sections follow in manifest file order (browser before pi).
    check(sections.size() == 5,
          QStringLiteral("settingsSections() host + browser + pi + quickidea + terminal 五分区"));
    QStringList sectionAppIds;
    QVariantMap section;
    QVariantMap hostSection;
    QVariantMap terminalSection;
    for (const QVariant &entry : sections) {
        const QVariantMap candidate = entry.toMap();
        const QString appId = candidate.value(QStringLiteral("appId")).toString();
        sectionAppIds << appId;
        if (appId == QStringLiteral("pi")) section = candidate;
        if (appId == QStringLiteral("host")) hostSection = candidate;
        if (appId == QStringLiteral("terminal")) terminalSection = candidate;
    }
    check(sectionAppIds ==
              QStringList({QStringLiteral("host"), QStringLiteral("browser"), QStringLiteral("pi"),
                           QStringLiteral("quickidea"), QStringLiteral("terminal")}),
          QStringLiteral("分区 appId 集合 == host + browser + pi + quickidea + terminal"));
    {
        const QVariantList fields = terminalSection.value(QStringLiteral("fields")).toList();
        const QVariantMap marks = fields.value(0).toMap();
        QStringList enumIds;
        for (const QVariant &v : marks.value(QStringLiteral("enumValues")).toList())
            enumIds << v.toMap().value(QStringLiteral("value")).toString();
        check(
            terminalSection.value(QStringLiteral("id")).toString() == QStringLiteral("terminal") &&
                fields.size() == 1 &&
                marks.value(QStringLiteral("key")).toString() == QStringLiteral("marks") &&
                marks.value(QStringLiteral("type")).toString() == QStringLiteral("string-set") &&
                marks.value(QStringLiteral("default")).toList().isEmpty() &&
                enumIds == QStringList({QStringLiteral("pwsh"), QStringLiteral("powershell"),
                                        QStringLiteral("cmd"), QStringLiteral("gitbash"),
                                        QStringLiteral("wsl"), QStringLiteral("zsh")}),
            QStringLiteral("terminal 分区只含 terminal.marks string-set（6 壳枚举，默认空）"));
    }
    {
        QVariantMap quickideaSection;
        for (const QVariant &entry : sections) {
            if (entry.toMap().value(QStringLiteral("appId")).toString() ==
                QStringLiteral("quickidea")) {
                quickideaSection = entry.toMap();
            }
        }
        const QVariantList quickFields = quickideaSection.value(QStringLiteral("fields")).toList();
        int bindingCount = 0;
        bool fontSizeOk = false;
        bool lineHeightOk = false;
        for (const QVariant &fieldValue : quickFields) {
            const QVariantMap fieldMap = fieldValue.toMap();
            const QString key = fieldMap.value(QStringLiteral("key")).toString();
            if (key.startsWith(QStringLiteral("binding."))) ++bindingCount;
            if (key == QStringLiteral("editorFontSize")) {
                fontSizeOk =
                    fieldMap.value(QStringLiteral("type")).toString() == QStringLiteral("number") &&
                    fieldMap.value(QStringLiteral("default")).toInt() == 13;
            }
            if (key == QStringLiteral("editorLineHeight")) {
                lineHeightOk =
                    fieldMap.value(QStringLiteral("type")).toString() == QStringLiteral("number") &&
                    fieldMap.value(QStringLiteral("default")).toDouble() == 1.55;
            }
        }
        check(quickideaSection.value(QStringLiteral("id")).toString() ==
                      QStringLiteral("quickidea") &&
                  quickFields.size() == 27 && bindingCount == 18 && fontSizeOk && lineHeightOk,
              QStringLiteral("quickidea 分区 27 字段（9 设置 + 18 静态快捷键绑定）"));
    }
    const QVariantList hostFields = hostSection.value(QStringLiteral("fields")).toList();
    const QVariantMap appearance = hostFields.value(0).toMap();
    // Value list pinned by content and order (the SettingsField combo renders
    // it verbatim; a size-only check would pass a reordered/renamed domain).
    QStringList appearanceValues;
    for (const QVariant &entry : appearance.value(QStringLiteral("enumValues")).toList())
        appearanceValues << entry.toMap().value(QStringLiteral("value")).toString();
    check(hostSection.value(QStringLiteral("id")).toString() == QStringLiteral("appearance") &&
              hostFields.size() == 1 &&
              appearance.value(QStringLiteral("key")).toString() == QStringLiteral("appearance") &&
              appearance.value(QStringLiteral("type")).toString() == QStringLiteral("enum") &&
              appearance.value(QStringLiteral("default")).toString() == QStringLiteral("system") &&
              appearanceValues == QStringList({QStringLiteral("light"), QStringLiteral("dark"),
                                               QStringLiteral("system")}),
          QStringLiteral(
              "host 外观分区声明（enum 值域内容与顺序 == light/dark/system，default system）"));
    check(section.value(QStringLiteral("appId")).toString() == QStringLiteral("pi") &&
              section.value(QStringLiteral("id")).toString() == QStringLiteral("pi") &&
              section.value(QStringLiteral("title")).toString() == QStringLiteral("Pi 会话") &&
              section.value(QStringLiteral("fields")).toList().size() == 1,
          QStringLiteral("pi 分区声明含 appId/id/title/fields"));
    const QVariantMap field = section.value(QStringLiteral("fields")).toList().value(0).toMap();
    check(field.value(QStringLiteral("key")).toString() == QStringLiteral("disabledExtensions") &&
              field.value(QStringLiteral("type")).toString() == QStringLiteral("string-set") &&
              field.value(QStringLiteral("topLevel")).toBool(),
          QStringLiteral("disabledExtensions 字段声明（string-set/topLevel）"));

    const QVariantList metrics = reg.metricDecls(QStringLiteral("pi"));
    check(metrics.size() == 5, QStringLiteral("metricDecls(pi) 共 5 条"));
    check(metrics.value(0).toMap().value(QStringLiteral("name")).toString() ==
                  QStringLiteral("steer_sessions_active") &&
              metrics.value(0).toMap().value(QStringLiteral("kind")).toString() ==
                  QStringLiteral("gauge"),
          QStringLiteral("首条 metric：steer_sessions_active gauge"));
    check(reg.metricDecls(QStringLiteral("browser")).isEmpty() &&
              reg.metricDecls(QStringLiteral("no-such-app")).isEmpty(),
          QStringLiteral("无声明/未知 appId 的 metricDecls 为空"));

    // ---- 3b. 开发态入口：devMenu 门 + devSurfaces 清单 ----
    // 默认无 env：门关（release 用户不见「开发」菜单）。devSurfaces 与门无关，
    // 只按 runtime.devOnly 筛——现网无 devOnly 应用（算式演示已移除，
    // qink-plugin-shell 由 pi 子应用真实接线），qrc 注册表的 devSurfaces 为空；
    // 过滤正例由 §4 的合成 devOnly 夹具经自由函数直驱（AppRegistry.h 与
    // parseManifests 同款抽法）。pi 是 singleton 非 devOnly、browser 无 runtime
    check(!reg.devMenu(), QStringLiteral("devMenu 默认 false（无 STEER_DEV_MENU）"));
    check(reg.devSurfaces().isEmpty(), QStringLiteral("devSurfaces：qrc 现网无 devOnly 应用 → 空"));
    // =1 才算开（与 STEER_PI_NO_LOGIN_ENV=1 同款语义）：空串/其他值不生效
    qputenv("STEER_DEV_MENU", "1");
    check(AppRegistry().devMenu(), QStringLiteral("devMenu：STEER_DEV_MENU=1 → true"));
    qputenv("STEER_DEV_MENU", "yes");
    check(!AppRegistry().devMenu(), QStringLiteral("devMenu：STEER_DEV_MENU=非 1 → false"));
    qunsetenv("STEER_DEV_MENU");

    // ---- 4. parseManifests fail-safe ----
    // 整体非法 → 空注册表 + qWarning
    const QList<QByteArray> brokenWholes = {
        QByteArray("not json at all"),
        QByteArray("[]"),
        QByteArray("{}"),
        QByteArray("{\"schemaVersion\":1}"),
        QByteArray("{\"schemaVersion\":1,\"apps\":{}}"),
        QByteArray("{\"schemaVersion\":2,\"apps\":[]}"),
        QByteArray(""),
    };
    for (const QByteArray &broken : brokenWholes) {
        s_warnings.clear();
        const ManifestData data = parseManifests(broken);
        check(data.apps.isEmpty() && data.surfaceByKind.isEmpty() &&
                  data.settingsSections.isEmpty() && !s_warnings.isEmpty(),
              QStringLiteral("整体非法 → 空注册表 + qWarning（%1…）")
                  .arg(QString::fromUtf8(broken.left(24))));
    }

    // 单份应用非法 → 禁用 + qWarning，好应用存活
    QJsonObject bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
    bad.remove(QStringLiteral("id"));
    checkBadAppDisabled(bad, QStringLiteral("缺 id"));

    bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
    bad.insert(QStringLiteral("schemaVersion"), 2);
    checkBadAppDisabled(bad, QStringLiteral("schemaVersion 非 1"));

    bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
    bad.insert(QStringLiteral("surfaces"), QStringLiteral("not-an-array"));
    checkBadAppDisabled(bad, QStringLiteral("surfaces 类型错"));

    bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
    bad.insert(QStringLiteral("capabilities"), QJsonObject{});
    checkBadAppDisabled(bad, QStringLiteral("capabilities 类型错"));

    bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
    bad.insert(QStringLiteral("runtime"), QStringLiteral("sidecar"));
    checkBadAppDisabled(bad, QStringLiteral("runtime 类型错"));

    bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
    bad.insert(QStringLiteral("runtime"),
               QJsonObject{{QStringLiteral("type"), QStringLiteral("wasm")}});
    checkBadAppDisabled(bad, QStringLiteral("runtime type 非法"));

    bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
    bad.insert(QStringLiteral("settings"), QJsonArray{});
    checkBadAppDisabled(bad, QStringLiteral("settings 类型错"));

    bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
    bad.insert(QStringLiteral("metrics"), QStringLiteral("nope"));
    checkBadAppDisabled(bad, QStringLiteral("metrics 类型错"));

    // surface 字段级：hosting/restore/termination 词汇外、graceMs 缺失/负/非整
    const QList<QPair<QString, QJsonValue>> badSurfaceFields = {
        {QStringLiteral("hosting"), QJsonValue(QStringLiteral("wasm"))},
        {QStringLiteral("restore"), QJsonValue(QStringLiteral("always"))},
        {QStringLiteral("termination"), QJsonValue(QStringLiteral("lazy"))},
        {QStringLiteral("graceMs"), QJsonValue(-1)},
        {QStringLiteral("graceMs"), QJsonValue(1.5)},
        {QStringLiteral("graceMs"), QJsonValue(QStringLiteral("0"))},
        {QStringLiteral("title"), QJsonValue(42)},
        // 只读旗标：present 必须是 bool（"yes" / 1 / null 都算类型错）
        {QStringLiteral("readOnly"), QJsonValue(QStringLiteral("yes"))},
        {QStringLiteral("readOnly"), QJsonValue(1)},
        {QStringLiteral("readOnly"), QJsonValue(QJsonValue::Null)},
    };
    for (const auto &pair : badSurfaceFields) {
        bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
        QJsonArray surfaces = bad.value(QStringLiteral("surfaces")).toArray();
        QJsonObject surface = surfaces.at(0).toObject();
        surface.insert(pair.first, pair.second);
        surfaces.replace(0, surface);
        bad.insert(QStringLiteral("surfaces"), surfaces);
        checkBadAppDisabled(bad, QStringLiteral("surface %1 非法").arg(pair.first));
    }
    bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
    QJsonArray surfaces = bad.value(QStringLiteral("surfaces")).toArray();
    QJsonObject surface = surfaces.at(0).toObject();
    surface.remove(QStringLiteral("graceMs"));
    surfaces.replace(0, surface);
    bad.insert(QStringLiteral("surfaces"), surfaces);
    checkBadAppDisabled(bad, QStringLiteral("surface 缺 graceMs"));

    // webApp 入口形状：非对象 / entry 空串 / entry 缺失禁用；合法的 entry 原样保留
    // 在 apps()（WebAppSheet 据此取 url）
    const QList<QPair<QJsonValue, QString>> badWebApps = {
        {QJsonValue(QStringLiteral("qrc:///steer/x/index.html")), QStringLiteral("非对象")},
        {QJsonValue(QJsonObject{{QStringLiteral("entry"), QStringLiteral("")}}),
         QStringLiteral("entry 空串")},
        {QJsonValue(QJsonObject{}), QStringLiteral("entry 缺失")},
    };
    for (const auto &[badWebApp, what] : badWebApps) {
        bad = goodApp(QStringLiteral("bad"), QStringLiteral("badkind"));
        bad.insert(QStringLiteral("webApp"), badWebApp);
        checkBadAppDisabled(bad, QStringLiteral("webApp %1").arg(what));
    }
    QJsonObject web = goodApp(QStringLiteral("web"), QStringLiteral("webkind"));
    QJsonArray webSurfaces = web.value(QStringLiteral("surfaces")).toArray();
    QJsonObject webSurface = webSurfaces.at(0).toObject();
    webSurface.insert(QStringLiteral("hosting"), QStringLiteral("web-app"));
    webSurface.insert(QStringLiteral("readOnly"), true);
    webSurfaces.replace(0, webSurface);
    web.insert(QStringLiteral("surfaces"), webSurfaces);
    web.insert(QStringLiteral("webApp"),
               QJsonObject{{QStringLiteral("entry"), QStringLiteral("qrc:///steer/x/index.html")}});
    s_warnings.clear();
    const ManifestData webData = parseManifests(aggregate(QJsonArray{web}));
    check(webData.apps.size() == 1 && s_warnings.isEmpty() &&
              webData.apps.value(0)
                      .toMap()
                      .value(QStringLiteral("webApp"))
                      .toMap()
                      .value(QStringLiteral("entry"))
                      .toString() == QStringLiteral("qrc:///steer/x/index.html"),
          QStringLiteral("webApp 合法：应用正常注册、entry 原样保留、无告警"));
    check(webData.surfaceByKind.value(QStringLiteral("webkind"))
                  .value(QStringLiteral("readOnly"))
                  .toBool() &&
              webData.surfaceByKind.value(QStringLiteral("webkind"))
                      .value(QStringLiteral("hosting"))
                      .toString() == QStringLiteral("web-app"),
          QStringLiteral("surface readOnly: true 原样进 surfaceByKind（在场才出现）"));

    // kind 撞名：跨应用与同应用内重复，后到者禁用
    s_warnings.clear();
    ManifestData data = parseManifests(aggregate(QJsonArray{
        goodApp(QStringLiteral("first"), QStringLiteral("shared")),
        goodApp(QStringLiteral("second"), QStringLiteral("shared")),
    }));
    check(data.apps.size() == 1 &&
              data.apps.value(0).toMap().value(QStringLiteral("id")).toString() ==
                  QStringLiteral("first") &&
              !s_warnings.isEmpty(),
          QStringLiteral("跨应用 kind 撞名：先到先得，后到者禁用 + qWarning"));

    QJsonObject dup = goodApp(QStringLiteral("dup"), QStringLiteral("dupkind"));
    QJsonArray dupSurfaces = dup.value(QStringLiteral("surfaces")).toArray();
    dupSurfaces.append(dupSurfaces.at(0));
    dup.insert(QStringLiteral("surfaces"), dupSurfaces);
    s_warnings.clear();
    data = parseManifests(aggregate(QJsonArray{dup}));
    check(data.apps.isEmpty() && !s_warnings.isEmpty(),
          QStringLiteral("同应用内 kind 重复：禁用 + qWarning"));

    // 合法可选块不触发禁用：runtime/settings/metrics 齐备的应用正常注册
    QJsonObject full = goodApp(QStringLiteral("full"), QStringLiteral("fullkind"));
    full.insert(QStringLiteral("runtime"),
                QJsonObject{
                    {QStringLiteral("type"), QStringLiteral("sidecar")},
                    {QStringLiteral("binary"), QStringLiteral("zu")},
                    {QStringLiteral("distDir"), QStringLiteral("pi-harness/dist")},
                    {QStringLiteral("envOverride"), QStringLiteral("STEER_X")},
                    {QStringLiteral("protocolVersion"), 2},
                    {QStringLiteral("singleton"), true},
                });
    full.insert(
        QStringLiteral("settings"),
        QJsonObject{
            {QStringLiteral("sections"), QJsonArray{QJsonObject{
                                             {QStringLiteral("id"), QStringLiteral("full")},
                                             {QStringLiteral("title"), QStringLiteral("Full")},
                                             {QStringLiteral("fields"), QJsonArray{}},
                                         }}},
        });
    full.insert(QStringLiteral("metrics"),
                QJsonArray{QJsonObject{
                    {QStringLiteral("name"), QStringLiteral("steer_full_total")},
                    {QStringLiteral("kind"), QStringLiteral("counter")},
                    {QStringLiteral("help"), QStringLiteral("h")},
                }});
    data = parseManifests(aggregate(QJsonArray{full}));
    check(data.apps.size() == 1 && data.surfaceByKind.contains(QStringLiteral("fullkind")) &&
              data.settingsSections.size() == 1 &&
              data.settingsSections.value(0).toMap().value(QStringLiteral("appId")).toString() ==
                  QStringLiteral("full"),
          QStringLiteral("runtime/settings/metrics 齐备的合法应用正常注册"));

    // sidecar 声明新字段（qink-plugin-shell）：缺 distDir / 缺 singleton 禁用；
    // framing 词汇外或非字符串、devOnly 非布尔、bundle 形状错禁用（可选字段的
    // 「缺省合法、present 必须合法」与 loginShellEnv 同款）
    QJsonObject runtime = goodSidecar();
    runtime.remove(QStringLiteral("distDir"));
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar 缺 distDir"));

    runtime = goodSidecar();
    runtime.insert(QStringLiteral("distDir"), QStringLiteral(""));
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar distDir 空串"));

    runtime = goodSidecar();
    runtime.remove(QStringLiteral("singleton"));
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar 缺 singleton"));

    runtime = goodSidecar();
    runtime.insert(QStringLiteral("singleton"), QStringLiteral("true"));
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar singleton 非布尔"));

    runtime = goodSidecar();
    runtime.insert(QStringLiteral("framing"), QStringLiteral("crlf"));
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar framing 词汇外"));

    runtime = goodSidecar();
    runtime.insert(QStringLiteral("framing"), 42);
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar framing 非字符串"));

    runtime = goodSidecar();
    runtime.insert(QStringLiteral("devOnly"), QStringLiteral("yes"));
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar devOnly 非布尔"));

    runtime = goodSidecar();
    runtime.insert(QStringLiteral("bundle"), QStringLiteral("photon_rs_bg.wasm"));
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar bundle 非对象"));

    runtime = goodSidecar();
    runtime.insert(QStringLiteral("bundle"), QJsonArray{QStringLiteral("skills")});
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar bundle 为数组"));

    runtime = goodSidecar();
    runtime.insert(QStringLiteral("bundle"),
                   QJsonObject{{QStringLiteral("files"), QStringLiteral("photon_rs_bg.wasm")}});
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar bundle.files 非数组"));

    runtime = goodSidecar();
    runtime.insert(QStringLiteral("bundle"),
                   QJsonObject{{QStringLiteral("dirs"), QJsonArray{QStringLiteral("skills"), 1}}});
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar bundle.dirs 元素非字符串"));

    runtime = goodSidecar();
    runtime.insert(QStringLiteral("bundle"),
                   QJsonObject{{QStringLiteral("files"), QJsonValue(QJsonValue::Null)}});
    checkSidecarRuntimeDisabled(runtime, QStringLiteral("sidecar bundle.files 为 null"));

    // 合法新字段全部在场：应用正常注册，字段值原样保留（插件与打包脚本按此读）
    runtime = goodSidecar();
    runtime.insert(QStringLiteral("binary"), QStringLiteral("demo"));
    runtime.insert(QStringLiteral("distDir"), QStringLiteral("demos/demo/dist"));
    runtime.insert(QStringLiteral("singleton"), false);
    runtime.insert(QStringLiteral("framing"), QStringLiteral("length-prefix"));
    runtime.insert(QStringLiteral("devOnly"), true);
    runtime.insert(QStringLiteral("bundle"),
                   QJsonObject{
                       {QStringLiteral("files"), QJsonArray{QStringLiteral("photon_rs_bg.wasm")}},
                       {QStringLiteral("dirs"), QJsonArray{QStringLiteral("skills")}},
                   });
    QJsonObject declared = goodApp(QStringLiteral("declared"), QStringLiteral("declaredkind"));
    declared.insert(QStringLiteral("runtime"), runtime);
    s_warnings.clear();
    data = parseManifests(aggregate(QJsonArray{declared}));
    check(data.apps.size() == 1 && data.surfaceByKind.contains(QStringLiteral("declaredkind")) &&
              s_warnings.isEmpty(),
          QStringLiteral("sidecar 新字段全部在场的合法应用正常注册、无告警"));
    const QVariantMap declaredRuntime =
        data.apps.value(0).toMap().value(QStringLiteral("runtime")).toMap();
    const QVariantMap declaredBundle = declaredRuntime.value(QStringLiteral("bundle")).toMap();
    check(declaredRuntime.value(QStringLiteral("binary")).toString() == QStringLiteral("demo") &&
              declaredRuntime.value(QStringLiteral("distDir")).toString() ==
                  QStringLiteral("demos/demo/dist") &&
              !declaredRuntime.value(QStringLiteral("singleton")).toBool() &&
              declaredRuntime.value(QStringLiteral("framing")).toString() ==
                  QStringLiteral("length-prefix") &&
              declaredRuntime.value(QStringLiteral("devOnly")).toBool() &&
              declaredRuntime.contains(QStringLiteral("bundle")) &&
              declaredRuntime.value(QStringLiteral("bundle")).typeId() == QMetaType::QVariantMap,
          QStringLiteral(
              "sidecar 新字段值原样保留：binary/distDir/singleton/framing/devOnly/bundle"));
    check(declaredBundle.value(QStringLiteral("files")).toStringList() ==
                  QStringList{QStringLiteral("photon_rs_bg.wasm")} &&
              declaredBundle.value(QStringLiteral("dirs")).toStringList() ==
                  QStringList{QStringLiteral("skills")},
          QStringLiteral("sidecar bundle.files/dirs 原样保留（字符串数组）"));

    // devSurfaces 过滤正例（qrc 不可注入，自由函数直驱）：declared 带 devOnly
    // true → 唯一入选，字段取 surface 自身 + 归属 appId；goodApp 基底无
    // runtime，title/glyph 可选字段缺席时不凭空出现
    const QVariantList devOnlyList = devSurfaces(data);
    check(devOnlyList.size() == 1, QStringLiteral("devSurfaces 正例：仅 devOnly 应用入选"));
    const QVariantMap devItem = devOnlyList.value(0).toMap();
    check(devItem.value(QStringLiteral("appId")).toString() == QStringLiteral("declared") &&
              devItem.value(QStringLiteral("kind")).toString() == QStringLiteral("declaredkind") &&
              devItem.value(QStringLiteral("hosting")).toString() == QStringLiteral("qml") &&
              devItem.size() == 3,
          QStringLiteral("devSurfaces 逐字段：appId/kind/hosting，无 title/glyph 凭空出现"));

    // 可选字段缺席时不凭空出现（读侧按 contains 判缺省，不能被 null/空值误导）
    runtime = goodSidecar();
    QJsonObject minimal = goodApp(QStringLiteral("minimal"), QStringLiteral("minimalkind"));
    minimal.insert(QStringLiteral("runtime"), runtime);
    data = parseManifests(aggregate(QJsonArray{minimal}));
    const QVariantMap minimalRuntime =
        data.apps.value(0).toMap().value(QStringLiteral("runtime")).toMap();
    check(data.apps.size() == 1 && !minimalRuntime.contains(QStringLiteral("framing")) &&
              !minimalRuntime.contains(QStringLiteral("devOnly")) &&
              !minimalRuntime.contains(QStringLiteral("bundle")),
          QStringLiteral("sidecar 可选字段缺席时不凭空出现"));

    // ---- 5. QML 单例纪律：引擎缓存同一实例，自行 new 得到的是新实例 ----
    // 宏路径（QML_ELEMENT + QML_SINGLETON 带默认构造）在 Qt 6.12 走 Constructor
    // 模式、create() 不可达（评审 th_SHC6C9；qmltypes isSingleton/isCreatable 与
    // 评审 spike A 实证）。此处以回调注册复刻引擎单例缓存，并对照证明纪律的
    // 理由：create() 每次 new 新实例，故 C++ 侧不得自行 new，须向引擎要同一份。
    QQmlEngine engine;
    qmlRegisterSingletonType<AppRegistry>(
        "Steer", 1, 0, "AppRegistry", [](QQmlEngine *qmlEngine, QJSEngine *jsEngine) -> QObject * {
            return AppRegistry::create(qmlEngine, jsEngine);
        });
    auto *first = engine.singletonInstance<AppRegistry *>(QStringLiteral("Steer"),
                                                          QStringLiteral("AppRegistry"));
    auto *second = engine.singletonInstance<AppRegistry *>(QStringLiteral("Steer"),
                                                           QStringLiteral("AppRegistry"));
    check(first && first == second,
          QStringLiteral("引擎单例缓存：singletonInstance 两次取同一实例"));
    auto *manual = AppRegistry::create(&engine, nullptr);
    check(manual && manual != first,
          QStringLiteral("纪律理由：create() 自 new 是新实例（须向引擎要同一份）"));
    delete manual;
    check(first && first->surfaceSpec(QStringLiteral("session"))
                           .value(QStringLiteral("graceMs"))
                           .toDouble() == 10000,
          QStringLiteral("引擎单例读 qrc：session graceMs 10000"));

    qDebug().noquote() << (s_failures == 0 ? QStringLiteral("ALL PASS")
                                           : QStringLiteral("%1 FAILURES").arg(s_failures));
    return s_failures == 0 ? 0 : 1;
}