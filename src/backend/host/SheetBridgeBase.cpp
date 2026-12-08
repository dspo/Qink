#include "host/SheetBridgeBase.h"

namespace steer::host {

SheetBridgeBase::SheetBridgeBase(QObject *parent)
    : QObject(parent)
{
}

// 等值不重发：QWebChannel 属性写每条一次 IPC，省无谓往返（原 PiSessionBridge /
// CodespaceBridge 同款 setter 语义，上移基类后逐字保持）
void SheetBridgeBase::setDark(bool dark)
{
    if (m_dark == dark)
        return;
    m_dark = dark;
    emit darkChanged();
}

void SheetBridgeBase::setTitle(const QString &title)
{
    if (m_title == title)
        return;
    m_title = title;
    emit titleChanged();
}

} // namespace steer::host