#include "SheetLifecycle.h"

SheetLifecycle::SheetLifecycle(QObject *parent)
    : QObject(parent), m_forceHook(QJSValue::NullValue) {}

QString SheetLifecycle::sheetId() const { return m_sheetId; }

void SheetLifecycle::setSheetId(const QString &sheetId) {
    if (m_sheetId == sheetId) return;
    m_sheetId = sheetId;
    emit sheetIdChanged();
}

QJSValue SheetLifecycle::forceHook() const { return m_forceHook; }

void SheetLifecycle::setForceHook(const QJSValue &forceHook) {
    m_forceHook = forceHook;
    emit forceHookChanged();
}
