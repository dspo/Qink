#include "TranscriptImageProvider.h"

#include "ImageCache.h"

namespace steer::thinking {

SteerAttach::SteerAttach() : QQuickImageProvider(QQuickImageProvider::Image) {}

SteerAttach::~SteerAttach() = default;

QImage SteerAttach::requestImage(const QString &id, QSize *size, const QSize &requested) {
    // 加载线程：resolve 锁内取隐式共享字节副本即解锁，解码/缩放在锁外（不阻塞主线程登记）
    const auto resolved = transcriptImageCache().resolve(id);
    if (!resolved.has_value()) {
        if (size != nullptr) *size = QSize();
        return {};
    }
    const QByteArray &bytes = resolved->bytes;
    const QString &mime = resolved->mimeType;
    QImage image = QImage::fromData(bytes, mime.isEmpty() ? nullptr : mime.toUtf8().constData());
    if (image.isNull()) {
        if (size != nullptr) *size = QSize();
        return {};
    }
    if (size != nullptr) *size = image.size();  // 回填原图尺寸
    const bool wantsScale = requested.isValid() && !requested.isEmpty();
    if (wantsScale && (image.width() > requested.width() || image.height() > requested.height())) {
        image = image.scaled(requested, Qt::KeepAspectRatio, Qt::SmoothTransformation);
    }
    return image;
}

}  // namespace steer::thinking
