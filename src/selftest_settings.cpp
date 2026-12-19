// 自检 SETTINGS 组合：SettingsWindow 独立设置窗 + 通用 schema 渲染器 + pi 扩展
// 开关分区消费（docs/subapp-framework.md §6.4/§10.2，PR2 任务 B1）。
// 探针链：侧栏齿轮入口开窗（产品路径）→ 渲染器在场（objectName 探针）→
// SettingsStore.set("pi",{disabledExtensions:["title"]}) → settings.json 根键
// 断言（topLevel 提升、不凭空造分区键）→ get 回读一致 → 渲染器复选框随
// settingsChanged 回流 → UI 勾选/取消往返（渲染器 → set → 落盘全链）→
// 关窗状态位写回（onClosing）与重开绑定存活。状态根已由 main.cpp 隔离到
// 临时目录（STEER_STATE_ROOT），不碰真实 ~/.steer。offscreen 跑。
#include "host/SettingsStore.h"
#include "selftest_util.h"

namespace SteerSelfTest {

namespace {

// 引擎单例取法（main.cpp aboutToQuit 同款纪律：向引擎要同一实例，不 new 第二份）
QObject *engineSingleton(QQuickItem *anchor, const char *name) {
    QQmlEngine *engine = qmlEngine(anchor);
    if (!engine) return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0) return nullptr;
    return engine->singletonInstance<QObject *>(tid);
}

// settings.json 根对象（落盘断言走磁盘事实，不经内存快照）
QJsonObject settingsRoot() {
    QFile file(qEnvironmentVariable("STEER_STATE_ROOT") + QLatin1String("/settings.json"));
    if (!file.open(QIODevice::ReadOnly)) return {};
    return QJsonDocument::fromJson(file.readAll()).object();
}

QStringList rootStringList(const QString &key) {
    QStringList out;
    const QJsonArray arr = settingsRoot().value(key).toArray();
    for (const auto &v : arr) out << v.toString();
    return out;
}

// SettingsStore.get("pi") 的 disabledExtensions 回读
QStringList getDisabledExtensions(QObject *store) {
    QVariantMap got;
    QMetaObject::invokeMethod(store, "get", Q_RETURN_ARG(QVariantMap, got),
                              Q_ARG(QString, QStringLiteral("pi")));
    QStringList out;
    const QVariantList list = got.value(QStringLiteral("disabledExtensions")).toList();
    for (const auto &v : list) out << v.toString();
    return out;
}

bool setDisabledExtensions(QObject *store, const QStringList &values) {
    QVariantList list;
    for (const auto &v : values) list << v;
    QVariantMap patch;
    patch.insert(QStringLiteral("disabledExtensions"), list);
    bool ok = false;
    QMetaObject::invokeMethod(store, "set", Q_RETURN_ARG(bool, ok),
                              Q_ARG(QString, QStringLiteral("pi")), Q_ARG(QVariantMap, patch));
    return ok;
}

// browser 主页写者直写（B2 验证性消费方：非 topLevel，落分区键 browser.home）
bool setBrowserHome(QObject *store, const QString &home) {
    QVariantMap patch;
    patch.insert(QStringLiteral("home"), home);
    bool ok = false;
    QMetaObject::invokeMethod(store, "set", Q_RETURN_ARG(bool, ok),
                              Q_ARG(QString, QStringLiteral("browser")), Q_ARG(QVariantMap, patch));
    return ok;
}

// SettingsStore.get("browser") 的 home 回读
QString getBrowserHome(QObject *store) {
    QVariantMap got;
    QMetaObject::invokeMethod(store, "get", Q_RETURN_ARG(QVariantMap, got),
                              Q_ARG(QString, QStringLiteral("browser")));
    return got.value(QStringLiteral("home")).toString();
}

// browser 搜索引擎基址写者直写（评审 th_S7TX6P：§10.2 第二消费方，非 topLevel）
bool setBrowserSearchBase(QObject *store, const QString &base) {
    QVariantMap patch;
    patch.insert(QStringLiteral("searchBase"), base);
    bool ok = false;
    QMetaObject::invokeMethod(store, "set", Q_RETURN_ARG(bool, ok),
                              Q_ARG(QString, QStringLiteral("browser")), Q_ARG(QVariantMap, patch));
    return ok;
}

QString getBrowserSearchBase(QObject *store) {
    QVariantMap got;
    QMetaObject::invokeMethod(store, "get", Q_RETURN_ARG(QVariantMap, got),
                              Q_ARG(QString, QStringLiteral("browser")));
    return got.value(QStringLiteral("searchBase")).toString();
}

// 点击某可视项中心（合成鼠标直达目标窗口，走标准 item 交付）
void clickItem(QQuickWindow *win, QQuickItem *item) {
    const QPointF c = item->mapToScene(item->boundingRect().center());
    mousePress(win, c);
    mouseRelease(win, c);
    pump(60);
}

}  // namespace

int runSettings(QQuickWindow *window, QQuickItem *selfTest) {
    QObject *shell = engineSingleton(selfTest, "ShellStore");
    QObject *store = engineSingleton(selfTest, "SettingsStore");
    QObject *registry = engineSingleton(selfTest, "AppRegistry");
    check(shell && store && registry, "SETTINGS：ShellStore/SettingsStore/AppRegistry 单例就位");
    if (!shell || !store || !registry) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    // ---- 分区声明（manifest → AppRegistry → 渲染器的 schema 源）----
    QVariantList sections;
    QMetaObject::invokeMethod(registry, "settingsSections", Q_RETURN_ARG(QVariantList, sections));
    bool piSectionOk = false;
    bool fieldDeclOk = false;
    for (const auto &s : sections) {
        const QVariantMap sec = s.toMap();
        if (sec.value(QStringLiteral("appId")).toString() != QLatin1String("pi")) continue;
        piSectionOk = true;
        const QVariantList fields = sec.value(QStringLiteral("fields")).toList();
        for (const auto &f : fields) {
            const QVariantMap field = f.toMap();
            if (field.value(QStringLiteral("key")).toString() ==
                    QLatin1String("disabledExtensions") &&
                field.value(QStringLiteral("type")).toString() == QLatin1String("string-set") &&
                field.value(QStringLiteral("topLevel")).toBool() &&
                field.value(QStringLiteral("enumValues")).toList().size() == 6)
                fieldDeclOk = true;
        }
    }
    check(piSectionOk, "SETTINGS：pi 分区在 settingsSections 声明中");
    check(fieldDeclOk, "SETTINGS：disabledExtensions 声明 string-set/topLevel/六扩展值域");

    // ---- 初始态：状态位 false，窗挂载但不可见；现值取 schema default ----
    check(!shell->property("settingsOpen").toBool(), "SETTINGS：初始 settingsOpen=false");
    QObject *settingsObj = findNamedObject(window, QStringLiteral("settingsWindow"));
    auto *settingsWin = qobject_cast<QQuickWindow *>(settingsObj);
    check(settingsWin != nullptr, "SETTINGS：settingsWindow 挂载（Main.qml 单实例）");
    if (!settingsWin) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }
    check(!settingsWin->property("visible").toBool(), "SETTINGS：初始不可见（visible 绑状态位）");
    check(getDisabledExtensions(store).isEmpty(), "SETTINGS：无文件时 get 取 default 空集");

    // ---- 入口：侧栏齿轮（产品路径）开窗 ----
    auto *entry =
        qobject_cast<QQuickItem *>(findNamedObject(window, QStringLiteral("settingsEntry")));
    check(entry != nullptr, "SETTINGS：侧栏齿轮入口在场");
    if (entry) clickItem(window, entry);
    check(shell->property("settingsOpen").toBool(), "SETTINGS：齿轮点击 → settingsOpen=true");
    check(settingsWin->property("visible").toBool(), "SETTINGS：状态位 → 窗可见");
    pump(100);

    // ---- 渲染器在场（objectName 探针）与初值渲染 ----
    check(findNamedObject(settingsWin, QStringLiteral("settingsContent")) != nullptr,
          "SETTINGS：内容面在场（settingsContent）");
    check(findNamedObject(settingsWin, QStringLiteral("settingsField.pi.disabledExtensions")) !=
              nullptr,
          "SETTINGS：pi 字段渲染器在场");
    const QStringList domain{QStringLiteral("visualize"), QStringLiteral("ask"),
                             QStringLiteral("title"),     QStringLiteral("todos"),
                             QStringLiteral("queue"),     QStringLiteral("context")};
    bool allBoxesPresent = true;
    bool allUnchecked = true;
    for (const auto &v : domain) {
        auto *box = qobject_cast<QQuickItem *>(findNamedObject(
            settingsWin, QStringLiteral("settingsSetOption.pi.disabledExtensions.") + v));
        if (!box) {
            allBoxesPresent = false;
            continue;
        }
        if (box->property("checked").toBool()) allUnchecked = false;
    }
    check(allBoxesPresent, "SETTINGS：六扩展复选框全在场（enumValues 驱动）");
    check(allUnchecked, "SETTINGS：default 空集 → 复选框全不勾");

    // ---- number 字段：DoubleSpinBox 控件契约（decimals/stepSize/valueModified）----
    auto *lineHeightSpin = qobject_cast<QQuickItem *>(
        findNamedObject(settingsWin, QStringLiteral("settingsControl.quickidea.editorLineHeight")));
    check(
        lineHeightSpin != nullptr &&
            qFuzzyCompare(lineHeightSpin->property("value").toDouble(), 1.55) &&
            lineHeightSpin->property("decimals").toInt() == 2 &&
            qFuzzyCompare(lineHeightSpin->property("stepSize").toDouble(), 0.05),
        "SETTINGS：number 字段 DoubleSpinBox 渲染并显示 quickidea 行高 1.55/decimals=2/step=0.05");
    if (lineHeightSpin) {
        lineHeightSpin->setProperty("value", 1.7);
        QMetaObject::invokeMethod(lineHeightSpin, "valueModified");
        pump(40);
        QVariantMap qi = QVariantMap{};
        QMetaObject::invokeMethod(store, "get", Q_RETURN_ARG(QVariantMap, qi),
                                  Q_ARG(QString, QStringLiteral("quickidea")));
        check(qFuzzyCompare(qi.value(QStringLiteral("editorLineHeight")).toDouble(), 1.7),
              "SETTINGS：DoubleSpinBox valueModified 写回 SettingsStore "
              "quickidea.editorLineHeight=1.7");
    }

    // ---- 写者直写：set → 根键落盘（topLevel 提升）→ get 回读 → 渲染器回流 ----
    check(setDisabledExtensions(store, {QStringLiteral("title")}),
          "SETTINGS：set(\"pi\",{disabledExtensions:[title]}) 成功");
    check(rootStringList(QStringLiteral("disabledExtensions")) ==
              QStringList{QStringLiteral("title")},
          "SETTINGS：settings.json 根键 disabledExtensions==[\"title\"]（topLevel 提升）");
    check(!settingsRoot().contains(QStringLiteral("pi")),
          "SETTINGS：纯 topLevel 写不凭空造 pi 分区键");
    check(getDisabledExtensions(store) == QStringList{QStringLiteral("title")},
          "SETTINGS：get 回读与落盘一致");
    pump(60);
    auto *titleBox = qobject_cast<QQuickItem *>(findNamedObject(
        settingsWin, QStringLiteral("settingsSetOption.pi.disabledExtensions.title")));
    auto *askBox = qobject_cast<QQuickItem *>(findNamedObject(
        settingsWin, QStringLiteral("settingsSetOption.pi.disabledExtensions.ask")));
    check(titleBox && titleBox->property("checked").toBool(),
          "SETTINGS：settingsChanged → 渲染器 title 复选框回流勾选");
    check(askBox && !askBox->property("checked").toBool(), "SETTINGS：未写入的 ask 复选框保持不勾");

    // ---- UI 勾选往返：渲染器 → commit → set → 落盘全链 ----
    if (askBox) clickItem(settingsWin, askBox);
    check(rootStringList(QStringLiteral("disabledExtensions")) ==
              QStringList{QStringLiteral("ask"), QStringLiteral("title")},
          "SETTINGS：UI 勾选 ask → 根键 [ask,title]（enumValues 声明序）");
    check(
        getDisabledExtensions(store) == QStringList{QStringLiteral("ask"), QStringLiteral("title")},
        "SETTINGS：UI 写后 get 回读一致");
    if (askBox) clickItem(settingsWin, askBox);
    check(rootStringList(QStringLiteral("disabledExtensions")) ==
              QStringList{QStringLiteral("title")},
          "SETTINGS：UI 取消 ask → 根键回到 [title]");

    // ---- 值域外遗留项写侧保留（th_PNY7KH 写侧半边）：直写文件塞改名遗留项
    //（绕过 set 值域校验，模拟手工编辑），重开刷新后勾选名册内项，legacy 不得被
    // setAfterToggle 抹掉（set 校验容忍已存在的值域外元素）----
    {
        QJsonObject root = settingsRoot();
        root.insert(QStringLiteral("disabledExtensions"),
                    QJsonArray{QStringLiteral("title"), QStringLiteral("legacy-ext")});
        QFile f(QDir(qEnvironmentVariable("STEER_STATE_ROOT"))
                    .filePath(QStringLiteral("settings.json")));
        if (f.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            f.write(QJsonDocument(root).toJson(QJsonDocument::Compact));
            f.close();
        }
    }
    settingsWin->close();
    pump(60);
    shell->setProperty("settingsOpen", true);
    pump(60);
    auto *askBoxLegacy = qobject_cast<QQuickItem *>(findNamedObject(
        settingsWin, QStringLiteral("settingsSetOption.pi.disabledExtensions.ask")));
    if (askBoxLegacy) clickItem(settingsWin, askBoxLegacy);
    check(
        rootStringList(QStringLiteral("disabledExtensions")).contains(QStringLiteral("legacy-ext")),
        "SETTINGS：勾选名册内项保留值域外遗留项（th_PNY7KH 写侧）");
    check(rootStringList(QStringLiteral("disabledExtensions")).contains(QStringLiteral("ask")),
          "SETTINGS：勾选 ask 生效（值域外保留不影响名册内提交）");
    // 复原 [title] 供后续探针
    {
        QJsonObject root = settingsRoot();
        root.insert(QStringLiteral("disabledExtensions"), QJsonArray{QStringLiteral("title")});
        QFile f(QDir(qEnvironmentVariable("STEER_STATE_ROOT"))
                    .filePath(QStringLiteral("settings.json")));
        if (f.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            f.write(QJsonDocument(root).toJson(QJsonDocument::Compact));
            f.close();
        }
    }
    settingsWin->close();
    pump(60);
    shell->setProperty("settingsOpen", true);
    pump(60);

    // ---- 启动不重写回归（评审 th_ZWR4GF）：有 disabledExtensions 落盘时，关窗重开
    // 触发 refreshValues → Binding 程序性回流 checked，不得当成用户提交。onToggled
    // 旧写法每个已勾选项各 commit 一次（settingsChanged 风暴 + 空转重写）；onClicked
    // 修法下重开零提交。计数 settingsChanged 实证副作用，而非只看内容。----
    int spuriousChanges = 0;
    auto *settingsStore = qobject_cast<steer::host::SettingsStore *>(store);
    QMetaObject::Connection conn =
        QObject::connect(settingsStore, &steer::host::SettingsStore::settingsChanged, store,
                         [&spuriousChanges](const QString &) { spuriousChanges++; });
    settingsWin->close();
    pump(60);
    shell->setProperty("settingsOpen", true);  // 重开 → refreshValues → Binding 回流
    pump(120);
    check(spuriousChanges == 0,
          "SETTINGS：有落盘勾选项时重开设置窗零 settingsChanged（程序性回流不提交，th_ZWR4GF）");
    check(rootStringList(QStringLiteral("disabledExtensions")) ==
              QStringList{QStringLiteral("title")},
          "SETTINGS：重开回流后根键不变（无空转重写）");
    QObject::disconnect(conn);
    shell->setProperty("settingsOpen", false);
    pump(60);

    // ---- 关窗：onClosing 写回状态位；重开验证绑定存活（ProjectDialog 教训）----
    settingsWin->close();
    pump(60);
    check(!shell->property("settingsOpen").toBool(),
          "SETTINGS：关窗 → onClosing 写回 settingsOpen=false");
    check(!settingsWin->property("visible").toBool(), "SETTINGS：状态位 → 窗隐藏");
    shell->setProperty("settingsOpen", true);
    pump(60);
    check(settingsWin->property("visible").toBool(),
          "SETTINGS：重开可见（visible 绑定未被命令式写断）");
    shell->setProperty("settingsOpen", false);
    pump(60);
    check(!settingsWin->property("visible").toBool(), "SETTINGS：再关隐藏");

    // ---- browser 主页分区（B2 验证性消费方，docs §10.2）：声明 → 渲染器自动
    // 出现 → set 落分区键 → Omnibox.homeUrl 跟随（settingsChanged 刷新）→ 空值回落 ----
    bool browserFieldOk = false;
    for (const auto &s : sections) {
        const QVariantMap sec = s.toMap();
        if (sec.value(QStringLiteral("appId")).toString() != QLatin1String("browser")) continue;
        const QVariantList fields = sec.value(QStringLiteral("fields")).toList();
        for (const auto &f : fields) {
            const QVariantMap field = f.toMap();
            if (field.value(QStringLiteral("key")).toString() == QLatin1String("home") &&
                field.value(QStringLiteral("type")).toString() == QLatin1String("string") &&
                field.value(QStringLiteral("default")).toString() ==
                    QLatin1String("https://google.com") &&
                !field.value(QStringLiteral("topLevel")).toBool())
                browserFieldOk = true;
        }
    }
    check(browserFieldOk,
          "SETTINGS：browser 分区 home 字段声明 string/default google（非 topLevel）");

    QObject *omnibox = engineSingleton(selfTest, "Omnibox");
    check(omnibox != nullptr, "SETTINGS：Omnibox 单例就位（browser 主页消费方）");
    check(omnibox && omnibox->property("homeUrl").toString() == QLatin1String("https://google.com"),
          "SETTINGS：无 browser 落盘时 Omnibox.homeUrl 取 default");

    // 重开窗：browser 分区经 B1 通用渲染器自动出现（string→TextField）
    shell->setProperty("settingsOpen", true);
    pump(60);
    check(findNamedObject(settingsWin, QStringLiteral("settingsField.browser.home")) != nullptr,
          "SETTINGS：browser 字段渲染器在场（通用渲染器自动出现）");
    auto *homeEdit = qobject_cast<QQuickItem *>(
        findNamedObject(settingsWin, QStringLiteral("settingsControl.browser.home")));
    check(homeEdit && homeEdit->property("text").toString() == QLatin1String("https://google.com"),
          "SETTINGS：主页 TextField 初值渲染 default");

    // 写者直写：set → 分区键落盘（非 topLevel 不提升）→ get 回读 → 消费方跟随
    check(setBrowserHome(store, QStringLiteral("https://example.com")),
          "SETTINGS：set(\"browser\",{home:https://example.com}) 成功");
    check(settingsRoot()
                  .value(QStringLiteral("browser"))
                  .toObject()
                  .value(QStringLiteral("home"))
                  .toString() == QLatin1String("https://example.com"),
          "SETTINGS：browser.home 落分区键");
    check(!settingsRoot().contains(QStringLiteral("home")), "SETTINGS：非 topLevel 写不提升到根键");
    check(getBrowserHome(store) == QLatin1String("https://example.com"),
          "SETTINGS：browser home get 回读与落盘一致");
    pump(60);
    check(
        omnibox && omnibox->property("homeUrl").toString() == QLatin1String("https://example.com"),
        "SETTINGS：settingsChanged → Omnibox.homeUrl 跟随");
    check(homeEdit && homeEdit->property("text").toString() == QLatin1String("https://example.com"),
          "SETTINGS：settingsChanged → 主页 TextField 回流");

    // 空值回落：string 值域允许空串落盘，消费方缺省/空回落 google.com
    check(setBrowserHome(store, QString()), "SETTINGS：空串主页写成功（string 值域允许）");
    pump(60);
    check(omnibox && omnibox->property("homeUrl").toString() == QLatin1String("https://google.com"),
          "SETTINGS：空值主页 → Omnibox.homeUrl 回落 google.com");

    // ---- 搜索引擎基址（评审 th_S7TX6P：§10.2 第二消费方）：声明 → set 落分区键
    // → Omnibox.searchBase 跟随 → 空值回落 ----
    bool searchFieldOk = false;
    for (const auto &s : sections) {
        const QVariantMap sec = s.toMap();
        if (sec.value(QStringLiteral("appId")).toString() != QLatin1String("browser")) continue;
        for (const auto &f : sec.value(QStringLiteral("fields")).toList()) {
            const QVariantMap field = f.toMap();
            if (field.value(QStringLiteral("key")).toString() == QLatin1String("searchBase") &&
                field.value(QStringLiteral("type")).toString() == QLatin1String("string") &&
                !field.value(QStringLiteral("topLevel")).toBool())
                searchFieldOk = true;
        }
    }
    check(searchFieldOk, "SETTINGS：browser 分区 searchBase 字段声明 string（非 topLevel）");
    check(omnibox && omnibox->property("searchBase").toString() ==
                         QLatin1String("https://www.google.com/search?q="),
          "SETTINGS：无落盘时 Omnibox.searchBase 取 default");
    check(setBrowserSearchBase(store, QStringLiteral("https://duckduckgo.com/?q=")),
          "SETTINGS：set(\"browser\",{searchBase:duckduckgo}) 成功");
    check(settingsRoot()
                  .value(QStringLiteral("browser"))
                  .toObject()
                  .value(QStringLiteral("searchBase"))
                  .toString() == QLatin1String("https://duckduckgo.com/?q="),
          "SETTINGS：browser.searchBase 落分区键");
    check(getBrowserSearchBase(store) == QLatin1String("https://duckduckgo.com/?q="),
          "SETTINGS：searchBase get 回读一致");
    pump(60);
    check(omnibox && omnibox->property("searchBase").toString() ==
                         QLatin1String("https://duckduckgo.com/?q="),
          "SETTINGS：settingsChanged → Omnibox.searchBase 跟随");
    check(setBrowserSearchBase(store, QString()), "SETTINGS：空串 searchBase 写成功");
    pump(60);
    check(omnibox && omnibox->property("searchBase").toString() ==
                         QLatin1String("https://www.google.com/search?q="),
          "SETTINGS：空值 searchBase → Omnibox.searchBase 回落 Google");

    settingsWin->close();
    pump(60);

    QDir(qEnvironmentVariable("STEER_STATE_ROOT")).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

}  // namespace SteerSelfTest
