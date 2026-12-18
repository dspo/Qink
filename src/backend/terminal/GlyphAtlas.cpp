#include "GlyphAtlas.h"

#include <QFontMetrics>
#include <QPainter>
#include <QTextLayout>
#include <QTextOption>
#include <algorithm>
#include <chrono>
#include <limits>

namespace {
// atlas 边长增长上限：4K × DPR2 满屏唯一字形 ≈ 万级槽位，4096² 双格槽足够，
// 顶满后由 LRU 逐出兜底（热集远小于满屏字符集）
constexpr int kMaxAtlasSide = 4096;
constexpr int kInitialAtlasSide = 512;
// blankRect 保留区：左上角 2×2 全透明
constexpr int kBlankSize = 2;
// takeDirtyRegions 的脏区数量上限：超过即合并成整图，避免上传列表膨胀
constexpr int kMaxDirtyRegions = 32;
}  // namespace

GlyphAtlas::GlyphAtlas() = default;

QFont GlyphAtlas::variantFont(bool bold, bool italic) const {
    return m_variants[bold ? 1 : 0][italic ? 1 : 0];
}

void GlyphAtlas::configure(const QFont &baseFont, qreal devicePixelRatio) {
    ++m_epoch;
    m_baseFont = baseFont;
    m_dpr = devicePixelRatio > 0 ? devicePixelRatio : 1.0;

    // 终端字体按像素尺寸定死（点制在跨平台/DPR 下漂移）：字号 × dpr 折算
    // 设备像素，四舍五入后 setPixelSize——度量与光栅化随之全为设备像素。
    // 字号语义两种都吃：pixelSize（逻辑像素，终端字体的首选，#8 的 13px）
    // 优先；否则 pointSizeF 按 96dpi 折算（兼容 systemFont(FixedFont) 等旧
    // 调用点）
    const int pixelSize = [&] {
        if (baseFont.pixelSize() > 0) return qMax(1, qRound(baseFont.pixelSize() * m_dpr));
        const qreal pointSize = baseFont.pointSizeF() > 0 ? baseFont.pointSizeF() : 12.0;
        return qMax(1, qRound(pointSize * m_dpr * 96.0 / 72.0));
    }();
    for (int bold = 0; bold < 2; ++bold) {
        for (int italic = 0; italic < 2; ++italic) {
            QFont f = m_baseFont;
            f.setPixelSize(pixelSize);
            f.setBold(bold != 0);
            f.setItalic(italic != 0);
            // 等宽终端要灰度抗锯齿：子像素排布（RGB 掩膜）在 GPU 纹理里只会脏边
            f.setStyleStrategy(
                QFont::StyleStrategy(QFont::NoSubpixelAntialias | QFont::PreferAntialias));
            m_variants[bold][italic] = f;
        }
    }

    const QFontMetrics fm(m_variants[0][0]);
    m_cellWidth = qMax(1, fm.horizontalAdvance(QLatin1Char('W')));
    m_cellHeight = qMax(1, fm.height());
    m_ascent = fm.ascent();

    m_entries.clear();
    clearAsciiCache();
    m_slots.clear();
    m_freeSlots.clear();
    m_nextCol = 0;
    m_nextRow = 0;
    m_configured = true;
    allocateAtlas(QSize(kInitialAtlasSide, kInitialAtlasSide));
}

bool GlyphAtlas::ensureConfigured() const {
    return m_configured && m_cellWidth > 0 && m_cellHeight > 0;
}

void GlyphAtlas::allocateAtlas(QSize size) {
    m_image = QImage(size, QImage::Format_RGBA8888);
    m_image.fill(0);
    markDirty(QRect(QPoint(0, 0), size));
}

GlyphAtlas::Rect GlyphAtlas::blankRect() const { return {0, 0, kBlankSize, kBlankSize}; }

void GlyphAtlas::clearAsciiCache() {
    for (auto &byBold : m_ascii)
        for (auto &byItalic : byBold)
            for (AsciiEntry &entry : byItalic) entry.slotIndex = -1;
}

void GlyphAtlas::markDirty(const QRect &rect) {
    if (!rect.isValid() || rect.isEmpty()) return;
    if (!m_image.isNull()) m_dirty.append(rect.intersected(m_image.rect()));
    if (m_dirty.size() > kMaxDirtyRegions) {
        m_dirty.clear();
        m_dirty.append(QRect(QPoint(0, 0), m_image.size()));
    }
    ++m_version;
}

bool GlyphAtlas::growToFit(int neededHeight) {
    QSize size = m_image.size();
    while (size.height() < neededHeight) {
        const int next = size.height() * 2;
        if (next > kMaxAtlasSide) return false;  // 已到上限
        size.setHeight(next);
    }
    QImage grown(size, QImage::Format_RGBA8888);
    grown.fill(0);
    QPainter p(&grown);
    p.drawImage(0, 0, m_image);
    p.end();
    m_image = grown;
    markDirty(QRect(QPoint(0, 0), size));
    return true;
}

GlyphAtlas::Rect GlyphAtlas::glyph(const QString &text, bool bold, bool italic, bool wide) {
    if (!ensureConfigured()) return blankRect();

    // 空白/空簇不占槽位：实例指向保留透明区即可
    const QString trimmed = text.trimmed();
    if (trimmed.isEmpty()) return blankRect();

    const GlyphKey key{trimmed, bold, italic, wide};
    if (auto it = m_entries.constFind(key); it != m_entries.constEnd()) {
        ++m_stats.hits;
        m_slots[it->slotIndex].lastUse = m_useCounter;
        return it->rect;
    }

    ++m_stats.misses;
    const auto t0 = std::chrono::steady_clock::now();
    const Rect out = rasterize(key);
    const auto t1 = std::chrono::steady_clock::now();
    m_stats.rasterNs +=
        static_cast<quint64>(std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count());
    return out;
}

void GlyphAtlas::warmCommonGlyphs() {
    if (!ensureConfigured()) return;
    // 进程内预热快照缓存：同一字体/DPR 的后续 sheet 直接拷贝已光栅化槽位
    //（~1ms），避免每个 TerminalItem 重复付 200+ 字形的 shaping/光栅化成本。
    struct WarmData {
        QImage image;
        QHash<GlyphKey, Entry> entries;
        QVector<Slot> slotList;
        QVector<int> freeSlots;
        int nextCol = 0;
        int nextRow = 0;
        quint64 useCounter = 1;
        quint64 evictions = 0;
    };
    static QHash<QString, WarmData> s_warmCache;
    const QString cacheKey = QStringLiteral("%1|%2|%3x%4")
                                 .arg(m_baseFont.key())
                                 .arg(m_dpr)
                                 .arg(m_cellWidth)
                                 .arg(m_cellHeight);
    if (const auto it = s_warmCache.constFind(cacheKey); it != s_warmCache.constEnd()) {
        const WarmData &seed = it.value();
        if (seed.image.size() == m_image.size()) {
            m_image = seed.image.copy();
            m_entries = seed.entries;
            m_slots = seed.slotList;
            m_freeSlots = seed.freeSlots;
            m_nextCol = seed.nextCol;
            m_nextRow = seed.nextRow;
            m_useCounter = seed.useCounter;
            m_evictions = seed.evictions;
            ++m_version;
            m_dirty.clear();
            clearAsciiCache();
            m_stats = Stats{};
            return;
        }
    }
    const Stats saved = m_stats;
    m_stats = Stats{};
    // ASCII 可打印字符（不含空格，常规体）+ box drawing U+2500..257F
    //（TUI 常驻字形）；粗体/斜体/几何图形等首次出现走增量补丁上传即可。
    for (uint32_t cp = 0x21; cp <= 0x7E; ++cp) glyph(QString(QChar(cp)), false, false, false);
    for (uint32_t cp = 0x2500; cp <= 0x257F; ++cp) glyph(QString(QChar(cp)), false, false, false);
    clearAsciiCache();
    m_stats = saved;
    WarmData seed;
    seed.image = m_image.copy();
    seed.entries = m_entries;
    seed.slotList = m_slots;
    seed.freeSlots = m_freeSlots;
    seed.nextCol = m_nextCol;
    seed.nextRow = m_nextRow;
    seed.useCounter = m_useCounter;
    seed.evictions = m_evictions;
    if (s_warmCache.size() >= 8) s_warmCache.clear();
    s_warmCache.insert(cacheKey, std::move(seed));
}

GlyphAtlas::Rect GlyphAtlas::asciiGlyph(unsigned char c, bool bold, bool italic) {
    if (!ensureConfigured()) return blankRect();
    if (c < 0x21 || c > 0x7E)
        return glyph(QString(QLatin1Char(static_cast<char>(c))), bold, italic, false);
    AsciiEntry &entry = m_ascii[bold ? 1 : 0][italic ? 1 : 0][c];
    if (entry.slotIndex >= 0) {
        ++m_stats.hits;
        m_slots[entry.slotIndex].lastUse = m_useCounter;
        return entry.rect;
    }
    const GlyphKey key{QString(QLatin1Char(static_cast<char>(c))), bold, italic, false};
    if (auto it = m_entries.constFind(key); it != m_entries.constEnd()) {
        ++m_stats.hits;
        m_slots[it->slotIndex].lastUse = m_useCounter;
        entry.rect = it->rect;
        entry.slotIndex = it->slotIndex;
        return it->rect;
    }
    ++m_stats.misses;
    const auto t0 = std::chrono::steady_clock::now();
    const Rect rect = rasterize(key);
    const auto t1 = std::chrono::steady_clock::now();
    m_stats.rasterNs +=
        static_cast<quint64>(std::chrono::duration_cast<std::chrono::nanoseconds>(t1 - t0).count());
    if (auto it = m_entries.constFind(key); it != m_entries.constEnd()) {
        entry.rect = it->rect;
        entry.slotIndex = it->slotIndex;
    }
    return rect;
}

GlyphAtlas::Rect GlyphAtlas::rasterize(const GlyphKey &key) {
    const int slotW = (key.wide ? 2 : 1) * m_cellWidth;
    const int slotH = m_cellHeight;
    const int usableWidth = m_image.width() - kBlankSize;

    // 取槽位，三档：空闲池（宽度容得下的）→ 行游标新位（纵向不够先扩容）
    // → 扩到上限还放不下才 LRU 逐出（优先宽度匹配的槽）
    int index = -1;
    Rect rect;
    for (int i = 0; i < m_freeSlots.size(); ++i) {
        const Slot &slot = m_slots[m_freeSlots[i]];
        const Rect r{slot.rect.x, slot.rect.y, slotW, slotH};
        if (r.x + r.w <= usableWidth + kBlankSize) {
            index = m_freeSlots.takeAt(i);
            rect = r;
            break;
        }
    }
    if (index < 0) {
        if (m_nextCol + slotW > usableWidth) {
            m_nextCol = 0;
            ++m_nextRow;
        }
        const int neededHeight = (m_nextRow + 1) * slotH;
        if (neededHeight > m_image.height() && !growToFit(neededHeight)) {
            quint64 oldest = std::numeric_limits<quint64>::max();
            int fallback = -1;
            for (int i = 0; i < m_slots.size(); ++i) {
                if (m_slots[i].key.text.isEmpty()) continue;
                if (m_slots[i].lastUse < oldest) {
                    oldest = m_slots[i].lastUse;
                    fallback = i;
                    if (m_slots[i].rect.w == slotW) {
                        index = i;  // 宽度匹配的槽直接用
                        break;
                    }
                }
            }
            if (index < 0) index = fallback;
            if (index < 0) return blankRect();  // 空表 + 扩不动：防御（理论不可达）
            m_entries.remove(m_slots[index].key);
            clearAsciiCache();
            ++m_evictions;
            ++m_stats.evictions;
            rect = Rect{m_slots[index].rect.x, m_slots[index].rect.y, slotW, slotH};
            if (rect.x + rect.w > m_image.width())
                return blankRect();  // 宽度放不下（防御），放弃本字形
        } else {
            rect = Rect{kBlankSize + m_nextCol, m_nextRow * slotH, slotW, slotH};
            index = static_cast<int>(m_slots.size());
            m_slots.append(Slot{});
            m_nextCol += slotW;
        }
    }

    if (rect.x + rect.w > m_image.width() || rect.y + rect.h > m_image.height()) {
        m_slots[index].key = GlyphKey{};  // 越界防御：放弃本字形，槽位留空
        if (index == m_slots.size() - 1)
            m_slots.removeLast();
        else
            m_freeSlots.append(index);
        return blankRect();
    }

    m_slots[index].key = key;
    m_slots[index].rect = rect;
    m_slots[index].lastUse = m_useCounter++;

    // 整簇一次整形 + 定位光栅化：基线固定在 ascent，终端网格定位与字形度量
    // 解耦；出槽内容裁剪（v1 边界：超宽字素簇如多码点 emoji 序列可能被截，
    // PR4b 再评估逐簇超槽策略）。直接画进 atlas 槽位（裁剪 + 先清透明），
    // 省掉每字形临时 QImage 分配与二次 drawImage 扫描（预热/冷字形显著提速）。
    {
        QTextLayout layout(key.text, variantFont(key.bold, key.italic));
        QTextOption option;
        option.setWrapMode(QTextOption::NoWrap);
        layout.setTextOption(option);
        layout.beginLayout();
        QTextLine line = layout.createLine();
        line.setPosition(QPointF(0, 0));
        layout.endLayout();
        const QRect slotRect(rect.x, rect.y, rect.w, rect.h);
        QPainter p(&m_image);
        p.setClipRect(slotRect);
        p.setCompositionMode(QPainter::CompositionMode_Source);
        p.fillRect(slotRect, Qt::transparent);
        p.setCompositionMode(QPainter::CompositionMode_SourceOver);
        // draw 的点是「行盒左上角」（不是基线）：行盒自带 ascent 空间，
        // 行顶画在槽位左上 → 字形基线落在 line.ascent() == m_ascent
        layout.draw(&p, QPointF(rect.x, rect.y));
        p.end();
    }

    m_entries.insert(key, Entry{rect, index});
    markDirty(QRect(rect.x, rect.y, rect.w, rect.h));
    return rect;
}

QList<GlyphAtlas::Region> GlyphAtlas::takeDirtyRegions() {
    QList<Region> regions;
    regions.reserve(m_dirty.size());
    for (const QRect &r : std::as_const(m_dirty)) regions.append(Region{r, m_image.copy(r)});
    m_dirty.clear();
    return regions;
}

void GlyphAtlas::clearDirtyRegions() { m_dirty.clear(); }
