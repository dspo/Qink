// quickmirror_bench —— QuickMirror EditorView 可见行布局/格式合并/装饰路径的
// 确定性 headless 基准与结构门禁（口径对齐 src/backend/terminal/terminal_bench.cpp
// 与 docs/terminal-perf.md：--gate 结构项进 ctest，计时 report-only 出 JSON）。
//
// 测量对象：EditorView 在 QuickIdea 同款配置（syntaxHighlightingEnabled=false、
// autoClose=true、gutter 可见、1200×800 视口）下的 GUI/渲染同步 CPU 路径：
//   * setText（打开/切 tab 全量重建：Text rope + DisplayMap + 内置
//     SyntaxDocument 全量 UTF-8 镜像 + tree-sitter 全量解析 + fold 扫描）；
//   * 键入：insertAt 事务采纳 + 可见行 frame 探针（既有 debugVisibleFormats() +
//     debugDecorationRects()：走与 updatePaintNode 同源的可见行布局/格式合并/
//     装饰收集，含测试探针的 QVariant 回读开销；不含 QSGTextNode 几何与 GPU 提交）；
//   * 全文件 Foreground mark（sidecar doc_highlights 落成 MarkDecoration 的量级，
//     复现 formatsForLine / collectDecorationRects 的全表扫描成本）；
//   * flushSyntax（16ms 去抖的本地 tree-sitter 增量解析，即使语法高亮已关也仍跑）；
//   * view.text() 整篇 toString 拷贝（QuickIdea 控制层每键多次调用的原语）。
//
// 不覆盖：QuickIdeaController/sidecar 往返、真实 paint/GPU、计时器异步路径
// （见 docs/quickidea-perf-baseline.md「口径与限制」）。
//
// 用法：
//   quickmirror_bench [--gate] [--json <path>] [--iterations N]

#include <quickmirror/core/text.h>
#include <quickmirror/view/decorations.h>
#include <quickmirror/view/display_map.h>
#include <quickmirror/view/editor_view.h>

#include <QColor>
#include <QElapsedTimer>
#include <QFile>
#include <QGuiApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSizeF>
#include <QString>
#include <QSysInfo>
#include <QVariantList>
#include <QVariantMap>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <vector>

#if !defined(Q_OS_WIN)
#include <sys/resource.h>
#endif

namespace {

int g_checks = 0;
int g_failures = 0;
bool g_verboseChecks = false;

void check(bool ok, const char *name) {
    ++g_checks;
    if (!ok) {
        ++g_failures;
        std::printf("FAIL %s\n", name);
        std::fflush(stdout);
        return;
    }
    if (g_verboseChecks) {
        std::printf("PASS %s\n", name);
        std::fflush(stdout);
    }
}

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
    std::vector<qint64> samples;  // 纳秒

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

std::vector<quickmirror::view::MarkDecoration> makeForegroundMarks(const QString &doc,
                                                                   int perLine) {
    using quickmirror::view::MarkDecoration;
    using quickmirror::view::MarkStyle;
    const QColor palette[] = {QColor(0xcf, 0x22, 0x2e), QColor(0x05, 0x50, 0xae),
                              QColor(0x1a, 0x7f, 0x37), QColor(0x82, 0x50, 0xdf)};
    std::vector<MarkDecoration> marks;
    if (perLine <= 0) {
        return marks;
    }
    qsizetype lineStart = 0;
    int lineIndex = 0;
    while (lineStart < doc.size()) {
        qsizetype lineEnd = doc.indexOf(QLatin1Char('\n'), lineStart);
        if (lineEnd < 0) {
            lineEnd = doc.size();
        }
        for (int k = 0; k < perLine; ++k) {
            const qsizetype from = lineStart + 2 + static_cast<qsizetype>(k) * 4;
            if (from + 2 > lineEnd) {
                break;
            }
            MarkDecoration mark;
            mark.from = static_cast<int>(from);
            mark.to = static_cast<int>(from + 2);
            mark.color = palette[(lineIndex + k) % 4];
            mark.style = MarkStyle::Foreground;
            marks.push_back(mark);
        }
        lineStart = lineEnd + 1;
        ++lineIndex;
    }
    return marks;
}

void configureQuickIdeaLikeView(quickmirror::view::EditorView *view) {
    view->setSize(QSizeF(1200.0, 800.0));
    view->setFontSize(14);
    view->setLineHeight(1.5);
    view->setGutterVisible(true);
    view->setAutoCloseEnabled(true);
    // QuickIdeaEditorGroup.qml 对代码编辑器设 syntaxHighlightingEnabled=false，
    // 高亮由 sidecar doc_highlights → Foreground marks 注入。
    view->setSyntaxHighlightingEnabled(false);
}

// 可见行 frame 探针：经既有测试探针走 layoutForLine/applyLineFormats/
// collectDecorationRects 同源路径（含 QVariant 回读开销；仅基准使用）。
int probeVisibleFrame(quickmirror::view::EditorView *view) {
    const QVariantList formats = view->debugVisibleFormats();
    const QVariantList rects = view->debugDecorationRects();
    return static_cast<int>(formats.size() + rects.size());
}

Scenario runSetTextScenario(const QString &name, int lines, int iterations) {
    const QString doc = makeCppDoc(lines);
    Phase setText;
    for (int i = 0; i < iterations; ++i) {
        quickmirror::view::EditorView view;
        configureQuickIdeaLikeView(&view);
        QElapsedTimer timer;
        timer.start();
        view.setText(doc);
        setText.add(timer.nsecsElapsed());
        check(view.lineCount() >= lines, "setText 后行数收敛");
    }
    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("set_text"), std::move(setText));
    scenario.extra.insert(QStringLiteral("lines"), lines);
    scenario.extra.insert(QStringLiteral("bytes"), static_cast<double>(doc.size()));
    return scenario;
}

Scenario runRopeScenario(const QString &name, int lines, int iterations) {
    const QString doc = makeCppDoc(lines);
    quickmirror::Text text = quickmirror::Text::fromString(doc);
    const int baseLength = text.length();
    Phase insert;
    Phase lineLookup;
    Phase slice;
    int lookupChecksum = 0;
    qsizetype sliceChecksum = 0;
    for (int i = 0; i < iterations; ++i) {
        QElapsedTimer timer;
        timer.start();
        const int pos = (i * 7919) % std::max(1, text.length());
        text = text.replace(pos, pos, quickmirror::Text::fromString(QStringLiteral("x")));
        insert.add(timer.nsecsElapsed());
        timer.restart();
        for (int q = 0; q < 100; ++q) {
            const int probe = (q * 97 + i) % std::max(1, text.length());
            const quickmirror::Line line = text.lineAt(probe);
            lookupChecksum += line.number;
        }
        lineLookup.add(timer.nsecsElapsed());
        timer.restart();
        const QString sliceText = text.sliceString(0, std::min(1024, text.length()));
        sliceChecksum += sliceText.size();
        slice.add(timer.nsecsElapsed());
    }
    check(text.length() == baseLength + iterations, "rope insert 后长度正确");
    check(lookupChecksum > 0 && sliceChecksum > 0, "rope lookup/slice 返回有效数据");
    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("insert"), std::move(insert));
    scenario.phases.emplace_back(QStringLiteral("line_lookup_x100"), std::move(lineLookup));
    scenario.phases.emplace_back(QStringLiteral("slice_1k"), std::move(slice));
    scenario.extra.insert(QStringLiteral("lines"), lines);
    scenario.extra.insert(QStringLiteral("bytes"), static_cast<double>(doc.size()));
    return scenario;
}

Scenario runDisplayMapScenario(const QString &name, int lines, int iterations) {
    const QString doc = makeCppDoc(lines);
    const quickmirror::Text text = quickmirror::Text::fromString(doc);
    quickmirror::view::DisplayMap map(text, [](const QString &) { return 1; });
    map.setWidth(1000.0);
    Phase measure;
    Phase queries;
    int queryChecksum = 0;
    for (int i = 0; i < iterations; ++i) {
        map.invalidateMeasurements();
        QElapsedTimer timer;
        timer.start();
        map.measureRange(0, map.lineCount() - 1);
        measure.add(timer.nsecsElapsed());
        timer.restart();
        for (int q = 0; q < 1000; ++q) {
            const int visual = (q * 131 + i) % std::max(1, map.displayLineCount());
            const int docLine = map.docLineForVisualLine(visual);
            queryChecksum += map.firstVisualLine(docLine);
        }
        queries.add(timer.nsecsElapsed());
    }
    check(map.isStable(), "DisplayMap 测量后稳定");
    check(map.displayLineCount() == map.lineCount(), "DisplayMap 视觉行数一致");
    check(queryChecksum > 0, "DisplayMap 查询可执行");
    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("measure_range"), std::move(measure));
    scenario.phases.emplace_back(QStringLiteral("queries_x1000"), std::move(queries));
    scenario.extra.insert(QStringLiteral("lines"), lines);
    scenario.extra.insert(QStringLiteral("width"), 1000);
    return scenario;
}

Scenario runTypingScenario(const QString &name, int lines, int marksPerLine, int iterations) {
    const QString doc = makeCppDoc(lines);
    quickmirror::view::EditorView view;
    configureQuickIdeaLikeView(&view);
    view.setText(doc);
    int markCount = 0;
    if (marksPerLine > 0) {
        std::vector<quickmirror::view::MarkDecoration> marks =
            makeForegroundMarks(doc, marksPerLine);
        markCount = static_cast<int>(marks.size());
        view.setMarkDecorations(QStringLiteral("syntax"), std::move(marks));
    }
    const int cursor = offsetOfLine(doc, 4) + 4;
    view.setCursorPosition(cursor);
    view.setContentY(0.0);
    // 预热（布局缓存/字体度量/装饰缓存初次建立不计入样本）。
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
    check(static_cast<int>(view.text().size()) == static_cast<int>(doc.size()) + iterations + 1,
          "typing 后文档长度正确");
    check(view.lineCount() >= lines, "typing 后文档行数正确");

    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("edit"), std::move(edit));
    scenario.phases.emplace_back(QStringLiteral("frame"), std::move(frame));
    scenario.phases.emplace_back(QStringLiteral("total"), std::move(total));
    scenario.extra.insert(QStringLiteral("lines"), lines);
    scenario.extra.insert(QStringLiteral("marks"), markCount);
    scenario.extra.insert(QStringLiteral("probe_entries"), probeEntries);
    return scenario;
}

Scenario runScrollScenario(const QString &name, int lines, int marksPerLine, int iterations) {
    const QString doc = makeCppDoc(lines);
    quickmirror::view::EditorView view;
    configureQuickIdeaLikeView(&view);
    view.setText(doc);
    int markCount = 0;
    if (marksPerLine > 0) {
        std::vector<quickmirror::view::MarkDecoration> marks =
            makeForegroundMarks(doc, marksPerLine);
        markCount = static_cast<int>(marks.size());
        view.setMarkDecorations(QStringLiteral("syntax"), std::move(marks));
    }
    view.setCursorPosition(0);
    view.setContentY(0.0);
    const qreal maxY = std::max<qreal>(0.0, view.contentHeight() - view.height());
    const qreal step = 260.0;

    Phase scroll;
    Phase frame;
    Phase total;
    int probeEntries = 0;
    for (int i = 0; i < iterations; ++i) {
        const qreal y = std::min(maxY, static_cast<qreal>(i + 1) * step);
        QElapsedTimer timer;
        timer.start();
        view.setContentY(y);
        const qint64 scrollNs = timer.nsecsElapsed();
        timer.restart();
        probeEntries = probeVisibleFrame(&view);
        const qint64 frameNs = timer.nsecsElapsed();
        scroll.add(scrollNs);
        frame.add(frameNs);
        total.add(scrollNs + frameNs);
    }
    check(view.lineCount() >= lines, "scroll 后文档仍在");
    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("scroll"), std::move(scroll));
    scenario.phases.emplace_back(QStringLiteral("frame"), std::move(frame));
    scenario.phases.emplace_back(QStringLiteral("total"), std::move(total));
    scenario.extra.insert(QStringLiteral("lines"), lines);
    scenario.extra.insert(QStringLiteral("marks"), markCount);
    scenario.extra.insert(QStringLiteral("probe_entries"), probeEntries);
    return scenario;
}

Scenario runFlushSyntaxScenario(const QString &name, int lines, int iterations) {
    const QString doc = makeCppDoc(lines);
    quickmirror::view::EditorView view;
    configureQuickIdeaLikeView(&view);
    view.setText(doc);
    view.setCursorPosition(offsetOfLine(doc, 4) + 4);

    Phase edit;
    Phase flush;
    Phase total;
    for (int i = 0; i < iterations; ++i) {
        QElapsedTimer timer;
        timer.start();
        view.insertAt(view.cursorPosition(), QStringLiteral("x"));
        const qint64 editNs = timer.nsecsElapsed();
        timer.restart();
        view.flushSyntax();
        const qint64 flushNs = timer.nsecsElapsed();
        edit.add(editNs);
        flush.add(flushNs);
        total.add(editNs + flushNs);
    }
    check(!view.syntaxBusy(), "flushSyntax 后待解析队列为空");

    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("edit"), std::move(edit));
    scenario.phases.emplace_back(QStringLiteral("flush_syntax"), std::move(flush));
    scenario.phases.emplace_back(QStringLiteral("total"), std::move(total));
    scenario.extra.insert(QStringLiteral("lines"), lines);
    return scenario;
}

Scenario runTextCopyScenario(const QString &name, int lines, int iterations) {
    const QString doc = makeCppDoc(lines);
    quickmirror::view::EditorView view;
    configureQuickIdeaLikeView(&view);
    view.setText(doc);

    Phase copy;
    qsizetype checksum = 0;
    for (int i = 0; i < iterations; ++i) {
        QElapsedTimer timer;
        timer.start();
        const QString copied = view.text();
        copy.add(timer.nsecsElapsed());
        checksum += copied.size();
    }
    check(checksum == doc.size() * iterations, "text() 返回完整文档");

    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("copy"), std::move(copy));
    scenario.extra.insert(QStringLiteral("lines"), lines);
    scenario.extra.insert(QStringLiteral("bytes"), static_cast<double>(doc.size()));
    return scenario;
}

Scenario runMarksApplyScenario(const QString &name, int lines, int marksPerLine, int iterations) {
    const QString doc = makeCppDoc(lines);
    quickmirror::view::EditorView view;
    configureQuickIdeaLikeView(&view);
    view.setText(doc);
    const std::vector<quickmirror::view::MarkDecoration> marks =
        makeForegroundMarks(doc, marksPerLine);

    Phase apply;
    for (int i = 0; i < iterations; ++i) {
        QElapsedTimer timer;
        timer.start();
        view.setMarkDecorations(QStringLiteral("syntax"), marks);
        apply.add(timer.nsecsElapsed());
    }
    check(!view.debugVisibleFormats().isEmpty(), "marks 应用后进入可见格式");

    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("apply"), std::move(apply));
    scenario.extra.insert(QStringLiteral("lines"), lines);
    scenario.extra.insert(QStringLiteral("marks"), static_cast<int>(marks.size()));
    return scenario;
}

int runGate() {
    g_verboseChecks = true;
    quickmirror::view::EditorView view;
    configureQuickIdeaLikeView(&view);
    const QString doc = makeCppDoc(400);
    view.setText(doc);
    check(view.text().size() == doc.size(), "gate: setText 文本长度一致");
    check(view.lineCount() >= 400, "gate: setText 行数一致");
    check(view.debugVisibleFormats().isEmpty(), "gate: 无 marks/搜索时无可见格式");
    (void)probeVisibleFrame(&view);

    auto marks = makeForegroundMarks(doc, 4);
    const QColor markerColor(0x11, 0x22, 0x33);
    for (auto &mark : marks) {
        mark.color = markerColor;
    }
    quickmirror::view::MarkDecoration backgroundMark;
    backgroundMark.from = offsetOfLine(doc, 2);
    backgroundMark.to = backgroundMark.from + 3;
    backgroundMark.color = markerColor;
    backgroundMark.style = quickmirror::view::MarkStyle::Background;
    marks.push_back(backgroundMark);
    view.setMarkDecorations(QStringLiteral("syntax"), marks);
    bool hasMarkFormat = false;
    for (const QVariant &value : view.debugVisibleFormats()) {
        const QVariantMap entry = value.toMap();
        if (entry.value(QStringLiteral("foreground")).value<QColor>() == markerColor) {
            hasMarkFormat = true;
            break;
        }
    }
    check(hasMarkFormat, "gate: Foreground mark 进入可见行格式");
    check(!view.debugDecorationRects().isEmpty(), "gate: 装饰探针返回可见矩形");

    const int pos = offsetOfLine(doc, 4) + 2;
    view.setCursorPosition(pos);
    view.insertAt(pos, QStringLiteral("Z"));
    check(view.cursorPosition() == pos + 1, "gate: insertAt 光标落插入尾");
    check(view.text().size() == doc.size() + 1, "gate: insertAt 文档长度 +1");
    check(!view.debugVisibleFormats().isEmpty(), "gate: 编辑后可见行格式仍可回读");
    view.flushSyntax();
    check(!view.syntaxBusy(), "gate: flushSyntax 清空待解析队列");

    const qreal beforeY = view.contentY();
    view.setContentY(beforeY + 300.0);
    check(view.contentY() > beforeY, "gate: setContentY 滚动生效");
    check(!view.debugVisibleFormats().isEmpty(), "gate: 滚动后可见行格式仍可回读");

    view.clearDecorations(QStringLiteral("syntax"));
    check(view.debugVisibleFormats().isEmpty(), "gate: 清除装饰后无格式残留");

    view.setContentY(0.0);
    view.setText(QStringLiteral(""));
    check(view.lineCount() == 1 && view.text().isEmpty(), "gate: 空文档复位");

    std::printf("gate: %d checks, %d failures\n", g_checks, g_failures);
    return g_failures == 0 ? 0 : 1;
}

void printScenario(const QJsonObject &scenario) {
    const QString name = scenario.value(QStringLiteral("name")).toString();
    const QJsonObject phases = scenario.value(QStringLiteral("phases")).toObject();
    for (auto it = phases.constBegin(); it != phases.constEnd(); ++it) {
        const QJsonObject stats = it.value().toObject();
        std::printf("[bench] %-28s %-12s n=%-3d p50=%8.3fms p95=%8.3fms min=%8.3fms max=%8.3fms\n",
                    name.toUtf8().constData(), it.key().toUtf8().constData(),
                    stats.value(QStringLiteral("iterations")).toInt(),
                    stats.value(QStringLiteral("p50_ns")).toDouble() / 1e6,
                    stats.value(QStringLiteral("p95_ns")).toDouble() / 1e6,
                    stats.value(QStringLiteral("min_ns")).toDouble() / 1e6,
                    stats.value(QStringLiteral("max_ns")).toDouble() / 1e6);
    }
    std::fflush(stdout);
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
    bool gate = false;
    QString jsonPath;
    int requestedIterations = 0;
    for (int i = 1; i < argc; ++i) {
        const QString arg = QString::fromLocal8Bit(argv[i]);
        if (arg == QLatin1String("--gate")) {
            gate = true;
        } else if (arg == QLatin1String("--json") && i + 1 < argc) {
            jsonPath = QString::fromLocal8Bit(argv[++i]);
        } else if (arg == QLatin1String("--iterations") && i + 1 < argc) {
            requestedIterations = std::max(1, QString::fromLocal8Bit(argv[++i]).toInt());
        } else if (arg == QLatin1String("--help") || arg == QLatin1String("-h")) {
            std::printf("usage: quickmirror_bench [--gate] [--json <path>] [--iterations N]\n");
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

    if (gate) {
        return runGate();
    }

    const auto scaled = [requestedIterations](int base) {
        if (requestedIterations <= 0) {
            return base;
        }
        return std::max(1, base * requestedIterations / 20);
    };

    std::vector<Scenario> scenarios;
    scenarios.push_back(runSetTextScenario(QStringLiteral("set_text_10k"), 10000, 3));
    scenarios.push_back(runSetTextScenario(QStringLiteral("set_text_100k"), 100000, 3));
    scenarios.push_back(
        runTypingScenario(QStringLiteral("typing_10k_plain"), 10000, 0, scaled(20)));
    scenarios.push_back(
        runTypingScenario(QStringLiteral("typing_100k_plain"), 100000, 0, scaled(20)));
    scenarios.push_back(
        runTypingScenario(QStringLiteral("typing_10k_marks_60k"), 10000, 6, scaled(20)));
    scenarios.push_back(runTypingScenario(QStringLiteral("typing_100k_marks_600k"), 100000, 6,
                                          std::min(scaled(20), 6)));
    scenarios.push_back(
        runScrollScenario(QStringLiteral("scroll_10k_marks_60k"), 10000, 6, scaled(20)));
    scenarios.push_back(runFlushSyntaxScenario(QStringLiteral("flush_syntax_100k"), 100000,
                                               std::min(scaled(20), 6)));
    scenarios.push_back(runTextCopyScenario(QStringLiteral("text_copy_100k"), 100000, scaled(20)));
    scenarios.push_back(runMarksApplyScenario(QStringLiteral("marks_apply_10k_60k"), 10000, 6,
                                              std::min(scaled(20), 6)));
    scenarios.push_back(runRopeScenario(QStringLiteral("rope_ops_100k"), 100000, scaled(20)));
    scenarios.push_back(
        runDisplayMapScenario(QStringLiteral("display_map_20k"), 20000, std::min(scaled(20), 6)));

    QJsonArray scenarioArray;
    for (const Scenario &scenario : scenarios) {
        const QJsonObject object = scenario.toJson();
        printScenario(object);
        scenarioArray.append(object);
    }

    QJsonObject root;
    root.insert(QStringLiteral("version"), 1);
    root.insert(QStringLiteral("tool"), QStringLiteral("quickmirror_bench"));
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