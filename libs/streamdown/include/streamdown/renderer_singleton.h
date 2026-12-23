#pragma once

#include <QtQml/qqmlregistration.h>

#include <QJSEngine>
#include <QObject>
#include <QQmlEngine>
#include <QString>

// Stateless QML singleton: Markdown source → Qt rich text HTML through the
// StreamDown core renderer (renderMarkdownToRichText). Holds no model and no
// document state, so it is the right entry for static rich text (hover popups,
// Markdown preview cells): every input is an explicit argument, which lets a
// QML binding such as
//   text: StreamRenderer.renderHtml(md, breaks, allowRemoteImages)
// depend on all three inputs and re-render when any of them changes.
namespace streamdown {

class StreamRenderer : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit StreamRenderer(QObject *parent = nullptr);

    // breaks: soft line breaks render as <br/> instead of a space (GFM
    // "breaks"); allowRemoteImages: http(s) inline images render as <img>
    // instead of their alt text. Raw HTML in the source is escaped as literal
    // text; link schemes are restricted to the renderer's default allowlist.
    Q_INVOKABLE [[nodiscard]] QString renderHtml(const QString &markdown, bool breaks,
                                                 bool allowRemoteImages) const;
};

}  // namespace streamdown
