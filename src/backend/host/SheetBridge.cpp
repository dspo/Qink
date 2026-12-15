#include "host/SheetBridge.h"

namespace steer::host {

SheetBridge::SheetBridge(QObject *parent)
    : QObject(parent)
{
}

// 等值不重发：QWebChannel 属性写每条一次 IPC，省无谓往返（原 Pi 会话桥 /
// CodespaceBridge 两座 archetype 桥的 setter 语义，上移后逐字保持）
void SheetBridge::setDark(bool dark)
{
    if (m_dark == dark)
        return;
    m_dark = dark;
    emit darkChanged();
}

void SheetBridge::setTitle(const QString &title)
{
    if (m_title == title)
        return;
    m_title = title;
    emit titleChanged();
}

void SheetBridge::setAttached(bool attached)
{
    if (m_attached == attached)
        return;
    m_attached = attached;
    emit attachedChanged();
}

void SheetBridge::setPageState(const QString &pageState)
{
    if (m_pageState == pageState)
        return;
    m_pageState = pageState;
    emit pageStateChanged();
}

void SheetBridge::attach()
{
    setAttached(true);
}

void SheetBridge::notice(const QString &name, const QVariantMap &data)
{
    emit noticed(name, data);
}

} // namespace steer::host
