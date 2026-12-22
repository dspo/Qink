// quickmirror_render_bench —— QuickMirror EditorView 的完整帧渲染 / 输入→帧
// 延迟基准（headless 真实 Scene Graph + OpenGL 离屏渲染）。
//
// 驱动方式：QQuickRenderControl + OpenGL 离屏纹理（与 src/backend/terminal/
// render_test.cpp 的 GlHarness 同款公共 API 路径），每帧执行
// `polishItems → beginFrame → sync（updatePaintNode）→ render → endFrame →
// glFinish`，覆盖真实 QSGTextNode 字体图集/场景图几何与 GPU 提交/完成。
// 输入经真实 QKeyEvent/QWheelEvent 投递到 EditorView（C++ keyPressEvent/
// wheelEvent 路径），记录每个输入事件从 dispatch 到该帧渲染完成（glFinish）
// 的延迟。
//
// 指标：
//   * 每个场景 dispatch / frame / input_to_frame 的 p50/p75/p90/p95/p99/
//     p99.9/max；
//   * input_to_frame 分布桶（0–1/1–2/2–4/4–8/8–16/16–33/33–100/100ms+）与
//     8.33ms（120fps）/16.67ms（60fps）帧预算超支计数；
//   * 每帧合并事件数（events per frame）；
//   * 单场景渲染结果非空像素校验（确认真实场景图出图）。
//
// workload（覆盖 QuickIdea 已实现的核心编辑场景）：
//   * render_typing_10k_plain / render_move_10k_plain
//   * render_move_10k_highlighted_marks（sidecar 全文件 Foreground marks 量级）
//   * render_move_10k_highlighted_syntax（内置 tree-sitter 语法高亮）
//   * render_scroll_10k_marks_60k（QWheelEvent 滚动）
//   * render_multi_cursor_input_{1k,10k}（--huge 或 STEER_BENCH_HUGE=1 追加
//     100k）：每行一个光标，键入 "hello world" + 两次 Backspace
//   * open_long_line_1000：单行 4000 字符（["char"; 1000]）setText + 首帧
//
// 不覆盖：真实显示器 vsync/input→present、IME、sidecar 异步、2560px+ 高分屏；
// 计时 report-only（跨机波动），不作为 CI 毫秒阈值；确定性门禁仍由
// quickmirror_bench --gate 承担。
//
// 用法：
//   ./build/quickmirror_render_bench [--json <path>] [--iterations N] [--huge]

#include <quickmirror/core/changeset.h>
#include <quickmirror/core/selection.h>
#include <quickmirror/view/decorations.h>
#include <quickmirror/view/editor_view.h>

#include <QColor>
#include <QCoreApplication>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFile>
#include <QGuiApplication>
#include <QImage>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QKeyEvent>
#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QOpenGLFunctions>
#include <QPointF>
#include <QQuickGraphicsConfiguration>
#include <QQuickGraphicsDevice>
#include <QQuickItem>
#include <QQuickRenderControl>
#include <QQuickRenderTarget>
#include <QQuickWindow>
#include <QSGRendererInterface>
#include <QSizeF>
#include <QString>
#include <QSurfaceFormat>
#include <QSysInfo>
#include <QWheelEvent>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <vector>

#if !defined(Q_OS_WIN)
#include <sys/resource.h>
#endif

namespace {

using Clock = std::chrono::steady_clock;

[[nodiscard]] qint64 nowNs() {
    return std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now().time_since_epoch())
        .count();
}

[[nodiscard]] quint64 currentRssBytes() {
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

    [[nodiscard]] double quantile(double q) const {
        if (samples.empty()) {
            return 0.0;
        }
        if (samples.size() == 1) {
            return static_cast<double>(samples.front());
        }
        std::vector<double> sorted;
        sorted.reserve(samples.size());
        for (const qint64 value : samples) {
            sorted.push_back(static_cast<double>(value));
        }
        std::sort(sorted.begin(), sorted.end());
        const double pos = q * static_cast<double>(sorted.size() - 1);
        const auto lo = static_cast<std::size_t>(std::floor(pos));
        const auto hi = static_cast<std::size_t>(std::ceil(pos));
        const double fraction = pos - static_cast<double>(lo);
        return sorted[lo] * (1.0 - fraction) + sorted[hi] * fraction;
    }

    [[nodiscard]] int countOverNs(qint64 thresholdNs) const {
        int count = 0;
        for (const qint64 value : samples) {
            if (value > thresholdNs) {
                ++count;
            }
        }
        return count;
    }

    [[nodiscard]] QJsonObject toJson() const {
        QJsonObject object;
        if (samples.empty()) {
            return object;
        }
        double sum = 0.0;
        qint64 minValue = samples.front();
        qint64 maxValue = samples.front();
        for (const qint64 value : samples) {
            sum += static_cast<double>(value);
            minValue = std::min(minValue, value);
            maxValue = std::max(maxValue, value);
        }
        const auto overBudget = [this](qint64 thresholdNs) {
            QJsonObject budget;
            const int over = countOverNs(thresholdNs);
            budget.insert(QStringLiteral("over"), over);
            budget.insert(QStringLiteral("total"), static_cast<int>(samples.size()));
            budget.insert(QStringLiteral("fraction"),
                          ratio(over, static_cast<int>(samples.size())));
            return budget;
        };
        object.insert(QStringLiteral("iterations"), static_cast<int>(samples.size()));
        object.insert(QStringLiteral("min_ns"), static_cast<double>(minValue));
        object.insert(QStringLiteral("p50_ns"), quantile(0.50));
        object.insert(QStringLiteral("p75_ns"), quantile(0.75));
        object.insert(QStringLiteral("p90_ns"), quantile(0.90));
        object.insert(QStringLiteral("p95_ns"), quantile(0.95));
        object.insert(QStringLiteral("p99_ns"), quantile(0.99));
        object.insert(QStringLiteral("p99_9_ns"), quantile(0.999));
        object.insert(QStringLiteral("max_ns"), static_cast<double>(maxValue));
        object.insert(QStringLiteral("mean_ns"), sum / static_cast<double>(samples.size()));
        object.insert(QStringLiteral("budget_8_33ms"), overBudget(8330000));
        object.insert(QStringLiteral("budget_16_67ms"), overBudget(16670000));
        return object;
    }

    static double ratio(int part, int total) {
        return total > 0 ? static_cast<double>(part) / static_cast<double>(total) : 0.0;
    }
};

struct LatencyBucket {
    const char *range;
    const char *note;
    double loMs;
    double hiMs;  // <0 = infinity
};

constexpr LatencyBucket kLatencyBuckets[] = {
    {"0\u20131ms", "(excellent)", 0.0, 1.0}, {"1\u20132ms", "(excellent)", 1.0, 2.0},
    {"2\u20134ms", "(excellent)", 2.0, 4.0}, {"4\u20138ms", "(120fps)", 4.0, 8.0},
    {"8\u201316ms", "(60fps)", 8.0, 16.0},   {"16\u201333ms", "(30fps)", 16.0, 33.0},
    {"33\u2013100ms", "", 33.0, 100.0},      {"100ms+", "(sluggish)", 100.0, -1.0},
};

[[nodiscard]] QJsonArray latencyBucketJson(const std::vector<qint64> &samples) {
    const double total = static_cast<double>(samples.size());
    QJsonArray buckets;
    for (const LatencyBucket &bucket : kLatencyBuckets) {
        int count = 0;
        for (const qint64 value : samples) {
            const double ms = static_cast<double>(value) / 1e6;
            const bool inRange = ms >= bucket.loMs && (bucket.hiMs < 0.0 || ms < bucket.hiMs);
            if (inRange) {
                ++count;
            }
        }
        QJsonObject entry;
        entry.insert(QStringLiteral("range"), QString::fromUtf8(bucket.range));
        entry.insert(QStringLiteral("note"), QString::fromUtf8(bucket.note));
        entry.insert(QStringLiteral("count"), count);
        entry.insert(QStringLiteral("fraction"),
                     total > 0.0 ? static_cast<double>(count) / total : 0.0);
        buckets.append(entry);
    }
    return buckets;
}

[[nodiscard]] QJsonObject eventsPerFrameJson(const std::vector<int> &eventsPerFrame) {
    QJsonObject object;
    if (eventsPerFrame.empty()) {
        return object;
    }
    int minEvents = eventsPerFrame.front();
    int maxEvents = eventsPerFrame.front();
    std::vector<int> sorted = eventsPerFrame;
    std::sort(sorted.begin(), sorted.end());
    for (const int value : eventsPerFrame) {
        minEvents = std::min(minEvents, value);
        maxEvents = std::max(maxEvents, value);
    }
    const auto quantile = [&sorted](double q) {
        if (sorted.size() == 1) {
            return static_cast<double>(sorted.front());
        }
        const double pos = q * static_cast<double>(sorted.size() - 1);
        const auto lo = static_cast<std::size_t>(std::floor(pos));
        const auto hi = static_cast<std::size_t>(std::ceil(pos));
        const double fraction = pos - static_cast<double>(lo);
        return sorted[lo] * (1.0 - fraction) + sorted[hi] * fraction;
    };
    object.insert(QStringLiteral("frames"), static_cast<int>(eventsPerFrame.size()));
    object.insert(QStringLiteral("min"), minEvents);
    object.insert(QStringLiteral("p50"), quantile(0.50));
    object.insert(QStringLiteral("p95"), quantile(0.95));
    object.insert(QStringLiteral("max"), maxEvents);
    return object;
}

struct Scenario {
    QString name;
    std::vector<std::pair<QString, Phase>> phases;
    std::vector<qint64> inputToFrameSamples;
    std::vector<int> eventsPerFrame;
    QJsonObject extra;

    [[nodiscard]] QJsonObject toJson() const {
        QJsonObject object;
        object.insert(QStringLiteral("name"), name);
        QJsonObject phasesObject;
        for (const auto &[phaseName, phase] : phases) {
            phasesObject.insert(phaseName, phase.toJson());
        }
        object.insert(QStringLiteral("phases"), phasesObject);
        if (!inputToFrameSamples.empty()) {
            Phase latency;
            latency.samples = inputToFrameSamples;
            QJsonObject latencyObject;
            latencyObject.insert(QStringLiteral("events"),
                                 static_cast<int>(inputToFrameSamples.size()));
            latencyObject.insert(QStringLiteral("percentiles"), latency.toJson());
            latencyObject.insert(QStringLiteral("buckets"), latencyBucketJson(inputToFrameSamples));
            latencyObject.insert(QStringLiteral("events_per_frame"),
                                 eventsPerFrameJson(eventsPerFrame));
            object.insert(QStringLiteral("latency"), latencyObject);
        }
        for (auto it = extra.constBegin(); it != extra.constEnd(); ++it) {
            object.insert(it.key(), it.value());
        }
        return object;
    }
};

[[nodiscard]] QString makeCppDoc(int lines) {
    QString doc;
    doc.reserve(static_cast<qsizetype>(lines) * 38);
    for (int i = 0; i < lines; ++i) {
        doc += QStringLiteral("int value_%1 = %2 + %2;\n").arg(i, 6, 10, QLatin1Char('0')).arg(i);
    }
    return doc;
}

[[nodiscard]] int offsetOfLine(const QString &doc, int lineIndex) {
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

[[nodiscard]] std::vector<quickmirror::view::MarkDecoration> makeForegroundMarks(const QString &doc,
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

// 与 src/backend/terminal/render_test.cpp GlHarness 同款的最小离屏 GL 渲染
// 基座（QQuickRenderControl + OpenGL 纹理/FBO，公开 API，无 GuiPrivate）。
struct RenderHarness {
    QQuickRenderControl *control = nullptr;
    QQuickWindow *window = nullptr;
    QOpenGLContext *gl = nullptr;
    QOffscreenSurface *surface = nullptr;
    QOpenGLFunctions *fns = nullptr;
    quickmirror::view::EditorView *view = nullptr;
    GLuint colorTex = 0;
    GLuint fbo = 0;
    QSize size;
    QSize deviceSize;
    bool initialized = false;

    [[nodiscard]] bool create(const QSize &sz) {
        size = sz;
        control = new QQuickRenderControl;
        window = new QQuickWindow(control);
        QQuickGraphicsConfiguration conf;
        conf.setDepthBufferFor2D(false);
        window->setGraphicsConfiguration(conf);
        window->setGeometry(0, 0, sz.width(), sz.height());

        QSurfaceFormat format = QSurfaceFormat::defaultFormat();
        format.setDepthBufferSize(0);
        format.setStencilBufferSize(0);
        gl = new QOpenGLContext;
        gl->setFormat(format);
        if (!gl->create()) {
            return false;
        }
        surface = new QOffscreenSurface;
        surface->setFormat(format);
        surface->create();
        if (!gl->makeCurrent(surface)) {
            return false;
        }
        fns = gl->functions();

        QObject::connect(window, &QQuickWindow::sceneGraphInitialized, window, [this] {
            const qreal dpr = window->effectiveDevicePixelRatio();
            deviceSize =
                QSize(static_cast<int>(size.width() * dpr), static_cast<int>(size.height() * dpr));
            fns->glGenTextures(1, &colorTex);
            fns->glBindTexture(GL_TEXTURE_2D, colorTex);
            fns->glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, deviceSize.width(), deviceSize.height(), 0,
                              GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
            fns->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
            fns->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
            QQuickRenderTarget rt = QQuickRenderTarget::fromOpenGLTexture(colorTex, deviceSize);
            rt.setDevicePixelRatio(window->effectiveDevicePixelRatio());
            window->setRenderTarget(rt);
        });
        window->setGraphicsDevice(QQuickGraphicsDevice::fromOpenGLContext(gl));
        initialized = control->initialize();
        if (!initialized) {
            return false;
        }
        if (!gl->makeCurrent(surface)) {
            return false;
        }
        fns->glGenFramebuffers(1, &fbo);
        fns->glBindFramebuffer(GL_FRAMEBUFFER, fbo);
        fns->glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, colorTex,
                                    0);
        return fns->glCheckFramebufferStatus(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE;
    }

    [[nodiscard]] bool createEditorView() {
        if (!initialized || window == nullptr) {
            return false;
        }
        view = new quickmirror::view::EditorView(window->contentItem());
        view->setSize(QSizeF(size));
        view->setPosition(QPointF(0.0, 0.0));
        view->setFontSize(14);
        view->setLineHeight(1.5);
        view->setGutterVisible(true);
        view->setAutoCloseEnabled(false);
        view->setSyntaxHighlightingEnabled(false);
        return true;
    }

    // 完整一帧：polish → beginFrame → sync（updatePaintNode）→ render →
    // endFrame → glFinish（含 GPU 提交与完成）。
    void renderFrame() const {
        if (!gl->makeCurrent(surface)) {
            return;
        }
        control->polishItems();
        control->beginFrame();
        control->sync();
        control->render();
        control->endFrame();
        fns->glFinish();
    }

    // 校验本帧真实出图（至少存在与左上角背景像素不同的像素）。
    [[nodiscard]] bool renderedNonUniform(int *nonUniformOut) const {
        if (!gl->makeCurrent(surface)) {
            return false;
        }
        QImage image(deviceSize, QImage::Format_RGBA8888);
        fns->glBindFramebuffer(GL_FRAMEBUFFER, fbo);
        fns->glReadPixels(0, 0, deviceSize.width(), deviceSize.height(), GL_RGBA, GL_UNSIGNED_BYTE,
                          image.bits());
        const int width = deviceSize.width();
        const int height = deviceSize.height();
        if (width <= 0 || height <= 0 || image.constBits() == nullptr) {
            return false;
        }
        const uchar *bits = image.constBits();
        const uchar *corner = bits;
        int nonUniform = 0;
        for (int y = 0; y < height; ++y) {
            const uchar *row = bits + static_cast<qsizetype>(y) * image.bytesPerLine();
            for (int x = 0; x < width; ++x) {
                const uchar *pixel = row + static_cast<qsizetype>(x) * 4;
                if (pixel[0] != corner[0] || pixel[1] != corner[1] || pixel[2] != corner[2] ||
                    pixel[3] != corner[3]) {
                    ++nonUniform;
                }
            }
        }
        if (nonUniformOut != nullptr) {
            *nonUniformOut = nonUniform;
        }
        return nonUniform > 0;
    }

    void destroy() {
        delete view;
        view = nullptr;
        QCoreApplication::sendPostedEvents(nullptr, QEvent::DeferredDelete);
        if (control != nullptr) {
            control->invalidate();
        }
        delete window;
        window = nullptr;
        delete control;
        control = nullptr;
        QCoreApplication::sendPostedEvents(nullptr, QEvent::DeferredDelete);
        if (gl != nullptr && gl->makeCurrent(surface)) {
            if (colorTex != 0) {
                fns->glDeleteTextures(1, &colorTex);
            }
            if (fbo != 0) {
                fns->glDeleteFramebuffers(1, &fbo);
            }
            gl->doneCurrent();
        }
        delete surface;
        surface = nullptr;
        delete gl;
        gl = nullptr;
        fns = nullptr;
        colorTex = 0;
        fbo = 0;
        initialized = false;
    }
};

struct InputAction {
    enum class Kind {
        Key,
        Wheel,
    };

    Kind kind = Kind::Key;
    int key = 0;
    Qt::KeyboardModifiers modifiers = Qt::NoModifier;
    QString text;
    QPoint angleDelta;
};

[[nodiscard]] qint64 dispatchInput(quickmirror::view::EditorView *view, const InputAction &action) {
    const qint64 start = nowNs();
    if (action.kind == InputAction::Kind::Wheel) {
        const QPointF center(view->width() * 0.5, view->height() * 0.5);
        QWheelEvent wheel(center, center, QPoint(), action.angleDelta, Qt::NoButton, Qt::NoModifier,
                          Qt::NoScrollPhase, false);
        QCoreApplication::sendEvent(view, &wheel);
    } else {
        QKeyEvent press(QEvent::KeyPress, action.key, action.modifiers, action.text);
        QCoreApplication::sendEvent(view, &press);
    }
    return nowNs() - start;
}

struct InputLoopResult {
    Phase dispatch;
    Phase frame;
    Phase inputToFrame;
    std::vector<int> eventsPerFrame;
};

void runInputLoop(RenderHarness &harness, const std::vector<std::vector<InputAction>> &frames,
                  InputLoopResult *result) {
    for (const std::vector<InputAction> &actions : frames) {
        std::vector<qint64> starts;
        starts.reserve(actions.size());
        for (const InputAction &action : actions) {
            const qint64 start = nowNs();
            const qint64 dispatchNs = dispatchInput(harness.view, action);
            result->dispatch.add(dispatchNs);
            starts.push_back(start);
        }
        const qint64 frameStart = nowNs();
        harness.renderFrame();
        const qint64 frameNs = nowNs() - frameStart;
        const qint64 frameEnd = nowNs();
        result->frame.add(frameNs);
        for (const qint64 start : starts) {
            result->inputToFrame.add(frameEnd - start);
        }
        result->eventsPerFrame.push_back(static_cast<int>(actions.size()));
    }
}

[[nodiscard]] bool setupInputScenario(const QString &name, int lines, int marksPerLine,
                                      bool syntaxHighlighting, RenderHarness &harness,
                                      QString *error) {
    if (!harness.create(QSize(1200, 800))) {
        *error = name + QStringLiteral(": render harness create failed");
        return false;
    }
    if (!harness.createEditorView()) {
        *error = name + QStringLiteral(": create editor view failed");
        return false;
    }
    harness.view->setSyntaxHighlightingEnabled(syntaxHighlighting);
    const QString doc = makeCppDoc(lines);
    harness.view->setText(doc);
    if (marksPerLine > 0) {
        harness.view->setMarkDecorations(QStringLiteral("syntax"),
                                         makeForegroundMarks(doc, marksPerLine));
    }
    harness.view->setCursorPosition(offsetOfLine(doc, 4) + 4);
    harness.view->setContentY(0.0);
    // 预热两帧（场景图节点/字体图集/布局缓存初次建立不计入样本）。
    harness.renderFrame();
    harness.renderFrame();
    int nonUniform = 0;
    if (!harness.renderedNonUniform(&nonUniform)) {
        *error = name + QStringLiteral(": rendered frame is blank/uniform");
        return false;
    }
    return true;
}

[[nodiscard]] Scenario finishScenario(const QString &name, InputLoopResult &loop,
                                      QJsonObject extra) {
    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("dispatch"), std::move(loop.dispatch));
    scenario.phases.emplace_back(QStringLiteral("frame"), std::move(loop.frame));
    scenario.phases.emplace_back(QStringLiteral("input_to_frame"), std::move(loop.inputToFrame));
    scenario.inputToFrameSamples = scenario.phases.back().second.samples;
    scenario.eventsPerFrame = std::move(loop.eventsPerFrame);
    scenario.extra = std::move(extra);
    return scenario;
}

bool runTypingScenario(Scenario *out, QString *error, int iterations) {
    const QString name = QStringLiteral("render_typing_10k_plain");
    RenderHarness harness;
    if (!setupInputScenario(name, 10000, 0, false, harness, error)) {
        harness.destroy();
        return false;
    }
    std::vector<std::vector<InputAction>> frames;
    frames.reserve(static_cast<std::size_t>(iterations));
    for (int i = 0; i < iterations; ++i) {
        InputAction action;
        action.kind = InputAction::Kind::Key;
        action.key = 0;
        action.text = QStringLiteral("x");
        frames.push_back({action});
    }
    InputLoopResult loop;
    runInputLoop(harness, frames, &loop);
    const bool textOk = static_cast<int>(harness.view->text().size()) ==
                        static_cast<int>(makeCppDoc(10000).size()) + iterations;
    harness.destroy();
    if (!textOk) {
        *error = name + QStringLiteral(": text length mismatch after typing");
        return false;
    }
    QJsonObject extra;
    extra.insert(QStringLiteral("lines"), 10000);
    extra.insert(QStringLiteral("workload"), QStringLiteral("typing"));
    *out = finishScenario(name, loop, extra);
    return true;
}

bool runMoveScenario(const QString &name, int lines, int marksPerLine, bool syntaxHighlighting,
                     Scenario *out, QString *error, int iterations) {
    RenderHarness harness;
    if (!setupInputScenario(name, lines, marksPerLine, syntaxHighlighting, harness, error)) {
        harness.destroy();
        return false;
    }
    std::vector<std::vector<InputAction>> frames;
    frames.reserve(static_cast<std::size_t>(iterations));
    for (int i = 0; i < iterations; ++i) {
        InputAction action;
        action.kind = InputAction::Kind::Key;
        action.key = (i % 2 == 0) ? Qt::Key_Down : Qt::Key_Up;
        frames.push_back({action});
    }
    InputLoopResult loop;
    runInputLoop(harness, frames, &loop);
    harness.destroy();
    QJsonObject extra;
    extra.insert(QStringLiteral("lines"), lines);
    extra.insert(QStringLiteral("marks"),
                 marksPerLine > 0
                     ? static_cast<int>(makeForegroundMarks(makeCppDoc(lines), marksPerLine).size())
                     : 0);
    extra.insert(QStringLiteral("syntax_highlighting"), syntaxHighlighting);
    extra.insert(QStringLiteral("workload"), QStringLiteral("move_down_up"));
    *out = finishScenario(name, loop, extra);
    return true;
}

bool runScrollScenario(const QString &name, int lines, int marksPerLine, Scenario *out,
                       QString *error, int iterations) {
    RenderHarness harness;
    if (!setupInputScenario(name, lines, marksPerLine, false, harness, error)) {
        harness.destroy();
        return false;
    }
    std::vector<std::vector<InputAction>> frames;
    frames.reserve(static_cast<std::size_t>(iterations));
    for (int i = 0; i < iterations; ++i) {
        InputAction action;
        action.kind = InputAction::Kind::Wheel;
        action.angleDelta = QPoint(0, -120);
        frames.push_back({action});
    }
    InputLoopResult loop;
    runInputLoop(harness, frames, &loop);
    harness.destroy();
    QJsonObject extra;
    extra.insert(QStringLiteral("lines"), lines);
    extra.insert(QStringLiteral("marks"),
                 marksPerLine > 0
                     ? static_cast<int>(makeForegroundMarks(makeCppDoc(lines), marksPerLine).size())
                     : 0);
    extra.insert(QStringLiteral("workload"), QStringLiteral("wheel_scroll"));
    *out = finishScenario(name, loop, extra);
    return true;
}

bool runMultiCursorScenario(const QString &name, int lines, Scenario *out, QString *error,
                            int iterations) {
    RenderHarness harness;
    if (!harness.create(QSize(1200, 800))) {
        *error = name + QStringLiteral(": render harness create failed");
        return false;
    }
    if (!harness.createEditorView()) {
        *error = name + QStringLiteral(": create editor view failed");
        return false;
    }
    const QString doc = QStringLiteral("line:\n").repeated(lines);
    harness.view->setText(doc);
    std::vector<quickmirror::SelectionRange> ranges;
    ranges.reserve(static_cast<std::size_t>(lines));
    for (int line = 0; line < lines; ++line) {
        ranges.push_back(quickmirror::EditorSelection::cursor(line * 6));
    }
    const quickmirror::EditorSelection selection =
        quickmirror::EditorSelection::create(std::move(ranges), 0);
    if (!harness.view->applyChanges(quickmirror::ChangeSet::empty(static_cast<int>(doc.size())),
                                    selection, false, false)) {
        harness.destroy();
        *error = name + QStringLiteral(": apply multi-cursor selection failed");
        return false;
    }
    if (harness.view->cursorCount() < lines) {
        harness.destroy();
        *error = name + QStringLiteral(": multi-cursor selection not applied");
        return false;
    }
    harness.renderFrame();
    harness.renderFrame();
    int nonUniform = 0;
    if (!harness.renderedNonUniform(&nonUniform)) {
        harness.destroy();
        *error = name + QStringLiteral(": rendered frame is blank/uniform");
        return false;
    }
    std::vector<std::vector<InputAction>> frames;
    frames.reserve(static_cast<std::size_t>(iterations));
    for (int i = 0; i < iterations; ++i) {
        InputAction insert;
        insert.kind = InputAction::Kind::Key;
        insert.key = 0;
        insert.text = QStringLiteral("hello world");
        InputAction backspace;
        backspace.kind = InputAction::Kind::Key;
        backspace.key = Qt::Key_Backspace;
        frames.push_back({insert, backspace, backspace});
    }
    InputLoopResult loop;
    runInputLoop(harness, frames, &loop);
    const int expectedSize = static_cast<int>(doc.size()) + lines * (11 - 2) * iterations;
    const int actualSize = static_cast<int>(harness.view->text().size());
    harness.destroy();
    if (actualSize != expectedSize) {
        *error = name + QStringLiteral(": text length mismatch after multi-cursor input");
        return false;
    }
    QJsonObject extra;
    extra.insert(QStringLiteral("lines"), lines);
    extra.insert(QStringLiteral("cursors"), lines);
    extra.insert(QStringLiteral("workload"), QStringLiteral("multi_cursor_input"));
    *out = finishScenario(name, loop, extra);
    return true;
}

bool runOpenLongLineScenario(Scenario *out, QString *error, int iterations) {
    const QString name = QStringLiteral("open_long_line_1000");
    RenderHarness harness;
    if (!harness.create(QSize(1200, 800))) {
        *error = name + QStringLiteral(": render harness create failed");
        return false;
    }
    if (!harness.createEditorView()) {
        *error = name + QStringLiteral(": create editor view failed");
        return false;
    }
    const QString baseDoc = QStringLiteral("char").repeated(1000);
    harness.view->setText(baseDoc);
    harness.renderFrame();
    harness.renderFrame();
    int nonUniform = 0;
    if (!harness.renderedNonUniform(&nonUniform)) {
        harness.destroy();
        *error = name + QStringLiteral(": rendered frame is blank/uniform");
        return false;
    }
    Phase openSetText;
    Phase frame;
    for (int i = 0; i < iterations; ++i) {
        const QString doc = (i % 2 == 0) ? baseDoc + QStringLiteral("x") : baseDoc;
        const qint64 setStart = nowNs();
        harness.view->setText(doc);
        openSetText.add(nowNs() - setStart);
        const qint64 frameStart = nowNs();
        harness.renderFrame();
        frame.add(nowNs() - frameStart);
    }
    harness.destroy();
    Scenario scenario;
    scenario.name = name;
    scenario.phases.emplace_back(QStringLiteral("open_set_text"), std::move(openSetText));
    scenario.phases.emplace_back(QStringLiteral("frame"), std::move(frame));
    scenario.extra.insert(QStringLiteral("lines"), 1);
    scenario.extra.insert(QStringLiteral("chars"), static_cast<int>(baseDoc.size()));
    scenario.extra.insert(QStringLiteral("workload"), QStringLiteral("open_editor_long_line"));
    *out = scenario;
    return true;
}

void printScenario(const QJsonObject &scenario) {
    const QString name = scenario.value(QStringLiteral("name")).toString();
    const QJsonObject phases = scenario.value(QStringLiteral("phases")).toObject();
    for (auto it = phases.constBegin(); it != phases.constEnd(); ++it) {
        const QJsonObject stats = it.value().toObject();
        const auto ms = [&stats](const char *key) {
            return stats.value(QLatin1String(key)).toDouble() / 1e6;
        };
        std::printf("[bench] %-34s %-14s n=%-3d p50=%8.3fms p95=%8.3fms p99=%8.3fms max=%8.3fms\n",
                    name.toUtf8().constData(), it.key().toUtf8().constData(),
                    stats.value(QStringLiteral("iterations")).toInt(), ms("p50_ns"), ms("p95_ns"),
                    ms("p99_ns"), ms("max_ns"));
    }
    const QJsonValue latencyValue = scenario.value(QStringLiteral("latency"));
    if (latencyValue.isObject()) {
        const QJsonObject latency = latencyValue.toObject();
        const QJsonObject percentiles = latency.value(QStringLiteral("percentiles")).toObject();
        const auto ms = [&percentiles](const char *key) {
            return percentiles.value(QLatin1String(key)).toDouble() / 1e6;
        };
        std::printf("[latency] %-32s events=%-3d p50=%7.3fms p95=%7.3fms p99=%7.3fms max=%7.3fms\n",
                    name.toUtf8().constData(), latency.value(QStringLiteral("events")).toInt(),
                    ms("p50_ns"), ms("p95_ns"), ms("p99_ns"), ms("max_ns"));
        const QJsonArray buckets = latency.value(QStringLiteral("buckets")).toArray();
        std::printf("          distribution:");
        for (const auto &bucketValue : buckets) {
            const QJsonObject bucket = bucketValue.toObject();
            if (bucket.value(QStringLiteral("count")).toInt() <= 0) {
                continue;
            }
            std::printf(" %s%s=%d",
                        bucket.value(QStringLiteral("range")).toString().toUtf8().constData(),
                        bucket.value(QStringLiteral("note")).toString().toUtf8().constData(),
                        bucket.value(QStringLiteral("count")).toInt());
        }
        const QJsonObject budget833 = percentiles.value(QStringLiteral("budget_8_33ms")).toObject();
        const QJsonObject budget1667 =
            percentiles.value(QStringLiteral("budget_16_67ms")).toObject();
        std::printf(" | over8.33ms=%d/%d over16.67ms=%d/%d\n",
                    budget833.value(QStringLiteral("over")).toInt(),
                    budget833.value(QStringLiteral("total")).toInt(),
                    budget1667.value(QStringLiteral("over")).toInt(),
                    budget1667.value(QStringLiteral("total")).toInt());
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
    QString jsonPath;
    int requestedIterations = 0;
    bool huge = qEnvironmentVariableIsSet("STEER_BENCH_HUGE");
    for (int i = 1; i < argc; ++i) {
        const QString arg = QString::fromLocal8Bit(argv[i]);
        if (arg == QLatin1String("--json") && i + 1 < argc) {
            jsonPath = QString::fromLocal8Bit(argv[++i]);
        } else if (arg == QLatin1String("--iterations") && i + 1 < argc) {
            requestedIterations = std::max(1, QString::fromLocal8Bit(argv[++i]).toInt());
        } else if (arg == QLatin1String("--huge")) {
            huge = true;
        } else if (arg == QLatin1String("--help") || arg == QLatin1String("-h")) {
            std::printf(
                "usage: quickmirror_render_bench [--json <path>] [--iterations N] [--huge]\n");
            return 0;
        } else {
            std::fprintf(stderr, "unknown argument: %s\n", argv[i]);
            return 2;
        }
    }
#if defined(Q_OS_MACOS)
    if (!qEnvironmentVariableIsSet("QT_QPA_PLATFORM")) {
        qputenv("QT_QPA_PLATFORM", "cocoa");
    }
#endif
    if (!qEnvironmentVariableIsSet("QT_SCALE_FACTOR")) {
        qputenv("QT_SCALE_FACTOR", "1");
    }
    QQuickWindow::setGraphicsApi(QSGRendererInterface::GraphicsApi::OpenGL);
    QGuiApplication app(argc, argv);

    const int baseIterations = requestedIterations > 0 ? requestedIterations : 6;
    const auto capped = [baseIterations](int cap) { return std::min(baseIterations, cap); };

    std::vector<Scenario> scenarios;
    QString error;
    const auto fail = [&error]() {
        std::fprintf(stderr, "%s\n", error.toUtf8().constData());
        return 1;
    };
    {
        Scenario next;
        if (!runTypingScenario(&next, &error, baseIterations)) {
            return fail();
        }
        scenarios.push_back(std::move(next));
    }
    {
        Scenario next;
        if (!runMoveScenario(QStringLiteral("render_move_10k_plain"), 10000, 0, false, &next,
                             &error, baseIterations)) {
            return fail();
        }
        scenarios.push_back(std::move(next));
    }
    {
        Scenario next;
        if (!runMoveScenario(QStringLiteral("render_move_10k_highlighted_marks"), 10000, 6, false,
                             &next, &error, capped(4))) {
            return fail();
        }
        scenarios.push_back(std::move(next));
    }
    {
        Scenario next;
        if (!runMoveScenario(QStringLiteral("render_move_10k_highlighted_syntax"), 10000, 0, true,
                             &next, &error, capped(4))) {
            return fail();
        }
        scenarios.push_back(std::move(next));
    }
    {
        Scenario next;
        if (!runScrollScenario(QStringLiteral("render_scroll_10k_marks_60k"), 10000, 6, &next,
                               &error, capped(4))) {
            return fail();
        }
        scenarios.push_back(std::move(next));
    }
    {
        Scenario next;
        if (!runMultiCursorScenario(QStringLiteral("render_multi_cursor_input_1k"), 1000, &next,
                                    &error, capped(4))) {
            return fail();
        }
        scenarios.push_back(std::move(next));
    }
    {
        Scenario next;
        if (!runMultiCursorScenario(QStringLiteral("render_multi_cursor_input_10k"), 10000, &next,
                                    &error, capped(2))) {
            return fail();
        }
        scenarios.push_back(std::move(next));
    }
    if (huge) {
        Scenario next;
        if (!runMultiCursorScenario(QStringLiteral("render_multi_cursor_input_100k"), 100000, &next,
                                    &error, 1)) {
            return fail();
        }
        scenarios.push_back(std::move(next));
    }
    {
        Scenario next;
        if (!runOpenLongLineScenario(&next, &error, capped(4))) {
            return fail();
        }
        scenarios.push_back(std::move(next));
    }

    QJsonArray scenarioArray;
    for (const Scenario &entry : scenarios) {
        const QJsonObject object = entry.toJson();
        printScenario(object);
        scenarioArray.append(object);
    }

    QJsonObject root;
    root.insert(QStringLiteral("version"), 1);
    root.insert(QStringLiteral("tool"), QStringLiteral("quickmirror_render_bench"));
    root.insert(QStringLiteral("qt_version"), QString::fromLatin1(qVersion()));
    root.insert(QStringLiteral("os"), QSysInfo::prettyProductName());
    root.insert(QStringLiteral("cpu_architecture"), QSysInfo::currentCpuArchitecture());
    root.insert(QStringLiteral("renderer"), QStringLiteral("opengl-qquickrendercontrol-offscreen"));
    root.insert(QStringLiteral("window"), QStringLiteral("1200x800"));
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