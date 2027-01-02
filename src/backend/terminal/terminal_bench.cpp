// terminal_bench：终端渲染/缓存/链接识别的确定性 headless 基准与结构门禁。
//
// 两挡口径（docs/terminal-perf.md；详设 docs/terminal-ref-qt-rendering.md）：
//   * 计时项：report-only（p50/p95 纳秒），用于本地/夜间趋势对比，不作为
//     CI 硬阈值（不同机器/负载下毫秒级门禁必抖）；
//   * 结构项（--gate，ctest terminal_bench_gate）：确定性断言——背景/字形
//     分流不变量、overlay 不污染主网格且不触发主网格几何重建、row 缓存
//     复用、hover 缓存命中。结构回归（例如默认底色格重新塞回背景流、光标
//     闪烁重建主网格）在 CI 当场红。
//
// 用法：
//   terminal_bench [--gate] [--json <path>] [--iterations N]
//
// 不启动 PTY / 不开窗口；纯合成 TerminalSnapshot + GlyphAtlas +
// buildTerminalFrame + TerminalFrameNode 几何同步（GUI 线程约定：进程主线程）。
// offscreen 插件自足。GPU/端到端压测不在本进程（见 docs/terminal-perf.md）。

#include <sys/resource.h>

#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSizeF>
#include <QString>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "GlyphAtlas.h"
#include "TerminalFont.h"
#include "TerminalRenderer.h"
#include "Theme.h"
#include "Types.h"
#include "VtCore.h"
#include "ui/TerminalLinks.h"
#include "ui/TerminalRowCache.h"

namespace {

quint64 currentRssBytes() {
    // 峰值常驻内存（macOS ru_maxrss 单位 bytes，Linux 单位 KB；headless 基准够用）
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

int g_structureFailures = 0;
int g_structureChecks = 0;

void check(bool ok, const std::string &what) {
    ++g_structureChecks;
    if (!ok) {
        ++g_structureFailures;
        std::fprintf(stderr, "FAIL: %s\n", what.c_str());
    } else {
        std::printf("PASS: %s\n", what.c_str());
    }
    std::fflush(stdout);
    std::fflush(stderr);
}

struct RowSpec {
    std::string text;
    bool cjk = false;
    bool colored = false;
};

Rgb defaultFg() { return {0xd4, 0xd4, 0xd4}; }
Rgb defaultBg() { return {0x19, 0x15, 0x15}; }

std::shared_ptr<TerminalRow> makeRow(uint64_t id, const RowSpec &spec, uint64_t salt) {
    auto row = std::make_shared<TerminalRow>();
    row->id = RowId{id, 0xabc};
    row->ascii_1to1 = !spec.cjk;
    row->text = spec.text;
    uint64_t hash = 0xcbf29ce484222325ull ^ salt;
    auto mix = [&hash](uint32_t v) {
        hash ^= v;
        hash *= 1099511628211ull;
    };
    if (!spec.cjk) {
        for (char raw : spec.text) {
            const auto c = static_cast<unsigned char>(raw);
            RenderedCell cell;
            cell.grapheme = Grapheme{static_cast<uint32_t>(c)};
            cell.width = 1;
            cell.fg = spec.colored ? Rgb{0xe5, 0xc0, 0x7b} : defaultFg();
            if (spec.colored && ((c & 3) == 0)) cell.flags.set(CellFlags::Bold);
            row->cells.push_back(cell);
            mix(c);
        }
    } else {
        // CJK 宽字符（3 字节 / 2 列）+ 宽尾占位；夹杂 ASCII 提升真实度
        for (size_t i = 0; i < spec.text.size();) {
            const auto c = static_cast<unsigned char>(spec.text[i]);
            uint32_t cp = c;
            size_t len = 1;
            if ((c & 0xE0) == 0xC0 && i + 1 < spec.text.size()) {
                cp = ((c & 0x1Fu) << 6) | (static_cast<unsigned char>(spec.text[i + 1]) & 0x3Fu);
                len = 2;
            } else if ((c & 0xF0) == 0xE0 && i + 2 < spec.text.size()) {
                cp = ((c & 0x0Fu) << 12) |
                     ((static_cast<unsigned char>(spec.text[i + 1]) & 0x3Fu) << 6) |
                     (static_cast<unsigned char>(spec.text[i + 2]) & 0x3Fu);
                len = 3;
            }
            const bool wide = cp >= 0x2E80 && cp <= 0xFF60;
            RenderedCell cell;
            cell.grapheme = Grapheme{cp};
            cell.width = wide ? 2 : 1;
            cell.fg = spec.colored ? Rgb{0x61, 0xaf, 0xef} : defaultFg();
            if (wide) cell.flags.set(CellFlags::Wide);
            row->cells.push_back(cell);
            if (wide) {
                RenderedCell tail;
                tail.flags.set(CellFlags::WideSpacerTail);
                row->cells.push_back(tail);
            }
            mix(cp);
            i += len;
        }
    }
    row->content_hash = hash;
    return row;
}

std::shared_ptr<TerminalSnapshot> makeSnapshot(uint16_t cols, uint16_t rows,
                                               const std::vector<RowSpec> &pattern,
                                               uint64_t generationSalt) {
    auto snap = std::make_shared<TerminalSnapshot>();
    snap->cols = cols;
    snap->rows = rows;
    snap->fg = defaultFg();
    snap->bg = defaultBg();
    snap->cursor_color = {0xd4, 0xd4, 0xd4};
    snap->selection_alpha = 0.25f;
    snap->screen_rows.reserve(rows);
    for (uint16_t r = 0; r < rows; ++r) {
        const RowSpec &spec = pattern[static_cast<size_t>(r) % pattern.size()];
        RowSpec line = spec;
        if (!line.cjk) {
            if (line.text.size() < cols)
                line.text.append(cols - line.text.size(), ' ');
            else if (line.text.size() > cols)
                line.text.resize(cols);
        }
        snap->screen_rows.push_back(
            makeRow(static_cast<uint64_t>(r) + 1, line, generationSalt * 1000 + r));
    }
    snap->cursor.col = cols > 4 ? cols - 2 : 0;
    snap->cursor.row = rows > 1 ? rows - 1 : 0;
    snap->cursor.shape = CursorShape::Bar;
    snap->cursor.visible = true;
    snap->cursor.in_viewport = true;
    snap->cursor.blinking = true;
    return snap;
}

std::shared_ptr<TerminalSnapshot> makeAsciiSnapshot(uint16_t cols, uint16_t rows,
                                                    uint64_t generationSalt) {
    static const char *kLines[] = {
        "$ git status --short --branch",
        "## feature/terminal-render-perf",
        " M src/backend/terminal/TerminalRenderer.cpp",
        " M src/backend/terminal/TerminalRenderer.h",
        "  12 files changed, 480 insertions(+), 36 deletions(-)",
        "https://example.com/docs/terminal/rendering?tab=performance",
        "npm exec http-server -p 8080 -- --cors --gzip --brotli",
        "GET /assets/app.js 200 12.4ms 48.2kb",
    };
    std::vector<RowSpec> pattern;
    pattern.reserve(std::size(kLines));
    for (const char *line : kLines) pattern.push_back({line, false, false});
    return makeSnapshot(cols, rows, pattern, generationSalt);
}

std::shared_ptr<TerminalSnapshot> makeCjkSnapshot(uint16_t cols, uint16_t rows,
                                                  uint64_t generationSalt) {
    std::vector<RowSpec> pattern = {
        {"查看终端渲染性能与中文宽字符排版测试 https://example.com/docs", true, false},
        {"构建成功：生成终端帧缓存并上传字形图集，继续执行下一步操作。", true, false},
        {"quick brown fox jumps over lazy dog 0123456789", false, true},
    };
    return makeSnapshot(cols, rows, pattern, generationSalt);
}

// 满格 ASCII（无行尾空格裁剪）：4K/滚动/全屏重绘字形负载
std::shared_ptr<TerminalSnapshot> makeDenseAsciiSnapshot(uint16_t cols, uint16_t rows,
                                                         uint64_t generationSalt) {
    std::string line;
    line.reserve(cols);
    const int colCount = static_cast<int>(cols);
    for (int c = 0; c < colCount; ++c) line.push_back(static_cast<char>(0x21 + ((c * 7) % 90)));
    std::vector<RowSpec> pattern = {{line, false, false}};
    return makeSnapshot(cols, rows, pattern, generationSalt);
}

// 多码点 emoji / 组合字符夹具（ZWJ 家庭、带重音 e+◌́、4 字节 emoji、CJK）
std::shared_ptr<TerminalRow> makeEmojiRow(uint64_t id, uint64_t salt) {
    static const std::vector<std::pair<std::string, int>> kClusters = {
        {"\xF0\x9F\x9A\x80", 2},
        {"\xE2\x9C\xA8", 2},
        {"e\xCC\x81", 1},
        {"\xE4\xB8\xAD", 2},
        {"\xF0\x9F\x91\xA8\xE2\x80\x8D\xF0\x9F\x91\xA9\xE2\x80\x8D\xF0\x9F\x91\xA7", 2},
        {"\xF0\x9F\xA7\xAA", 2},
        {"A", 1},
        {"\xE6\x96\x87", 2},
        {"\xE2\x9A\xA1", 2},
    };
    auto row = std::make_shared<TerminalRow>();
    row->id = RowId{id, 0xabc};
    row->ascii_1to1 = false;
    uint64_t hash = 0xcbf29ce484222325ull ^ salt;
    for (const auto &[cluster, cells] : kClusters) {
        const size_t start = row->text.size();
        row->text += cluster;
        RenderedCell cell;
        cell.grapheme = Grapheme::fromRowSlice(row->text, start, cluster.size());
        cell.width = static_cast<uint8_t>(cells);
        cell.fg = defaultFg();
        if (cells == 2) cell.flags.set(CellFlags::Wide);
        row->cells.push_back(cell);
        if (cells == 2) {
            RenderedCell tail;
            tail.flags.set(CellFlags::WideSpacerTail);
            row->cells.push_back(tail);
        }
        for (char raw : cluster) {
            hash ^= static_cast<unsigned char>(raw);
            hash *= 1099511628211ull;
        }
    }
    row->content_hash = hash;
    return row;
}

std::shared_ptr<TerminalSnapshot> makeEmojiSnapshot(uint16_t cols, uint16_t rows,
                                                    uint64_t generationSalt) {
    auto snap = std::make_shared<TerminalSnapshot>();
    snap->cols = cols;
    snap->rows = rows;
    snap->fg = defaultFg();
    snap->bg = defaultBg();
    snap->cursor_color = {0xd4, 0xd4, 0xd4};
    snap->selection_alpha = 0.25f;
    snap->screen_rows.reserve(rows);
    for (uint16_t r = 0; r < rows; ++r)
        snap->screen_rows.push_back(
            makeEmojiRow(static_cast<uint64_t>(r) + 1, generationSalt * 1000 + r));
    snap->cursor.col = cols > 4 ? cols - 2 : 0;
    snap->cursor.row = rows > 1 ? rows - 1 : 0;
    snap->cursor.shape = CursorShape::Bar;
    snap->cursor.visible = true;
    snap->cursor.in_viewport = true;
    snap->cursor.blinking = true;
    return snap;
}

// UTF-8 行（宽字符占两列 + spacer tail；links 前缀测试用）
std::shared_ptr<TerminalRow> utf8Row(uint64_t idLo, const std::string &text, uint64_t salt) {
    auto r = std::make_shared<TerminalRow>();
    r->id = RowId{idLo, 0xabc};
    r->ascii_1to1 = false;
    r->text = text;
    uint64_t h = 0xcbf29ce484222325ull ^ salt;
    for (size_t i = 0; i < text.size();) {
        const auto c = static_cast<unsigned char>(text[i]);
        uint32_t cp = c;
        size_t len = 1;
        if ((c & 0xE0) == 0xC0 && i + 1 < text.size()) {
            cp = ((c & 0x1Fu) << 6) | (static_cast<unsigned char>(text[i + 1]) & 0x3Fu);
            len = 2;
        } else if ((c & 0xF0) == 0xE0 && i + 2 < text.size()) {
            cp = ((c & 0x0Fu) << 12) | ((static_cast<unsigned char>(text[i + 1]) & 0x3Fu) << 6) |
                 (static_cast<unsigned char>(text[i + 2]) & 0x3Fu);
            len = 3;
        } else if ((c & 0xF8) == 0xF0 && i + 3 < text.size()) {
            cp = ((c & 0x07u) << 18) | ((static_cast<unsigned char>(text[i + 1]) & 0x3Fu) << 12) |
                 ((static_cast<unsigned char>(text[i + 2]) & 0x3Fu) << 6) |
                 (static_cast<unsigned char>(text[i + 3]) & 0x3Fu);
            len = 4;
        }
        for (size_t k = 0; k < len; ++k) {
            h ^= static_cast<unsigned char>(text[i + k]);
            h *= 1099511628211ull;
        }
        const bool wide = (cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0xA4CF) ||
                          (cp >= 0xAC00 && cp <= 0xD7A3) || (cp >= 0xF900 && cp <= 0xFAFF) ||
                          (cp >= 0xFF00 && cp <= 0xFF60);
        RenderedCell cell;
        cell.grapheme = Grapheme{cp};
        cell.width = wide ? 2 : 1;
        cell.fg = defaultFg();
        if (wide) cell.flags.set(CellFlags::Wide);
        r->cells.push_back(cell);
        if (wide) {
            RenderedCell tail;
            tail.flags.set(CellFlags::WideSpacerTail);
            r->cells.push_back(tail);
        }
        i += len;
    }
    r->content_hash = h;
    return r;
}

// 满屏 TUI 重绘夹具：CJK/ASCII 混排 + 非默认背景段 + 选区/下划线装饰，
// 让背景趟、字形趟、装饰线都有真实负载（而非纯默认底色）。
std::shared_ptr<TerminalSnapshot> makeTuiSnapshot(uint16_t cols, uint16_t rows,
                                                  uint64_t generationSalt) {
    auto snap = makeCjkSnapshot(cols, rows, generationSalt);
    for (size_t r = 0; r < snap->screen_rows.size(); ++r) {
        auto &row = snap->screen_rows[r];
        if (r % 5 == 0) {
            row->bg_spans.push_back(BgSpan{0, static_cast<uint16_t>(std::min<int>(cols, 16)),
                                           Rgb{0x26, 0x2a, 0x33}, false});
        }
        if (r % 7 == 3 && !row->cells.empty()) {
            row->cells[0].selected = true;
            row->cells[0].underline = UnderlineKind::Single;
        }
        row->content_hash ^= static_cast<uint64_t>(r + 1) * 0x9e3779b97f4a7c15ull;
    }
    return snap;
}

double percentile(const std::vector<double> &sorted, double p) {
    if (sorted.empty()) return 0.0;
    const size_t idx =
        std::min(sorted.size() - 1,
                 static_cast<size_t>(std::ceil(p * static_cast<double>(sorted.size())) - 1));
    return sorted[idx];
}

struct Timing {
    double p50 = 0;
    double p95 = 0;
    double mean = 0;
};

Timing summarize(std::vector<double> samplesNs) {
    Timing out;
    if (samplesNs.empty()) return out;
    std::sort(samplesNs.begin(), samplesNs.end());
    out.p50 = percentile(samplesNs, 0.50);
    out.p95 = percentile(samplesNs, 0.95);
    double sum = 0;
    for (double v : samplesNs) sum += v;
    out.mean = sum / static_cast<double>(samplesNs.size());
    return out;
}

QJsonObject timingJson(const Timing &t) {
    QJsonObject o;
    o.insert(QStringLiteral("p50_ns"), t.p50);
    o.insert(QStringLiteral("p95_ns"), t.p95);
    o.insert(QStringLiteral("mean_ns"), t.mean);
    return o;
}

void printTiming(const char *name, const Timing &t, const QString &extra = {}) {
    std::printf("BENCH %-38s p50=%10.1f ns  p95=%10.1f ns  mean=%10.1f ns  %s\n", name, t.p50,
                t.p95, t.mean, qPrintable(extra));
    std::fflush(stdout);
}

struct FrameCounts {
    qsizetype bg = 0;
    qsizetype glyph = 0;
    qsizetype cursorTint = 0;
    qsizetype overlayBg = 0;
    qsizetype overlayGlyph = 0;

    qsizetype total() const { return bg + glyph + cursorTint + overlayBg + overlayGlyph; }
    qsizetype grid() const { return bg + glyph; }
    qsizetype overlay() const { return cursorTint + overlayBg + overlayGlyph; }
    qsizetype vertices() const { return total() * 6; }
};

struct FrameMetrics {
    FrameCounts counts;
    double bgAreaRatio = 0.0;  // 背景趟 quad 总面积 / 网格可视总面积
    quint64 gridSignature = 0;
    quint64 overlaySignature = 0;
    size_t frameBytes = 0;  // bg+glyph+overlay 实例缓冲字节数
    int gridBands = 0;
};

FrameMetrics measureFrame(const TerminalFrameData &frame) {
    FrameMetrics m;
    m.counts.bg = frame.bgInstances.size();
    m.counts.glyph = frame.glyphInstances.size();
    m.counts.cursorTint = frame.cursorTintInstances.size();
    m.counts.overlayBg = frame.overlayBgInstances.size();
    m.counts.overlayGlyph = frame.overlayGlyphInstances.size();
    m.gridSignature = frame.gridSignature;
    m.overlaySignature = frame.overlaySignature;
    m.frameBytes = static_cast<size_t>(m.counts.total()) * sizeof(TerminalCellInstance);
    m.gridBands = static_cast<int>(frame.gridBands.size());
    double bgArea = 0.0;
    for (const TerminalCellInstance &inst : frame.bgInstances)
        bgArea += static_cast<double>(inst.w) * static_cast<double>(inst.h);
    const double gridArea =
        static_cast<double>(frame.cols) * static_cast<double>(frame.cellPx.width()) *
        static_cast<double>(frame.rows) * static_cast<double>(frame.cellPx.height());
    m.bgAreaRatio = gridArea > 0.0 ? bgArea / gridArea : 0.0;
    return m;
}

QJsonObject countsJson(const FrameCounts &c, const FrameMetrics *m = nullptr) {
    QJsonObject o;
    o.insert(QStringLiteral("bg"), static_cast<qint64>(c.bg));
    o.insert(QStringLiteral("glyph"), static_cast<qint64>(c.glyph));
    o.insert(QStringLiteral("cursor_tint"), static_cast<qint64>(c.cursorTint));
    o.insert(QStringLiteral("overlay_bg"), static_cast<qint64>(c.overlayBg));
    o.insert(QStringLiteral("overlay_glyph"), static_cast<qint64>(c.overlayGlyph));
    o.insert(QStringLiteral("total"), static_cast<qint64>(c.total()));
    o.insert(QStringLiteral("grid_instances"), static_cast<qint64>(c.grid()));
    o.insert(QStringLiteral("overlay_instances"), static_cast<qint64>(c.overlay()));
    o.insert(QStringLiteral("total_vertices"), static_cast<qint64>(c.vertices()));
    if (m) {
        o.insert(QStringLiteral("bg_quad_area_ratio"), m->bgAreaRatio);
        o.insert(QStringLiteral("frame_bytes"), static_cast<qint64>(m->frameBytes));
        o.insert(QStringLiteral("grid_bands"), m->gridBands);
    }
    return o;
}

TerminalFrameOptions benchOptions() {
    TerminalFrameOptions options;
    options.paddingPx = 14.0;
    options.devicePixelRatio = 2.0;
    return options;
}

struct FrameBenchResult {
    Timing timing;
    FrameMetrics metrics;
    size_t cacheTier0 = 0;
    size_t cacheHits = 0;
    size_t cacheMisses = 0;
    size_t cacheRebuilds = 0;
    size_t cacheBytes = 0;
};

FrameBenchResult benchWarmFrame(const char *name, const TerminalSnapshot &snap, GlyphAtlas *atlas,
                                int iterations, bool gate, bool expectDefaultBgOnly) {
    TerminalRowCache rowCache;
    const TerminalFrameOptions options = benchOptions();
    TerminalFrameData frame;
    for (int i = 0; i < 4; ++i) buildTerminalFrame(snap, atlas, &frame, options, &rowCache, 7);
    rowCache.resetStats();
    std::vector<double> samples;
    samples.reserve(static_cast<size_t>(iterations));
    for (int i = 0; i < iterations; ++i) {
        const auto t0 = std::chrono::steady_clock::now();
        buildTerminalFrame(snap, atlas, &frame, options, &rowCache, 7);
        const auto t1 = std::chrono::steady_clock::now();
        samples.push_back(static_cast<double>(
            std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count()));
    }
    FrameBenchResult out;
    out.timing = summarize(samples);
    out.metrics = measureFrame(frame);
    const TerminalRowCache::Stats st = rowCache.stats();
    out.cacheTier0 = st.tier0;
    out.cacheHits = st.tier0 + st.tier1 + st.tier2 + st.tier3;
    out.cacheMisses = st.misses;
    out.cacheRebuilds = st.rebuilds;
    out.cacheBytes = rowCache.estimatedBytes();
    const QString extra =
        QStringLiteral("inst bg=%1 glyph=%2 ov=%3 all=%4 warm=%5 miss=%6 rebuild=%7")
            .arg(out.metrics.counts.bg)
            .arg(out.metrics.counts.glyph)
            .arg(out.metrics.counts.overlay())
            .arg(out.metrics.counts.total())
            .arg(out.cacheHits)
            .arg(out.cacheMisses)
            .arg(out.cacheRebuilds);
    printTiming(name, out.timing, extra);
    if (gate) {
        const std::string n = name;
        check(out.cacheMisses == 0 && out.cacheRebuilds == 0,
              n + "：稳态同快照 rowCache 全命中零重建");
        check(out.cacheTier0 > 0, n + "：Tier0 槽位命中");
        if (expectDefaultBgOnly) {
            check(out.metrics.counts.bg == 0, n + "：默认底色屏幕零背景实例（P0-1 不重铺默认底）");
            check(out.metrics.bgAreaRatio == 0.0, n + "：默认底色屏幕零背景 overdraw");
        }
        check(out.metrics.counts.glyph > 0, n + "：字形流非空");
    }
    return out;
}

FrameBenchResult benchFullRedraw(const char *name, uint16_t cols, uint16_t rows, int kind,
                                 GlyphAtlas *atlas, int iterations, bool gate) {
    // 每轮一个全新快照（唯一 RowId + content_hash）：模拟全屏 TUI 全量重绘
    // （行缓存全部 MISS/rebuild，字形均在 atlas 命中）。快照在计时外预生成。
    const int count = std::max(4, iterations);
    std::vector<std::shared_ptr<TerminalSnapshot>> snaps;
    snaps.reserve(static_cast<size_t>(count));
    for (int i = 0; i < count; ++i) {
        const uint64_t salt = static_cast<uint64_t>(i) + 100;
        std::shared_ptr<TerminalSnapshot> snap;
        if (kind == 0)
            snap = makeAsciiSnapshot(cols, rows, salt);
        else if (kind == 1)
            snap = makeCjkSnapshot(cols, rows, salt);
        else if (kind == 2)
            snap = makeTuiSnapshot(cols, rows, salt);
        else if (kind == 3)
            snap = makeEmojiSnapshot(cols, rows, salt);
        else
            snap = makeDenseAsciiSnapshot(cols, rows, salt);
        for (size_t r = 0; r < snap->screen_rows.size(); ++r) {
            auto &row = snap->screen_rows[r];
            row->id.lo = static_cast<uint64_t>(i) * UINT64_C(100000) + r + 1;
            row->content_hash ^= static_cast<uint64_t>(i + 1) * UINT64_C(0x9e3779b97f4a7c15);
        }
        snaps.push_back(std::move(snap));
    }
    TerminalRowCache rowCache;
    const TerminalFrameOptions options = benchOptions();
    TerminalFrameData frame;
    std::vector<double> samples;
    samples.reserve(static_cast<size_t>(count));
    for (int i = 0; i < count; ++i) {
        const auto t0 = std::chrono::steady_clock::now();
        buildTerminalFrame(*snaps[static_cast<size_t>(i)], atlas, &frame, options, &rowCache,
                           UINT64_C(100) + static_cast<uint64_t>(i));
        const auto t1 = std::chrono::steady_clock::now();
        samples.push_back(static_cast<double>(
            std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count()));
    }
    FrameBenchResult out;
    out.timing = summarize(samples);
    out.metrics = measureFrame(frame);
    const TerminalRowCache::Stats st = rowCache.stats();
    out.cacheTier0 = st.tier0;
    out.cacheHits = st.tier0 + st.tier1 + st.tier2 + st.tier3;
    out.cacheMisses = st.misses;
    out.cacheRebuilds = st.rebuilds;
    out.cacheBytes = rowCache.estimatedBytes();
    const QString extra = QStringLiteral("inst bg=%1 glyph=%2 ov=%3 all=%4 miss=%5 rebuild=%6")
                              .arg(out.metrics.counts.bg)
                              .arg(out.metrics.counts.glyph)
                              .arg(out.metrics.counts.overlay())
                              .arg(out.metrics.counts.total())
                              .arg(out.cacheMisses)
                              .arg(out.cacheRebuilds);
    printTiming(name, out.timing, extra);
    if (gate) {
        const std::string n = name;
        check(out.cacheMisses >= static_cast<size_t>(rows) * static_cast<size_t>(count) &&
                  out.cacheRebuilds > 0,
              n + "：全屏重绘走 Miss/重建路径（夹具有效）");
        check(out.metrics.counts.glyph > 0, n + "：全屏重绘字形流规模");
        if (kind == 2) {
            check(out.metrics.counts.bg > 0, n + "：TUI 夹具含非默认背景/装饰（背景趟有效负载）");
        } else {
            check(out.metrics.counts.bg == 0, n + "：纯文本默认底色全屏重绘零背景实例");
        }
        if (kind == 4) {
            check(out.metrics.counts.glyph ==
                      static_cast<qsizetype>(cols) * static_cast<qsizetype>(rows),
                  n + "：满格 ASCII 行带/几何负载 == 满屏字形（ASCII 快路径）");
        }
    }
    return out;
}

Timing benchHoverSpans(const char *name, const TerminalSnapshot &snap, int iterations) {
    std::vector<double> samples;
    samples.reserve(static_cast<size_t>(iterations));
    size_t sink = 0;
    for (int i = 0; i < iterations; ++i) {
        const uint16_t col = static_cast<uint16_t>(2 + (i % 20));
        const auto t0 = std::chrono::steady_clock::now();
        const auto runs = TerminalLinks::span(snap, col, 0);
        const auto t1 = std::chrono::steady_clock::now();
        sink += runs.size();
        samples.push_back(static_cast<double>(
            std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count()));
    }
    (void)sink;
    const Timing out = summarize(samples);
    printTiming(name, out);
    return out;
}

Timing benchHoverCache(const char *name, const TerminalSnapshot &snap, int iterations,
                       bool gate = false) {
    TerminalLinks::HoverSpanCache cache;
    uint16_t col = 0;
    for (; col < snap.cols; ++col) {
        if (!TerminalLinks::span(snap, col, 0).empty()) break;
    }
    if (col >= snap.cols) col = 0;
    cache.spans(snap, col, 0);
    cache.reset();
    std::vector<double> samples;
    samples.reserve(static_cast<size_t>(iterations));
    size_t sink = 0;
    for (int i = 0; i < iterations; ++i) {
        const auto t0 = std::chrono::steady_clock::now();
        const auto runs = cache.spans(snap, col, 0);
        const auto t1 = std::chrono::steady_clock::now();
        sink += runs.size();
        samples.push_back(static_cast<double>(
            std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count()));
    }
    (void)sink;
    const Timing out = summarize(samples);
    printTiming(name, out,
                QStringLiteral("hits=%1 misses=%2").arg(cache.hits()).arg(cache.misses()));
    if (gate) {
        check(cache.hits() > 0 && cache.misses() <= 1, std::string(name) + "：hover 缓存稳态命中");
    }
    return out;
}

// 复制快照并深拷贝第 0 行改一个格（共享行指针原地改会污染原快照）
std::shared_ptr<TerminalSnapshot> withChangedCell(const TerminalSnapshot &src) {
    auto snap = std::make_shared<TerminalSnapshot>(src);
    if (snap->screen_rows.empty() || !snap->screen_rows[0]) return snap;
    auto row = std::make_shared<TerminalRow>(*snap->screen_rows[0]);
    if (!row->cells.empty()) row->cells[0].fg = {0x2e, 0x9e, 0x5b};
    row->content_hash ^= 0xabcdef123456789ull;
    snap->screen_rows[0] = row;
    return snap;
}

Timing benchSnapshotExtract(const char *name, int iterations) {
    VtCore core;
    if (!core.init(80, 24, 10000, TerminalTheme::opencodeDark())) return {};
    for (int i = 0; i < 40; ++i) {
        const std::string line =
            "seed line " + std::to_string(i) + " 0123456789 abcdefghijklmnopqrstuvwxyz\r\n";
        core.feed(line);
    }
    TerminalSnapshot snap;
    core.buildSnapshot(&snap);
    std::vector<double> samples;
    std::vector<double> feedSamples;
    std::vector<double> buildSamples;
    samples.reserve(static_cast<size_t>(iterations));
    for (int i = 0; i < iterations; ++i) {
        const std::string line =
            "line " + std::to_string(i) + " https://example.com/docs/terminal/rendering?perf=1\r\n";
        const auto t0 = std::chrono::steady_clock::now();
        core.feed(line);
        const auto tFeed = std::chrono::steady_clock::now();
        const bool ok = core.buildSnapshot(&snap);
        const auto t1 = std::chrono::steady_clock::now();
        if (!ok) break;
        samples.push_back(static_cast<double>(
            std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count()));
        feedSamples.push_back(static_cast<double>(
            std::chrono::duration_cast<std::chrono::nanoseconds>(tFeed - t0).count()));
        buildSamples.push_back(static_cast<double>(
            std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - tFeed).count()));
    }
    const Timing out = summarize(samples);
    const Timing feed = summarize(feedSamples);
    const Timing build = summarize(buildSamples);
    printTiming(name, out,
                QStringLiteral("feed_p50=%1ns build_p50=%2ns")
                    .arg(feed.p50, 0, 'f', 0)
                    .arg(build.p50, 0, 'f', 0));
    return out;
}

QJsonObject benchColdAtlasJson(const char *name, const TerminalSnapshot &snap, int iterations) {
    std::vector<double> buildSamples;
    std::vector<double> rasterSamples;
    std::vector<double> missSamples;
    for (int i = 0; i < iterations; ++i) {
        GlyphAtlas cold;
        cold.configure(TerminalFont::create(TerminalFont::kDefaultPixelSize), 2.0);
        TerminalRowCache cache;
        TerminalFrameOptions options = benchOptions();
        TerminalFrameData frame;
        const auto t0 = std::chrono::steady_clock::now();
        const bool ok = buildTerminalFrame(snap, &cold, &frame, options, &cache,
                                           UINT64_C(2000) + static_cast<uint64_t>(i));
        const auto t1 = std::chrono::steady_clock::now();
        if (!ok) continue;
        const GlyphAtlas::Stats stats = cold.stats();
        buildSamples.push_back(static_cast<double>(
            std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count()));
        rasterSamples.push_back(static_cast<double>(stats.rasterNs));
        missSamples.push_back(static_cast<double>(stats.misses));
    }
    const Timing build = summarize(buildSamples);
    const Timing raster = summarize(rasterSamples);
    const Timing misses = summarize(missSamples);
    printTiming(name, build,
                QStringLiteral("cold_misses_p50=%1 raster_p50=%2us share=%3%")
                    .arg(misses.p50)
                    .arg(raster.p50 / 1000.0, 0, 'f', 1)
                    .arg(build.p50 > 0 ? 100.0 * raster.p50 / build.p50 : 0.0, 0, 'f', 1));
    QJsonObject o;
    o.insert(QStringLiteral("frame_build"), timingJson(build));
    o.insert(QStringLiteral("atlas_raster"), timingJson(raster));
    o.insert(QStringLiteral("atlas_misses"), misses.p50);
    o.insert(QStringLiteral("raster_share"), build.p50 > 0 ? raster.p50 / build.p50 : 0.0);
    return o;
}

Timing benchHoverPlainStop(const char *name, const TerminalSnapshot &snap, int iterations) {
    std::vector<double> samples;
    samples.reserve(static_cast<size_t>(iterations));
    volatile size_t sink = 0;
    for (int i = 0; i < iterations; ++i) {
        const auto t0 = std::chrono::steady_clock::now();
        const bool stop = TerminalLinks::cellIsPlainStop(snap, 3 + (i % 4), 0);
        const auto t1 = std::chrono::steady_clock::now();
        sink += stop ? 1 : 0;
        samples.push_back(static_cast<double>(
            std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count()));
    }
    (void)sink;
    const Timing out = summarize(samples);
    printTiming(name, out);
    return out;
}

bool instanceEqual(const TerminalCellInstance &a, const TerminalCellInstance &b) {
    return a.x == b.x && a.y == b.y && a.w == b.w && a.h == b.h && a.u0 == b.u0 && a.v0 == b.v0 &&
           a.u1 == b.u1 && a.v1 == b.v1 && a.fg[0] == b.fg[0] && a.fg[1] == b.fg[1] &&
           a.fg[2] == b.fg[2] && a.fg[3] == b.fg[3] && a.bg[0] == b.bg[0] && a.bg[1] == b.bg[1] &&
           a.bg[2] == b.bg[2] && a.bg[3] == b.bg[3];
}

std::shared_ptr<TerminalSnapshot> withAllRowsChanged(const TerminalSnapshot &src) {
    auto snap = std::make_shared<TerminalSnapshot>(src);
    for (auto &row : snap->screen_rows) {
        if (!row) continue;
        auto copy = std::make_shared<TerminalRow>(*row);
        copy->content_hash ^= 0x55aa55aa12345678ull;
        row = copy;
    }
    return snap;
}

// 结构门禁：帧级分流 + 节点级 overlay-only 不重建主网格。
QJsonObject runStructureGate(GlyphAtlas *atlas, bool gate) {
    QJsonObject metrics;
    const TerminalFrameOptions options = benchOptions();
    const auto baseSnap = makeAsciiSnapshot(80, 24, 501);
    auto blockSnap = std::make_shared<TerminalSnapshot>(*baseSnap);
    blockSnap->cursor.shape = CursorShape::Block;

    TerminalFrameData fBase, fHover, fBlockOn, fBlockOff, fMarks, fPreedit, fSel, fChanged;
    check(buildTerminalFrame(*baseSnap, atlas, &fBase, options), "结构：base 帧构建");
    TerminalFrameOptions hoverOpts = options;
    hoverOpts.hoverLinks.append({5, 0, 20, QColor(0xd4, 0xd4, 0xd4)});
    check(buildTerminalFrame(*baseSnap, atlas, &fHover, hoverOpts), "结构：hover 帧构建");
    check(buildTerminalFrame(*blockSnap, atlas, &fBlockOn, options), "结构：block on 帧构建");
    TerminalFrameOptions blockOffOpts = options;
    blockOffOpts.cursorBlinkOn = false;
    check(buildTerminalFrame(*blockSnap, atlas, &fBlockOff, blockOffOpts),
          "结构：block off 帧构建");
    auto marksSnap = std::make_shared<TerminalSnapshot>(*baseSnap);
    marksSnap->marks.emplace_back(0, CommandMark{0, 12});
    marksSnap->marks.emplace_back(1, CommandMark{1, 34});
    marksSnap->marks.emplace_back(2, CommandMark{std::nullopt, 0});
    check(buildTerminalFrame(*marksSnap, atlas, &fMarks, options), "结构：marks 帧构建");
    TerminalFrameOptions preeditOpts = options;
    preeditOpts.preedit.visible = true;
    preeditOpts.preedit.cursorX = 10;
    preeditOpts.preedit.cursorY = 5;
    preeditOpts.preedit.text = QStringLiteral("中a");
    check(buildTerminalFrame(*baseSnap, atlas, &fPreedit, preeditOpts), "结构：preedit 帧构建");
    auto selSnap = makeAsciiSnapshot(80, 24, 502);
    selSnap->screen_rows[0]->cells[0].selected = true;
    selSnap->screen_rows[0]->content_hash ^= 0x12345678ull;
    check(buildTerminalFrame(*selSnap, atlas, &fSel, options), "结构：选区帧构建");
    auto changedSnap = withChangedCell(*baseSnap);
    check(buildTerminalFrame(*changedSnap, atlas, &fChanged, options), "结构：变更帧构建");
    auto allChangedSnap = withAllRowsChanged(*baseSnap);
    TerminalFrameData fAllChanged;
    check(buildTerminalFrame(*allChangedSnap, atlas, &fAllChanged, options),
          "结构：全行变更帧构建");

    const FrameMetrics mBase = measureFrame(fBase);
    const FrameMetrics mBlockOn = measureFrame(fBlockOn);
    const FrameMetrics mBlockOff = measureFrame(fBlockOff);
    const FrameMetrics mHover = measureFrame(fHover);
    const FrameMetrics mMarks = measureFrame(fMarks);
    const FrameMetrics mPreedit = measureFrame(fPreedit);
    const FrameMetrics mSel = measureFrame(fSel);

    auto gridSame = [](const TerminalFrameData &a, const TerminalFrameData &b) {
        return a.gridSignature == b.gridSignature && a.bgInstances.size() == b.bgInstances.size() &&
               a.glyphInstances.size() == b.glyphInstances.size();
    };

    if (gate) {
        check(mBase.counts.bg == 0, "结构：默认底色屏幕零背景实例（P0-1）");
        check(mBase.counts.overlayBg == 1 && mBase.counts.cursorTint == 0,
              "结构：bar 光标落在 overlay 实体层而非主网格（P0-2）");
        check(mBase.counts.overlayGlyph == 0, "结构：无 preedit 时 overlay 字形为空");
        check(mSel.counts.bg >= 1, "结构：选区/非默认背景仍有背景实例");
        check(gridSame(fBase, fBlockOn), "结构：block 光标不改变主网格指纹/实例");
        check(mBlockOn.counts.cursorTint == 1 && fBlockOn.overlayBgInstances.isEmpty(),
              "结构：block 聚焦光标走独立混色层");
        check(gridSame(fBase, fBlockOff) && mBlockOff.counts.cursorTint == 0 &&
                  mBlockOff.counts.overlayBg == 0,
              "结构：block 闪烁相位只改 overlay（主网格不变）");
        check(fBlockOn.overlaySignature != fBlockOff.overlaySignature,
              "结构：闪烁相位改变 overlay 指纹");
        check(gridSame(fBase, fHover) && mHover.counts.overlayBg == mBase.counts.overlayBg + 1 &&
                  fHover.overlaySignature != fBase.overlaySignature,
              "结构：hover 下划线只进 overlay 实体层");
        check(gridSame(fBase, fMarks) && mMarks.counts.overlayBg == mBase.counts.overlayBg + 9 &&
                  fMarks.overlaySignature != fBase.overlaySignature,
              "结构：marks 圆点只进 overlay 实体层");
        check(gridSame(fBase, fPreedit) && mPreedit.counts.overlayGlyph == 2 &&
                  mPreedit.counts.overlayBg >= mBase.counts.overlayBg + 4,
              "结构：preedit 字形/底/下划线/caret 只进 overlay");
        check(fBase.gridSignature != fChanged.gridSignature, "结构：行内容变更改变主网格指纹");
        check(fBase.gridBands.size() == 3 && fAllChanged.gridBands.size() == 3,
              "结构：24 行按 8 行一带切为 3 个主网格行带");
        check(fChanged.gridBands[0].signature != fBase.gridBands[0].signature &&
                  fChanged.gridBands[1].signature == fBase.gridBands[1].signature &&
                  fChanged.gridBands[2].signature == fBase.gridBands[2].signature,
              "结构：单行变更只改变所在行带签名（其它带不变）");
        check(fAllChanged.gridBands[0].signature != fBase.gridBands[0].signature &&
                  fAllChanged.gridBands[1].signature != fBase.gridBands[1].signature &&
                  fAllChanged.gridBands[2].signature != fBase.gridBands[2].signature,
              "结构：全行变更使全部行带签名变化");
        check(fAllChanged.bgInstances.size() == fBase.bgInstances.size() &&
                  fAllChanged.glyphInstances.size() == fBase.glyphInstances.size() &&
                  fAllChanged.gridSignature != fBase.gridSignature &&
                  fAllChanged.overlaySignature == fBase.overlaySignature,
              "结构：全行 hash 变只改网格指纹不改 overlay");
    }

    metrics.insert(QStringLiteral("base_ascii"), countsJson(mBase.counts, &mBase));
    metrics.insert(QStringLiteral("block_cursor_on"), countsJson(mBlockOn.counts, &mBlockOn));
    metrics.insert(QStringLiteral("block_cursor_off"), countsJson(mBlockOff.counts, &mBlockOff));
    metrics.insert(QStringLiteral("hover_overlay"), countsJson(mHover.counts, &mHover));
    metrics.insert(QStringLiteral("marks_overlay"), countsJson(mMarks.counts, &mMarks));
    metrics.insert(QStringLiteral("preedit_overlay"), countsJson(mPreedit.counts, &mPreedit));
    metrics.insert(QStringLiteral("selection_bg"), countsJson(mSel.counts, &mSel));

    // ---- 节点级结构门禁：overlay-only 更新不重建主网格几何 ----
    {
        TerminalFrameNode node;
        const QSizeF itemPx(800, 600);
        const QImage noAtlas;
        node.setFrame(fBase, nullptr, itemPx, 2.0, noAtlas, 0);
        TerminalFrameNode::Stats s0 = node.stats();
        if (gate) {
            check(s0.backdropBuilds == 1 && s0.gridBuilds == 1 && s0.overlayBuilds == 1,
                  "节点：首帧建 backdrop/grid/overlay 各一次");
            check(s0.bgVertices == 0 &&
                      s0.glyphVertices == static_cast<quint64>(mBase.counts.glyph) * 6 &&
                      s0.overlayBgVertices == static_cast<quint64>(mBase.counts.overlayBg) * 6 &&
                      s0.gridBands == 3 && s0.bandRebuilds == 3,
                  "节点：首帧顶点数与分流/行带计数一致");
        }
        node.setFrame(fBase, nullptr, itemPx, 2.0, noAtlas, 0);
        TerminalFrameNode::Stats s1 = node.stats();
        if (gate) {
            check(s1.backdropBuilds == 1 && s1.gridBuilds == 1 && s1.overlayBuilds == 1,
                  "节点：同帧重复同步零重建");
        }
        node.setFrame(fHover, nullptr, itemPx, 2.0, noAtlas, 0);
        TerminalFrameNode::Stats s2 = node.stats();
        if (gate) {
            check(s2.gridBuilds == 1 && s2.overlayBuilds == 2 &&
                      s2.glyphVertices == s1.glyphVertices && s2.bgVertices == s1.bgVertices &&
                      s2.overlayBgVertices == static_cast<quint64>(mHover.counts.overlayBg) * 6,
                  "节点：hover-only 更新不重建/重传主网格几何（P0-2）");
        }
        node.setFrame(fBlockOn, nullptr, itemPx, 2.0, noAtlas, 0);
        node.setFrame(fBlockOff, nullptr, itemPx, 2.0, noAtlas, 0);
        TerminalFrameNode::Stats s4 = node.stats();
        if (gate) {
            check(s4.gridBuilds == 1 && s4.overlayBuilds == 4 && s4.cursorTintVertices == 0,
                  "节点：block 光标闪烁只重建 overlay 混色几何");
        }
        node.setFrame(fChanged, nullptr, itemPx, 2.0, noAtlas, 0);
        TerminalFrameNode::Stats s5 = node.stats();
        if (gate) {
            // fChanged 的 overlay 指纹回到 fBase（bar 光标），与上一帧
            // fBlockOff 不同 → overlay 重建一次；主网格重建一次。
            check(s5.gridBuilds == 2 && s5.overlayBuilds == 5 &&
                      s5.glyphVertices == s1.glyphVertices && s5.bandRebuilds == 4,
                  "节点：单行变更只重建所在 1 个行带（P1 局部几何），overlay 不重复重建");
        }
        node.setFrame(fAllChanged, nullptr, itemPx, 2.0, noAtlas, 0);
        TerminalFrameNode::Stats s6 = node.stats();
        if (gate) {
            check(s6.gridBuilds == 3 && s6.overlayBuilds == 5 && s6.bandRebuilds == 7 &&
                      s6.gridBands == 3 && s6.glyphVertices == s1.glyphVertices,
                  "节点：全行变更重建全部 3 个行带，overlay 指纹未变不重建");
        }
        QJsonObject ns;
        ns.insert(QStringLiteral("backdrop_builds"), static_cast<qint64>(s6.backdropBuilds));
        ns.insert(QStringLiteral("grid_builds_after_sequence"), static_cast<qint64>(s6.gridBuilds));
        ns.insert(QStringLiteral("band_rebuilds_after_sequence"),
                  static_cast<qint64>(s6.bandRebuilds));
        ns.insert(QStringLiteral("grid_bands"), static_cast<qint64>(s6.gridBands));
        ns.insert(QStringLiteral("overlay_builds_after_sequence"),
                  static_cast<qint64>(s6.overlayBuilds));
        ns.insert(QStringLiteral("bg_vertices"), static_cast<qint64>(s6.bgVertices));
        ns.insert(QStringLiteral("glyph_vertices"), static_cast<qint64>(s6.glyphVertices));
        ns.insert(QStringLiteral("cursor_tint_vertices"),
                  static_cast<qint64>(s6.cursorTintVertices));
        ns.insert(QStringLiteral("overlay_bg_vertices"), static_cast<qint64>(s6.overlayBgVertices));
        ns.insert(QStringLiteral("overlay_glyph_vertices"),
                  static_cast<qint64>(s6.overlayGlyphVertices));
        metrics.insert(QStringLiteral("node_rebuild"), ns);
    }

    // ---- RowCache 滚动复用（Tier2）坐标平移正确性 ----
    {
        auto row = [](uint64_t id, char ch) {
            return makeRow(id, RowSpec{std::string(20, ch), false, false}, id * 77ull);
        };
        auto r1 = row(1, 'A');
        auto r2 = row(2, 'B');
        auto r3 = row(3, 'C');
        auto r4 = row(4, 'D');
        auto r5 = row(5, 'E');
        auto base = std::make_shared<TerminalSnapshot>();
        base->cols = 20;
        base->rows = 4;
        base->fg = defaultFg();
        base->bg = defaultBg();
        base->screen_rows = {r1, r2, r3, r4};
        auto shifted = std::make_shared<TerminalSnapshot>(*base);
        shifted->screen_rows = {r2, r3, r4, r5};
        TerminalRowCache cache;
        TerminalFrameData f1, f2Cached, f2Fresh;
        buildTerminalFrame(*base, atlas, &f1, options, &cache, 11);
        cache.resetStats();
        buildTerminalFrame(*shifted, atlas, &f2Cached, options, &cache, 12);
        buildTerminalFrame(*shifted, atlas, &f2Fresh, options, nullptr, 0);
        const TerminalRowCache::Stats st = cache.stats();
        bool same = f2Cached.bgInstances.size() == f2Fresh.bgInstances.size() &&
                    f2Cached.glyphInstances.size() == f2Fresh.glyphInstances.size() &&
                    f2Cached.gridSignature == f2Fresh.gridSignature &&
                    std::equal(f2Cached.glyphInstances.cbegin(), f2Cached.glyphInstances.cend(),
                               f2Fresh.glyphInstances.cbegin(), instanceEqual);
        if (gate) {
            check(st.tier2 >= 3 && st.rebuilds == 1 && same,
                  "结构：RowCache Tier2 滚动复用正确平移实例 y（与无缓存帧一致）");
        }
        QJsonObject sc;
        sc.insert(QStringLiteral("tier2"), static_cast<qint64>(st.tier2));
        sc.insert(QStringLiteral("misses"), static_cast<qint64>(st.misses));
        sc.insert(QStringLiteral("rebuilds"), static_cast<qint64>(st.rebuilds));
        sc.insert(QStringLiteral("cached_equals_fresh"), same);
        metrics.insert(QStringLiteral("row_cache_scroll"), sc);
    }

    // ---- hover 热路径：同一链接横向移动命中逻辑行缓存 / plain-stop 零 miss ----
    {
        auto snap = std::make_shared<TerminalSnapshot>();
        snap->cols = 48;
        snap->rows = 1;
        snap->fg = defaultFg();
        snap->bg = defaultBg();
        snap->screen_rows.push_back(makeRow(
            1, RowSpec{"see https://example.com/a now                  ", false, false}, 1234));
        TerminalLinks::HoverSpanCache cache;
        const auto r1 = cache.spans(*snap, 8, 0);
        const auto r2 = cache.spans(*snap, 12, 0);
        const auto r3 = cache.spans(*snap, 3, 0);  // space = plain stop
        const bool ok =
            !r1.empty() && r1 == r2 && r3.empty() && cache.hits() == 1 && cache.misses() == 1;
        if (gate) {
            check(ok, "结构：HoverSpanCache 同链接横向移动命中且 plain-stop 不触发 miss");
        }
        QJsonObject ho;
        ho.insert(QStringLiteral("hits"), static_cast<qint64>(cache.hits()));
        ho.insert(QStringLiteral("misses"), static_cast<qint64>(cache.misses()));
        ho.insert(QStringLiteral("estimated_bytes"), static_cast<qint64>(cache.estimatedBytes()));
        metrics.insert(QStringLiteral("hover_cache"), ho);
    }
    return metrics;
}

}  // namespace

int main(int argc, char *argv[]) {
    if (qEnvironmentVariableIsEmpty("QT_QPA_PLATFORM")) qputenv("QT_QPA_PLATFORM", "offscreen");
    bool gate = false;
    QString jsonPath;
    int iterations = 60;
    for (int i = 1; i < argc; ++i) {
        const QString arg = QString::fromLocal8Bit(argv[i]);
        if (arg == QLatin1String("--gate")) {
            gate = true;
        } else if (arg == QLatin1String("--json") && i + 1 < argc) {
            jsonPath = QString::fromLocal8Bit(argv[++i]);
        } else if (arg == QLatin1String("--iterations") && i + 1 < argc) {
            iterations = std::max(5, QString::fromLocal8Bit(argv[++i]).toInt());
        } else if (arg == QLatin1String("-h") || arg == QLatin1String("--help")) {
            std::printf("usage: terminal_bench [--gate] [--json <path>] [--iterations N]\n");
            return 0;
        } else {
            std::fprintf(stderr, "terminal_bench: unknown argument %s\n", argv[i]);
            return 2;
        }
    }

    QGuiApplication app(argc, argv);
    TerminalFont::ensureRegistered();
    GlyphAtlas atlas;
    atlas.configure(TerminalFont::create(TerminalFont::kDefaultPixelSize), 2.0);

    // 预热字形图集（常规 ASCII + 中文 + box drawing 常见字形），让计时测的
    // 是稳态终端而不是首次 QTextLayout 冷启动。
    {
        auto snap = makeAsciiSnapshot(200, 50, 1);
        TerminalRowCache cache;
        const TerminalFrameOptions options = benchOptions();
        TerminalFrameData warm;
        buildTerminalFrame(*snap, &atlas, &warm, options, &cache, 1);
        auto cjk = makeCjkSnapshot(200, 50, 2);
        buildTerminalFrame(*cjk, &atlas, &warm, options, &cache, 2);
    }

    const auto ascii24 = makeAsciiSnapshot(80, 24, 11);
    const auto ascii50 = makeAsciiSnapshot(200, 50, 12);
    const auto cjk50 = makeCjkSnapshot(200, 50, 13);
    const auto ascii24x200 = makeAsciiSnapshot(200, 24, 14);
    const auto ascii4k = makeAsciiSnapshot(200, 60, 15);
    const auto dense4k = makeDenseAsciiSnapshot(200, 60, 16);
    const auto emoji24 = makeEmojiSnapshot(80, 24, 17);

    QJsonObject result;
    result.insert(QStringLiteral("version"), 2);
    result.insert(QStringLiteral("iterations"), iterations);

    const QJsonObject structure = runStructureGate(&atlas, gate);
    result.insert(QStringLiteral("structure"), structure);

    auto addWarm = [&](const char *name, const std::shared_ptr<TerminalSnapshot> &snap,
                       bool expectDefaultBgOnly, QJsonObject *group) {
        const FrameBenchResult r =
            benchWarmFrame(name, *snap, &atlas, iterations, gate, expectDefaultBgOnly);
        group->insert(QStringLiteral("timing"), timingJson(r.timing));
        group->insert(QStringLiteral("instances"), countsJson(r.metrics.counts, &r.metrics));
        group->insert(
            QStringLiteral("row_cache"),
            QJsonObject{{QStringLiteral("tier0"), static_cast<qint64>(r.cacheTier0)},
                        {QStringLiteral("hits"), static_cast<qint64>(r.cacheHits)},
                        {QStringLiteral("misses"), static_cast<qint64>(r.cacheMisses)},
                        {QStringLiteral("rebuilds"), static_cast<qint64>(r.cacheRebuilds)},
                        {QStringLiteral("bytes"), static_cast<qint64>(r.cacheBytes)}});
    };

    {
        QJsonObject g;
        addWarm("frame_build_ascii_24x80_warm", ascii24, true, &g);
        result.insert(QStringLiteral("frame_build_ascii_24x80_warm"), g);
    }
    {
        QJsonObject g;
        addWarm("frame_build_ascii_50x200_warm", ascii50, true, &g);
        result.insert(QStringLiteral("frame_build_ascii_50x200_warm"), g);
    }
    {
        QJsonObject g;
        addWarm("frame_build_cjk_50x200_warm", cjk50, true, &g);
        result.insert(QStringLiteral("frame_build_cjk_50x200_warm"), g);
    }
    {
        QJsonObject g;
        addWarm("frame_build_ascii_24x200_warm", ascii24x200, true, &g);
        result.insert(QStringLiteral("frame_build_ascii_24x200_warm"), g);
    }
    {
        QJsonObject g;
        addWarm("frame_build_ascii_60x200_4k2x_warm", ascii4k, true, &g);
        result.insert(QStringLiteral("frame_build_ascii_60x200_4k2x_warm"), g);
    }
    {
        QJsonObject g;
        addWarm("frame_build_dense_60x200_4k2x_warm", dense4k, true, &g);
        result.insert(QStringLiteral("frame_build_dense_60x200_4k2x_warm"), g);
    }
    {
        QJsonObject g;
        addWarm("frame_build_emoji_24x80_warm", emoji24, true, &g);
        result.insert(QStringLiteral("frame_build_emoji_24x80_warm"), g);
    }
    {
        QJsonObject g;
        const FrameBenchResult r = benchFullRedraw("frame_build_ascii_50x200_full_redraw", 200, 50,
                                                   0, &atlas, std::max(8, iterations / 2), gate);
        g.insert(QStringLiteral("timing"), timingJson(r.timing));
        g.insert(QStringLiteral("instances"), countsJson(r.metrics.counts, &r.metrics));
        g.insert(QStringLiteral("row_cache"),
                 QJsonObject{{QStringLiteral("hits"), static_cast<qint64>(r.cacheHits)},
                             {QStringLiteral("misses"), static_cast<qint64>(r.cacheMisses)},
                             {QStringLiteral("rebuilds"), static_cast<qint64>(r.cacheRebuilds)}});
        result.insert(QStringLiteral("frame_build_ascii_50x200_full_redraw"), g);
    }
    {
        QJsonObject g;
        const FrameBenchResult r = benchFullRedraw("frame_build_tui_50x200_full_redraw", 200, 50, 2,
                                                   &atlas, std::max(8, iterations / 2), gate);
        g.insert(QStringLiteral("timing"), timingJson(r.timing));
        g.insert(QStringLiteral("instances"), countsJson(r.metrics.counts, &r.metrics));
        g.insert(QStringLiteral("row_cache"),
                 QJsonObject{{QStringLiteral("hits"), static_cast<qint64>(r.cacheHits)},
                             {QStringLiteral("misses"), static_cast<qint64>(r.cacheMisses)},
                             {QStringLiteral("rebuilds"), static_cast<qint64>(r.cacheRebuilds)}});
        result.insert(QStringLiteral("frame_build_tui_50x200_full_redraw"), g);
    }
    {
        QJsonObject g;
        const FrameBenchResult r = benchFullRedraw("frame_build_emoji_24x80_full_redraw", 80, 24, 3,
                                                   &atlas, std::max(8, iterations / 2), gate);
        g.insert(QStringLiteral("timing"), timingJson(r.timing));
        g.insert(QStringLiteral("instances"), countsJson(r.metrics.counts, &r.metrics));
        g.insert(QStringLiteral("row_cache"),
                 QJsonObject{{QStringLiteral("misses"), static_cast<qint64>(r.cacheMisses)},
                             {QStringLiteral("rebuilds"), static_cast<qint64>(r.cacheRebuilds)}});
        result.insert(QStringLiteral("frame_build_emoji_24x80_full_redraw"), g);
    }
    {
        QJsonObject g;
        const FrameBenchResult r =
            benchFullRedraw("frame_build_dense_60x200_4k2x_full_redraw", 200, 60, 4, &atlas,
                            std::max(4, iterations / 6), gate);
        g.insert(QStringLiteral("timing"), timingJson(r.timing));
        g.insert(QStringLiteral("instances"), countsJson(r.metrics.counts, &r.metrics));
        g.insert(QStringLiteral("row_cache"),
                 QJsonObject{{QStringLiteral("misses"), static_cast<qint64>(r.cacheMisses)},
                             {QStringLiteral("rebuilds"), static_cast<qint64>(r.cacheRebuilds)}});
        result.insert(QStringLiteral("frame_build_dense_60x200_4k2x_full_redraw"), g);
    }

    // 链接 hover 识别/缓存微基准
    {
        auto linkSnap = std::make_shared<TerminalSnapshot>();
        linkSnap->cols = 80;
        linkSnap->rows = 1;
        linkSnap->fg = defaultFg();
        linkSnap->bg = defaultBg();
        RowSpec line{"$ curl https://example.com/docs/terminal/rendering?perf=1", false, false};
        linkSnap->screen_rows.push_back(makeRow(1, line, 99));
        const Timing spans =
            benchHoverSpans("links_span_ascii_80", *linkSnap, std::max(2000, iterations * 200));
        const Timing cache = benchHoverCache("links_hover_cache_ascii_80", *linkSnap,
                                             std::max(2000, iterations * 200), gate);
        result.insert(QStringLiteral("links_span_ascii_80"), timingJson(spans));
        result.insert(QStringLiteral("links_hover_cache_ascii_80"), timingJson(cache));
    }
    {
        auto longSnap = std::make_shared<TerminalSnapshot>();
        longSnap->cols = 200;
        longSnap->rows = 1;
        longSnap->fg = defaultFg();
        longSnap->bg = defaultBg();
        RowSpec line{
            "$ curl --http2 'https://example.com/very/long/path/segment/terminal/"
            "rendering?tab=performance&cache=bust&token=abcdef0123456789' --next",
            false, false};
        longSnap->screen_rows.push_back(makeRow(1, line, 101));
        result.insert(QStringLiteral("links_span_long_200"),
                      timingJson(benchHoverSpans("links_span_long_200", *longSnap,
                                                 std::max(2000, iterations * 200))));
        result.insert(QStringLiteral("links_hover_cache_long_200"),
                      timingJson(benchHoverCache("links_hover_cache_long_200", *longSnap,
                                                 std::max(2000, iterations * 200), gate)));
    }
    {
        auto cjkSnap = std::make_shared<TerminalSnapshot>();
        cjkSnap->cols = 60;
        cjkSnap->rows = 1;
        cjkSnap->fg = defaultFg();
        cjkSnap->bg = defaultBg();
        cjkSnap->screen_rows.push_back(
            utf8Row(2, "查看终端 https://example.com/docs/terminal/rendering?perf=1", 202));
        result.insert(QStringLiteral("links_span_cjk_prefix"),
                      timingJson(benchHoverSpans("links_span_cjk_prefix", *cjkSnap,
                                                 std::max(2000, iterations * 200))));
        result.insert(QStringLiteral("links_hover_cache_cjk_prefix"),
                      timingJson(benchHoverCache("links_hover_cache_cjk_prefix", *cjkSnap,
                                                 std::max(2000, iterations * 200), gate)));
    }
    {
        auto plainSnap = std::make_shared<TerminalSnapshot>();
        plainSnap->cols = 80;
        plainSnap->rows = 1;
        plainSnap->fg = defaultFg();
        plainSnap->bg = defaultBg();
        plainSnap->screen_rows.push_back(makeRow(
            1, RowSpec{"$ echo plain text with spaces and punctuation .,;:!", false, false}, 303));
        result.insert(QStringLiteral("links_plain_stop_reject"),
                      timingJson(benchHoverPlainStop("links_plain_stop_reject", *plainSnap,
                                                     std::max(2000, iterations * 200))));
    }
    result.insert(QStringLiteral("snapshot_extract_ascii_80x24"),
                  timingJson(benchSnapshotExtract("snapshot_extract_ascii_80x24",
                                                  std::max(100, iterations * 5))));
    result.insert(
        QStringLiteral("cold_atlas_shaping_dense_80x24"),
        benchColdAtlasJson("cold_atlas_shaping_dense_80x24", *makeDenseAsciiSnapshot(80, 24, 505),
                           std::max(3, iterations / 8)));

    // ---- 节点几何同步基准（CPU 展开/上传前的路径；GPU 上传由标记驱动）----
    {
        TerminalFrameData base, changed, allChanged, blockOn, blockOff, hover;
        const TerminalFrameOptions options = benchOptions();
        const auto baseSnap = makeAsciiSnapshot(120, 40, 701);
        auto changedSnap = withChangedCell(*baseSnap);
        auto allChangedSnap = withAllRowsChanged(*baseSnap);
        auto blockSnap = std::make_shared<TerminalSnapshot>(*baseSnap);
        blockSnap->cursor.shape = CursorShape::Block;
        TerminalFrameOptions offOpts = options;
        offOpts.cursorBlinkOn = false;
        TerminalFrameOptions hoverOpts = options;
        hoverOpts.hoverLinks.append({5, 0, 20, QColor(0xd4, 0xd4, 0xd4)});
        check(buildTerminalFrame(*baseSnap, &atlas, &base, options), "节点基准：base 帧");
        check(buildTerminalFrame(*changedSnap, &atlas, &changed, options), "节点基准：changed 帧");
        check(buildTerminalFrame(*allChangedSnap, &atlas, &allChanged, options),
              "节点基准：all-changed 帧");
        check(buildTerminalFrame(*blockSnap, &atlas, &blockOn, options), "节点基准：block on 帧");
        check(buildTerminalFrame(*blockSnap, &atlas, &blockOff, offOpts), "节点基准：block off 帧");
        check(buildTerminalFrame(*baseSnap, &atlas, &hover, hoverOpts), "节点基准：hover 帧");

        const QSizeF itemPx(1200, 800);
        const QImage noAtlas;
        const int nodeIter = std::max(32, iterations * 4);
        auto bench = [&](const char *name, const TerminalFrameData &a, const TerminalFrameData &b,
                         bool toggle, int n) {
            TerminalFrameNode node;
            node.setFrame(a, nullptr, itemPx, 2.0, noAtlas, 0);
            std::vector<double> samples;
            samples.reserve(static_cast<size_t>(n));
            for (int i = 0; i < n; ++i) {
                const TerminalFrameData &f = (toggle && (i % 2)) ? b : a;
                const auto t0 = std::chrono::steady_clock::now();
                node.setFrame(f, nullptr, itemPx, 2.0, noAtlas, 0);
                const auto t1 = std::chrono::steady_clock::now();
                samples.push_back(static_cast<double>(
                    std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count()));
            }
            const Timing t = summarize(samples);
            printTiming(name, t);
            return std::make_pair(t, node.stats());
        };

        const auto gridBench = bench("node_set_frame_grid_full", base, changed, true, nodeIter);
        const auto fullBench =
            bench("node_set_frame_full_grid_change", base, allChanged, true, nodeIter);
        const auto overlayBench =
            bench("node_set_frame_overlay_only", blockOn, blockOff, true, nodeIter);
        const auto hoverBench = bench("node_set_frame_hover_only", base, hover, true, nodeIter);
        const auto noopBench = bench("node_set_frame_noop", base, base, false, nodeIter);

        struct NodeExpect {
            quint64 gridBuilds = 0;
            quint64 overlayBuilds = 0;
            quint64 bandRebuilds = 0;
            quint64 gridBands = 5;
        };
        auto addNodeGroup = [&](const QString &key, const Timing &t,
                                const TerminalFrameNode::Stats &s, const NodeExpect &expect) {
            QJsonObject g;
            g.insert(QStringLiteral("timing"), timingJson(t));
            g.insert(QStringLiteral("backdrop_builds"), static_cast<qint64>(s.backdropBuilds));
            g.insert(QStringLiteral("grid_builds"), static_cast<qint64>(s.gridBuilds));
            g.insert(QStringLiteral("band_rebuilds"), static_cast<qint64>(s.bandRebuilds));
            g.insert(QStringLiteral("grid_bands"), static_cast<qint64>(s.gridBands));
            g.insert(QStringLiteral("overlay_builds"), static_cast<qint64>(s.overlayBuilds));
            g.insert(QStringLiteral("bg_vertices"), static_cast<qint64>(s.bgVertices));
            g.insert(QStringLiteral("glyph_vertices"), static_cast<qint64>(s.glyphVertices));
            g.insert(QStringLiteral("overlay_bg_vertices"),
                     static_cast<qint64>(s.overlayBgVertices));
            if (gate) {
                check(s.gridBuilds == expect.gridBuilds &&
                          s.overlayBuilds == expect.overlayBuilds &&
                          s.bandRebuilds == expect.bandRebuilds && s.gridBands == expect.gridBands,
                      std::string(key.toLatin1().constData()) +
                          "：重建计数符合指纹分流/行带局部更新预期");
            }
            result.insert(key, g);
        };
        const quint64 n = static_cast<quint64>(nodeIter);
        addNodeGroup(QStringLiteral("node_set_frame_grid_full"), gridBench.first, gridBench.second,
                     {n, 1, n + 4, 5});
        addNodeGroup(QStringLiteral("node_set_frame_full_grid_change"), fullBench.first,
                     fullBench.second, {n, 1, 5 * n, 5});
        addNodeGroup(QStringLiteral("node_set_frame_overlay_only"), overlayBench.first,
                     overlayBench.second, {1, n, 5, 5});
        addNodeGroup(QStringLiteral("node_set_frame_hover_only"), hoverBench.first,
                     hoverBench.second, {1, n, 5, 5});
        addNodeGroup(QStringLiteral("node_set_frame_noop"), noopBench.first, noopBench.second,
                     {1, 1, 5, 5});
    }

    result.insert(QStringLiteral("memory"), QJsonObject{{QStringLiteral("rss_bytes"),
                                                         static_cast<qint64>(currentRssBytes())}});
    result.insert(QStringLiteral("gate"),
                  QJsonObject{{QStringLiteral("checks"), g_structureChecks},
                              {QStringLiteral("failures"), g_structureFailures}});
    if (gate) {
        std::printf("BENCH-GATE: %d checks, %d failures\n", g_structureChecks, g_structureFailures);
    }

    if (!jsonPath.isEmpty()) {
        QFile file(jsonPath);
        if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            std::fprintf(stderr, "terminal_bench: cannot write %s\n", qPrintable(jsonPath));
            return 2;
        }
        file.write(QJsonDocument(result).toJson(QJsonDocument::Indented));
    }

    return gate && g_structureFailures > 0 ? 1 : 0;
}
