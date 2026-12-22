#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>

class QQmlEngine;
class QJSEngine;

// Legacy compatibility bridge for Text.MarkdownText call sites (QuickIdea):
// escapes raw inline HTML tags that Qt 6.12's Markdown importer would swallow.
// New streaming Markdown uses StreamDown AST->RichText HTML instead; only this
// scanner remains from the old MarkdownSplit singleton.
class MarkdownCompat : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit MarkdownCompat(QObject *parent = nullptr);

    Q_INVOKABLE QString escapeHtmlTags(const QString &markdown) const;
};
