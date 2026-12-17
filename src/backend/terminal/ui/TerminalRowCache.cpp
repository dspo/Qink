#include "TerminalRowCache.h"

#include <algorithm>

void TerminalRowCache::beginFrame(const TerminalSnapshot &snap, uint64_t snapGeneration,
                                  const RowStyleSig &sig) {
    if (m_hasSig && sig != m_sig) {
        // 样式/主题/选区色/字体变化 → 全局失效
        clear();
        m_sig = sig;
        m_hasSig = true;
    } else if (!m_hasSig) {
        m_sig = sig;
        m_hasSig = true;
    }

    const bool sameFrame = m_lastSnapPtr == &snap && m_lastSnapGen == snapGeneration &&
                           m_lastCols == snap.cols && m_lastRows == snap.rows &&
                           !m_prevSlots.empty();
    m_frameTier0 = sameFrame;
    m_ended = false;
    m_scrollDelta.reset();

    // 上一帧槽位成为本帧 Tier1/2 的参照；本帧槽位清空待填充/复用。
    m_prevSlots.swap(m_slots);
    m_slots.clear();
    m_slots.resize(snap.screen_rows.size());

    // 维度变化（resize/cols）使槽位布局失效：清槽位但保留 map 作为 Tier3 兜底
    if (m_lastCols != snap.cols || m_lastRows != snap.rows) {
        m_prevSlots.clear();
        m_frameTier0 = false;
    }
    m_lastSnapPtr = &snap;
    m_lastSnapGen = snapGeneration;
    m_lastCols = snap.cols;
    m_lastRows = snap.rows;

    if (m_frameTier0) {
        for (size_t i = 0; i < m_prevSlots.size() && i < m_slots.size(); ++i)
            m_slots[i] = m_prevSlots[i];
    }
}

TerminalRowCache::Lookup TerminalRowCache::lookup(size_t slot, const TerminalRow &row) {
    Lookup out;
    if (slot >= m_slots.size()) m_slots.resize(slot + 1);
    if (m_frameTier0) {
        // Tier0：同一快照 + 同一样式 sig → 直接复用槽位，无需比较行内容
        out.tier = Tier::Tier0;
        out.row = m_slots[slot];
        ++m_stats.tier0;
        if (!out.row) {
            out.tier = Tier::Miss;
            ++m_stats.misses;
        }
        return out;
    }

    // Tier1：槽位 (RowId, content_hash) 命中
    if (slot < m_prevSlots.size() && m_prevSlots[slot] && m_prevSlots[slot]->id == row.id &&
        m_prevSlots[slot]->contentHash == row.content_hash) {
        out.tier = Tier::Tier1;
        out.row = m_prevSlots[slot];
        m_slots[slot] = out.row;
        ++m_stats.tier1;
        return out;
    }

    // Tier2：滚动位移命中（懒锁存 scrollDelta）
    if (!m_prevSlots.empty()) {
        if (m_scrollDelta) {
            const ptrdiff_t idx = static_cast<ptrdiff_t>(slot) + *m_scrollDelta;
            if (idx >= 0 && static_cast<size_t>(idx) < m_prevSlots.size() &&
                m_prevSlots[static_cast<size_t>(idx)] &&
                m_prevSlots[static_cast<size_t>(idx)]->id == row.id &&
                m_prevSlots[static_cast<size_t>(idx)]->contentHash == row.content_hash) {
                out.tier = Tier::Tier2;
                out.row = m_prevSlots[static_cast<size_t>(idx)];
                m_slots[slot] = out.row;
                ++m_stats.tier2;
                return out;
            }
        } else {
            for (size_t i = 0; i < m_prevSlots.size(); ++i) {
                if (m_prevSlots[i] && m_prevSlots[i]->id == row.id &&
                    m_prevSlots[i]->contentHash == row.content_hash) {
                    m_scrollDelta = static_cast<ptrdiff_t>(i) - static_cast<ptrdiff_t>(slot);
                    out.tier = Tier::Tier2;
                    out.row = m_prevSlots[i];
                    m_slots[slot] = out.row;
                    ++m_stats.tier2;
                    return out;
                }
            }
        }
    }

    // Tier3：HashMap 兜底
    const Key key{row.id, row.content_hash};
    auto it = m_map.find(key);
    if (it != m_map.end()) {
        out.tier = Tier::Tier3;
        out.row = it->second;
        m_slots[slot] = out.row;
        ++m_stats.tier3;
        return out;
    }

    out.tier = Tier::Miss;
    ++m_stats.misses;
    return out;
}

std::shared_ptr<const CachedRow> TerminalRowCache::store(
    size_t slot, const TerminalRow &row, QVector<TerminalCellInstance> bgInstances,
    QVector<TerminalCellInstance> glyphInstances) {
    if (slot >= m_slots.size()) m_slots.resize(slot + 1);
    auto cached = std::make_shared<CachedRow>();
    cached->id = row.id;
    cached->contentHash = row.content_hash;
    cached->wrapped = row.wrapped;
    cached->ascii1to1 = row.ascii_1to1;
    cached->bgInstances = std::move(bgInstances);
    cached->glyphInstances = std::move(glyphInstances);
    m_slots[slot] = cached;
    cacheInMap(*cached);
    ++m_stats.rebuilds;
    return cached;
}

void TerminalRowCache::endFrame() {
    m_ended = true;
    // 为下一帧准备 prevSlots = 本帧槽位
    m_prevSlots = m_slots;
    // 下一帧若同快照同 gen，beginFrame 会识别 Tier0 并用 prevSlots 填槽位。
}

void TerminalRowCache::evictIfNeeded() {
    while (m_map.size() > kMaxEntries && !m_mapOrder.empty()) {
        const Key old = m_mapOrder.front();
        m_mapOrder.erase(m_mapOrder.begin());
        m_map.erase(old);
    }
}

void TerminalRowCache::cacheInMap(const CachedRow &row) {
    const Key key{row.id, row.contentHash};
    auto it = m_map.find(key);
    if (it != m_map.end()) {
        it->second = std::make_shared<CachedRow>(row);
        return;
    }
    m_map[key] = std::make_shared<CachedRow>(row);
    m_mapOrder.push_back(key);
    evictIfNeeded();
}

void TerminalRowCache::trimHiddenRows() {
    // 丢不在本帧槽位里的 map 项（释放后台页/隐藏视图内存）
    std::unordered_map<Key, std::shared_ptr<const CachedRow>, KeyHash> keep;
    std::vector<Key> order;
    for (const auto &slot : m_slots) {
        if (!slot) continue;
        const Key key{slot->id, slot->contentHash};
        if (keep.emplace(key, slot).second) order.push_back(key);
    }
    m_map.swap(keep);
    m_mapOrder.swap(order);
}

void TerminalRowCache::clearIdleRows() {
    m_slots.clear();
    m_prevSlots.clear();
    m_map.clear();
    m_mapOrder.clear();
    m_lastSnapPtr = nullptr;
    m_lastSnapGen = 0;
    m_hasSig = false;
    m_frameTier0 = false;
}

void TerminalRowCache::resetStats() {
    const size_t entries = m_map.size();
    m_stats = Stats{};
    m_stats.entries = entries;
}

void TerminalRowCache::clear() {
    m_slots.clear();
    m_prevSlots.clear();
    m_map.clear();
    m_mapOrder.clear();
    m_lastSnapPtr = nullptr;
    m_lastSnapGen = 0;
    m_lastCols = 0;
    m_lastRows = 0;
    m_hasSig = false;
    m_frameTier0 = false;
    m_scrollDelta.reset();
    m_sig = RowStyleSig{};
    m_stats = Stats{};
}

TerminalRowCache::Stats TerminalRowCache::stats() const {
    Stats s = m_stats;
    s.entries = m_map.size();
    return s;
}

size_t TerminalRowCache::estimatedBytes() const {
    size_t bytes = sizeof(*this);
    for (const auto &[key, row] : m_map) {
        if (row)
            bytes += sizeof(CachedRow) +
                     static_cast<size_t>(row->bgInstances.size() + row->glyphInstances.size()) *
                         sizeof(TerminalCellInstance);
    }
    return bytes;
}
