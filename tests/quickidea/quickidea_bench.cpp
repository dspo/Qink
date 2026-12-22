// quickidea_bench —— QuickIdeaController + EditorView 每键同步路径 headless 基准。
//
// 用 tests/quickidea/fake_server.py 作为 sidecar 夹具，真实走 QuickIdeaController
// 的 openProject/openFile/attachPaneEditor 流程，然后测一次键入在 GUI 线程上的
// 同步成本：
//   * edit：view.insertAt()（EditorView 事务采纳 + signals → 控制层
//     changesCommitted/cursorPositionChanged/selectionChanged →
//     enqueueDocumentEditFor / updateCursorText / syncCompletionContext 等
//     同步回调，含其中多次 view->text() 全文拷贝）；
//   * frame：debugVisibleFormats() + debugDecorationRects()（与 updatePaintNode
//     同源的可见行布局/格式/装饰收集；含测试探针 QVariant 回读开销，不含
//     QSGTextNode 几何与 GPU 提交）。
//
// 不含：sidecar 异步往返、自动保存/syntax 定时器、真实 paint/GPU、QML 绑定。
// 同步循环内不泵事件循环，因此测的是单键主线程同步开销；setup 时间不计量。
// 详见 docs/quickidea-perf-baseline.md。
//
// 用法：quickidea_bench [--json <path>] [--iterations N]

#include <quickmirror/view/editor_view.h>

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSizeF>
#include <QString>
#include <QSysInfo>
#include <QTemporaryDir>
#include <QVector>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <functional>
#include <vector>

#include "completion_model.h"
#include "ide_server_host.h"
#include "markdown_document.h"
#include "quick_idea_controller.h"

#if !defined(Q_OS_WIN)
#include <sys/resource.h>
#endif

namespace {

quint64 currentRssBytes() {
#if !defined(Q_OS_WIN)
    struct rusage ru{};
    if (getrusage(RUSAGE_SELF, &ru) == 0) {
#if defined(Q_OS_MACOS)
        return static_cast<quint64>(ru.ru_maxrss);
#else
        return static_cast<quint64>(ru.ru_maxrss) * 1024ull;
#endif
    }
#endif
    return 0;
}

struct Phase {
    std::vector<qint64> samples;

    void add(qint64 ns) { samples.push_back(ns); }

    [[nodiscard]] QJsonObject toJson() const {
        QJsonObject object;
        if (samples.empty()) {
            return object;
        }
        std::vector<double> sorted;
        sorted.reserve(samples.size());
        double sum = 0.0;
        for (const qint64 value : samples) {
            sorted.push_back(static_cast<double>(value));
            sum += static_cast<double>(value);
        }
        std::sort(sorted.begin(), sorted.end());
        const auto quantile = [&sorted](double q) {
            if (sorted.size() == 1) {
                return sorted.front();
            }
            const double pos = q * static_cast<double>(sorted.size() - 1);
            const auto lo = static_cast<std::size_t>(std::floor(pos));
            const auto hi = static_cast<std::size_t>(std::ceil(pos));
            const double fraction = pos - static_cast<double>(lo);
            return sorted[lo] * (1.0 - fraction) + sorted[hi] * fraction;
        };
        object.insert(QStringLiteral("iterations"), static_cast<int>(samples.size()));
        object.insert(QStringLiteral("p50_ns"), quantile(0.50));
        object.insert(QStringLiteral("p95_ns"), quantile(0.95));
        object.insert(QStringLiteral("mean_ns"), sum / static_cast<double>(samples.size()));
        object.insert(QStringLiteral("min_ns"), sorted.front());
        object.insert(QStringLiteral("max_ns"), sorted.back());
        return object;
    }
};

struct Scenario {
    QString name;
    std::vector<std::pair<QString, Phase>> phases;
    QJsonObject extra;

    [[nodiscard]] QJsonObject toJson() const {
        QJsonObject object;
        object.insert(QStringLiteral("name"), name);
        QJsonObject phasesObject;
        for (const auto &[phaseName, phase] : phases) {
            phasesObject.insert(phaseName, phase.toJson());
        }
        object.insert(QStringLiteral("phases"), phasesObject);
        for (auto it = extra.constBegin(); it != extra.constEnd(); ++it) {
            object.insert(it.key(), it.value());
        }
        return object;
    }
};

QString makeCppDoc(int lines) {
    QString doc;
    doc.reserve(static_cast<qsizetype>(lines) * 38);
    for (int i = 0; i < lines; ++i) {
        doc += QStringLiteral("int value_%1 = %2 + %2;\n").arg(i, 6, 10, QLatin1Char('0')).arg(i);
    }
    return doc;
}

int offsetOfLine(const QString &doc, int lineIndex) {
    int pos = 0;
    for (int i = 0; i < lineIndex; ++i) {
        const qsizetype newline = doc.indexOf(QLatin1Char('\n'), pos);
        if (newline < 0) {
            break;
        }
        pos = static_cast<int>(newline + 1);
    }
    return pos;
}

// 可见行 frame 探针（既有测试探针；含 QVariant 回读开销，仅基准使用）。
int probeVisibleFrame(quickmirror::view::EditorView *view) {
    const QVariantList formats = view->debugVisibleFormats();
    const QVariantList rects = view->debugDecorationRects();
    return static_cast<int>(formats.size() + rects.size());
}

bool writeTextFile(const QString &path, const QString &text) {
    QFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        return false;
    }
    const QByteArray bytes = text.toUtf8();
    return file.write(bytes) == bytes.size();
}

bool waitUntil(const std::function<bool()> &predicate, int timeoutMs) {
    QElapsedTimer timer;
    timer.start();
    while (!predicate() && timer.elapsed() < timeoutMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
    }
    return predicate();
}

void printScenario(const QJsonObject &scenario) {
    const QString name = scenario.value(QStringLiteral("name")).toString();
    const QJsonObject phases = scenario.value(QStringLiteral("phases")).toObject();
    for (auto it = phases.constBegin(); it != phases.constEnd(); ++it) {
        const QJsonObject stats = it.value().toObject();
        std::printf("[bench] %-30s %-8s n=%-3d p50=%8.3fms p95=%8.3fms min=%8.3fms max=%8.3fms\n",
                    name.toUtf8().constData(), it.key().toUtf8().constData(),
                    stats.value(QStringLiteral("iterations")).toInt(),
                    stats.value(QStringLiteral("p50_ns")).toDouble() / 1e6,
                    stats.value(QStringLiteral("p95_ns")).toDouble() / 1e6,
                    stats.value(QStringLiteral("min_ns")).toDouble() / 1e6,
                    stats.value(QStringLiteral("max_ns")).toDouble() / 1e6);
    }
    std::fflush(stdout);
}

bool runControllerTypingScenario(const QString &rootDir, const QString &name, int lines,
                                 int iterations, Scenario *scenario) {
    const QString projectDir = QDir(rootDir).filePath(QStringLiteral("project_") + name);
    const QString filePath = QDir(projectDir).filePath(QStringLiteral("main.cpp"));
    QDir().mkpath(projectDir);
    const QString doc = makeCppDoc(lines);
    if (!writeTextFile(filePath, doc)) {
        std::fprintf(stderr, "failed to write fixture: %s\n", filePath.toUtf8().constData());
        return false;
    }

    quickmirror::view::EditorView view;
    view.setSize(QSizeF(1200.0, 800.0));
    view.setAutoCloseEnabled(true);
    view.setGutterVisible(true);

    quickidea::IdeServerHost host;
    host.setServerHome(QDir(rootDir).filePath(QStringLiteral("server_") + name));
    host.setExecutableOverride(QStringLiteral(QUICKIDEA_FAKE_SERVER));

    quickidea::QuickIdeaController controller(&host, QStringLiteral("bench-") + name);
    if (!waitUntil([&controller]() { return controller.serverReady(); }, 15000)) {
        std::fprintf(stderr, "fake sidecar not ready: %s\n",
                     controller.errorMessage().toUtf8().constData());
        return false;
    }
    controller.openProject(projectDir);
    if (!waitUntil([&controller]() { return controller.projectOpen(); }, 15000)) {
        std::fprintf(stderr, "openProject failed: %s\n",
                     controller.errorMessage().toUtf8().constData());
        return false;
    }
    controller.openFile(filePath);
    const QString canonical = QFileInfo(filePath).canonicalFilePath();
    if (!waitUntil([&controller, &canonical]() { return controller.activePath() == canonical; },
                   30000)) {
        std::fprintf(stderr, "openFile failed: %s\n",
                     controller.errorMessage().toUtf8().constData());
        return false;
    }
    controller.attachPaneEditor(QStringLiteral("pane-1"), &view);
    if (!waitUntil(
            [&controller, &view, lines]() {
                return controller.activeEditor() == &view && view.lineCount() >= lines;
            },
            30000)) {
        std::fprintf(stderr, "attachPaneEditor failed: %s\n",
                     controller.errorMessage().toUtf8().constData());
        return false;
    }

    view.setCursorPosition(offsetOfLine(doc, 4) + 4);
    view.setContentY(0.0);
    // 预热（View 布局缓存/字体度量/控制器上下文首次建立不计入样本）。
    view.insertAt(view.cursorPosition(), QStringLiteral("x"));
    (void)probeVisibleFrame(&view);

    Phase edit;
    Phase frame;
    Phase total;
    int probeEntries = 0;
    for (int i = 0; i < iterations; ++i) {
        QElapsedTimer timer;
        timer.start();
        view.insertAt(view.cursorPosition(), QStringLiteral("x"));
        const qint64 editNs = timer.nsecsElapsed();
        timer.restart();
        probeEntries = probeVisibleFrame(&view);
        const qint64 frameNs = timer.nsecsElapsed();
        edit.add(editNs);
        frame.add(frameNs);
        total.add(editNs + frameNs);
    }
    const int expectedSize = static_cast<int>(doc.size()) + iterations + 1;
    if (static_cast<int>(view.text().size()) != expectedSize) {
        std::fprintf(stderr, "document length mismatch after typing\n");
        return false;
    }
    if (view.lineCount() < lines) {
        std::fprintf(stderr, "document lines missing after typing\n");
        return false;
    }

    scenario->name = name;
    scenario->phases.emplace_back(QStringLiteral("edit"), std::move(edit));
    scenario->phases.emplace_back(QStringLiteral("frame"), std::move(frame));
    scenario->phases.emplace_back(QStringLiteral("total"), std::move(total));
    scenario->extra.insert(QStringLiteral("lines"), lines);
    scenario->extra.insert(QStringLiteral("bytes"), static_cast<double>(doc.size()));
    scenario->extra.insert(QStringLiteral("probe_entries"), probeEntries);
    scenario->extra.insert(QStringLiteral("controller"), true);
    return true;
}

Scenario runCompletionScenario(const QString &name, int items, int iterations) {
    QVector<quickidea::CompletionModel::Item> sourceItems;
    sourceItems.reserve(items);
    for (int i = 0; i < items; ++i) {
        quickidea::CompletionModel::Item item;
        item.label = QStringLiteral("candidate_%1").arg(i, 6, 10, QLatin1Char('0'));
        item.filterText = item.label;
        item.detail = QStringLiteral("detail for candidate %1").arg(i);
        item.kind = QStringLiteral("function");
        sourceItems.append(item);
    }
    quickidea::CompletionModel model;
    Phase setItems;
    for (int i = 0; i < std::min(iterations, 3); ++i) {
        QElapsedTimer timer;
        timer.start();
        model.setItems(sourceItems);
        setItems.add(timer.nsecsElapsed());
    }
    Phase filter;
    const int filterIterations = std::max(iterations, 10);
    for (int i = 0; i < filterIterations; ++i) {
        const QString prefix = QStringLiteral("candidate_%1").arg(i % 100, 3, 10, QLatin1Char('0'));
        QElapsedTimer timer;
        timer.start();
        model.setFilter(prefix);
        filter.add(timer.nsecsElapsed());
        if (model.count() <= 0) {
            std::fprintf(stderr, "completion filter produced no visible rows\n");
            break;
        }
    }
    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("set_items"), std::move(setItems));
    scenario.phases.emplace_back(QStringLiteral("filter"), std::move(filter));
    scenario.extra.insert(QStringLiteral("items"), items);
    return scenario;
}

QString makeMarkdownDoc(int targetBytes) {
    QString markdown;
    markdown.reserve(static_cast<qsizetype>(targetBytes) + 512);
    int block = 0;
    while (markdown.size() < targetBytes) {
        markdown += QStringLiteral("## Section %1\n\n").arg(block);
        markdown += QStringLiteral(
                        "Paragraph with **bold**, `code` and [link](https://example.com/%1).\n\n")
                        .arg(block);
        markdown += QStringLiteral("- item one %1\n- item two %1\n\n").arg(block);
        markdown += QStringLiteral("```cpp\nint value_%1 = %1;\n```\n\n").arg(block);
        ++block;
    }
    return markdown;
}

Scenario runMarkdownScenario(const QString &name, int targetBytes, int iterations) {
    const QString markdown = makeMarkdownDoc(targetBytes);
    Phase parse;
    for (int i = 0; i < iterations; ++i) {
        quickidea::MarkdownDocument document;
        QElapsedTimer timer;
        timer.start();
        document.setSource(markdown, QString());
        parse.add(timer.nsecsElapsed());
        if (document.blocks().isEmpty()) {
            std::fprintf(stderr, "markdown parse produced no blocks\n");
            break;
        }
    }
    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("parse_markdown"), std::move(parse));
    scenario.extra.insert(QStringLiteral("target_bytes"), targetBytes);
    scenario.extra.insert(QStringLiteral("bytes"), static_cast<int>(markdown.size()));
    return scenario;
}

bool writeJson(const QString &path, const QJsonObject &root) {
    QFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
        return false;
    }
    const QByteArray bytes = QJsonDocument(root).toJson(QJsonDocument::Indented);
    return file.write(bytes) == bytes.size();
}

}  // namespace

int main(int argc, char **argv) {
    QString jsonPath;
    int iterations = 10;
    for (int i = 1; i < argc; ++i) {
        const QString arg = QString::fromLocal8Bit(argv[i]);
        if (arg == QLatin1String("--json") && i + 1 < argc) {
            jsonPath = QString::fromLocal8Bit(argv[++i]);
        } else if (arg == QLatin1String("--iterations") && i + 1 < argc) {
            iterations = std::max(1, QString::fromLocal8Bit(argv[++i]).toInt());
        } else if (arg == QLatin1String("--help") || arg == QLatin1String("-h")) {
            std::printf("usage: quickidea_bench [--json <path>] [--iterations N]\n");
            return 0;
        } else {
            std::fprintf(stderr, "unknown argument: %s\n", argv[i]);
            return 2;
        }
    }
    if (!qEnvironmentVariableIsSet("QT_QPA_PLATFORM")) {
        qputenv("QT_QPA_PLATFORM", "offscreen");
    }
    QGuiApplication app(argc, argv);

    QTemporaryDir tempDir;
    if (!tempDir.isValid()) {
        std::fprintf(stderr, "failed to create temporary directory\n");
        return 1;
    }
    qputenv("STEER_STATE_ROOT", QDir(tempDir.path()).filePath(QStringLiteral("state")).toUtf8());
    QDir().mkpath(QDir(tempDir.path()).filePath(QStringLiteral("state")));

    std::vector<Scenario> scenarios;
    scenarios.emplace_back();
    if (!runControllerTypingScenario(tempDir.path(), QStringLiteral("quickidea_typing_10k"), 10000,
                                     iterations, &scenarios.back())) {
        return 1;
    }
    scenarios.emplace_back();
    if (!runControllerTypingScenario(tempDir.path(), QStringLiteral("quickidea_typing_100k"),
                                     100000, std::min(iterations, 6), &scenarios.back())) {
        return 1;
    }
    scenarios.push_back(
        runCompletionScenario(QStringLiteral("completion_filter_10k"), 10000, iterations));
    scenarios.push_back(runMarkdownScenario(QStringLiteral("markdown_parse_250k"), 262144,
                                            std::min(iterations, 3)));

    QJsonArray scenarioArray;
    for (const Scenario &scenario : scenarios) {
        const QJsonObject object = scenario.toJson();
        printScenario(object);
        scenarioArray.append(object);
    }

    QJsonObject root;
    root.insert(QStringLiteral("version"), 1);
    root.insert(QStringLiteral("tool"), QStringLiteral("quickidea_bench"));
    root.insert(QStringLiteral("qt_version"), QString::fromLatin1(qVersion()));
    root.insert(QStringLiteral("os"), QSysInfo::prettyProductName());
    root.insert(QStringLiteral("cpu_architecture"), QSysInfo::currentCpuArchitecture());
    root.insert(QStringLiteral("rss_bytes"), static_cast<double>(currentRssBytes()));
    root.insert(QStringLiteral("scenarios"), scenarioArray);
    if (!jsonPath.isEmpty() && !writeJson(jsonPath, root)) {
        std::fprintf(stderr, "failed to write json: %s\n", jsonPath.toUtf8().constData());
        return 1;
    }
    std::printf("[bench] scenarios=%zu json=%s\n", scenarios.size(),
                jsonPath.isEmpty() ? "<none>" : jsonPath.toUtf8().constData());
    return 0;
}