// ts_shots：高亮对照截图台架（P2 验收，offscreen 不弹窗）。
// TsHighlighter(tree-sitter) 与词法器（Highlight C++ 单例）同码对照，深/浅各一张，
// 落 build/shots/ts/；同时输出 1000 行性能数字（stdout PERF 行）。
// 与 hl_test 共用 hl/ 源码与查询资源；不注册进 ctest（产物型台架）。
// 运行：./build/ts_shots --out build/shots/ts
#include <Highlight.h>
#include <QtQml/qqml.h>
#include <TsHighlighter.h>

#include <QDir>
#include <QGuiApplication>
#include <QImage>
#include <QQuickItem>
#include <QQuickView>
#include <QTimer>
#include <QUrl>
#include <QtQml/QQmlEngine>
#include <cstdio>
#include <cstring>
#include <functional>

namespace {

// 1000 行级 JS 基准样本：11 行块 × 92 ≈ 1012 行（含关键字/字符串/注释/模板串）
QString makeThousandLines() {
    const QStringList block = {
        QStringLiteral("// benchmark block"),
        QStringLiteral("export function compute(values, factor) {"),
        QStringLiteral("  const scaled = values.map((v) => v * factor);"),
        QStringLiteral("  let total = 0;"),
        QStringLiteral("  for (const v of scaled) {"),
        QStringLiteral("    if (v > MAX_THRESHOLD) total += v * 2;"),
        QStringLiteral("    else total -= v;"),
        QStringLiteral("  }"),
        QStringLiteral("  return `total=${total}`;"),
        QStringLiteral("}"),
        QStringLiteral(""),
    };
    const QString joined = block.join(QLatin1Char('\n')) + QLatin1Char('\n');
    QString out;
    out.reserve(joined.size() * 92);
    for (int i = 0; i < 92; ++i) out += joined;
    return out;
}

}  // namespace

int main(int argc, char *argv[]) {
    // 与 render_test 同约定：QT_QPA_PLATFORM 未设时测试进程内强制 offscreen
    if (qEnvironmentVariableIsEmpty("QT_QPA_PLATFORM")) qputenv("QT_QPA_PLATFORM", "offscreen");
    QGuiApplication app(argc, argv);

    QString outDir = QStringLiteral("build/shots/ts");
    const QStringList args = QGuiApplication::arguments();
    for (int i = 1; i < args.size(); ++i) {
        if (args.at(i) == QLatin1String("--out") && i + 1 < args.size()) outDir = args.at(i + 1);
    }
    QDir().mkpath(outDir);

    TsHighlighter highlighter;
    Highlight lexer;
    qmlRegisterSingletonInstance("TsShots", 1, 0, "TsHighlighter", &highlighter);
    qmlRegisterSingletonInstance("TsShots", 1, 0, "Highlight", &lexer);

    QQuickView view;
    view.setResizeMode(QQuickView::SizeRootObjectToView);
    view.resize(880, 1180);
    view.setSource(QUrl(QString::fromUtf8(TS_SHOTS_VIEW)));
    if (view.status() != QQuickView::Ready && view.status() != QQuickView::Loading) {
        std::printf("FAIL ts_shots: view not ready (%d)\n", static_cast<int>(view.status()));
        return 1;
    }
    view.show();

    QObject *root = view.rootObject();
    if (!root) {
        std::printf("FAIL ts_shots: no root object\n");
        return 1;
    }

    const auto perf = [&highlighter]() {
        const QString code = makeThousandLines();
        const int iterations = 5;
        const double ms =
            highlighter.benchmarkMs(code, QStringLiteral("javascript"), true, iterations);
        const qsizetype bytes =
            highlighter.highlight(code, QStringLiteral("javascript"), true, QVariantMap()).size();
        std::printf("PERF ts 1000-line(%d lines): %.2f ms/iter (%d iters), html %lld chars\n",
                    static_cast<int>(code.count(QLatin1Char('\n'))), ms, iterations,
                    static_cast<long long>(bytes));
        std::fflush(stdout);
    };

    const auto shoot = [&view, root, outDir](bool light, const QString &name,
                                             std::function<void()> next) {
        root->setProperty("light", light);
        QTimer::singleShot(250, &view, [&view, outDir, name, next]() {
            const QImage img = view.grabWindow();
            const QString path = outDir + QLatin1Char('/') + name;
            const bool ok = img.save(path);
            std::printf("SHOT %s saved=%d (%dx%d)\n", qPrintable(path), static_cast<int>(ok),
                        img.width(), img.height());
            std::fflush(stdout);
            next();
        });
    };

    // 深色 → 浅色 → 性能数字 → 退出（offscreen grab 需留给渲染事件循环余量）
    QTimer::singleShot(400, &view, [&]() {
        shoot(false, QStringLiteral("ts-vs-lex-dark.png"), [&]() {
            shoot(true, QStringLiteral("ts-vs-lex-light.png"), [&]() {
                perf();
                QGuiApplication::quit();
            });
        });
    });
    QTimer::singleShot(30000, &view, []() {
        std::printf("FAIL ts_shots: timeout\n");
        QGuiApplication::exit(2);
    });

    return QGuiApplication::exec();
}
