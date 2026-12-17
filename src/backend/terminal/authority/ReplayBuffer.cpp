#include "ReplayBuffer.h"

#include <algorithm>
#include <cstring>

ReplayBuffer::ReplayBuffer(size_t capacity) : m_capacity(capacity) {
    m_data.reserve(std::min<size_t>(capacity, size_t{64} * 1024));
}

void ReplayBuffer::clear() {
    m_data.clear();
    m_head = 0;
}

void ReplayBuffer::append(const uint8_t *data, size_t len) {
    if (!data || len == 0) return;
    if (m_capacity == 0) return;
    if (len >= m_capacity) {
        // 只保留最后 capacity 字节
        const size_t drop = len - m_capacity + m_data.size();
        m_head += drop;
        m_data.assign(data + (len - m_capacity), data + len);
        return;
    }
    const size_t total = m_data.size() + len;
    if (total > m_capacity) {
        const size_t drop = total - m_capacity;
        m_data.erase(m_data.begin(), m_data.begin() + static_cast<ptrdiff_t>(drop));
        m_head += drop;
    }
    m_data.insert(m_data.end(), data, data + len);
}

ReplayBuffer::ReadResult ReplayBuffer::readFrom(uint64_t offset) const {
    ReadResult out;
    out.requestedOffset = offset;
    out.availableOffset = std::max(offset, m_head);
    out.endOffset = tail();
    out.truncated = offset < m_head;
    if (out.availableOffset < out.endOffset) {
        const size_t start = static_cast<size_t>(out.availableOffset - m_head);
        out.bytes.assign(m_data.begin() + static_cast<ptrdiff_t>(start), m_data.end());
    }
    return out;
}

std::vector<uint8_t> ReplayBuffer::slice(uint64_t offset, size_t len) const {
    std::vector<uint8_t> out;
    const uint64_t headOffset = m_head;
    const uint64_t tailOffset = tail();
    offset = std::max(offset, headOffset);
    if (offset >= tailOffset || len == 0) return out;
    const size_t start = static_cast<size_t>(offset - headOffset);
    const size_t avail = m_data.size() - start;
    const size_t n = std::min(len, avail);
    out.assign(m_data.begin() + static_cast<ptrdiff_t>(start),
               m_data.begin() + static_cast<ptrdiff_t>(start + n));
    return out;
}
