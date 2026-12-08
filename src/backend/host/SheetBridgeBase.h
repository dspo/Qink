#pragma once

#include <QObject>
#include <QString>
#include <QtQml/qqml.h>

namespace steer::host {

// sheet 桥的公共面基类（docs/subapp-framework.md §5.3）：收窄到两座 archetype
// 桥（PiSessionBridge / CodespaceBridge）的真实重合面——只有 dark 与 title。
// 页面生命周期钩子（pageLoaded/pageUnloaded）与 uiState 不在此列：它们只属于
// 各自桥，按「仅两个实例不抽」同款纪律留在子类（§13 否 EngineLink 的理由）。
//
// QML_UNCREATABLE 须与 QML_ELEMENT 并用且带原因串（评审 spike A 实测：单独写
// QML_UNCREATABLE 时基类名根本不注册，报 "SheetBridgeBase is not a type"；
// 标准写法基类注册为不可创建，子类创建与 WebChannel 发布面不受影响）。
// ShellBridge 不继承——host API 桥无 dark/title 面，与 app 桥并列注册。
class SheetBridgeBase : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("sheet bridges are created through their concrete subclasses")

    // 外壳主题是否为深色（sheet 绑 Theme.dark）：QWebChannel 把带 NOTIFY 的属性
    // 同步给页面，页面据此切换浅色与深色。不走 WebEngine 的 colorScheme 设置——
    // 本机 Qt WebEngine 6.140 的 QML WebEngineSettings 里没有这个属性
    Q_PROPERTY(bool dark READ dark WRITE setDark NOTIFY darkChanged)
    // sheet 标题（页面 → 宿主）：页面把标题经 QWebChannel 写进来，sheet 上报给
    // 自己的 SheetHandle（docs/sheet-handle-protocol.md）。宿主不解析信纸——
    // 标题是页面主动报的元数据，盲透传纪律不破
    Q_PROPERTY(QString title READ title WRITE setTitle NOTIFY titleChanged)

public:
    explicit SheetBridgeBase(QObject *parent = nullptr);

    bool dark() const { return m_dark; }
    void setDark(bool dark);
    QString title() const { return m_title; }
    void setTitle(const QString &title);

signals:
    void darkChanged();
    void titleChanged();

private:
    bool m_dark = false;
    QString m_title;
};

} // namespace steer::host