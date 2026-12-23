#include "ImageViewerState.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <Qt>

#include "ImageViewerGeometry.h"
#include "boundary/qt_ownership.h"

namespace steer::thinking {

QObject *ImageViewerState::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<ImageViewerState>();
}

ImageViewerState::ImageViewerState(QObject *parent) : QObject(parent) {}

void ImageViewerState::open(const QString &rowId, int index) {
    if (rowId.isEmpty() || index < 0) return;
    m_open.insert(rowId, index);
    ++m_revision;
    emit changed();
    emit revisionChanged();
}

void ImageViewerState::setIndex(const QString &rowId, int index) {
    const auto it = m_open.find(rowId);
    if (it == m_open.end() || index < 0 || *it == index) return;
    *it = index;
    ++m_revision;
    emit changed();
    emit revisionChanged();
}

void ImageViewerState::close(const QString &rowId) {
    if (m_open.remove(rowId) > 0) {
        ++m_revision;
        emit changed();
        emit revisionChanged();
    }
}

int ImageViewerState::indexFor(const QString &rowId) const { return m_open.value(rowId, kClosed); }

void ImageViewerState::reset() {
    if (m_open.isEmpty()) return;
    m_open.clear();
    ++m_revision;
    emit changed();
    emit revisionChanged();
}

QVariantList ImageViewerState::parseImageRefs(const QString &json) {
    QVariantList out;
    if (json.isEmpty()) return out;
    const QJsonDocument doc = QJsonDocument::fromJson(json.toUtf8());
    if (!doc.isArray()) return out;
    for (const auto &v : doc.array()) {
        if (!v.isObject()) continue;
        const QJsonObject o = v.toObject();
        if (!o.value("id").toString().startsWith(QLatin1String("img:"))) continue;
        out.append(QVariantMap{
            {QStringLiteral("id"), o.value("id").toString()},
            {QStringLiteral("mimeType"), o.value("mimeType").toString()},
            {QStringLiteral("width"), o.value("width").toInt()},
            {QStringLiteral("height"), o.value("height").toInt()},
            {QStringLiteral("byteLength"), static_cast<qint64>(o.value("byteLength").toDouble())}});
    }
    return out;
}

namespace geo = steer::thinking::viewer;

double ImageViewerState::clampZoom(double zoom) { return geo::clampZoom(zoom); }

double ImageViewerState::zoomAfterWheel(double zoom, double deltaDegrees) {
    return geo::zoomAfterWheel(zoom, deltaDegrees);
}

QVariantMap ImageViewerState::zoomAt(QVariantMap state, double nextZoom, double px, double py,
                                     double baseW, double baseH, double vpW, double vpH) {
    const geo::ZoomState in{state.value("zoom").toDouble(), state.value("offsetX").toDouble(),
                            state.value("offsetY").toDouble()};
    const geo::ZoomState out = geo::zoomAt(in, nextZoom, {px, py}, {baseW, baseH}, {vpW, vpH});
    return QVariantMap{{QStringLiteral("zoom"), out.zoom},
                       {QStringLiteral("offsetX"), out.offsetX},
                       {QStringLiteral("offsetY"), out.offsetY}};
}

QVariantMap ImageViewerState::panBy(QVariantMap state, double dx, double dy, double baseW,
                                    double baseH, double vpW, double vpH) {
    const geo::ZoomState in{state.value("zoom").toDouble(), state.value("offsetX").toDouble(),
                            state.value("offsetY").toDouble()};
    const geo::ZoomState out = geo::panBy(in, {dx, dy}, {baseW, baseH}, {vpW, vpH});
    return QVariantMap{{QStringLiteral("zoom"), out.zoom},
                       {QStringLiteral("offsetX"), out.offsetX},
                       {QStringLiteral("offsetY"), out.offsetY}};
}

bool ImageViewerState::canPan(double zoom, double baseW, double baseH, double vpW, double vpH) {
    return geo::canPan(zoom, {baseW, baseH}, {vpW, vpH});
}

QString ImageViewerState::viewerKeyAction(int key, int index, int count) {
    if (key == Qt::Key_Escape) return QStringLiteral("close");
    if (key == Qt::Key_Left && index > 0) return QStringLiteral("prev");
    if (key == Qt::Key_Right && index < count - 1) return QStringLiteral("next");
    return QStringLiteral("none");
}

QVariantMap ImageViewerState::wheelZoom(QVariantMap state, int angleDeltaY, int pixelDeltaY,
                                        double x, double y, double baseW, double baseH, double vpW,
                                        double vpH) {
    const double degrees = angleDeltaY != 0 ? static_cast<double>(angleDeltaY) / 8.0
                                            : static_cast<double>(pixelDeltaY);
    const geo::ZoomState in{state.value("zoom").toDouble(), state.value("offsetX").toDouble(),
                            state.value("offsetY").toDouble()};
    if (degrees == 0 || baseW <= 0 || baseH <= 0) {
        return QVariantMap{{QStringLiteral("zoom"), in.zoom},
                           {QStringLiteral("offsetX"), in.offsetX},
                           {QStringLiteral("offsetY"), in.offsetY}};
    }
    const geo::ZoomState out = geo::zoomAt(in, geo::zoomAfterWheel(in.zoom, degrees),
                                           {x - vpW / 2, y - vpH / 2}, {baseW, baseH}, {vpW, vpH});
    return QVariantMap{{QStringLiteral("zoom"), out.zoom},
                       {QStringLiteral("offsetX"), out.offsetX},
                       {QStringLiteral("offsetY"), out.offsetY}};
}

}  // namespace steer::thinking
