#include "ImageCache.h"

#include <QCryptographicHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonValue>
#include <QMutexLocker>
#include <algorithm>

namespace steer::thinking {
namespace {

// 引用 id 前缀（行快照 imagesJson 元素以 "img:" 起头；QML image:// provider 段二按此解析）。
constexpr auto kIdPrefix = "img:";

/**
 * 最小图片头部尺寸探测（只读签名字节与尺寸字段，不解码像素；越界即 0）。
 *   PNG  : IHDR（偏移 16/20，big-endian u32）
 *   GIF  : 逻辑屏幕描述符（偏移 6/8，little-endian u16）
 *   WebP : RIFF容器——VP8（简单有损）/ VP8L（有损）/ VP8X（扩展）三种 FourCC 各自取宽高
 *   BMP  : BITMAPINFOHEADER 起 40 字节里的宽高（little-endian i32，高可负=自下而上）
 *   JPEG : 扫 SOF0..SOF15 段（跳过 SOS 后的数据段），取高/宽各 u16 big-endian
 * 不认识的格式 → {0,0}（引用仍登记，QML 侧按未知尺寸排版）。
 */
struct Size {
    int width = 0;
    int height = 0;
};

// 字节读取：QByteArray::at 自带边界检查，static_cast<unsigned char> 去 char 符号位——
// 不做指针算术 / reinterpret（C++23 Minus：转换收口 boundary，业务层用安全访问器）。
quint8 byteAt(const QByteArray &b, int at) {
    return at >= 0 && at < b.size() ? static_cast<quint8>(b.at(at)) : 0;
}

bool inRange(const QByteArray &b, int at, int n) { return at >= 0 && n >= 0 && at + n <= b.size(); }

quint32 readBE32(const QByteArray &b, int at) {
    if (!inRange(b, at, 4)) return 0;
    return (static_cast<quint32>(byteAt(b, at)) << 24) |
           (static_cast<quint32>(byteAt(b, at + 1)) << 16) |
           (static_cast<quint32>(byteAt(b, at + 2)) << 8) | static_cast<quint32>(byteAt(b, at + 3));
}

quint32 readLE32(const QByteArray &b, int at) {
    if (!inRange(b, at, 4)) return 0;
    return static_cast<quint32>(byteAt(b, at)) | (static_cast<quint32>(byteAt(b, at + 1)) << 8) |
           (static_cast<quint32>(byteAt(b, at + 2)) << 16) |
           (static_cast<quint32>(byteAt(b, at + 3)) << 24);
}

quint16 readBE16(const QByteArray &b, int at) {
    if (!inRange(b, at, 2)) return 0;
    return static_cast<quint16>((byteAt(b, at) << 8) | byteAt(b, at + 1));
}

quint16 readLE16(const QByteArray &b, int at) {
    if (!inRange(b, at, 2)) return 0;
    return static_cast<quint16>(byteAt(b, at) | (byteAt(b, at + 1) << 8));
}

bool startsWith(const QByteArray &b, const char *sig, int at) {
    const int n = static_cast<int>(std::char_traits<char>::length(sig));
    if (!inRange(b, at, n)) return false;
    for (int i = 0; i < n; ++i)
        if (static_cast<unsigned char>(b.at(at + i)) != static_cast<unsigned char>(sig[i]))
            return false;
    return true;
}

Size probeSize(const QByteArray &b) {
    // PNG：8 字节签名 + IHDR
    if (startsWith(b, "\x89PNG\r\n\x1a\n", 0) && startsWith(b, "IHDR", 12)) {
        return {static_cast<int>(readBE32(b, 16)), static_cast<int>(readBE32(b, 20))};
    }
    // GIF87a / GIF89a
    if (startsWith(b, "GIF8", 0)) {
        return {static_cast<int>(readLE16(b, 6)), static_cast<int>(readLE16(b, 8))};
    }
    // WebP：RIFF....WEBP + FourCC
    if (startsWith(b, "RIFF", 0) && startsWith(b, "WEBP", 8)) {
        if (startsWith(b, "VP8X", 12)) {
            // 24 位宽高（减 1），位于偏移 24..29：RIFF(12) + VP8X 块头(4) + flags(4) 在前，
            // 截断头上 b.at 越界不崩但会算出假尺寸——与 VP8L / VP8 分支同样显式检查
            if (b.size() < 30) return {};
            const int w = (static_cast<unsigned char>(b.at(24)) |
                           (static_cast<unsigned char>(b.at(25)) << 8) |
                           (static_cast<unsigned char>(b.at(26)) << 16)) +
                          1;
            const int h = (static_cast<unsigned char>(b.at(27)) |
                           (static_cast<unsigned char>(b.at(28)) << 8) |
                           (static_cast<unsigned char>(b.at(29)) << 16)) +
                          1;
            return {w, h};
        }
        if (startsWith(b, "VP8L", 12)) {
            // 14 位宽高（减 1），交叉存放在 4 字节里
            if (b.size() < 25) return {};
            const quint32 bits = readLE32(b, 21);
            return {(static_cast<int>(bits & 0x3FFFu)) + 1,
                    (static_cast<int>((bits >> 14) & 0x3FFFu)) + 1};
        }
        if (startsWith(b, "VP8 ", 12)) {
            // 帧头：3 字节起始码 0x9d 0x01 0x2a 后各 14 位宽高（little-endian）
            if (b.size() < 30) return {};
            const quint16 w = readLE16(b, 26) & 0x3FFFu;
            const quint16 h = readLE16(b, 28) & 0x3FFFu;
            return {static_cast<int>(w), static_cast<int>(h)};
        }
        return {};
    }
    // BMP：'BM' + 偏移 18 宽 / 22 高（i32 LE）
    if (startsWith(b, "BM", 0)) {
        const auto w = static_cast<qint32>(readLE32(b, 18));
        const auto h = static_cast<qint32>(readLE32(b, 22));
        return {std::abs(w), std::abs(h)};
    }
    // JPEG：FF D8 起扫段
    if (startsWith(b, "\xFF\xD8", 0)) {
        int i = 2;
        while (i + 4 <= b.size()) {
            if (static_cast<unsigned char>(b.at(i)) != 0xFF) {
                i++;
                continue;
            }
            const int marker = static_cast<unsigned char>(b.at(i + 1));
            if (marker == 0xD8 || marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
                i += 2;  // 无长度字段的重启/填充标记
                continue;
            }
            if (i + 4 > b.size()) break;
            const int len = static_cast<int>(readBE16(b, i + 2));
            if (marker >= 0xC0 && marker <= 0xCF && marker != 0xC4 && marker != 0xC8 &&
                marker != 0xCC) {
                // SOF0..SOF15（去 C4/DHT、C8/JPG、CC/DAC）：高(偏 5) 宽(偏 7)
                return {static_cast<int>(readBE16(b, i + 7)), static_cast<int>(readBE16(b, i + 5))};
            }
            if (marker == 0xDA) break;  // SOS 之后是熵编码数据，不再有帧头
            if (len < 2) break;
            i += 2 + len;
        }
    }
    return {};
}

QVariantMap refToMap(const ImageRef &ref) {
    return QVariantMap{
        {"id", ref.id},         {"mimeType", ref.mimeType},     {"width", ref.width},
        {"height", ref.height}, {"byteLength", ref.byteLength},
    };
}

std::optional<ImageRef> refFromMap(const QVariantMap &m) {
    ImageRef ref;
    ref.id = m.value("id").toString();
    if (!ref.id.startsWith(QLatin1String(kIdPrefix))) return std::nullopt;
    ref.mimeType = m.value("mimeType").toString();
    ref.width = m.value("width").toInt();
    ref.height = m.value("height").toInt();
    ref.byteLength = m.value("byteLength").toLongLong();
    return ref;
}

}  // namespace

std::optional<ImageRef> ImageCache::registerImage(const QString &base64Data,
                                                  const QString &mimeType) {
    // 重活全部在锁外：base64 解码 + 两次 SHA-256 + 头部探测只依赖入参。
    const QByteArray bytes =
        QByteArray::fromBase64(base64Data.toUtf8(), QByteArray::AbortOnBase64DecodingErrors);
    if (bytes.isEmpty()) return std::nullopt;
    // 去重键：内容哈希 + mimeType（同图不同 mime 视为两条——wire media_type 不同）。
    // id = 对「mime:sha256(bytes)」再哈希，与索引键 1:1（resolve O(1)）。
    const QByteArray contentDigest =
        QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex();
    const QByteArray idDigest = QCryptographicHash::hash(
        (mimeType + QLatin1Char(':') + QString::fromLatin1(contentDigest)).toUtf8(),
        QCryptographicHash::Sha256);
    const QString id = QString::fromLatin1(kIdPrefix) + QString::fromLatin1(idDigest.toHex());
    const std::string key = id.toStdString();
    const Size size = probeSize(bytes);
    QMutexLocker lock(&m_mutex);
    if (auto hit = findLocked(key)) return hit;
    evictIfNeeded(static_cast<qint64>(bytes.size()));
    Entry entry{bytes, mimeType, size.width, size.height, {}};
    const auto inserted = m_index.emplace(key, std::move(entry));
    m_lru.push_front(id);
    inserted.first->second.lruIt = m_lru.begin();
    m_totalBytes += static_cast<qint64>(bytes.size());
    return ImageRef{id, mimeType, size.width, size.height, static_cast<qint64>(bytes.size())};
}

std::optional<ImageRef> ImageCache::findLocked(const std::string &key) const {
    const auto it = m_index.find(key);
    if (it == m_index.end()) return std::nullopt;
    // 命中：刷新 LRU（移到 front）
    m_lru.splice(m_lru.begin(), m_lru, it->second.lruIt);
    return ImageRef{QString::fromStdString(it->first), it->second.mimeType, it->second.width,
                    it->second.height, static_cast<qint64>(it->second.bytes.size())};
}

void ImageCache::evictIfNeeded(qint64 incomingBytes) {
    while (!m_lru.empty() &&
           (m_index.size() >= kMaxEntries || m_totalBytes + incomingBytes > kMaxBytes)) {
        const QString victim = m_lru.back();
        const auto it = m_index.find(victim.toStdString());
        if (it == m_index.end()) {
            m_lru.pop_back();  // 孤儿链表节点（不应出现；防御性清理）
            continue;
        }
        m_totalBytes -= static_cast<qint64>(it->second.bytes.size());
        m_index.erase(it);
        m_lru.pop_back();
    }
}

std::optional<ImageBytes> ImageCache::resolve(const QString &id) const {
    QMutexLocker lock(&m_mutex);
    const auto it = m_index.find(id.toStdString());
    if (it == m_index.end()) return std::nullopt;
    // const 语义下的 LRU 刷新：链表只是访问序簿记（m_lru 声明 mutable），不改字节内容
    m_lru.splice(m_lru.begin(), m_lru, it->second.lruIt);
    return ImageBytes{it->second.bytes, it->second.mimeType};
}

std::size_t ImageCache::count() const {
    QMutexLocker lock(&m_mutex);
    return m_index.size();
}

qint64 ImageCache::totalBytes() const {
    QMutexLocker lock(&m_mutex);
    return m_totalBytes;
}

void ImageCache::clear() {
    QMutexLocker lock(&m_mutex);
    m_index.clear();
    m_lru.clear();
    m_totalBytes = 0;
}

QString ImageCache::refsToJson(const QVariantList &refs) {
    if (refs.isEmpty()) return QString();
    QJsonArray arr;
    for (const QVariant &r : refs) {
        const QVariantMap m = r.toMap();
        arr.append(QJsonObject{{"id", m.value("id").toString()},
                               {"mimeType", m.value("mimeType").toString()},
                               {"width", m.value("width").toInt()},
                               {"height", m.value("height").toInt()},
                               {"byteLength", m.value("byteLength").toLongLong()}});
    }
    return QString::fromUtf8(QJsonDocument(arr).toJson(QJsonDocument::Compact));
}

QVariantList ImageCache::refsFromJson(const QString &json) {
    QVariantList out;
    if (json.isEmpty()) return out;
    const QJsonDocument doc = QJsonDocument::fromJson(json.toUtf8());
    if (!doc.isArray()) return out;
    for (const auto &v : doc.array()) {
        if (!v.isObject()) continue;
        if (auto ref = refFromMap(v.toObject().toVariantMap())) out.append(refToMap(*ref));
    }
    return out;
}

ImageCache &transcriptImageCache() {
    static ImageCache cache;  // 进程级；内部互斥，任意线程可调
    return cache;
}

}  // namespace steer::thinking
