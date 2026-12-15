#pragma once

#include <QByteArray>
#include <QList>

#include <memory>

namespace steer::host {

// 分帧方式：由 sidecar 在 manifest 的 runtime 块声明（缺省换行），宿主按声明
// 包装出站帧、拆入站帧，握手帧同样按此分帧（docs/subapp-framework.md §5.2）。
// 分帧只管「一帧的字节边界」，帧体（address + ' ' + payload）的切分与路由
// 归 SidecarRuntime——两层互不知道对方的词汇
enum class SidecarFraming {
    // 换行分帧：帧体后加 \n（Pi 既有线协议）。负载不能含 \n
    Newline,
    // 长度前缀分帧：4 字节大端无符号长度（帧体字节数）+ 帧体。帧体不含任何
    // 分隔符，负载可含 \n、空格与任意二进制字节
    LengthPrefix,
};

// 分帧器（纯 C++，无 QObject，headless 可测）：把一条字节流切成帧体（不含
// 分帧标记）、把帧体包装成可写出的字节。超限语义两种分帧逐条一致（沿用抽取
// 前换行分帧的行为）：整帧超限只丢这一帧；已到的超限部分清掉、丢到帧边界
// 为止（丢弃中状态），相邻的正常帧照常切出、管道不失步
class SidecarFramer {
public:
    virtual ~SidecarFramer() = default;

    // 喂入一段字节流，切出的帧体追加到 out；未到齐的半帧留在内部缓冲等下一段
    virtual void feed(const QByteArray &chunk, QList<QByteArray> *out) = 0;

    // 一帧 → 可写出的字节（含分帧标记）
    virtual QByteArray wrap(const QByteArray &frameBody) const = 0;

    // wrap 的逆运算：已包装帧（含分帧标记）→ 帧体。出站队列里存的是已包装帧
    //（SidecarRuntime::pendingFramesDropped 交出的形状），消费方要按帧体里的
    // 地址分发时经 SidecarRuntime::unwrapFrame 转调这里——分帧知识只住在分帧
    // 器，消费方（qink-plugin-shell 的频道级 pendingDropped 分发）不复制一份。
    // 只保证对 wrap 产物逐字节可逆；形状不符的输入（不带结尾换行 / 短于帧头）
    // 尽力还原，不抛不崩
    virtual QByteArray unwrap(const QByteArray &wrapped) const = 0;

    // 收尾复位：丢掉缓冲中的半帧与丢弃状态（进程已结束，残留不带到下一次）
    virtual void reset() = 0;

    // 单帧上限（SidecarRuntime 的 maxLineBytes / setMaxLineBytes 旋钮同步到这里）
    void setMaxFrameBytes(int bytes) { m_maxFrameBytes = bytes; }
    int maxFrameBytes() const { return m_maxFrameBytes; }

    // 声明非法（枚举值越界，只会来自坏数据）按缺省换行：宁可继续按 Pi 的
    // 既有线协议跑，也不让一个坏值把管道卡死
    static std::unique_ptr<SidecarFramer> create(SidecarFraming framing, int maxFrameBytes);

protected:
    explicit SidecarFramer(int maxFrameBytes)
        : m_maxFrameBytes(maxFrameBytes)
    {
    }

    int m_maxFrameBytes;
};

} // namespace steer::host
