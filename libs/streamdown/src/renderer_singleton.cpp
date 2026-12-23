#include "renderer_singleton.h"

#include "streamdown/renderer.h"
#include "streamdown/types.h"

namespace streamdown {

QObject *StreamRenderer::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    // QML_SINGLETON 的 create 返回裸所有权指针是 Qt 契约（引擎接管释放）；
    // StreamDown 不依赖 Steer 的 qt_ownership 边界，此处直接 new。
    return new StreamRenderer();
}

StreamRenderer::StreamRenderer(QObject *parent) : QObject(parent) {}

QString StreamRenderer::renderHtml(const QString &markdown, bool breaks,
                                   bool allowRemoteImages) const {
    RenderOptions options;
    options.breaks = breaks;
    options.allowRemoteImages = allowRemoteImages;
    return renderMarkdownToRichText(markdown, options).html;
}

}  // namespace streamdown
