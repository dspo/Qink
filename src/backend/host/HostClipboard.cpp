#include "host/HostClipboard.h"

#include <QClipboard>
#include <QGuiApplication>

#include "boundary/qt_ownership.h"

QObject *HostClipboard::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<HostClipboard>();
}

HostClipboard::HostClipboard(QObject *parent) : QObject(parent) {}

void HostClipboard::setText(const QString &text) {
    if (QClipboard *clipboard = QGuiApplication::clipboard())
        clipboard->setText(text, QClipboard::Clipboard);
}
