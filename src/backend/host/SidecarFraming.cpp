#include "SidecarFraming.h"

#include <QDebug>
#include <QtEndian>

namespace steer::host {

namespace {

// 告警前缀沿用「SidecarRuntime」：分帧器是它的内部机制，运维侧看到的文案与
// 抽取前逐字一致（日志 grep 不受重构影响）
class NewlineFramer final : public SidecarFramer {
public:
    explicit NewlineFramer(int maxFrameBytes)
        : SidecarFramer(maxFrameBytes)
    {
    }

    // 缓冲 / 按 \n 切 / 整行超限只丢这一行 / 半行超限清掉并丢到下一换行：
    // 逐条搬自抽取前 SidecarRuntime 的 readyReadStandardOutput，语义不变
    void feed(const QByteArray &chunk, QList<QByteArray> *out) override
    {
        m_buf += chunk;
        while (true) {
            const qsizetype nl = m_buf.indexOf('\n');
            if (nl < 0)
                break;
            const QByteArray frame = m_buf.left(nl);
            m_buf.remove(0, nl + 1);
            if (m_discarding) {
                // 之前半行超限：它的余部丢到这个换行为止，只丢这一段
                m_discarding = false;
                continue;
            }
            if (frame.size() > m_maxFrameBytes) {
                // 已经完整取出的一整行超限：只丢这一行，不置丢弃标记
                //（下一帧是无关的正常帧，必须照常分发）
                qWarning().noquote() << "SidecarRuntime: 单行超过上限（"
                                     << m_maxFrameBytes << "B），整行丢弃";
                continue;
            }
            out->append(frame);
        }
        if (m_buf.size() > m_maxFrameBytes) {
            // 半行超限：清掉已到的部分，余部丢到下一个换行为止
            if (!m_discarding)
                qWarning().noquote() << "SidecarRuntime: 单行超过上限（"
                                     << m_maxFrameBytes << "B），整行丢弃";
            m_buf.clear();
            m_discarding = true;
        }
    }

    QByteArray wrap(const QByteArray &frameBody) const override
    {
        return frameBody + '\n';
    }

    QByteArray unwrap(const QByteArray &wrapped) const override
    {
        // 只去掉自己加的结尾换行；没有也照常给帧体（调用方不必先判形状）
        if (wrapped.endsWith('\n'))
            return wrapped.chopped(1);
        return wrapped;
    }

    void reset() override
    {
        m_buf.clear();
        m_discarding = false;
    }

private:
    QByteArray m_buf;               // 未到换行的半行
    bool m_discarding = false;      // 超长半行的余部丢弃中（到换行为止）
};

// 帧头一到即知整帧大小，所以超限在帧头就判定：告警后按计数跳过帧体——来多少
// 丢多少、不为它缓冲，跳完正好落在下一帧的帧头上，不会在流里失步
class LengthPrefixFramer final : public SidecarFramer {
public:
    explicit LengthPrefixFramer(int maxFrameBytes)
        : SidecarFramer(maxFrameBytes)
    {
    }

    static constexpr qsizetype kHeaderBytes = 4;

    void feed(const QByteArray &chunk, QList<QByteArray> *out) override
    {
        m_buf += chunk;
        while (true) {
            if (m_discarding) {
                // 超限帧体的余部：不够跳就清空等着（缓冲里只会有它）
                if (m_buf.size() < m_skipRemaining) {
                    m_skipRemaining -= m_buf.size();
                    m_buf.clear();
                    return;
                }
                m_buf.remove(0, m_skipRemaining);
                m_skipRemaining = 0;
                m_discarding = false;
            }
            if (m_buf.size() < kHeaderBytes)
                return; // 帧头未到齐
            const quint32 bodyBytes = qFromBigEndian<quint32>(m_buf.constData());
            if (bodyBytes > quint32(m_maxFrameBytes)) {
                qWarning().noquote() << "SidecarRuntime: 帧头声明长度超过上限（"
                                     << m_maxFrameBytes << "B，声明" << bodyBytes
                                     << "B），整帧丢弃";
                m_buf.remove(0, kHeaderBytes);
                m_discarding = true;
                m_skipRemaining = bodyBytes;
                continue;
            }
            const qsizetype frameBytes = kHeaderBytes + bodyBytes;
            if (m_buf.size() < frameBytes)
                return; // 帧体未到齐，留在缓冲等下一段
            out->append(m_buf.mid(kHeaderBytes, bodyBytes));
            m_buf.remove(0, frameBytes);
        }
    }

    QByteArray wrap(const QByteArray &frameBody) const override
    {
        // 帧体字节数以 4 字节大端无符号写入帧头（上限 4 GiB，远在 maxFrameBytes 之上）
        QByteArray out;
        out.resize(kHeaderBytes);
        qToBigEndian<quint32>(quint32(frameBody.size()), out.data());
        out += frameBody;
        return out;
    }

    QByteArray unwrap(const QByteArray &wrapped) const override
    {
        // 只去掉自己的 4 字节帧头；短于帧头的输入不可能是 wrap 产物，给空帧体
        if (wrapped.size() < kHeaderBytes)
            return QByteArray();
        return wrapped.mid(kHeaderBytes);
    }

    void reset() override
    {
        m_buf.clear();
        m_discarding = false;
        m_skipRemaining = 0;
    }

private:
    QByteArray m_buf;               // 帧头/帧体未到齐的余部
    bool m_discarding = false;      // 超限帧体丢弃中（按 m_skipRemaining 计数跳过）
    qsizetype m_skipRemaining = 0;  // 还要跳过的帧体字节数
};

} // namespace

std::unique_ptr<SidecarFramer> SidecarFramer::create(SidecarFraming framing, int maxFrameBytes)
{
    switch (framing) {
    case SidecarFraming::LengthPrefix:
        return std::make_unique<LengthPrefixFramer>(maxFrameBytes);
    case SidecarFraming::Newline:
        return std::make_unique<NewlineFramer>(maxFrameBytes);
    }
    qWarning() << "SidecarFramer: 未知的分帧方式，按换行分帧兜底，值 =" << int(framing);
    return std::make_unique<NewlineFramer>(maxFrameBytes);
}

} // namespace steer::host
