#pragma once

#include <QFont>
#include <QHash>
#include <QHashFunctions> // QtPrivate::QHashCombine（GlyphKey 的 qHash）
#include <QImage>
#include <QList>
#include <QRect>
#include <QSize>
#include <QString>
#include <QVector>

#include <cstdint>
#include <utility>

// 字形图集（docs/terminal-architecture.md §6.2，PR4a）：
// 「codepoint/字素簇 + 样式变体 → atlas 矩形 + 像素」的自研缓存，渲染层的
// 唯一纹理内容来源。约定：
//   * **只在 GUI 线程使用**（QFont/QTextLayout/QImage 都不是渲染线程安全的，
//     §8：渲染线程经 updatePaintNode 在 GUI 阻塞期只拿位图快照，本类自己
//     不碰线程）。
//   * shaping 走 Qt 文本栈：QTextLayout（内置 HarfBuzz）做字素簇整形，
//     整簇一次光栅化进同一槽位——emoji ZWJ 组合、带附加符号的组合字素
//     天然成片；等宽单字符就是簇长度 1 的平凡情形。
//   * DPR 感知：configure 时按 devicePixelRatio 换算字体像素尺寸，atlas 内
//     全部坐标/度量都是设备像素（与渲染目标 color buffer 同一坐标系）。
//   * 槽位等高、行游标推进布局：宽=cellWidth×(宽字符则 2)，高=cellHeight，
//     基线固定在 ascent——终端格子定位因此与字形度量解耦（光栅化时超宽/
//     超高一律裁剪，v1 边界）。槽位矩形存在槽位自身（与下标解耦），扩容
//     不迁移已光栅化像素。
//   * 容量：按需翻倍扩容到上限，超出后 LRU 逐出（v1 用全表扫描找最久未用，
//     槽位规模 ≤ 数千，miss 才扫，可接受；换 std::list 是 PR4b 的事）。
//   * 脏区管理：任何像素变动记进脏区并递增 version()；消费者（渲染器）
//     takeDirtyRegions() 拷走子图后按矩形增量上传 GPU。
// 布局细节：atlas 左上角 (0,0) 恒保留 2×2 全透明像素（blankRect），「无字形
// 仅背景」的实例 UV 指向它，省掉着色器分支。
class GlyphAtlas
{
public:
    GlyphAtlas();

    // 换字体/DPR：全量重置（格子度量变化本来就要重排，缓存清空是正确语义）。
    // baseFont 用 TerminalFont::create（内嵌 JetBrains Mono，逻辑像素字号，
    // #8）；也接受 systemFont(FixedFont) 这类点制字体（按 96dpi 折算）。
    void configure(const QFont &baseFont, qreal devicePixelRatio);

    // ---- 度量（configure 后有效；设备像素）----
    int cellWidth() const { return m_cellWidth; }
    int cellHeight() const { return m_cellHeight; }
    int ascent() const { return m_ascent; }
    qreal devicePixelRatio() const { return m_dpr; }

    // ---- 内容 ----
    struct Rect {
        int x = 0;
        int y = 0;
        int w = 0;
        int h = 0;
    };

    // 取字形槽位：miss 时光栅化（GUI 线程）。wide=真分配双格宽槽。
    // 空白文本（全空格/空串）返回 blankRect，不占槽位。
    Rect glyph(const QString &text, bool bold, bool italic, bool wide);

    // blankRect 的归一化 UV 帮手（无字形实例用）
    Rect blankRect() const;

    const QImage &image() const { return m_image; }
    QSize atlasSize() const { return m_image.size(); }

    // 内容代数：任何像素变动 +1（含 configure 重置）。消费者记上次见到的值，
    // 不一致即调 takeDirtyRegions()。
    quint64 version() const { return m_version; }
    // 配置/槽位复用代数：configure（字体/字号/DPR 变）或 LRU 复用旧槽位
    // 时递增；行缓存 RowStyleSig 用（旧 UV 会失效）。
    quint64 epoch() const { return m_epoch + m_evictions; }

    // 拷走自上次调用以来的全部脏区（子图拷贝发生在调用线程=GUI 线程）。
    // 脏区数量超上限时合并为整图矩形，防 uploads 数组无限膨胀。
    struct Region {
        QRect rect;
        QImage image; // rect 尺寸的子图拷贝，RGBA8888
    };
    QList<Region> takeDirtyRegions();

private:
    struct GlyphKey {
        QString text;
        bool bold = false;
        bool italic = false;
        bool wide = false;
        friend bool operator==(const GlyphKey &a, const GlyphKey &b) noexcept
        {
            return a.bold == b.bold && a.italic == b.italic
                && a.wide == b.wide && a.text == b.text;
        }
        // C++17：带默认实参的 friend 必须是定义，就地给出
        friend size_t qHash(const GlyphKey &key, size_t seed = 0) noexcept
        {
            return qHashMulti(seed, key.text, key.bold, key.italic, key.wide);
        }
    };

    struct Slot {
        GlyphKey key;        // 占用者；空槽 text 为空
        Rect rect;           // 槽位自带坐标（与数组下标解耦，扩容不迁移像素）
        quint64 lastUse = 0; // LRU 时间戳（m_useCounter）
    };
    struct Entry {
        Rect rect;
        int slotIndex = -1;
    };

    bool ensureConfigured() const;
    void allocateAtlas(QSize size);
    bool growToFit(int neededHeight);
    Rect rasterize(const GlyphKey &key);
    void markDirty(const QRect &rect);

    QFont variantFont(bool bold, bool italic) const;

    QFont m_baseFont;
    QFont m_variants[2][2]; // [bold][italic]
    qreal m_dpr = 1.0;
    int m_cellWidth = 0;
    int m_cellHeight = 0;
    int m_ascent = 0;

    QImage m_image;                    // Format_RGBA8888（直通 alpha，非预乘）
    QHash<GlyphKey, Entry> m_entries;
    QVector<Slot> m_slots;             // 槽位池（key.text 为空即空闲）
    QVector<int> m_freeSlots;          // 空闲槽位下标（LRU 逐出/越界防御回收）
    int m_nextCol = 0;                 // 行游标：下一个新槽位的列（像素）
    int m_nextRow = 0;                 // 行游标：下一个新槽位的行
    quint64 m_version = 1;             // 任何像素变动 +1（消费者按代数取增量）
    quint64 m_epoch = 0;               // configure 代数（字体/字号/DPR 重配）
    quint64 m_evictions = 0;           // LRU 槽位复用代数（旧引用 UV 失效）
    quint64 m_useCounter = 1;
    QList<QRect> m_dirty;
    bool m_configured = false;
};
