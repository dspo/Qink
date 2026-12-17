#include "host/DockBadge.h"
#include "boundary/qt_ownership.h"

#if defined(Q_OS_MACOS)
// 本文件在 APPLE 下以 Obj-C++ 编译（CMake 段置 -x objective-c++，照
// NativeFolderPicker / SystemNotifier 先例）
#import <AppKit/AppKit.h>
#endif

namespace steer::host {

namespace {

// 计数 → 徽标文本（0 清除；>99 显示「99+」；其余数字）
QString badgeLabelFor(int count)
{
    if (count <= 0)
        return QString();
    if (count > 99)
        return QStringLiteral("99+");
    return QString::number(count);
}

} // namespace

QObject *DockBadge::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine)
{
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<DockBadge>();
}

DockBadge::DockBadge(QObject *parent)
    : QObject(parent)
    , m_probe(qEnvironmentVariableIsSet("STEER_SELFTEST"))
{
}

DockBadge::~DockBadge() = default;

bool DockBadge::supported() const
{
#if defined(Q_OS_MACOS)
    return true;
#else
    return false;
#endif
}

void DockBadge::setCount(int count)
{
    // 非 macOS：无平台落地层，空操作（探针模式也不记录——与 supported=false 一致）
    if (!supported())
        return;
    const QString label = badgeLabelFor(count);
    if (m_probe) {
        // 与生产同值去重同口径：label 不变不重复记（免得 updateStatusCounts 高频
        // 触发把探针记录撑爆）
        if (label == m_lastLabel)
            return;
        m_lastLabel = label;
        QVariantMap record;
        record.insert(QStringLiteral("action"), QStringLiteral("setCount"));
        record.insert(QStringLiteral("count"), count);
        record.insert(QStringLiteral("label"), label);
        appendRecord(record);
        return;
    }
#if defined(Q_OS_MACOS)
    // 同值不重复写（label 空串 = 已清除）；首次值为空且 label 为空时本来无事可做
    if (label == m_lastLabel)
        return;
    m_lastLabel = label;
    @autoreleasepool {
        NSDockTile *tile = [[NSApplication sharedApplication] dockTile];
        tile.badgeLabel = label.isEmpty() ? nil : label.toNSString();
    }
#else
    Q_UNUSED(count)
#endif
}

QVariantList DockBadge::records() const
{
    return m_records;
}

void DockBadge::clearRecords()
{
    // 探针模式下清记录同时清「上次 label」去重态：clear 后下一次 setCount 必被
    // 记录（即便与 clear 前同值），语义直白、测试不会因去重被静默跳过
    if (m_probe)
        m_lastLabel.clear();
    if (m_records.isEmpty())
        return;
    m_records.clear();
    emit recordsChanged();
}

void DockBadge::appendRecord(const QVariantMap &record)
{
    m_records.append(record);
    emit recordsChanged();
}

} // namespace steer::host