#pragma once

// 4 级行缓存（对齐 OpenCode `features/terminal-surface/src/grid/rows.rs`）：
// 用于复用已经 shaping/光栅化好的行绘制数据（TerminalCellInstance 数组）。
//   Tier 0：同一快照（ptr+generation）+ 同一 RowStyleSig + 同一槽位行数 → 零比较
//   Tier 1：槽位 (RowId, content_hash) 命中
//   Tier 2：滚动位移（slots[idx+delta]）命中
//   Tier 3：HashMap<(RowId, content_hash), Row> 兜底
// 失效：RowStyleSig 变化（主题/字体/DPR/选区色）全清；hash 变化只重建该行；
// resize/cols 变化或条数变化使槽位失效。

#include <QColor>
#include <QVector>
#include <cstdint>
#include <memory>
#include <optional>
#include <unordered_map>
#include <vector>

#include "../TerminalRenderer.h"
#include "../Types.h"

struct RowStyleSig {
    uint64_t styleKey = 0;  // 字体/字号/行高/字距等风格版本
    uint64_t familyTag = 0;
    uint64_t fontEpoch = 0;  // GlyphAtlas 代数
    bool dark = true;
    float selectionRgba[4] = {1, 1, 1, 0.25f};
    uint64_t paletteGeneration = 0;

    friend bool operator==(const RowStyleSig &a, const RowStyleSig &b) {
        return a.styleKey == b.styleKey && a.familyTag == b.familyTag &&
               a.fontEpoch == b.fontEpoch && a.dark == b.dark &&
               a.selectionRgba[0] == b.selectionRgba[0] &&
               a.selectionRgba[1] == b.selectionRgba[1] &&
               a.selectionRgba[2] == b.selectionRgba[2] &&
               a.selectionRgba[3] == b.selectionRgba[3] &&
               a.paletteGeneration == b.paletteGeneration;
    }
    friend bool operator!=(const RowStyleSig &a, const RowStyleSig &b) { return !(a == b); }
};

struct CachedRow {
    RowId id;
    uint64_t contentHash = 0;
    bool wrapped = false;
    bool ascii1to1 = false;
    // P0-1 分流：背景/装饰与字形分两份；缓存命中时分别追加到对应趟，
    // 默认底色格不再进入背景趟。
    // 实例坐标约定：x 为绝对设备像素（列×字宽 + padX）；y 以本行格顶为
    // 原点（调用方复用跨槽位时按目标行 rowTop 平移，禁止存绝对 y）。
    QVector<TerminalCellInstance> bgInstances;
    QVector<TerminalCellInstance> glyphInstances;
};

class TerminalRowCache {
public:
    static constexpr size_t kMaxEntries = 1024;

    enum class Tier : uint8_t { Tier0, Tier1, Tier2, Tier3, Miss };
    struct Lookup {
        Tier tier = Tier::Miss;
        std::shared_ptr<const CachedRow> row;
    };
    struct Stats {
        size_t tier0 = 0;
        size_t tier1 = 0;
        size_t tier2 = 0;
        size_t tier3 = 0;
        size_t misses = 0;
        size_t rebuilds = 0;
        size_t entries = 0;
    };

    void beginFrame(const TerminalSnapshot &snap, uint64_t snapGeneration, const RowStyleSig &sig);
    Lookup lookup(size_t slot, const TerminalRow &row);
    std::shared_ptr<const CachedRow> store(size_t slot, const TerminalRow &row,
                                           QVector<TerminalCellInstance> bgInstances,
                                           QVector<TerminalCellInstance> glyphInstances);
    void endFrame();

    void trimHiddenRows();  // 丢弃不在本帧槽位的 entries（切页/隐藏时释放）
    void clearIdleRows();   // 空闲裁掉 HashMap 与槽位实例缓存（保留统计）
    void resetStats();
    void clear();

    Stats stats() const;
    size_t estimatedBytes() const;
    const RowStyleSig &styleSig() const { return m_sig; }
    bool frameTier0() const { return m_frameTier0; }

private:
    struct Key {
        RowId id;
        uint64_t hash = 0;
        friend bool operator==(const Key &, const Key &) = default;
    };
    struct KeyHash {
        size_t operator()(const Key &k) const noexcept {
            const size_t a = RowIdHash{}(k.id);
            return a ^ (static_cast<size_t>(k.hash) + 0x9e3779b97f4a7c15ull + (a << 6) + (a >> 2));
        }
    };

    void evictIfNeeded();
    void cacheInMap(const CachedRow &row);

    RowStyleSig m_sig;
    bool m_hasSig = false;
    const TerminalSnapshot *m_lastSnapPtr = nullptr;
    uint64_t m_lastSnapGen = 0;
    uint16_t m_lastCols = 0;
    uint16_t m_lastRows = 0;
    bool m_frameTier0 = false;
    bool m_ended = false;
    std::optional<ptrdiff_t> m_scrollDelta;

    std::vector<std::shared_ptr<const CachedRow>> m_slots;      // 本帧槽位
    std::vector<std::shared_ptr<const CachedRow>> m_prevSlots;  // 上一帧槽位（Tier1/2 参照）
    std::unordered_map<Key, std::shared_ptr<const CachedRow>, KeyHash> m_map;
    std::vector<Key> m_mapOrder;
    Stats m_stats;
};
