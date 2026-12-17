// attention_registry_test：宿主注意力投影 C++ 单例回归（原
// Steer/AttentionRegistry.qml 迁入 C++ 后的语义锁定）。纯控制台
// QCoreApplication。验证：ctest -R attention_registry 或 ./build/attention_registry_test
#include <QCoreApplication>
#include <QStringList>
#include <QVariantMap>
#include <cstdio>

#include "host/AttentionRegistry.h"

using steer::host::AttentionRegistry;

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    AttentionRegistry reg;
    QVariantList raised;
    QVariantList cleared;
    int changed = 0;
    QObject::connect(&reg, &AttentionRegistry::raised, &app,
                     [&](const QVariantMap &entry) { raised.append(entry); });
    QObject::connect(&reg, &AttentionRegistry::cleared, &app,
                     [&](const QVariantMap &entry) { cleared.append(entry); });
    QObject::connect(&reg, &AttentionRegistry::changed, &app, [&] { ++changed; });

    check(reg.keyOf(QStringLiteral("s1"), QStringLiteral("a1")) == QStringLiteral("sheet:s1") &&
              reg.keyOf(QString(), QStringLiteral("a1")) == QStringLiteral("channel:a1") &&
              reg.keyOf(QString(), QString()).isEmpty(),
          "keyOf sheet/channel/empty");

    check(!reg.has(QStringLiteral("s1"), QString()) && reg.count() == 0, "empty registry");
    reg.raise(QStringLiteral("browser"), QStringLiteral("s1"), QString());
    check(reg.has(QStringLiteral("s1"), QString()) && reg.count() == 1 && raised.size() == 1 &&
              changed == 1,
          "raise registers entry and signals");
    const QVariantMap first = raised.value(0).toMap();
    check(first.value(QStringLiteral("key")).toString() == QStringLiteral("sheet:s1") &&
              first.value(QStringLiteral("appId")).toString() == QStringLiteral("browser") &&
              first.value(QStringLiteral("sheetId")).toString() == QStringLiteral("s1") &&
              first.value(QStringLiteral("address")).toString().isEmpty(),
          "entry fields");

    // 同 key 去重（attention 边沿去重）
    reg.raise(QStringLiteral("browser"), QStringLiteral("s1"), QString());
    check(reg.count() == 1 && raised.size() == 1 && changed == 1, "raise duplicate ignored");

    reg.raise(QStringLiteral("pi"), QString(), QStringLiteral("addr-1"));
    reg.raise(QStringLiteral("pi"), QStringLiteral("s2"), QString());
    check(reg.count() == 3 && reg.entriesList().size() == 3, "channel and second sheet entries");
    check(reg.entriesOfApp(QStringLiteral("pi")).size() == 2 &&
              reg.entriesOfApp(QStringLiteral("other")).isEmpty(),
          "entriesOfApp filter");
    check(reg.entriesList().value(0).toMap().value(QStringLiteral("sheetId")).toString() ==
                  QStringLiteral("s1") &&
              reg.entriesList().value(1).toMap().value(QStringLiteral("address")).toString() ==
                  QStringLiteral("addr-1"),
          "entriesList preserves insertion order");

    // clear 幂等并带出被删条目
    reg.clear(QStringLiteral("s1"), QString());
    check(!reg.has(QStringLiteral("s1"), QString()) && reg.count() == 2 && cleared.size() == 1 &&
              cleared.value(0).toMap().value(QStringLiteral("appId")).toString() ==
                  QStringLiteral("browser"),
          "clear removes and emits cleared entry");
    reg.clear(QStringLiteral("s1"), QString());
    reg.clear(QString(), QString());
    check(cleared.size() == 1 && reg.count() == 2, "clear missing/empty is no-op");

    reg.dropAddress(QStringLiteral("addr-1"));
    check(!reg.has(QString(), QStringLiteral("addr-1")) && reg.count() == 1, "dropAddress");
    reg.dropSheet(QStringLiteral("s2"));
    check(reg.count() == 0 && cleared.size() == 3 && changed == 6, "dropSheet and change counts");

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
