// settings_store_test：SettingsStore settings.json 写者 headless 回归
//（sub-app 框架 PR2 任务 A，docs/subapp-framework.md §5.5/§10/§11.5）。
// 纯控制台 QCoreApplication，绝不打开 GUI。覆盖：
//   1. defaults：文件缺失/坏 JSON/非对象根 → schema default（读者宽容契约）
//   2. golden 双向锁定（写侧）：真实 pi schema + 遗留未知键 → 写产物逐字节
//      等于 tests/fixtures/settings-golden.json（读侧 pi-harness/src/
//      settings.test.ts 对同一份夹具断言解释一致）
//   3. topLevel 提升：disabledExtensions 落根键、不落 pi.disabledExtensions；
//      纯 topLevel 写入不凭空造分区键
//   4. 未知键保留（顶层与分区内）+ 浅合并 + 默认规则 <appId>.<key>
//   5. schema 校验拒绝：type 错/enum 值域外/min-max 越界/string-set 元素
//      越界/未声明键；失败不落盘不发信号（整体原子）
//   6. stateRoot 隔离：显式临时目录互不影响 + STEER_STATE_ROOT env 同源
//   7. 原子写（QSaveFile 无残留临时文件）+ settingsChanged 信号
//   8. 无分区声明 appId：get 空 map、set 拒绝（无 schema 不写）
//   9. QML 单例纪律：引擎 singletonInstance 同一实例 + schema 经引擎
//      AppRegistry 单例懒取（生产路径）
//  10. string-set 逐元素读宽容对齐读者（trim/非字符串跳过/值域外保留/去重，
//      评审 th_PNY7KH）；写侧仍按值域严格校验
//  11. open 失败区分：NotFound → 空对象；存在但不可读 → 告警 + set 拒绝
//      落盘、原内容不被空重建抹掉（评审 th_WZ2B8G）
//  12. host.appearance：缺文件 get 回落 system；set 往返落 host.appearance
//      键 + settingsChanged("host")；域外值拒绝（评审 th_Y10PBC）
// 验证：ctest -R settings_store 或 ./build/settings_store_test
#include <QtQml/qqml.h>

#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QQmlEngine>
#include <QTemporaryDir>
#include <cmath>
#include <cstdio>
#include <limits>

#include "host/AppRegistry.h"
#include "host/SettingsStore.h"

#ifdef Q_OS_UNIX
#include <unistd.h>
#endif

using steer::host::AppRegistry;
using steer::host::ManifestData;
using steer::host::parseManifests;
using steer::host::SettingsStore;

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

// 收集 qWarning（坏 JSON/拒绝写入须告警）；其余级别原样转 stderr
void messageHandler(QtMsgType type, const QMessageLogContext &, const QString &msg) {
    if (type == QtWarningMsg) s_warnings << msg;
    fprintf(stderr, "%s\n", msg.toUtf8().constData());
}

void seed(const QTemporaryDir &dir, const QByteArray &content) {
    QFile f(dir.filePath(QStringLiteral("settings.json")));
    if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        qDebug().noquote() << "FAIL 夹具写入失败" << dir.path();
        ++s_failures;
        return;
    }
    f.write(content);
}

QByteArray fileBytes(const QTemporaryDir &dir) {
    QFile f(dir.filePath(QStringLiteral("settings.json")));
    if (!f.open(QIODevice::ReadOnly)) return {};
    return f.readAll();
}

QJsonObject fileObj(const QTemporaryDir &dir) {
    return QJsonDocument::fromJson(fileBytes(dir)).object();
}

// 合成 demo 应用（五控件全覆盖 + 一个 topLevel string 字段）：经 parseManifests
// 真实管线产出 settingsSections（appId 注入同生产），校验规则逐类型直驱
QVariantList demoSections() {
    const QJsonObject app{
        {QStringLiteral("schemaVersion"), 1},
        {QStringLiteral("id"), QStringLiteral("demo")},
        {QStringLiteral("version"), QStringLiteral("0.0.1")},
        {QStringLiteral("surfaces"),
         QJsonArray{QJsonObject{
             {QStringLiteral("kind"), QStringLiteral("demokind")},
             {QStringLiteral("hosting"), QStringLiteral("qml")},
             {QStringLiteral("restore"), QStringLiteral("auto")},
             {QStringLiteral("termination"), QStringLiteral("immediate")},
             {QStringLiteral("graceMs"), 0},
         }}},
        {QStringLiteral("capabilities"), QJsonArray{}},
        {QStringLiteral("settings"),
         QJsonObject{
             {QStringLiteral("sections"),
              QJsonArray{QJsonObject{
                  {QStringLiteral("id"), QStringLiteral("demo")},
                  {QStringLiteral("title"), QStringLiteral("Demo")},
                  {QStringLiteral("fields"),
                   QJsonArray{
                       QJsonObject{
                           {QStringLiteral("key"), QStringLiteral("flag")},
                           {QStringLiteral("type"), QStringLiteral("boolean")},
                           {QStringLiteral("label"), QStringLiteral("Flag")},
                           {QStringLiteral("default"), false},
                       },
                       QJsonObject{
                           {QStringLiteral("key"), QStringLiteral("mode")},
                           {QStringLiteral("type"), QStringLiteral("enum")},
                           {QStringLiteral("label"), QStringLiteral("Mode")},
                           {QStringLiteral("default"), QStringLiteral("a")},
                           {QStringLiteral("enumValues"),
                            QJsonArray{
                                QJsonObject{{QStringLiteral("value"), QStringLiteral("a")},
                                            {QStringLiteral("label"), QStringLiteral("A")}},
                                QJsonObject{{QStringLiteral("value"), QStringLiteral("b")},
                                            {QStringLiteral("label"), QStringLiteral("B")}},
                            }},
                       },
                       QJsonObject{
                           {QStringLiteral("key"), QStringLiteral("count")},
                           {QStringLiteral("type"), QStringLiteral("number")},
                           {QStringLiteral("label"), QStringLiteral("Count")},
                           {QStringLiteral("default"), 5},
                           {QStringLiteral("min"), 0},
                           {QStringLiteral("max"), 10},
                       },
                       QJsonObject{
                           {QStringLiteral("key"), QStringLiteral("name")},
                           {QStringLiteral("type"), QStringLiteral("string")},
                           {QStringLiteral("label"), QStringLiteral("Name")},
                           {QStringLiteral("default"), QStringLiteral("")},
                       },
                       QJsonObject{
                           {QStringLiteral("key"), QStringLiteral("tags")},
                           {QStringLiteral("type"), QStringLiteral("string-set")},
                           {QStringLiteral("label"), QStringLiteral("Tags")},
                           {QStringLiteral("default"), QJsonArray{}},
                           {QStringLiteral("enumValues"),
                            QJsonArray{
                                QJsonObject{{QStringLiteral("value"), QStringLiteral("x")},
                                            {QStringLiteral("label"), QStringLiteral("X")}},
                                QJsonObject{{QStringLiteral("value"), QStringLiteral("y")},
                                            {QStringLiteral("label"), QStringLiteral("Y")}},
                            }},
                       },
                       QJsonObject{
                           {QStringLiteral("key"), QStringLiteral("home")},
                           {QStringLiteral("type"), QStringLiteral("string")},
                           {QStringLiteral("label"), QStringLiteral("Home")},
                           {QStringLiteral("default"), QStringLiteral("https://example.com")},
                           {QStringLiteral("topLevel"), true},
                       },
                   }},
              }}},
         }},
    };
    const ManifestData data =
        parseManifests(QJsonDocument(QJsonObject{
                                         {QStringLiteral("schemaVersion"), 1},
                                         {QStringLiteral("apps"), QJsonArray{app}},
                                     })
                           .toJson(QJsonDocument::Compact));
    return data.settingsSections;
}

// demo 全字段 defaults（get 对照基底；JSON 数字一律 double）
QVariantMap demoDefaults() {
    return QVariantMap{
        {QStringLiteral("flag"), false},
        {QStringLiteral("mode"), QStringLiteral("a")},
        {QStringLiteral("count"), 5.0},
        {QStringLiteral("name"), QStringLiteral("")},
        {QStringLiteral("tags"), QVariantList{}},
        {QStringLiteral("home"), QStringLiteral("https://example.com")},
    };
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    qInstallMessageHandler(messageHandler);

    // qrc manifests.json 与主应用同源（configure 期 gen 产物）：真实 schema
    // = 内置 host 外观分区 + browser + pi + terminal 应用分区（host 居首）。
    // 下文各例按 appId 寻址 pi，其余分区在场不参与这些断言。
    const AppRegistry reg;
    const QVariantList realSections = reg.settingsSections();
    check(realSections.size() == 5,
          QStringLiteral(
              "真实 schema：host + browser + pi + quickidea + terminal 五分区（qrc 同源）"));
    {
        SettingsStore probe(realSections,
                            QDir::tempPath() + QStringLiteral("/steer-settings-probe-nonexistent"));
        check(probe.get(QStringLiteral("terminal")) ==
                  QVariantMap{{QStringLiteral("marks"), QVariantList{}}},
              QStringLiteral("真实 schema：terminal.marks 默认空 string-set"));
        const QVariantMap qiDefaults = probe.get(QStringLiteral("quickidea"));
        check(qiDefaults.value(QStringLiteral("editorFontSize")).toInt() == 13 &&
                  qiDefaults.value(QStringLiteral("editorLineHeight")).toDouble() == 1.55 &&
                  qiDefaults.value(QStringLiteral("binding.goto.definition")).toString() ==
                      QStringLiteral("F12"),
              QStringLiteral("真实 schema：quickidea 默认字号 13 / 行高 1.55 / 快捷键默认值"));
    }
    const QVariantList demo = demoSections();
    check(demo.size() == 1 &&
              demo.value(0).toMap().value(QStringLiteral("fields")).toList().size() == 6,
          QStringLiteral("合成 demo schema：五控件 + topLevel 字段经 parseManifests 管线"));

    // ---- 1. defaults：文件缺失 → schema default；无分区 appId 空 map ----
    {
        QTemporaryDir dir;
        SettingsStore store(realSections, dir.path());
        check(store.get(QStringLiteral("pi")) ==
                  QVariantMap{{QStringLiteral("disabledExtensions"), QVariantList{}}},
              QStringLiteral("文件缺失：get(pi) 取 schema default（disabledExtensions=[]）"));
        check(store.get(QStringLiteral("no-such-app")).isEmpty(),
              QStringLiteral("无分区声明 appId：get 空 map"));
        check(!store.set(QStringLiteral("no-such-app"), QVariantMap{{QStringLiteral("x"), 1}}),
              QStringLiteral("无分区声明 appId：set 拒绝（无 schema 不写）"));
        check(!QFile::exists(dir.filePath(QStringLiteral("settings.json"))),
              QStringLiteral("拒绝的 set 不创建文件"));
    }
    {
        QTemporaryDir dir;
        SettingsStore store(demo, dir.path());
        check(store.get(QStringLiteral("demo")) == demoDefaults(),
              QStringLiteral("文件缺失：get(demo) 全字段取 default"));
    }

    // ---- 2. golden 双向锁定（写侧）：真实 pi schema + 遗留未知键 ----
    // 夹具 tests/fixtures/settings-golden.json 由两侧共同负责：这里断言写产物
    // 逐字节等于夹具；pi-harness/src/settings.test.ts 读同一份断言解释一致。
    // 遗留文件模拟手工编辑/其他写者：顶层未知键 sidebarWidth + 分区 pi 内未知键 theme
    {
        QTemporaryDir dir;
        seed(dir, QByteArrayLiteral("{\"pi\":{\"theme\":\"dark\"},\"sidebarWidth\":232}"));
        SettingsStore store(realSections, dir.path());
        check(store.set(QStringLiteral("pi"), QVariantMap{{QStringLiteral("disabledExtensions"),
                                                           QVariantList{QStringLiteral("queue"),
                                                                        QStringLiteral("todos")}}}),
              QStringLiteral("golden：set(pi, disabledExtensions) 成功"));
        QFile golden(QStringLiteral(STEER_SOURCE_DIR "/tests/fixtures/settings-golden.json"));
        check(golden.open(QIODevice::ReadOnly), QStringLiteral("golden 夹具可读"));
        const QByteArray goldenBytes = golden.readAll();
        const QByteArray written = fileBytes(dir);
        if (written != goldenBytes) {
            qDebug().noquote() << "  written:" << written;
            qDebug().noquote() << "  golden :" << goldenBytes;
        }
        check(written == goldenBytes, QStringLiteral("golden：写产物逐字节等于夹具（写侧锁定）"));
        check(store.get(QStringLiteral("pi")) ==
                  QVariantMap{{QStringLiteral("disabledExtensions"),
                               QVariantList{QStringLiteral("queue"), QStringLiteral("todos")}}},
              QStringLiteral("golden：写后 get 现值等于写入值"));
    }

    // ---- 3. topLevel 提升：落根键、不落 pi.disabledExtensions ----
    {
        QTemporaryDir dir;
        SettingsStore store(realSections, dir.path());
        check(store.set(QStringLiteral("pi"), QVariantMap{{QStringLiteral("disabledExtensions"),
                                                           QVariantList{QStringLiteral("todos")}}}),
              QStringLiteral("topLevel：空文件起写成功"));
        const QJsonObject raw = fileObj(dir);
        check(raw.value(QStringLiteral("disabledExtensions")).isArray() &&
                  raw.value(QStringLiteral("disabledExtensions")).toArray().size() == 1,
              QStringLiteral("topLevel：disabledExtensions 落根键"));
        check(!raw.contains(QStringLiteral("pi")),
              QStringLiteral(
                  "topLevel：纯 topLevel 写入不凭空造 pi 分区键（更不落 pi.disabledExtensions）"));
    }

    // ---- 4. 未知键保留 + 浅合并 + 默认规则 <appId>.<key> ----
    {
        QTemporaryDir dir;
        seed(dir, QByteArrayLiteral("{\"demo\":{\"name\":\"old\",\"legacy\":42},\"sidebarWidth\":"
                                    "232,\"otherApp\":{\"k\":1}}"));
        SettingsStore store(demo, dir.path());
        check(store.set(QStringLiteral("demo"), QVariantMap{{QStringLiteral("count"), 7}}),
              QStringLiteral("浅合并：set(demo, count=7) 成功"));
        const QJsonObject raw = fileObj(dir);
        const QJsonObject section = raw.value(QStringLiteral("demo")).toObject();
        check(section.value(QStringLiteral("count")).toDouble() == 7 &&
                  section.value(QStringLiteral("name")).toString() == QStringLiteral("old") &&
                  section.value(QStringLiteral("legacy")).toDouble() == 42,
              QStringLiteral("浅合并：count 落 demo.count，分区内其余键（含未知 legacy）原样保留"));
        check(raw.value(QStringLiteral("sidebarWidth")).toDouble() == 232 &&
                  raw.value(QStringLiteral("otherApp"))
                          .toObject()
                          .value(QStringLiteral("k"))
                          .toDouble() == 1,
              QStringLiteral("未知键保留：顶层 sidebarWidth 与其他应用分区 otherApp 原样保留"));
        QVariantMap expected = demoDefaults();
        expected.insert(QStringLiteral("count"), 7.0);
        expected.insert(QStringLiteral("name"), QStringLiteral("old"));
        check(store.get(QStringLiteral("demo")) == expected,
              QStringLiteral("浅合并后 get：现值 + 其余字段 default"));
        // topLevel 合成字段：写根键、读根键，分区对象不被触碰
        check(store.set(QStringLiteral("demo"),
                        QVariantMap{{QStringLiteral("home"), QStringLiteral("https://steer.app")}}),
              QStringLiteral("topLevel（合成 string 字段）：set 成功"));
        const QJsonObject raw2 = fileObj(dir);
        check(
            raw2.value(QStringLiteral("home")).toString() == QStringLiteral("https://steer.app") &&
                !raw2.value(QStringLiteral("demo")).toObject().contains(QStringLiteral("home")),
            QStringLiteral("topLevel：home 落根键、不落 demo.home"));
        check(store.get(QStringLiteral("demo")).value(QStringLiteral("home")).toString() ==
                  QStringLiteral("https://steer.app"),
              QStringLiteral("topLevel：get 从根键读现值"));
    }

    // ---- 5. schema 校验拒绝（失败不落盘不发信号，整体原子）----
    {
        QTemporaryDir dir;
        SettingsStore store(demo, dir.path());
        int changed = 0;
        QString lastApp;
        QObject::connect(&store, &SettingsStore::settingsChanged, [&](const QString &id) {
            ++changed;
            lastApp = id;
        });

        const QList<QPair<QString, QVariant>> rejects = {
            {QStringLiteral("flag"), QStringLiteral("true")},  // boolean 收字符串
            {QStringLiteral("flag"), 1},                       // boolean 收数字
            {QStringLiteral("mode"), QStringLiteral("c")},     // enum 值域外
            {QStringLiteral("mode"), 5},                       // enum 收数字
            {QStringLiteral("count"), -1},                     // min 越界
            {QStringLiteral("count"), 11},                     // max 越界
            {QStringLiteral("count"), QStringLiteral("5")},    // number 收字符串
            {QStringLiteral("count"), true},                   // number 收 bool
            {QStringLiteral("count"), std::numeric_limits<double>::quiet_NaN()},  // NaN
            {QStringLiteral("name"), 42},                                         // string 收数字
            {QStringLiteral("tags"), QStringLiteral("x")},                   // string-set 非数组
            {QStringLiteral("tags"), QVariantList{QStringLiteral("x"), 7}},  // 元素非字符串
            {QStringLiteral("tags"),
             QVariantList{QStringLiteral("x"), QStringLiteral("z")}},  // 元素值域外
            {QStringLiteral("home"), 42},                              // topLevel string 收数字
            {QStringLiteral("nope"), 1},                               // 未声明键
        };
        for (const auto &pair : rejects) {
            check(!store.set(QStringLiteral("demo"), QVariantMap{{pair.first, pair.second}}),
                  QStringLiteral("校验拒绝：%1").arg(pair.first));
        }
        check(!QFile::exists(dir.filePath(QStringLiteral("settings.json"))) && changed == 0,
              QStringLiteral("校验拒绝：不落盘、不发信号"));
        // 混合 patch（一合法一非法）整体拒绝——无半截提交
        check(!store.set(QStringLiteral("demo"),
                         QVariantMap{{QStringLiteral("count"), 7},
                                     {QStringLiteral("mode"), QStringLiteral("c")}}),
              QStringLiteral("校验拒绝：混合 patch 整体拒绝"));
        check(!QFile::exists(dir.filePath(QStringLiteral("settings.json"))) && changed == 0,
              QStringLiteral("混合拒绝后仍不落盘不发信号"));

        // 合法边界与值域内值
        const QList<QPair<QString, QVariant>> accepts = {
            {QStringLiteral("flag"), true},
            {QStringLiteral("mode"), QStringLiteral("b")},
            {QStringLiteral("count"), 0},   // min 闭区间
            {QStringLiteral("count"), 10},  // max 闭区间
            {QStringLiteral("count"), 5.5},
            {QStringLiteral("name"), QStringLiteral("ok")},
            {QStringLiteral("tags"), QVariantList{}},  // 空集合合法
            {QStringLiteral("tags"), QVariantList{QStringLiteral("y"), QStringLiteral("x")}},
        };
        for (const auto &pair : accepts) {
            check(store.set(QStringLiteral("demo"), QVariantMap{{pair.first, pair.second}}),
                  QStringLiteral("校验放行：%1").arg(pair.first));
        }
        check(changed == static_cast<int>(accepts.size()) && lastApp == QStringLiteral("demo"),
              QStringLiteral("每次成功 set 恰发一次 settingsChanged(appId)"));
        const QByteArray before = fileBytes(dir);
        check(!store.set(QStringLiteral("demo"), QVariantMap{{QStringLiteral("count"), 99}}),
              QStringLiteral("越界拒绝（已有文件）"));
        check(fileBytes(dir) == before && changed == static_cast<int>(accepts.size()),
              QStringLiteral("失败 set 不改既有文件、不发信号"));
    }

    // ---- 6. stateRoot 隔离：显式临时目录互不影响 ----
    {
        QTemporaryDir dirA;
        QTemporaryDir dirB;
        SettingsStore a(demo, dirA.path());
        SettingsStore b(demo, dirB.path());
        check(a.set(QStringLiteral("demo"),
                    QVariantMap{{QStringLiteral("name"), QStringLiteral("A")}}),
              QStringLiteral("隔离：store A 写入成功"));
        check(!QFile::exists(dirB.filePath(QStringLiteral("settings.json"))),
              QStringLiteral("隔离：store B 状态根不受 A 写入影响"));
        check(fileObj(dirA)
                      .value(QStringLiteral("demo"))
                      .toObject()
                      .value(QStringLiteral("name"))
                      .toString() == QStringLiteral("A"),
              QStringLiteral("隔离：A 的产物落在 A 的根"));
    }

    // ---- 7. 原子写（QSaveFile 无残留）+ 坏 JSON 重建 ----
    {
        QTemporaryDir dir;
        SettingsStore store(realSections, dir.path());
        check(store.set(QStringLiteral("pi"), QVariantMap{{QStringLiteral("disabledExtensions"),
                                                           QVariantList{QStringLiteral("ask")}}}),
              QStringLiteral("原子写：set 成功"));
        check(
            QDir(dir.path()).entryList(QDir::Files) == QStringList{QStringLiteral("settings.json")},
            QStringLiteral("原子写：QSaveFile 换名后无残留临时文件"));
        check(!QJsonDocument::fromJson(fileBytes(dir)).isNull(),
              QStringLiteral("原子写：产物是完整合法 JSON"));
    }
    const QList<QByteArray> brokenFiles = {
        QByteArrayLiteral("{ not json"), QByteArrayLiteral("[1, 2, 3]"),
        QByteArrayLiteral("\"scalar\""), QByteArrayLiteral("null"),
        QByteArrayLiteral(""),
    };
    for (const QByteArray &broken : brokenFiles) {
        QTemporaryDir dir;
        seed(dir, broken);
        SettingsStore store(realSections, dir.path());
        s_warnings.clear();
        check(store.get(QStringLiteral("pi")) ==
                  QVariantMap{{QStringLiteral("disabledExtensions"), QVariantList{}}},
              QStringLiteral("坏文件 get 取 defaults（%1…）")
                  .arg(QString::fromUtf8(broken.left(16))));
        check(store.set(QStringLiteral("pi"), QVariantMap{{QStringLiteral("disabledExtensions"),
                                                           QVariantList{QStringLiteral("todos")}}}),
              QStringLiteral("坏文件 set 从空对象重建（%1…）")
                  .arg(QString::fromUtf8(broken.left(16))));
        const QJsonObject raw = fileObj(dir);
        check(raw.size() == 1 && raw.value(QStringLiteral("disabledExtensions")).isArray(),
              QStringLiteral("重建产物只含本次写入键（坏内容不复活）"));
    }
    // 声明字段现值类型不合 → get 回落 default（与 pi-harness 忽略坏字段同口径）
    {
        QTemporaryDir dir;
        seed(dir, QByteArrayLiteral("{\"disabledExtensions\":\"todos\"}"));
        SettingsStore store(realSections, dir.path());
        check(store.get(QStringLiteral("pi")) ==
                  QVariantMap{{QStringLiteral("disabledExtensions"), QVariantList{}}},
              QStringLiteral("读宽容：disabledExtensions 非数组 → default"));
    }
    {
        QTemporaryDir dir;
        seed(dir, QByteArrayLiteral("{\"demo\":{\"count\":\"5\",\"tags\":[\"x\",\"z\"]}}"));
        SettingsStore store(demo, dir.path());
        const QVariantMap got = store.get(QStringLiteral("demo"));
        check(got.value(QStringLiteral("count")).toDouble() == 5.0,
              QStringLiteral("读宽容：number 收字符串 → default"));
        check(
            got.value(QStringLiteral("tags")).toList() ==
                QVariantList{QStringLiteral("x"), QStringLiteral("z")},
            QStringLiteral("读宽容：string-set 逐元素——值域外名 z 保留，不整值回落（th_PNY7KH）"));
    }

    // ---- 10. string-set 逐元素读宽容对齐读者（评审 th_PNY7KH）----
    // 读者 pi-harness/src/settings.ts:49-53：非字符串跳过、字符串 trim 后
    // 生效（trim 后为空跳过）、值域外名字也认、Set 去重。宿主 get 必须同
    // 粒度，否则「sidecar 认、UI 不显示、下一次勾选静默抹掉」
    {
        QTemporaryDir dir;
        seed(dir, QByteArrayLiteral("{\"disabledExtensions\":[\" ask \",\"todos\"]}"));
        SettingsStore store(realSections, dir.path());
        check(store.get(QStringLiteral("pi")) ==
                  QVariantMap{{QStringLiteral("disabledExtensions"),
                               QVariantList{QStringLiteral("ask"), QStringLiteral("todos")}}},
              QStringLiteral(
                  "逐元素宽容：[\" ask \",\"todos\"] → trim 生效 [ask,todos]，不整值回落"));
    }
    {
        QTemporaryDir dir;
        seed(dir, QByteArrayLiteral("{\"disabledExtensions\":[\"legacy-ext\",\"todos\"]}"));
        SettingsStore store(realSections, dir.path());
        check(
            store.get(QStringLiteral("pi")) ==
                QVariantMap{{QStringLiteral("disabledExtensions"),
                             QVariantList{QStringLiteral("legacy-ext"), QStringLiteral("todos")}}},
            QStringLiteral("逐元素宽容：值域外名 legacy-ext 保留（读者也认，改名遗留不丢）"));
    }
    {
        QTemporaryDir dir;
        seed(dir, QByteArrayLiteral(
                      "{\"disabledExtensions\":[\" ask \",7,null,\"\",\"  \",\"todos\",\"ask\"]}"));
        SettingsStore store(realSections, dir.path());
        check(store.get(QStringLiteral("pi")) ==
                  QVariantMap{{QStringLiteral("disabledExtensions"),
                               QVariantList{QStringLiteral("ask"), QStringLiteral("todos")}}},
              QStringLiteral("逐元素宽容：非字符串跳过/trim 后空跳过/去重（读者 Set 同款）"));
    }
    // 写侧纪律（th_PNY7KH 写侧半边）：已存在的值域外元素保留（读者认改名遗留），
    // 新增的值域外元素拒绝（防笔误）；值域内 patch 正常落盘保未知键
    {
        QTemporaryDir dir;
        seed(dir,
             QByteArrayLiteral("{\"disabledExtensions\":[\"legacy-ext\"],\"sidebarWidth\":232}"));
        SettingsStore store(realSections, dir.path());
        check(store.set(QStringLiteral("pi"),
                        QVariantMap{
                            {QStringLiteral("disabledExtensions"),
                             QVariantList{QStringLiteral("legacy-ext"), QStringLiteral("todos")}}}),
              QStringLiteral("写侧保留已存在值域外元素（legacy-ext 遗留 + todos 名册内）"));
        check(!store.set(QStringLiteral("pi"),
                         QVariantMap{{QStringLiteral("disabledExtensions"),
                                      QVariantList{QStringLiteral("brand-new-ext")}}}),
              QStringLiteral("写侧拒新增值域外元素（宽容只保已存在的遗留，防笔误）"));
        check(store.set(QStringLiteral("pi"), QVariantMap{{QStringLiteral("disabledExtensions"),
                                                           QVariantList{QStringLiteral("todos")}}}),
              QStringLiteral("写侧值域内 patch 成功"));
        const QJsonObject raw = fileObj(dir);
        check(raw.value(QStringLiteral("sidebarWidth")).toDouble() == 232,
              QStringLiteral("宽容读后写入：未知键仍原样保留"));
    }

    // ---- 11. open 失败区分（评审 th_WZ2B8G）----
    // NotFound → 空对象（用例 1 已覆盖）；存在但打不开 → 告警 + set 拒绝
    // 落盘，原内容不被空重建经 QSaveFile 换名抹掉。模拟「曾 sudo 跑过一
    // 次，属主 root/0600」：chmod 000（root 绕过权限位，euid==0 跳过）；
    // 目录占位 settings.json 是另一确定性不可读形态（root 下也成立）
#ifdef Q_OS_UNIX
    if (geteuid() != 0) {
        QTemporaryDir dir;
        const QString path = dir.filePath(QStringLiteral("settings.json"));
        const QByteArray original =
            QByteArrayLiteral("{\"disabledExtensions\":[\"todos\"],\"sidebarWidth\":232}");
        seed(dir, original);
        QFile::setPermissions(path, {});
        SettingsStore store(realSections, dir.path());
        int changed = 0;
        QObject::connect(&store, &SettingsStore::settingsChanged,
                         [&](const QString &) { ++changed; });
        s_warnings.clear();
        check(store.get(QStringLiteral("pi")) ==
                  QVariantMap{{QStringLiteral("disabledExtensions"), QVariantList{}}},
              QStringLiteral("不可读文件：get 仍宽容取 defaults（绝不阻止读）"));
        check(!s_warnings.isEmpty(), QStringLiteral("不可读文件：open 失败出告警（不再静默）"));
        s_warnings.clear();
        check(!store.set(QStringLiteral("pi"), QVariantMap{{QStringLiteral("disabledExtensions"),
                                                            QVariantList{QStringLiteral("ask")}}}),
              QStringLiteral("不可读文件：set 拒绝落盘（不从空对象重建）"));
        check(changed == 0 && !s_warnings.isEmpty(),
              QStringLiteral("不可读文件：拒绝的 set 不发信号、有告警"));
        QFile::setPermissions(path, QFileDevice::ReadOwner | QFileDevice::WriteOwner);
        check(fileBytes(dir) == original,
              QStringLiteral("不可读文件：原内容原样保留（未被换名抹掉）"));
        check(store.set(QStringLiteral("pi"), QVariantMap{{QStringLiteral("disabledExtensions"),
                                                           QVariantList{QStringLiteral("ask")}}}),
              QStringLiteral("权限恢复后 set 恢复正常"));
    }
#endif
    {
        QTemporaryDir dir;
        const QString path = dir.filePath(QStringLiteral("settings.json"));
        QDir().mkpath(path);  // 目录占位：QFile 打不开目录，exists 为 true
        SettingsStore store(realSections, dir.path());
        s_warnings.clear();
        check(store.get(QStringLiteral("pi")) ==
                  QVariantMap{{QStringLiteral("disabledExtensions"), QVariantList{}}},
              QStringLiteral("目录占位：get 宽容取 defaults"));
        check(!s_warnings.isEmpty(), QStringLiteral("目录占位：open 失败出告警"));
        check(!store.set(QStringLiteral("pi"), QVariantMap{{QStringLiteral("disabledExtensions"),
                                                            QVariantList{QStringLiteral("ask")}}}),
              QStringLiteral("目录占位：set 拒绝落盘"));
        check(QDir(path).entryList(QDir::Files | QDir::NoDotAndDotDot).isEmpty(),
              QStringLiteral("目录占位：拒绝的 set 未往目录里写文件"));
    }
    // 空 patch：合法（无键可校验），文件缺失时重建空对象
    {
        QTemporaryDir dir;
        SettingsStore store(demo, dir.path());
        int changed = 0;
        QObject::connect(&store, &SettingsStore::settingsChanged,
                         [&](const QString &) { ++changed; });
        check(store.set(QStringLiteral("demo"), QVariantMap{}), QStringLiteral("空 patch 放行"));
        check(fileBytes(dir) == QByteArrayLiteral("{}") && changed == 1,
              QStringLiteral("空 patch：缺失文件重建空对象并发信号"));
    }

    // ---- 12. host.appearance（评审 th_Y10PBC）：宿主外观分区的读写契约 ----
    {
        QTemporaryDir dir;
        SettingsStore store(realSections, dir.path());
        check(store.get(QStringLiteral("host")) ==
                  QVariantMap{{QStringLiteral("appearance"), QStringLiteral("system")}},
              QStringLiteral("host.appearance：文件缺失 get 回落 default system"));
    }
    {
        QTemporaryDir dir;
        SettingsStore store(realSections, dir.path());
        int changed = 0;
        QString lastApp;
        QObject::connect(&store, &SettingsStore::settingsChanged, [&](const QString &id) {
            ++changed;
            lastApp = id;
        });
        check(store.set(QStringLiteral("host"),
                        QVariantMap{{QStringLiteral("appearance"), QStringLiteral("dark")}}),
              QStringLiteral("host.appearance：set(dark) 成功"));
        const QJsonObject raw = fileObj(dir);
        check(raw.value(QStringLiteral("host"))
                      .toObject()
                      .value(QStringLiteral("appearance"))
                      .toString() == QStringLiteral("dark"),
              QStringLiteral("host.appearance：落 host.appearance 嵌套键（非 topLevel）"));
        check(changed == 1 && lastApp == QStringLiteral("host"),
              QStringLiteral("host.appearance：恰发一次 settingsChanged(\"host\")"));
        check(store.get(QStringLiteral("host")) ==
                  QVariantMap{{QStringLiteral("appearance"), QStringLiteral("dark")}},
              QStringLiteral("host.appearance：写后 get 现值等于写入值（往返）"));
    }
    {
        QTemporaryDir dir;
        SettingsStore store(realSections, dir.path());
        int changed = 0;
        QObject::connect(&store, &SettingsStore::settingsChanged,
                         [&](const QString &) { ++changed; });
        check(!store.set(QStringLiteral("host"),
                         QVariantMap{{QStringLiteral("appearance"), QStringLiteral("auto")}}),
              QStringLiteral("host.appearance：域外值 auto 拒绝（enum 值域 light/dark/system）"));
        check(!QFile::exists(dir.filePath(QStringLiteral("settings.json"))) && changed == 0,
              QStringLiteral("host.appearance：拒绝的 set 不落盘不发信号"));
    }

    // ---- 8/9. STEER_STATE_ROOT env 同源 + QML 单例纪律 + schema 懒取 ----
    // 生产路径复刻：引擎注册单例 → singletonInstance 取同一实例；SettingsStore
    // 默认构造经 env 派生状态根，schema 经引擎 AppRegistry 单例懒取（不自行 new）
    {
        QTemporaryDir envDir;
        qputenv("STEER_STATE_ROOT", envDir.path().toUtf8());
        QQmlEngine engine;
        qmlRegisterSingletonType<AppRegistry>(
            "Steer", 1, 0, "AppRegistry",
            [](QQmlEngine *qmlEngine, QJSEngine *jsEngine) -> QObject * {
                return AppRegistry::create(qmlEngine, jsEngine);
            });
        qmlRegisterSingletonType<SettingsStore>(
            "Steer", 1, 0, "SettingsStore",
            [](QQmlEngine *qmlEngine, QJSEngine *jsEngine) -> QObject * {
                return SettingsStore::create(qmlEngine, jsEngine);
            });
        auto *first = engine.singletonInstance<SettingsStore *>(QStringLiteral("Steer"),
                                                                QStringLiteral("SettingsStore"));
        auto *second = engine.singletonInstance<SettingsStore *>(QStringLiteral("Steer"),
                                                                 QStringLiteral("SettingsStore"));
        check(first && first == second,
              QStringLiteral("引擎单例缓存：singletonInstance 两次取同一实例"));
        check(first && first->get(QStringLiteral("pi")) ==
                           QVariantMap{{QStringLiteral("disabledExtensions"), QVariantList{}}},
              QStringLiteral("schema 懒取：经引擎 AppRegistry 单例拿到真实 pi schema（defaults）"));
        check(first && first->set(QStringLiteral("pi"),
                                  QVariantMap{{QStringLiteral("disabledExtensions"),
                                               QVariantList{QStringLiteral("todos")}}}),
              QStringLiteral("env 状态根：引擎单例 set 成功"));
        check(QFile::exists(envDir.filePath(QStringLiteral("settings.json"))) &&
                  fileObj(envDir).value(QStringLiteral("disabledExtensions")).isArray(),
              QStringLiteral("STEER_STATE_ROOT 同源：产物落 env 指向的临时根（不碰 ~/.steer）"));
        auto *manual = SettingsStore::create(&engine, nullptr);
        check(manual && manual != first,
              QStringLiteral("纪律理由：create() 自 new 是新实例（须向引擎要同一份）"));
        delete manual;
        qunsetenv("STEER_STATE_ROOT");
    }

    qDebug().noquote() << (s_failures == 0 ? QStringLiteral("ALL PASS")
                                           : QStringLiteral("%1 FAILURES").arg(s_failures));
    return s_failures == 0 ? 0 : 1;
}