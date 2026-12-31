#include "ImageAttachment.h"

#include <QBuffer>
#include <QByteArray>
#include <QClipboard>
#include <QFile>
#include <QFileInfo>
#include <QFutureWatcher>
#include <QGuiApplication>
#include <QImageWriter>
#include <QMimeData>
#include <QPainter>
#include <QRegularExpression>
#include <QSize>
#include <QStringList>
#include <QUrl>
#include <QtConcurrent/QtConcurrentRun>
#include <algorithm>
#include <array>
#include <ranges>
#include <string_view>

#include "boundary/qt_ownership.h"

namespace steer::piano {
namespace {

// 支持的输入格式表（文档性常量；mimeOfSuffix 是其唯一真源，两者同步维护）：
// image/png|jpeg|webp|gif|bmp。SVG 不在其中。常量表用 const char* 数组（无静态初始化
// 分配、不抛）。
constexpr std::array<const char *, 2> kSvgSuffixes{"svg", "svgz"};

QString mimeOfSuffix(const QString &suffix) {
    const QString s = suffix.toLower();
    if (s == QLatin1String("png")) return QStringLiteral("image/png");
    if (s == QLatin1String("jpg") || s == QLatin1String("jpeg"))
        return QStringLiteral("image/jpeg");
    if (s == QLatin1String("webp")) return QStringLiteral("image/webp");
    if (s == QLatin1String("gif")) return QStringLiteral("image/gif");
    if (s == QLatin1String("bmp")) return QStringLiteral("image/bmp");
    return QString();
}

bool isSvgSuffix(const QString &suffix) {
    const QString lower = suffix.toLower();
    return std::ranges::find(kSvgSuffixes, lower) != kSvgSuffixes.end();
}

// 文本「表格证据」：制表符分隔，或 ≥2 行且各行列数一致的多空格对齐形态。
bool looksLikeTableText(const QString &text) {
    if (text.contains(QLatin1Char('\t'))) return true;
    const QStringList lines = text.split(QLatin1Char('\n'), Qt::SkipEmptyParts);
    if (lines.size() < 2) return false;
    int columns = -1;
    for (const QString &line : lines) {
        const QStringList cells =
            line.split(QRegularExpression(QStringLiteral("\\s{2,}")), Qt::SkipEmptyParts);
        const int cellCount = static_cast<int>(cells.size());
        if (columns < 0)
            columns = cellCount;
        else if (cellCount != columns)
            return false;
    }
    return columns >= 2;
}

bool canWriteFormat(const char *format) {
    return QImageWriter::supportedImageFormats().contains(QByteArray(format));
}

bool encodeToBytes(const QImage &image, const char *format, int quality, QByteArray *out) {
    QBuffer buffer(out);
    if (!buffer.open(QIODevice::WriteOnly)) return false;
    QImageWriter writer(&buffer, format);
    if (quality >= 0) writer.setQuality(quality);
    return writer.write(image);
}

// 带 alpha 的图铺白底（JPEG 无 alpha 通道）。
QImage flattenOnWhite(const QImage &image) {
    if (!image.hasAlphaChannel()) return image;
    QImage flat(image.size(), QImage::Format_RGB32);
    flat.fill(Qt::white);
    QPainter painter(&flat);
    painter.drawImage(0, 0, image);
    painter.end();
    return flat;
}

// 缩略图：等比缩到长边 ≤ kThumbEdge 的 JPEG（附件条只碰小图，不把原图 base64 塞进 Image）。
QByteArray encodeThumb(const QImage &image) {
    QImage thumb = image.scaled(ImageAttachment::kThumbEdge, ImageAttachment::kThumbEdge,
                                Qt::KeepAspectRatio, Qt::SmoothTransformation);
    QByteArray bytes;
    if (!encodeToBytes(flattenOnWhite(thumb), "jpeg", 80, &bytes)) return {};
    return bytes;
}

QVariantMap failure(const char *error) {
    QVariantMap fail;
    fail.insert(QStringLiteral("ok"), false);
    fail.insert(QStringLiteral("error"), QString::fromLatin1(error));
    return fail;
}

/**
 * 纯函数归一化（worker 线程跑；不触达 this、不读剪贴板）。
 * 返回 {ok:true, image:{...}, thumb} 或 {ok:false, error}。
 */
QVariantMap normalize(const QImage &input, const QString &mime, const QByteArray &originalBytes) {
    if (input.isNull()) return failure(ImageAttachment::kErrDecodeFailed);
    const int longEdge = std::max(input.width(), input.height());
    const bool needsScale = longEdge > ImageAttachment::kMaxEdge;
    const bool passthrough = !needsScale && !originalBytes.isEmpty() &&
                             originalBytes.size() <= ImageAttachment::kPassthroughMaxBytes;

    QByteArray bytes;
    QString outMime;
    QSize outSize = input.size();
    if (passthrough) {
        bytes = originalBytes;  // 直通：原字节原 mime
        outMime = mime;
    } else {
        QImage image = input;
        if (needsScale) {
            image = image.scaled(ImageAttachment::kMaxEdge, ImageAttachment::kMaxEdge,
                                 Qt::KeepAspectRatio, Qt::SmoothTransformation);
        }
        outSize = image.size();
        // PNG 输入保持 PNG（无损，保 alpha）；WebP 可写则保 WebP；其余编 JPEG q0.85。
        const bool isPng = mime == QLatin1String("image/png");
        const bool isWebp = mime == QLatin1String("image/webp") && canWriteFormat("webp");
        const char *fmt = isPng ? "png" : (isWebp ? "webp" : "jpeg");
        if (std::string_view(fmt) == "jpeg") image = flattenOnWhite(image);
        if (!encodeToBytes(image, fmt, isPng ? -1 : 85, &bytes))
            return failure(ImageAttachment::kErrDecodeFailed);
        outMime = isPng ? QStringLiteral("image/png")
                        : (isWebp ? QStringLiteral("image/webp") : QStringLiteral("image/jpeg"));
    }
    if (bytes.size() > ImageAttachment::kMaxResultBytes)
        return failure(ImageAttachment::kErrTooLarge);

    QVariantMap image;
    image.insert(QStringLiteral("type"), QStringLiteral("image"));
    image.insert(QStringLiteral("data"), QString::fromLatin1(bytes.toBase64()));
    image.insert(QStringLiteral("mimeType"), outMime);
    image.insert(QStringLiteral("width"), outSize.width());
    image.insert(QStringLiteral("height"), outSize.height());
    image.insert(QStringLiteral("byteLength"), static_cast<qlonglong>(bytes.size()));
    QVariantMap out;
    out.insert(QStringLiteral("ok"), true);
    out.insert(QStringLiteral("image"), image);
    out.insert(QStringLiteral("thumb"), QString::fromLatin1(encodeThumb(input).toBase64()));
    return out;
}

QVariantMap placeholder(int seq) {
    QVariantMap item;
    item.insert(QStringLiteral("type"), QStringLiteral("image"));
    item.insert(QStringLiteral("data"), QString());
    item.insert(QStringLiteral("mimeType"), QString());
    item.insert(QStringLiteral("width"), 0);
    item.insert(QStringLiteral("height"), 0);
    item.insert(QStringLiteral("byteLength"), 0);
    item.insert(QStringLiteral("thumb"), QString());
    item.insert(QStringLiteral("thumbMime"), QStringLiteral("image/jpeg"));
    item.insert(QStringLiteral("state"), QString::fromLatin1(ImageAttachment::kStatePreparing));
    item.insert(QStringLiteral("_seq"), seq);
    return item;
}

}  // namespace

ImageAttachment::ImageAttachment(QObject *parent) : QObject(parent) {}

QString ImageAttachment::arbitratePaste() const {
    const QMimeData *mime = QGuiApplication::clipboard()->mimeData();
    if (mime == nullptr) return QStringLiteral("none");
    // 规则②：表格文本优先按文本
    if (mime->hasHtml() && mime->html().contains(QLatin1String("<table"), Qt::CaseInsensitive))
        return QStringLiteral("text");
    if (mime->hasText() && looksLikeTableText(mime->text())) return QStringLiteral("text");
    if (mime->hasImage()) return QStringLiteral("image");
    // Finder 复制文件：urls 指向本地图片（只认首个支持格式 / SVG 的本地文件）
    if (mime->hasUrls()) {
        for (const QUrl &url : mime->urls()) {
            if (!url.isLocalFile()) continue;
            const QString suffix = QFileInfo(url.toLocalFile()).suffix();
            if (isSvgSuffix(suffix) || !mimeOfSuffix(suffix).isEmpty())
                return QStringLiteral("image");
        }
    }
    return QStringLiteral("none");
}

bool ImageAttachment::addFromClipboard() {
    const QMimeData *mime = QGuiApplication::clipboard()->mimeData();
    if (mime == nullptr || m_images.size() >= kMaxAttachments) return false;
    if (mime->hasImage()) {
        return addImage(qvariant_cast<QImage>(mime->imageData()));
    }
    if (mime->hasUrls()) {
        for (const QUrl &url : mime->urls()) {
            if (!url.isLocalFile()) continue;
            const QString path = url.toLocalFile();
            const QString suffix = QFileInfo(path).suffix();
            if (isSvgSuffix(suffix)) {
                addFailed(kErrUnsupported);
                return true;
            }
            const QString mimeName = mimeOfSuffix(suffix);
            if (mimeName.isEmpty()) continue;
            QFile file(path);
            if (!file.open(QIODevice::ReadOnly)) {
                addFailed(kErrReadFailed);
                return true;
            }
            const QByteArray bytes = file.readAll();
            file.close();
            const int seq = beginPlaceholder();
            auto *watcher = steer::boundary::qt::createQt<QFutureWatcher<QVariantMap>>(this);
            connect(watcher, &QFutureWatcher<QVariantMap>::finished, this, [this, watcher, seq] {
                replaceBySeq(seq, watcher->result());
                watcher->deleteLater();
            });
            watcher->setFuture(QtConcurrent::run([bytes, mimeName]() -> QVariantMap {
                QImage decoded;
                if (!decoded.loadFromData(bytes)) return failure(ImageAttachment::kErrDecodeFailed);
                return normalize(decoded, mimeName, bytes);
            }));
            return true;
        }
    }
    return false;
}

bool ImageAttachment::addFromPath(const QString &path) {
    if (path.isEmpty() || m_images.size() >= kMaxAttachments) return false;
    const QString suffix = QFileInfo(path).suffix();
    if (isSvgSuffix(suffix)) {
        addFailed(kErrUnsupported);
        return true;
    }
    const QString mimeName = mimeOfSuffix(suffix);
    if (mimeName.isEmpty()) return false;
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        addFailed(kErrReadFailed);
        return true;
    }
    const QByteArray bytes = file.readAll();
    file.close();
    const int seq = beginPlaceholder();
    auto *watcher = steer::boundary::qt::createQt<QFutureWatcher<QVariantMap>>(this);
    connect(watcher, &QFutureWatcher<QVariantMap>::finished, this, [this, watcher, seq] {
        replaceBySeq(seq, watcher->result());
        watcher->deleteLater();
    });
    watcher->setFuture(QtConcurrent::run([bytes, mimeName]() -> QVariantMap {
        QImage decoded;
        if (!decoded.loadFromData(bytes)) return failure(ImageAttachment::kErrDecodeFailed);
        return normalize(decoded, mimeName, bytes);
    }));
    return true;
}

bool ImageAttachment::addImage(const QImage &image) {
    if (image.isNull() || m_images.size() >= kMaxAttachments) return false;
    // 剪贴板图无原字节可直通：按解码后 QImage 重编（带 alpha 视为 PNG 口径保 alpha；否则 JPEG）
    const QString mime =
        image.hasAlphaChannel() ? QStringLiteral("image/png") : QStringLiteral("image/jpeg");
    const int seq = beginPlaceholder();
    auto *watcher = steer::boundary::qt::createQt<QFutureWatcher<QVariantMap>>(this);
    connect(watcher, &QFutureWatcher<QVariantMap>::finished, this, [this, watcher, seq] {
        replaceBySeq(seq, watcher->result());
        watcher->deleteLater();
    });
    watcher->setFuture(QtConcurrent::run(
        [image, mime]() -> QVariantMap { return normalize(image, mime, QByteArray()); }));
    return true;
}

void ImageAttachment::remove(int index) {
    if (index < 0 || index >= m_images.size()) return;
    m_images.removeAt(index);
    emit imagesChanged();
}

void ImageAttachment::retry(int index) {
    if (index < 0 || index >= m_images.size()) return;
    // 重试取当前剪贴板图（失败条目原位重做；剪贴板已无图 → 标 unsupported）
    const QMimeData *mime = QGuiApplication::clipboard()->mimeData();
    const bool hasImage = mime != nullptr && (mime->hasImage() || mime->hasUrls());
    if (!hasImage) {
        QVariantMap item = m_images.at(index).toMap();
        item.insert(QStringLiteral("state"), QString::fromLatin1(kStateFailed));
        item.insert(QStringLiteral("error"), QString::fromLatin1(kErrUnsupported));
        m_images[index] = item;
        emit imagesChanged();
        return;
    }
    m_images.removeAt(index);
    if (!addFromClipboard()) addFailed(kErrUnsupported);
    // addFromClipboard 追加到尾部：与原 index 不同时搬回原位，保持用户看到的顺序
    if (!m_images.empty()) {
        const QVariantMap moved = m_images.last().toMap();
        if (index < m_images.size() - 1) {
            m_images.removeLast();
            m_images.insert(index, moved);
        }
    }
    emit imagesChanged();
}

void ImageAttachment::clear() {
    if (m_images.isEmpty()) return;
    m_images.clear();
    emit imagesChanged();
}

bool ImageAttachment::restoreWireImages(const QVariantList &images) {
    bool added = false;
    for (const QVariant &entry : images) {
        if (m_images.size() >= kMaxAttachments) break;
        const QVariantMap wire = entry.toMap();
        QString data = wire.value(QStringLiteral("dataBase64")).toString();
        if (data.isEmpty()) data = wire.value(QStringLiteral("data")).toString();
        if (data.isEmpty()) continue;
        const QByteArray bytes = QByteArray::fromBase64(data.toLatin1());
        QImage decoded;
        if (!decoded.loadFromData(bytes)) continue;
        QString mime = wire.value(QStringLiteral("mimeType")).toString();
        if (mime.isEmpty()) mime = QStringLiteral("image/png");
        QVariantMap item;
        item.insert(QStringLiteral("type"), QStringLiteral("image"));
        item.insert(QStringLiteral("data"), QString::fromLatin1(bytes.toBase64()));
        item.insert(QStringLiteral("mimeType"), mime);
        item.insert(QStringLiteral("width"), decoded.width());
        item.insert(QStringLiteral("height"), decoded.height());
        item.insert(QStringLiteral("byteLength"), static_cast<qlonglong>(bytes.size()));
        item.insert(QStringLiteral("thumb"), QString::fromLatin1(encodeThumb(decoded).toBase64()));
        item.insert(QStringLiteral("thumbMime"), QStringLiteral("image/jpeg"));
        item.insert(QStringLiteral("state"), QString::fromLatin1(kStateReady));
        m_images.append(item);
        added = true;
    }
    if (added) emit imagesChanged();
    return added;
}

QVariantList ImageAttachment::readyWireImages() const {
    QVariantList out;
    for (const QVariant &entry : m_images) {
        const QVariantMap item = entry.toMap();
        if (item.value(QStringLiteral("state")).toString() != QLatin1String(kStateReady)) continue;
        QVariantMap wire;
        wire.insert(QStringLiteral("type"), QStringLiteral("image"));
        wire.insert(QStringLiteral("data"), item.value(QStringLiteral("data")));
        wire.insert(QStringLiteral("mimeType"), item.value(QStringLiteral("mimeType")));
        out.append(wire);
    }
    return out;
}

QString ImageAttachment::blockingState() const {
    bool hasFailed = false;
    for (const QVariant &entry : m_images) {
        const QString state = entry.toMap().value(QStringLiteral("state")).toString();
        if (state == QLatin1String(kStatePreparing)) return QString::fromLatin1(kStatePreparing);
        if (state == QLatin1String(kStateFailed)) hasFailed = true;
    }
    return hasFailed ? QString::fromLatin1(kStateFailed) : QString();
}

int ImageAttachment::beginPlaceholder() {
    m_images.append(placeholder(++m_seq));
    emit imagesChanged();
    return m_seq;
}

void ImageAttachment::addFailed(const char *error) {
    QVariantMap item = placeholder(++m_seq);
    item.insert(QStringLiteral("state"), QString::fromLatin1(kStateFailed));
    item.insert(QStringLiteral("error"), QString::fromLatin1(error));
    m_images.append(item);
    emit imagesChanged();
}

int ImageAttachment::indexOfSeq(int requestId) const {
    for (int i = 0; i < m_images.size(); ++i) {
        if (m_images.at(i).toMap().value(QStringLiteral("_seq")).toInt() == requestId) return i;
    }
    return -1;
}

void ImageAttachment::replaceBySeq(int requestId, const QVariantMap &result) {
    const int index = indexOfSeq(requestId);
    if (index < 0) return;  // 已移除 / 已清空：丢弃迟到结果
    QVariantMap item = m_images.at(index).toMap();
    if (!result.value(QStringLiteral("ok")).toBool()) {
        item.insert(QStringLiteral("state"), QString::fromLatin1(kStateFailed));
        item.insert(QStringLiteral("error"), result.value(QStringLiteral("error")).toString());
    } else {
        const QVariantMap image = result.value(QStringLiteral("image")).toMap();
        for (auto it = image.constBegin(); it != image.constEnd(); ++it)
            item.insert(it.key(), it.value());
        item.insert(QStringLiteral("thumb"), result.value(QStringLiteral("thumb")).toString());
        item.insert(QStringLiteral("thumbMime"), QStringLiteral("image/jpeg"));
        item.insert(QStringLiteral("state"), QString::fromLatin1(kStateReady));
    }
    m_images[index] = item;
    emit imagesChanged();
}

}  // namespace steer::piano
