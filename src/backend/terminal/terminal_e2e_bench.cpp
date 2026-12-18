// terminal_e2e_bench：终端端到端 PTY 基准（report-only / nightly 趋势）。
//
// 真实 PTY + 真实 shell 夹具（/bin/sh、yes、cat、fullscreen_tui.sh），headless
// GUI 线程消费快照并走 buildTerminalFrame + TerminalRowCache（与 TerminalItem
// 同源建帧路径；不含 GPU 上屏，GPU 帧时间见 render_test --bench）。输出 JSON：
//   * startup：spawn → shell 首帧就绪（含 atlas 预热单独计量）
//   * throughput_yes / throughput_cat：吞吐 MB/s、帧率、CPU%、RSS、建帧耗时
//   * fullscreen_tui：fullscreen_tui.sh + SIGWINCH 整屏重绘帧率/建帧耗时
//   * input_latency_under_flood：后台 yes 洪泛下按键 → PTY 回显 → 帧就绪 p50/p95
//
// 用法：terminal_e2e_bench [--json <path>] [--iterations N] [--duration-ms N]
// 计时项均为 report-only：硬件/系统负载敏感，不进 ctest 毫秒硬阈值。

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QJsonDocument>
#include <QJsonObject>
#include <QString>
#include <QTemporaryDir>
#include <QThread>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <memory>
#include <string>
#include <vector>

#if defined(Q_OS_MACOS)
#include <mach/mach.h>
#elif defined(Q_OS_LINUX)
#include <unistd.h>
#endif
#include <sys/resource.h>
#if !defined(Q_OS_WIN)
#include <signal.h>
#include <sys/types.h>
#endif

#include "GlyphAtlas.h"
#include "TerminalFont.h"
#include "TerminalRenderer.h"
#include "TerminalSession.h"
#include "Types.h"
#include "ui/TerminalRowCache.h"

namespace {

double nowNs() {
    return static_cast<double>(std::chrono::duration_cast<std::chrono::nanoseconds>(
                                   std::chrono::steady_clock::now().time_since_epoch())
                                   .count());
}

struct Timing {
    std::vector<double> ns;
    void add(double v) { ns.push_back(v); }
    double percentile(double p) const {
        if (ns.empty()) return 0.0;
        std::vector<double> s = ns;
        std::sort(s.begin(), s.end());
        const size_t idx = std::min(
            s.size() - 1, static_cast<size_t>(std::ceil(p * static_cast<double>(s.size())) - 1));
        return s[idx];
    }
    double mean() const {
        if (ns.empty()) return 0.0;
        double sum = 0;
        for (double v : ns) sum += v;
        return sum / static_cast<double>(ns.size());
    }
    QJsonObject json() const {
        QJsonObject o;
        o.insert(QStringLiteral("samples"), static_cast<qint64>(ns.size()));
        o.insert(QStringLiteral("p50_ns"), percentile(0.50));
        o.insert(QStringLiteral("p95_ns"), percentile(0.95));
        o.insert(QStringLiteral("mean_ns"), mean());
        return o;
    }
};

struct CpuUsage {
    double userSec = 0.0;
    double sysSec = 0.0;
};

CpuUsage cpuUsage() {
    CpuUsage out;
#if !defined(Q_OS_WIN)
    struct rusage ru{};
    if (getrusage(RUSAGE_SELF, &ru) == 0) {
        out.userSec = static_cast<double>(ru.ru_utime.tv_sec) +
                      static_cast<double>(ru.ru_utime.tv_usec) / 1e6;
        out.sysSec = static_cast<double>(ru.ru_stime.tv_sec) +
                     static_cast<double>(ru.ru_stime.tv_usec) / 1e6;
    }
#endif
    return out;
}

quint64 rssBytes() {
    // 峰值常驻内存（macOS ru_maxrss 单位 bytes，Linux 单位 KB）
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

QString snapshotRowText(const TerminalSnapshot &snap, int row) {
    if (row < 0 || static_cast<size_t>(row) >= snap.screen_rows.size() ||
        !snap.screen_rows[static_cast<size_t>(row)])
        return {};
    const TerminalRow &tr = *snap.screen_rows[static_cast<size_t>(row)];
    QString out;
    for (const RenderedCell &cell : tr.cells) {
        const std::string s = tr.cellString(cell);
        if (s.empty())
            out += QLatin1Char(' ');
        else
            out += QString::fromStdString(s);
    }
    return out;
}

bool snapshotContains(const std::shared_ptr<const TerminalSnapshot> &snap, const QString &needle) {
    if (!snap) return false;
    const int rowCount = static_cast<int>(snap->screen_rows.size());
    for (int r = 0; r < rowCount; ++r) {
        if (snapshotRowText(*snap, r).contains(needle)) return true;
    }
    return false;
}

bool waitSnapshotContains(TerminalSession *session, const QString &needle, int timeoutMs) {
    QElapsedTimer t;
    t.start();
    while (!t.hasExpired(timeoutMs)) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 5);
        if (snapshotContains(session->snapshot(), needle)) return true;
        QThread::msleep(1);
    }
    return snapshotContains(session->peek(), needle);
}

struct FrameBench {
    GlyphAtlas atlas;
    TerminalRowCache rowCache;
    TerminalFrameOptions options;

    FrameBench() {
        options.paddingPx = 14.0;
        options.devicePixelRatio = 2.0;
    }
    bool configureAtlas() {
        atlas.configure(TerminalFont::create(TerminalFont::kDefaultPixelSize), 2.0);
        atlas.warmCommonGlyphs();
        atlas.resetStats();
        return atlas.cellWidth() > 0 && atlas.cellHeight() > 0;
    }
    bool build(const TerminalSnapshot &snap, uint64_t gen, double *buildNsOut,
               TerminalFrameData *frame) {
        const double t0 = nowNs();
        const bool ok = buildTerminalFrame(snap, &atlas, frame, options, &rowCache, gen);
        if (buildNsOut) *buildNsOut = nowNs() - t0;
        return ok;
    }
};

bool startPty(TerminalSession *session, const QString &cmd, const QString &cwd, int cols,
              int rows) {
    bool started = false;
    QString failed;
    QObject::connect(session, &TerminalSession::started, [&started] { started = true; });
    QObject::connect(session, &TerminalSession::failed,
                     [&failed](const QString &reason) { failed = reason; });
    session->start(QStringLiteral("/bin/sh"), cwd, {}, cols, rows, {QStringLiteral("-c"), cmd});
    QElapsedTimer timer;
    timer.start();
    while (!started && failed.isEmpty() && !timer.hasExpired(5000)) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 10);
        QThread::msleep(1);
    }
    if (!failed.isEmpty()) std::fprintf(stderr, "startPty failed: %s\n", qPrintable(failed));
    return started && failed.isEmpty();
}

std::unique_ptr<TerminalSession> makeBenchSession() {
    static quint64 counter = 0;
    auto session = std::make_unique<TerminalSession>();
    // 独立 ownerKey：避免堆地址复用命中上一场景尚未回收的 authority 条目
    session->setOwnerKey(QStringLiteral("terminal-e2e-bench-%1").arg(++counter));
    return session;
}

QJsonObject runStartup(const QString &cwd, int iterations, double *atlasWarmNs) {
    // atlas 预热独立计量
    {
        GlyphAtlas atlas;
        const double t0 = nowNs();
        atlas.configure(TerminalFont::create(TerminalFont::kDefaultPixelSize), 2.0);
        atlas.warmCommonGlyphs();
        *atlasWarmNs = nowNs() - t0;
    }
    Timing startup;
    FrameBench fb;
    const double cachedStartNs = nowNs();
    if (!fb.configureAtlas()) return {};
    const double atlasWarmCachedNs = nowNs() - cachedStartNs;
    const int count = std::max(1, std::min(iterations, 7));
    for (int i = 0; i < count; ++i) {
        auto session = makeBenchSession();
        const double t0 = nowNs();
        if (!startPty(session.get(), QStringLiteral("printf 'READY\\n'; cat"), cwd, 80, 24)) {
            continue;
        }
        bool sawReady = false;
        TerminalFrameData frame;
        double elapsed = 0;
        QElapsedTimer timer;
        timer.start();
        while (timer.elapsed() < 8000) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 5);
            auto snap = session->snapshot();
            if (!snap || !snapshotContains(snap, QStringLiteral("READY"))) {
                QThread::msleep(1);
                continue;
            }
            if (fb.build(*snap, session->generation(), nullptr, &frame)) {
                elapsed = nowNs() - t0;
                sawReady = true;
                break;
            }
            QThread::msleep(1);
        }
        if (sawReady) startup.add(elapsed);
        session->terminate(500);
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
    }
    QJsonObject out;
    out.insert(QStringLiteral("atlas_warm_cold_ns"), *atlasWarmNs);
    out.insert(QStringLiteral("atlas_warm_cached_ns"), atlasWarmCachedNs);
    out.insert(QStringLiteral("spawn_first_frame"), startup.json());
    return out;
}

QJsonObject runThroughputFlood(const QString &name, const QString &cmd, const QString &cwd,
                               int durationMs, bool measureBytes) {
    FrameBench fb;
    fb.configureAtlas();
    auto session = makeBenchSession();
    if (!startPty(session.get(), cmd, cwd, 120, 36)) return {};
    const int cols = 120;
    const int rows = 36;
    Q_UNUSED(cols);
    Q_UNUSED(rows);
    bool first = true;
    uint64_t firstWritten = 0;
    uint64_t lastWritten = 0;
    uint64_t lastGen = 0;
    int frames = 0;
    int snapshots = 0;
    Timing buildTiming;
    TerminalFrameData frame;
    const CpuUsage cpu0 = cpuUsage();
    const quint64 rssStart = rssBytes();
    const double t0 = nowNs();
    QElapsedTimer wall;
    wall.start();
    while (wall.elapsed() < durationMs) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 3);
        const uint64_t gen = session->generation();
        if (gen != lastGen) {
            lastGen = gen;
            auto snap = session->snapshot();
            if (snap) {
                ++snapshots;
                const uint64_t written = snap->written;
                if (first) {
                    firstWritten = written;
                    first = false;
                }
                lastWritten = std::max(lastWritten, written);
                double buildNs = 0;
                if (fb.build(*snap, gen, &buildNs, &frame)) {
                    ++frames;
                    buildTiming.add(buildNs);
                }
                if (!measureBytes) {
                    // fullscreen TUI 场景不需要吞吐字节口径
                }
            }
        } else {
            QThread::msleep(1);
        }
    }
    const double elapsedSec = (nowNs() - t0) / 1e9;
    const CpuUsage cpu1 = cpuUsage();
    const quint64 rssEnd = rssBytes();
    session->terminate(500);
    QCoreApplication::processEvents(QEventLoop::AllEvents, 20);

    QJsonObject o;
    o.insert(QStringLiteral("duration_ms"), elapsedSec * 1000.0);
    o.insert(QStringLiteral("snapshots"), snapshots);
    o.insert(QStringLiteral("frames"), frames);
    o.insert(QStringLiteral("frames_per_s"), elapsedSec > 0 ? frames / elapsedSec : 0.0);
    if (measureBytes) {
        const uint64_t bytes = lastWritten > firstWritten ? lastWritten - firstWritten : 0;
        o.insert(QStringLiteral("bytes"), static_cast<qint64>(bytes));
        o.insert(
            QStringLiteral("mb_per_s"),
            elapsedSec > 0 ? static_cast<double>(bytes) / (1024.0 * 1024.0) / elapsedSec : 0.0);
    }
    o.insert(QStringLiteral("frame_build"), buildTiming.json());
    const double cpuDelta = (cpu1.userSec + cpu1.sysSec) - (cpu0.userSec + cpu0.sysSec);
    o.insert(QStringLiteral("cpu_seconds"), cpuDelta);
    o.insert(QStringLiteral("cpu_percent"), elapsedSec > 0 ? 100.0 * cpuDelta / elapsedSec : 0.0);
    o.insert(QStringLiteral("rss_start_bytes"), static_cast<qint64>(rssStart));
    o.insert(QStringLiteral("rss_bytes"), static_cast<qint64>(rssEnd));
    std::printf(
        "E2E %-30s frames=%d fps=%.1f MB/s=%.2f build_p50=%.1fus cpu=%.0f%% rss=%.0fMB\n",
        name.toUtf8().constData(), frames, elapsedSec > 0 ? frames / elapsedSec : 0.0,
        measureBytes && elapsedSec > 0
            ? static_cast<double>(lastWritten - firstWritten) / (1024.0 * 1024.0) / elapsedSec
            : 0.0,
        buildTiming.percentile(0.50) / 1000.0, elapsedSec > 0 ? 100.0 * cpuDelta / elapsedSec : 0.0,
        static_cast<double>(rssEnd) / (1024.0 * 1024.0));
    std::fflush(stdout);
    return o;
}

QJsonObject runThroughputCat(const QString &cwd, int durationMs) {
    const int timeoutMs = std::max(5000, durationMs * 10);
    const QString filePath = QDir(cwd).filePath(QStringLiteral("e2e_cat_payload.txt"));
    {
        QFile f(filePath);
        if (!f.open(QIODevice::WriteOnly | QIODevice::Truncate)) return {};
        QByteArray chunk;
        chunk.reserve(64LL * 1024);
        for (int i = 0; i < 50000; ++i) {
            chunk += "0123456789 abcdefghijklmnopqrstuvwxyz ";
            chunk += QByteArray::number(i);
            chunk += " \033[33mcolor\033[0m line\n";
            if (chunk.size() > 60000) {
                f.write(chunk);
                chunk.clear();
            }
        }
        f.write(chunk);
    }
    FrameBench fb;
    fb.configureAtlas();
    auto session = makeBenchSession();
    const QString cmd =
        QStringLiteral("printf 'STARTMARK\\n'; cat '%1'; printf 'ENDMARK\\n'").arg(filePath);
    if (!startPty(session.get(), cmd, cwd, 120, 36)) return {};
    if (!waitSnapshotContains(session.get(), QStringLiteral("STARTMARK"), 5000)) return {};
    if (auto firstSnap = session->snapshot()) {
        // 起始快照由 waitSnapshotContains 已消费；下面以首轮循环记录的 written 为基线
        Q_UNUSED(firstSnap);
    }
    bool first = true;
    uint64_t firstWritten = 0;
    uint64_t lastWritten = 0;
    uint64_t lastGen = session->generation();
    int frames = 0;
    int snapshots = 0;
    bool sawEnd = false;
    Timing buildTiming;
    TerminalFrameData frame;
    const CpuUsage cpu0 = cpuUsage();
    const quint64 rssStart = rssBytes();
    QElapsedTimer wall;
    wall.start();
    const double t0 = nowNs();
    while (wall.elapsed() < timeoutMs && !sawEnd) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 2);
        const uint64_t gen = session->generation();
        if (gen == lastGen) {
            QThread::msleep(1);
            continue;
        }
        lastGen = gen;
        auto snap = session->snapshot();
        if (!snap) continue;
        ++snapshots;
        const uint64_t written = snap->written;
        if (first) {
            firstWritten = written;
            first = false;
        }
        lastWritten = std::max(lastWritten, written);
        double buildNs = 0;
        if (fb.build(*snap, gen, &buildNs, &frame)) {
            ++frames;
            buildTiming.add(buildNs);
        }
        if (snapshotContains(snap, QStringLiteral("ENDMARK"))) sawEnd = true;
    }
    const double elapsedSec = (nowNs() - t0) / 1e9;
    const CpuUsage cpu1 = cpuUsage();
    const quint64 rssEnd = rssBytes();
    session->terminate(500);
    QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
    QJsonObject o;
    o.insert(QStringLiteral("duration_ms"), elapsedSec * 1000.0);
    o.insert(QStringLiteral("saw_end_marker"), sawEnd);
    o.insert(QStringLiteral("snapshots"), snapshots);
    o.insert(QStringLiteral("frames"), frames);
    o.insert(QStringLiteral("bytes"), static_cast<qint64>(lastWritten - firstWritten));
    o.insert(QStringLiteral("mb_per_s"),
             elapsedSec > 0
                 ? static_cast<double>(lastWritten - firstWritten) / (1024.0 * 1024.0) / elapsedSec
                 : 0.0);
    o.insert(QStringLiteral("frame_build"), buildTiming.json());
    o.insert(
        QStringLiteral("cpu_percent"),
        elapsedSec > 0
            ? 100.0 * ((cpu1.userSec + cpu1.sysSec) - (cpu0.userSec + cpu0.sysSec)) / elapsedSec
            : 0.0);
    o.insert(QStringLiteral("rss_start_bytes"), static_cast<qint64>(rssStart));
    o.insert(QStringLiteral("rss_bytes"), static_cast<qint64>(rssEnd));
    std::printf(
        "E2E %-30s bytes=%lld MB/s=%.2f frames=%d build_p50=%.1fus cpu=%.0f%% rss=%.0fMB\n",
        "throughput_cat", static_cast<long long>(lastWritten - firstWritten),
        elapsedSec > 0
            ? static_cast<double>(lastWritten - firstWritten) / (1024.0 * 1024.0) / elapsedSec
            : 0.0,
        frames, buildTiming.percentile(0.50) / 1000.0,
        elapsedSec > 0
            ? 100.0 * ((cpu1.userSec + cpu1.sysSec) - (cpu0.userSec + cpu0.sysSec)) / elapsedSec
            : 0.0,
        static_cast<double>(rssEnd) / (1024.0 * 1024.0));
    std::fflush(stdout);
    return o;
}

QJsonObject runFullscreenTui(const QString &cwd, const QString &fixturePath, int durationMs) {
    FrameBench fb;
    fb.configureAtlas();
    auto session = makeBenchSession();
    // exec 让 fixture 脚本直接继承 PTY 子进程 pid，便于直接发 SIGWINCH 触发
    // 整屏重绘（绕开 100ms PaneSizing debounce/resize；resize 不是重绘节拍源）。
    const QString cmd = QStringLiteral("exec sh '%1'").arg(fixturePath);
    if (!startPty(session.get(), cmd, cwd, 120, 36)) return {};
    const qint64 childPid = session->pid();
    if (!waitSnapshotContains(session.get(), QStringLiteral("status: ready"), 5000) &&
        !waitSnapshotContains(session.get(), QStringLiteral("fixture"), 5000)) {
        session->terminate(500);
        return {};
    }
    uint64_t lastGen = session->generation();
    int frames = 0;
    int snapshots = 0;
    int signalsSent = 0;
    Timing buildTiming;
    TerminalFrameData frame;
    const CpuUsage cpu0 = cpuUsage();
    const quint64 rssStart = rssBytes();
    QElapsedTimer wall;
    wall.start();
    const double t0 = nowNs();
    QElapsedTimer signalTimer;
    signalTimer.start();
    while (wall.elapsed() < durationMs) {
        if (signalTimer.elapsed() >= 16) {
            signalTimer.restart();
#if !defined(Q_OS_WIN)
            if (childPid > 0 && ::kill(static_cast<pid_t>(childPid), SIGWINCH) == 0) ++signalsSent;
#endif
        }
        QCoreApplication::processEvents(QEventLoop::AllEvents, 2);
        const uint64_t gen = session->generation();
        if (gen != lastGen) {
            lastGen = gen;
            auto snap = session->snapshot();
            if (snap) {
                ++snapshots;
                double buildNs = 0;
                if (fb.build(*snap, gen, &buildNs, &frame)) {
                    ++frames;
                    buildTiming.add(buildNs);
                }
            }
        } else {
            QThread::msleep(1);
        }
    }
    const double elapsedSec = (nowNs() - t0) / 1e9;
    const CpuUsage cpu1 = cpuUsage();
    const quint64 rssEnd = rssBytes();
    session->terminate(500);
    QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
    QJsonObject o;
    o.insert(QStringLiteral("duration_ms"), elapsedSec * 1000.0);
    o.insert(QStringLiteral("sigwinch_sent"), signalsSent);
    o.insert(QStringLiteral("snapshots"), snapshots);
    o.insert(QStringLiteral("frames"), frames);
    o.insert(QStringLiteral("frames_per_s"), elapsedSec > 0 ? frames / elapsedSec : 0.0);
    o.insert(QStringLiteral("frame_build"), buildTiming.json());
    o.insert(
        QStringLiteral("cpu_percent"),
        elapsedSec > 0
            ? 100.0 * ((cpu1.userSec + cpu1.sysSec) - (cpu0.userSec + cpu0.sysSec)) / elapsedSec
            : 0.0);
    o.insert(QStringLiteral("rss_start_bytes"), static_cast<qint64>(rssStart));
    o.insert(QStringLiteral("rss_bytes"), static_cast<qint64>(rssEnd));
    std::printf(
        "E2E %-30s frames=%d fps=%.1f sigwinch=%d build_p50=%.1fus cpu=%.0f%% rss=%.0fMB\n",
        "fullscreen_tui", frames, elapsedSec > 0 ? frames / elapsedSec : 0.0, signalsSent,
        buildTiming.percentile(0.50) / 1000.0,
        elapsedSec > 0
            ? 100.0 * ((cpu1.userSec + cpu1.sysSec) - (cpu0.userSec + cpu0.sysSec)) / elapsedSec
            : 0.0,
        static_cast<double>(rssEnd) / (1024.0 * 1024.0));
    std::fflush(stdout);
    return o;
}

QJsonObject runInputLatency(const QString &cwd, int iterations) {
    FrameBench fb;
    fb.configureAtlas();
    // 中速持续洪泛（30 行/15ms ≈ 2000 行/s）+ 前台 cat 回显输入；不用 rawOutput
    // tap（观测本身会复制洪泛字节，改变被测路径）。标记落在视口内可被快照
    // 消费路径直接观测（输入→PTY 回显→view 快照→GUI 建帧）。
    const QString cmd = QStringLiteral(
        "(while :; do i=0; while [ $i -lt 30 ]; do printf "
        "'0123456789 abcdefghijklmnopqrstuvwxyz flood line\\n'; i=$((i+1)); "
        "done; sleep 0.015; done) & exec cat");
    std::unique_ptr<TerminalSession> session;
    for (int attempt = 0; attempt < 3 && !session; ++attempt) {
        auto candidate = makeBenchSession();
        if (!startPty(candidate.get(), cmd, cwd, 120, 36)) continue;
        QElapsedTimer ready;
        ready.start();
        bool becameReady = false;
        while (ready.elapsed() < 3000) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 5);
            if (snapshotContains(candidate->snapshot(), QStringLiteral("flood line"))) {
                becameReady = true;
                break;
            }
            QThread::msleep(1);
        }
        if (becameReady) {
            session = std::move(candidate);
        } else {
            candidate->terminate(0);
        }
    }
    if (!session) return {};
    // 预热：让后台洪泛稳定、初始快照消费节拍建立
    QElapsedTimer warm;
    warm.start();
    TerminalFrameData frame;
    uint64_t lastGen = 0;
    while (warm.elapsed() < 300) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 2);
        const uint64_t gen = session->generation();
        if (gen != lastGen) {
            lastGen = gen;
            if (auto snap = session->snapshot()) fb.build(*snap, gen, nullptr, &frame);
        } else {
            QThread::msleep(1);
        }
    }
    const int samples = std::max(5, std::min(iterations * 4, 60));
    Timing echoLatency;
    Timing frameLatency;
    int framesDuring = 0;
    const CpuUsage cpu0 = cpuUsage();
    const quint64 rssStart = rssBytes();
    const double startNs = nowNs();
    for (int i = 0; i < samples; ++i) {
        const QString marker = QStringLiteral("K%1").arg(i, 4, 10, QLatin1Char('0'));
        uint64_t lastBuiltGen = session->generation();
        const double t0 = nowNs();
        session->write((marker + QLatin1Char('\n')).toLatin1());
        bool echoSeen = false;
        double echoNs = 0;
        bool frameReady = false;
        QElapsedTimer wait;
        wait.start();
        while (wait.elapsed() < 1000) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 1);
            while (true) {
                const uint64_t gen = session->generation();
                if (gen == lastBuiltGen) break;
                lastBuiltGen = gen;
                if (auto snap = session->snapshot()) {
                    const bool hasMarker = snapshotContains(snap, marker);
                    if (!echoSeen && hasMarker) {
                        echoSeen = true;
                        echoNs = nowNs() - t0;
                    }
                    if (fb.build(*snap, gen, nullptr, &frame)) {
                        ++framesDuring;
                        if (echoSeen) frameReady = true;
                    }
                    if (echoSeen) break;
                }
            }
            if (echoSeen) {
                // 保证帧就绪是 echo 之后完成的建帧（同一迭代内若刚构建完即满足）
                frameReady = true;
                break;
            }
            QThread::msleep(0);
        }
        if (echoSeen) echoLatency.add(echoNs);
        if (frameReady) frameLatency.add(nowNs() - t0);
    }
    const double elapsedSec = (nowNs() - startNs) / 1e9;
    const CpuUsage cpu1 = cpuUsage();
    const quint64 rssEnd = rssBytes();
    session->terminate(500);
    QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
    QJsonObject o;
    o.insert(QStringLiteral("samples_requested"), samples);
    o.insert(QStringLiteral("echo"), echoLatency.json());
    o.insert(QStringLiteral("frame_ready"), frameLatency.json());
    o.insert(QStringLiteral("frames_during"), framesDuring);
    o.insert(QStringLiteral("duration_ms"), elapsedSec * 1000.0);
    o.insert(
        QStringLiteral("cpu_percent"),
        elapsedSec > 0
            ? 100.0 * ((cpu1.userSec + cpu1.sysSec) - (cpu0.userSec + cpu0.sysSec)) / elapsedSec
            : 0.0);
    o.insert(QStringLiteral("rss_start_bytes"), static_cast<qint64>(rssStart));
    o.insert(QStringLiteral("rss_bytes"), static_cast<qint64>(rssEnd));
    std::printf("E2E %-30s echo_p50=%.1fus echo_p95=%.1fus frame_p50=%.1fus frame_p95=%.1fus\n",
                "input_latency_under_flood", echoLatency.percentile(0.50) / 1000.0,
                echoLatency.percentile(0.95) / 1000.0, frameLatency.percentile(0.50) / 1000.0,
                frameLatency.percentile(0.95) / 1000.0);
    std::fflush(stdout);
    return o;
}

}  // namespace

int main(int argc, char *argv[]) {
    if (qEnvironmentVariableIsEmpty("QT_QPA_PLATFORM")) qputenv("QT_QPA_PLATFORM", "offscreen");
    QString jsonPath;
    int iterations = 5;
    int durationMs = 1500;
    for (int i = 1; i < argc; ++i) {
        const QString arg = QString::fromLocal8Bit(argv[i]);
        if (arg == QLatin1String("--json") && i + 1 < argc) {
            jsonPath = QString::fromLocal8Bit(argv[++i]);
        } else if (arg == QLatin1String("--iterations") && i + 1 < argc) {
            iterations = std::max(1, QString::fromLocal8Bit(argv[++i]).toInt());
        } else if (arg == QLatin1String("--duration-ms") && i + 1 < argc) {
            durationMs = std::max(200, QString::fromLocal8Bit(argv[++i]).toInt());
        } else if (arg == QLatin1String("-h") || arg == QLatin1String("--help")) {
            std::printf(
                "usage: terminal_e2e_bench [--json <path>] [--iterations N] [--duration-ms N]\n");
            return 0;
        } else {
            std::fprintf(stderr, "terminal_e2e_bench: unknown argument %s\n", argv[i]);
            return 2;
        }
    }

    QGuiApplication app(argc, argv);
    TerminalFont::ensureRegistered();
    QTemporaryDir tempDir;
    if (!tempDir.isValid()) return 2;
    const QString cwd = tempDir.path();
    const QString fixturePath = QDir(QStringLiteral(STEER_TERMINAL_FIXTURE_DIR))
                                    .filePath(QStringLiteral("fullscreen_tui.sh"));

    QJsonObject result;
    result.insert(QStringLiteral("version"), 1);
    result.insert(QStringLiteral("mode"), QStringLiteral("report-only"));
    result.insert(QStringLiteral("iterations"), iterations);
    result.insert(QStringLiteral("duration_ms"), durationMs);

    double atlasWarmNs = 0.0;
    result.insert(QStringLiteral("startup"), runStartup(cwd, iterations, &atlasWarmNs));
    result.insert(QStringLiteral("throughput_yes"),
                  runThroughputFlood(
                      QStringLiteral("throughput_yes"),
                      QStringLiteral("exec yes '0123456789 abcdefghijklmnopqrstuvwxyz flood line'"),
                      cwd, durationMs, true));
    result.insert(QStringLiteral("throughput_cat"), runThroughputCat(cwd, durationMs));
    if (QFileInfo::exists(fixturePath))
        result.insert(QStringLiteral("fullscreen_tui"),
                      runFullscreenTui(cwd, fixturePath, durationMs));
    result.insert(QStringLiteral("input_latency_under_flood"), runInputLatency(cwd, iterations));

    if (!jsonPath.isEmpty()) {
        QFile file(jsonPath);
        if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            std::fprintf(stderr, "terminal_e2e_bench: cannot write %s\n", qPrintable(jsonPath));
            return 2;
        }
        file.write(QJsonDocument(result).toJson(QJsonDocument::Indented));
    }
    return 0;
}
