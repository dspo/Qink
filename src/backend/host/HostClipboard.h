#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>

class QQmlEngine;
class QJSEngine;

// HostClipboard：宿主统一剪贴板写入口（QGuiApplication::clipboard()）。
// 避免依赖 QML TextEdit.copy() 在 macOS 上对 Edit 菜单/key equivalent 的隐含要求。
class HostClipboard : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit HostClipboard(QObject *parent = nullptr);

    Q_INVOKABLE void setText(const QString &text);
};
