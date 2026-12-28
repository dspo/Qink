// sheet_exposure_test：SheetExposure 协议端点的 headless 回归。
// 覆盖 API 声明规范化（方法数/重复名/字段截断/风险枚举）、状态上报限额与
// revision 自动递增、available 状态机与 respond/responseReady 信号。
#include <QCoreApplication>
#include <QEventLoop>
#include <QTimer>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "host/SheetConfirmation.h"
#include "host/SheetExposure.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

void testConfirmationGate() {
    SheetConfirmationGate gate;
    SheetConfirmationGate::RequestResult result =
        gate.request(QStringLiteral("r0"), QStringLiteral("k0"), 200);
    check(!result.pending && result.code == QStringLiteral("not_granted"),
          "ConfirmationGate UI not ready -> not_granted (fail-closed)");

    gate.setUiReady(true);
    QString approvedId;
    QString deniedId;
    QString deniedCode;
    QString deniedMessage;
    QObject::connect(&gate, &SheetConfirmationGate::approved,
                     [&approvedId](const QString &id) { approvedId = id; });
    QObject::connect(&gate, &SheetConfirmationGate::denied,
                     [&deniedId, &deniedCode, &deniedMessage](
                         const QString &id, const QString &code, const QString &message) {
                         deniedId = id;
                         deniedCode = code;
                         deniedMessage = message;
                     });

    result = gate.request(QStringLiteral("r1"), QStringLiteral("k1"), 1000);
    check(result.pending && gate.isPending(QStringLiteral("r1")),
          "ConfirmationGate pending with UI ready");
    const bool deniedResolved = gate.resolve(QStringLiteral("r1"), false);
    check(deniedResolved && deniedId == QStringLiteral("r1") &&
              deniedCode == QStringLiteral("denied_by_user") &&
              !gate.isPending(QStringLiteral("r1")),
          "ConfirmationGate reject -> denied_by_user");

    approvedId.clear();
    deniedId.clear();
    result = gate.request(QStringLiteral("r2"), QStringLiteral("k2"), 1000);
    const bool approvedResolved = gate.resolve(QStringLiteral("r2"), true);
    check(result.pending && approvedResolved && approvedId == QStringLiteral("r2") &&
              deniedId.isEmpty(),
          "ConfirmationGate approve -> approved signal");

    result = gate.request(QStringLiteral("r3"), QStringLiteral("dup"), 1000);
    const SheetConfirmationGate::RequestResult duplicate =
        gate.request(QStringLiteral("r4"), QStringLiteral("dup"), 1000);
    check(result.pending && !duplicate.pending &&
              duplicate.code == QStringLiteral("confirmation_in_progress"),
          "ConfirmationGate duplicate key -> confirmation_in_progress");
    gate.resolve(QStringLiteral("r3"), false);

    deniedId.clear();
    deniedCode.clear();
    deniedMessage.clear();
    result = gate.request(QStringLiteral("r5"), QStringLiteral("kTimeout"), 30);
    QEventLoop loop;
    QTimer::singleShot(100, &loop, &QEventLoop::quit);
    loop.exec();
    check(result.pending && deniedId == QStringLiteral("r5") &&
              deniedCode == QStringLiteral("denied_by_user") &&
              deniedMessage.contains(QStringLiteral("timed out")),
          "ConfirmationGate timeout -> denied_by_user");

    result = gate.request(QStringLiteral("r6"), QStringLiteral("k6"), 1000);
    check(result.pending && gate.forget(QStringLiteral("r6")) &&
              !gate.isPending(QStringLiteral("r6")),
          "ConfirmationGate forget clears pending without signal");
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);

    SheetExposure exposure(QStringLiteral("web:test"));
    int declarationChanges = 0;
    int statusChanges = 0;
    int availableChanges = 0;
    QObject::connect(&exposure, &SheetExposure::declarationChanged,
                     [&declarationChanges]() { ++declarationChanges; });
    QObject::connect(&exposure, &SheetExposure::statusChanged,
                     [&statusChanges]() { ++statusChanges; });
    QObject::connect(&exposure, &SheetExposure::availableChanged,
                     [&availableChanges]() { ++availableChanges; });

    QVariantList methods;
    for (int i = 0; i < 80; ++i) {
        methods.append(QVariantMap{
            {QStringLiteral("name"), QStringLiteral("m%1").arg(i)},
            {QStringLiteral("summary"), QString(300, QChar('s'))},
            {QStringLiteral("sideEffect"), QStringLiteral("local")},
            {QStringLiteral("risk"), QStringLiteral("write")},
        });
    }
    methods.append(QVariantMap{
        {QStringLiteral("name"), QStringLiteral("m0")},
        {QStringLiteral("summary"), QStringLiteral("duplicate")},
    });
    methods.append(QVariantMap{
        {QStringLiteral("name"), QStringLiteral("")},
        {QStringLiteral("summary"), QStringLiteral("empty name skipped")},
    });
    exposure.declareApi(QVariantMap{
        {QStringLiteral("protocol"), 1},
        {QStringLiteral("api"),
         QVariantMap{
             {QStringLiteral("name"), QStringLiteral("demo")},
             {QStringLiteral("version"), QStringLiteral("demo.v1")},
             {QStringLiteral("revision"), 7},
             {QStringLiteral("summary"), QString(300, QChar('a'))},
             {QStringLiteral("guide"), QString(9000, QChar('g'))},
             {QStringLiteral("methods"), methods},
         }},
    });
    const QVariantMap api = exposure.declaration().value(QStringLiteral("api")).toMap();
    const QVariantList declaredMethods = api.value(QStringLiteral("methods")).toList();
    const QVariantMap firstMethod = declaredMethods.value(0).toMap();
    check(
        declarationChanges == 1 && exposure.apiRevision() == 7 && declaredMethods.size() == 64 &&
            firstMethod.value(QStringLiteral("name")).toString() == QStringLiteral("m0") &&
            firstMethod.value(QStringLiteral("summary")).toString().size() == 200 &&
            firstMethod.value(QStringLiteral("sideEffect")).toString() == QStringLiteral("local") &&
            firstMethod.value(QStringLiteral("risk")).toString() == QStringLiteral("write"),
        "SheetExposure declaration: cap methods, clamp summary, dedupe names");
    check(api.value(QStringLiteral("summary")).toString().size() == 200 &&
              api.value(QStringLiteral("guide")).toString().size() == 8000 &&
              exposure.hasMethod(QStringLiteral("m63")) &&
              !exposure.hasMethod(QStringLiteral("m64")) &&
              exposure.methodDeclaration(QStringLiteral("m1"))
                      .value(QStringLiteral("sideEffect"))
                      .toString() == QStringLiteral("local"),
          "SheetExposure declaration: summary/guide caps + method lookup");

    // 无效 sideEffect/risk 回退安全值；缺省 revision 自动递增
    exposure.declareApi(QVariantMap{
        {QStringLiteral("protocol"), 1},
        {QStringLiteral("api"),
         QVariantMap{
             {QStringLiteral("name"), QStringLiteral("demo")},
             {QStringLiteral("version"), QStringLiteral("demo.v2")},
             {QStringLiteral("methods"),
              QVariantList{QVariantMap{
                  {QStringLiteral("name"), QStringLiteral("run")},
                  {QStringLiteral("sideEffect"), QStringLiteral("bogus")},
                  {QStringLiteral("risk"), QStringLiteral("bogus")},
              }}},
         }},
    });
    const QVariantMap fallback = exposure.methodDeclaration(QStringLiteral("run"));
    check(fallback.value(QStringLiteral("sideEffect")).toString() == QStringLiteral("none") &&
              fallback.value(QStringLiteral("risk")).toString() == QStringLiteral("read") &&
              exposure.apiRevision() == 8 && declarationChanges == 2,
          "SheetExposure declaration: invalid enum fallback + revision bump");

    QVariantMap hugeData;
    for (int i = 0; i < 100; ++i)
        hugeData.insert(QStringLiteral("key%1").arg(i), QString(120, QChar('v')));
    exposure.reportStatus(QVariantMap{
        {QStringLiteral("summary"), QString(300, QChar('x'))},
        {QStringLiteral("data"), hugeData},
    });
    const QVariantMap status = exposure.status();
    check(statusChanges == 1 && exposure.statusRevision() == 1 &&
              status.value(QStringLiteral("summary")).toString().size() == 200 &&
              status.value(QStringLiteral("data"))
                  .toMap()
                  .value(QStringLiteral("truncated"))
                  .toBool(),
          "SheetExposure status: summary cap + oversized data truncated");
    exposure.reportStatus(QVariantMap{{QStringLiteral("summary"), QStringLiteral("ok")}});
    check(statusChanges == 2 && exposure.statusRevision() == 2 &&
              exposure.status().value(QStringLiteral("summary")).toString() == QStringLiteral("ok"),
          "SheetExposure status: revision auto-increments");

    exposure.setAvailable(true);
    exposure.setAvailable(true);
    check(availableChanges == 1 && exposure.available(),
          "SheetExposure available: setter equality guard");
    exposure.shutdown();
    check(availableChanges == 2 && !exposure.available(),
          "SheetExposure shutdown: clears available");

    QString respondedId;
    QVariantMap responded;
    QObject::connect(
        &exposure, &SheetExposure::responseReady,
        [&respondedId, &responded](const QString &requestId, const QVariantMap &result) {
            respondedId = requestId;
            responded = result;
        });
    exposure.respond(QStringLiteral("r-1"), QVariantMap{{QStringLiteral("ok"), true}});
    check(respondedId == QStringLiteral("r-1") && responded.value(QStringLiteral("ok")).toBool(),
          "SheetExposure respond emits responseReady");

    SheetExposure invalid(QStringLiteral("web:invalid"));
    invalid.declareApi(QVariantMap{});
    check(invalid.declaration().isEmpty(), "SheetExposure ignores declaration without api");

    testConfirmationGate();

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
