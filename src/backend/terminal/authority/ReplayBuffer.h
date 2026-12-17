#pragma once

// 2 MiB 输出 replay 窗口（对齐 OpenCode process-daemon `REPLAY_CAPACITY=2MiB`）：
// `head` = 已丢弃字节总数（0 表示从最初开始全部可重放），`tail` = 当前末尾
// 偏移（累计写入字节总数）。仅由 authority actor 线程读写。

#include <cstddef>
#include "boundary/ffi.h"
#include <cstdint>
#include <string>
#include <vector>

class ReplayBuffer
{
public:
    static constexpr size_t kCapacity = 2 * 1024 * 1024;

    explicit ReplayBuffer(size_t capacity = kCapacity);

    void append(const uint8_t *data, size_t len);
    void append(const std::string &s)
    {
        append(steer::boundary::ffi::bytesOf(s.data()), s.size());
    }

    uint64_t head() const { return m_head; }
    uint64_t tail() const { return m_head + m_data.size(); }
    size_t size() const { return m_data.size(); }
    size_t capacity() const { return m_capacity; }
    void clear();

    struct ReadResult
    {
        uint64_t requestedOffset = 0;
        uint64_t availableOffset = 0;
        uint64_t endOffset = 0;
        bool truncated = false;
        std::vector<uint8_t> bytes;
    };

    ReadResult readFrom(uint64_t offset) const;
    std::vector<uint8_t> slice(uint64_t offset, size_t len) const;

private:
    size_t m_capacity = kCapacity;
    uint64_t m_head = 0; // 已丢弃字节总数
    std::vector<uint8_t> m_data;
};
