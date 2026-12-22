#include <QCoreApplication>
#include <QElapsedTimer>
#include <QString>
#include <algorithm>
#include <cstdio>
#include <vector>

#if defined(__APPLE__) || defined(__linux__)
#include <sys/resource.h>
#endif

#include "streamdown/document.h"

namespace {

double percentileMs(std::vector<double> values, double p) {
    if (values.empty()) return 0.0;
    std::sort(values.begin(), values.end());
    const double idx = p * static_cast<double>(values.size() - 1);
    const size_t lo = static_cast<size_t>(idx);
    const size_t hi = std::min(lo + 1, values.size() - 1);
    const double frac = idx - static_cast<double>(lo);
    return values[lo] * (1.0 - frac) + values[hi] * frac;
}

double averageMs(const std::vector<double> &values) {
    if (values.empty()) return 0.0;
    double sum = 0.0;
    for (const double v : values) sum += v;
    return sum / static_cast<double>(values.size());
}

double maxRssMb() {
#if defined(__APPLE__)
    struct rusage usage{};
    if (getrusage(RUSAGE_SELF, &usage) == 0)
        return static_cast<double>(usage.ru_maxrss) / (1024.0 * 1024.0);
#elif defined(__linux__)
    struct rusage usage{};
    if (getrusage(RUSAGE_SELF, &usage) == 0) return static_cast<double>(usage.ru_maxrss) / 1024.0;
#endif
    return 0.0;
}

QString sectionText(int i) {
    const QString base = QStringLiteral(
        "这一段用于模拟 Thinking 流式输出中的长段落文本，包含中文标点、数字 123 与英文 words，"
        "用于验证块级增量解析不会在每一帧重排整篇文档。");
    QString out;
    out += QStringLiteral("## 第 %1 节\n\n").arg(i);
    out += base.repeated(4);
    out += QStringLiteral("\n\n- 要点 A%1\n- 要点 B%1\n\n").arg(i);
    return out;
}

QString buildCorpus() {
    QString out;
    for (int i = 0; i < 140; ++i) out += sectionText(i);
    return out;
}

void benchStream(const QString &corpus, streamdown::StreamDocument *doc) {
    doc->setBreaks(true);
    doc->setMarkdown(QString());
    constexpr qsizetype kChunk = 256;
    std::vector<double> times;
    qsizetype pos = 0;
    while (pos < corpus.size()) {
        const qsizetype len = std::min(kChunk, corpus.size() - pos);
        QElapsedTimer timer;
        timer.start();
        doc->append(corpus.mid(pos, len));
        times.push_back(static_cast<double>(timer.nsecsElapsed()) / 1e6);
        pos += len;
    }
    std::printf(
        "stream_47k frames=%zu chars=%lld blocks=%d avg_ms=%.3f p50_ms=%.3f p95_ms=%.3f "
        "p99_ms=%.3f max_ms=%.3f\n",
        times.size(), static_cast<long long>(corpus.size()), doc->count(), averageMs(times),
        percentileMs(times, 0.50), percentileMs(times, 0.95), percentileMs(times, 0.99),
        times.empty() ? 0.0 : *std::max_element(times.begin(), times.end()));
}

QString paragraphPrefix(qsizetype targetBytes) {
    const QString para = QStringLiteral(
        "这是一段用于验证冻结块前缀复用的普通段落文本，包含中文与 English words 1234567890 "
        "以及更多填充内容让单段长度足够稳定，并且保证一兆字节前缀的顶层块数低于默认 maxBlocks "
        "限额。");
    const QString longPara = para.repeated(3);
    QString out;
    out.reserve(targetBytes + 512);
    while (out.size() < targetBytes) out += longPara + QStringLiteral("\n\n");
    out += QStringLiteral("tail start");
    return out;
}

void benchPrefixScaling() {
    std::vector<double> small;
    std::vector<double> large;
    for (int run = 0; run < 2; ++run) {
        const qsizetype target =
            run == 0 ? static_cast<qsizetype>(10 * 1024) : static_cast<qsizetype>(1024 * 1024);
        streamdown::StreamDocument doc;
        doc.setMarkdown(paragraphPrefix(target));
        std::vector<double> &out = run == 0 ? small : large;
        for (int i = 0; i < 200; ++i) {
            QElapsedTimer timer;
            timer.start();
            doc.append(QStringLiteral(" word"));
            out.push_back(static_cast<double>(timer.nsecsElapsed()) / 1e6);
        }
    }
    const double a = averageMs(small);
    const double b = averageMs(large);
    std::printf(
        "prefix_scaling prefix10k_avg_ms=%.4f prefix1m_avg_ms=%.4f ratio=%.2f "
        "prefix1m_p95_ms=%.4f\n",
        a, b, a > 0.0 ? b / a : 0.0, percentileMs(large, 0.95));
}

void benchLongList() {
    streamdown::StreamDocument doc;
    doc.setBreaks(true);
    std::vector<double> times;
    constexpr int kItems = 2000;
    constexpr int kWarmup = 64;
    for (int i = 0; i < kItems; ++i) {
        const QString line = QStringLiteral("- item %1 with some content\n").arg(i);
        if (i < kWarmup) {
            doc.append(line);
            continue;
        }
        QElapsedTimer timer;
        timer.start();
        doc.append(line);
        times.push_back(static_cast<double>(timer.nsecsElapsed()) / 1e6);
    }
    const size_t mid = times.size() / 2;
    std::vector<double> first(times.begin(), times.begin() + static_cast<long>(mid));
    std::vector<double> second(times.begin() + static_cast<long>(mid), times.end());
    std::printf(
        "long_list items=%d blocks=%d warmup_items=%d first_half_avg_ms=%.3f "
        "second_half_avg_ms=%.3f p95_ms=%.3f max_ms=%.3f\n",
        kItems, doc.count(), kWarmup, averageMs(first), averageMs(second),
        percentileMs(times, 0.95),
        times.empty() ? 0.0 : *std::max_element(times.begin(), times.end()));
}

void benchTable() {
    streamdown::StreamDocument doc;
    std::vector<double> times;
    doc.setMarkdown(QStringLiteral("| A | B |\n| --- | --- |\n"));
    constexpr int kRows = 500;
    constexpr int kWarmupRows = 32;
    for (int i = 0; i < kRows; ++i) {
        const QString row = QStringLiteral("| row%1 | value %1 |\n").arg(i);
        if (i < kWarmupRows) {
            doc.append(row);
            continue;
        }
        QElapsedTimer timer;
        timer.start();
        doc.append(row);
        times.push_back(static_cast<double>(timer.nsecsElapsed()) / 1e6);
    }
    std::printf("table_rows rows=%d blocks=%d warmup_rows=%d avg_ms=%.3f p95_ms=%.3f max_ms=%.3f\n",
                kRows, doc.count(), kWarmupRows, averageMs(times), percentileMs(times, 0.95),
                times.empty() ? 0.0 : *std::max_element(times.begin(), times.end()));
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    const QString corpus = buildCorpus();
    streamdown::StreamDocument streamDoc;
    benchStream(corpus, &streamDoc);
    benchPrefixScaling();
    benchLongList();
    benchTable();
    std::printf("max_rss_mb=%.1f\n", maxRssMb());
    return 0;
}
