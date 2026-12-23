#pragma once

#include <QByteArray>
#include <QMutex>
#include <QString>
#include <QVariantList>
#include <cstddef>
#include <list>
#include <optional>
#include <string>
#include <unordered_map>

// ImageCache：转录图片引用化的进程内装载（issues-1222 #3 段一，D-C）。
//
// 背景：业务层 user 事件 / JSONL 回放携带的图片是 base64 全量字节（归一化后
// ≤1MB/张）。行快照（TranscriptRowModel 的 row）不得塞 base64——行是 ListView 的
// 模型数据，虚拟化回收/复制/持久化都会把每张图的字节放大 N 份。本类把字节登记为
// 稳定引用 {id, mimeType, width, height, byteLength}，行快照只存引用数组
// （imagesJson，同 metaJson 惯例）；QML 侧（段三 image:// provider）按 id 反解字节。
//
// 设计约束：
//   - 去重键 = 内容 SHA-256 + mimeType（同图两次发送 id 相同，装载只记一份）；
//   - 有界 LRU：条目数帽与字节帽任一触顶即逐出最久未访问者（两帽写明常量）；
//   - **线程契约：内部互斥，任意线程可调**（评审 th_5CAEPW 裁定）。registerImage 由
//     TranscriptStore 在主线程调；resolve 由 SteerAttach::requestImage 在 Qt 图像
//     加载线程调。锁内只做 hash 查找 + 访问序搬运 + 字节拷贝（QByteArray 隐式共享，
//     常数时间）；base64 解码、哈希、头部探测、LRU 逐出均在锁外或仅持锁做簿记。
//     本类是进程内存里图片字节的**唯一**副本——下游不再另存一份。
//   - 非 QObject、非 QML 单例：它是 TranscriptStore 的内嵌件；对 QML 的暴露形态
//     （QQuickImageProvider）归段三 SteerAttach，本类不预设注册面。
//
// 字节不做像素级处理：只读图片头部签名取 width/height（PNG/JPEG/GIF/WebP/BMP），
// 缩放/重编归宿主 QML 侧（归一化后字节即最终字节）。
namespace steer::thinking {

/** 行快照引用（imagesJson 元素形状；id 以 "img:" 起头）。 */
struct ImageRef {
    QString id;
    QString mimeType;
    int width = 0;  // 头部探测失败 = 0（QML 侧按未知尺寸排版）
    int height = 0;
    qint64 byteLength = 0;
};

/** 反解结果：字节 + mimeType（width/height 由 ref 另取，避免热路径重复探测）。 */
struct ImageBytes {
    QByteArray bytes;
    QString mimeType;
};

class ImageCache {
public:
    // LRU 上限（两帽任一触顶逐出最久未访问条目）：64 张 / 128 MiB。
    // 取值依据：单会话转录用户图片典型 <10 张；128 MiB 远高于 8 张×1MB 的单条消息帽，
    // 又给多 sheet 常驻留足余量；逐出后行快照引用仍在，QML 反解失败即按占位渲染。
    static constexpr std::size_t kMaxEntries = 64;
    static constexpr qint64 kMaxBytes = 128LL * 1024 * 1024;

    /**
     * 登记一张图（base64 文本 → 解码字节 → 哈希去重 → 入 LRU）。返回引用。
     * 解码失败（非法 base64）→ nullopt（调用方跳过该图，不写入坏引用）。
     */
    [[nodiscard]] std::optional<ImageRef> registerImage(const QString &base64Data,
                                                        const QString &mimeType);
    /**
     * 按 id 反解字节（LRU 命中即刷新访问序；未命中/已逐出 → nullopt）。
     * 返回的 bytes 是缓存内字节的隐式共享副本（写时复制），调用方可在锁外安全解码。
     */
    [[nodiscard]] std::optional<ImageBytes> resolve(const QString &id) const;
    /** 当前条目数 / 总字节（测试与诊断；加锁读）。 */
    [[nodiscard]] std::size_t count() const;
    [[nodiscard]] qint64 totalBytes() const;
    /** 测试：清空全部条目。 */
    void clear();

    /**
     * 行快照引用数组 ⇄ JSON（同 metaJson 的 compactJson 惯例）。refsToJson 空数组
     * 返回空串（行不写无意义 "[]"，与 quotesJson 空即不写一致）。
     */
    [[nodiscard]] static QString refsToJson(const QVariantList &refs);
    [[nodiscard]] static QVariantList refsFromJson(const QString &json);

private:
    struct Entry {
        QByteArray bytes;
        QString mimeType;
        int width = 0;
        int height = 0;
        std::list<QString>::iterator lruIt;  // 访问序链表位置（front = 最近）
    };
    // 以下两者均要求已持 m_mutex。
    [[nodiscard]] std::optional<ImageRef> findLocked(const std::string &key) const;
    void evictIfNeeded(qint64 incomingBytes);

    mutable QMutex m_mutex;
    std::unordered_map<std::string, Entry> m_index;
    mutable std::list<QString> m_lru;  // front = 最近访问；逐出取 back（resolve 只刷访问序）
    qint64 m_totalBytes = 0;
};

/** 进程级装载实例（内部互斥，任意线程可调；TranscriptStore 单例内使用）。 */
ImageCache &transcriptImageCache();

}  // namespace steer::thinking
