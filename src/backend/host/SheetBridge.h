#pragma once

#include <QObject>
#include <QString>
#include <QVariantMap>
#include <QtQml/qqml.h>

namespace steer::host {

// web sheet 的宿主集成面（docs/subapp-framework.md §5.3）：WebEngine 承载的 sheet
//（Steer/WebAppSheet.qml，hosting "web-app"）把它以 WebChannel.id "sheet" 注册给
// 页面，页面经它读外壳主题、上报标题、声明自己已接上通道，并收宿主的通知。
// 与 sidecar 无关——它是 Tauri @tauri-apps/api 里窗口主题/标题/事件那一类
//（宿主 ↔ 页面的框架级面），所以归核心不归插件（qink-plugin-shell 只管传递）；
// 应用自带的桥（CodespaceBridge）继承它，把自有面挂在同一个对象上。
// 必须 QML 可创建（QML_ELEMENT，不是单例）：QWebChannel 只能注册带 WebChannel.id
// 附加属性的对象；一个 sheet 一座桥。ShellBridge 不继承——host API 桥无
// dark/title 面，与 sheet 桥并列注册。
class SheetBridge : public QObject {
    Q_OBJECT
    QML_ELEMENT

    // 外壳主题是否为深色（sheet 绑 Theme.dark）：QWebChannel 把带 NOTIFY 的属性
    // 同步给页面，页面据此切换浅色与深色。不走 WebEngine 的 colorScheme 设置——
    // 本机 Qt WebEngine 6.140 的 QML WebEngineSettings 里没有这个属性
    Q_PROPERTY(bool dark READ dark WRITE setDark NOTIFY darkChanged)
    // sheet 标题（页面 → 宿主）：页面把标题经 QWebChannel 写进来，sheet 上报给
    // 自己的 SheetHandle（docs/sheet-handle-protocol.md）。宿主不解析信纸——
    // 标题是页面主动报的元数据，盲透传纪律不破
    Q_PROPERTY(QString title READ title WRITE setTitle NOTIFY titleChanged)
    // 页面是否已接上通道（页面 → 宿主）：页面每次加载成功、连上 WebChannel 后调
    // attach() 一次置 true；视图卸载（sheet 隐藏即卸载）时 sheet 写回 false。
    // 宿主据此判断「这座桥后面有没有活页面」——宿主 → 页面的通知只投给已连接的
    // 页面（notice 落到没有页面的桥上就是静默丢失）
    Q_PROPERTY(bool attached READ attached WRITE setAttached NOTIFY attachedChanged)
    // 页面状态备忘（页面 ↔ 宿主，不透明文本）：页面被卸载后还要接着用的东西
    //（composer 未完成的输入、失败的消息行）放这里——宿主不解析内容。槽住在这座
    // 桥里：桥随 WebAppSheet 存活、跨页面重载（隐藏即卸载只拆 WebEngineView），
    // sheet 关闭随桥销毁；只在内存，应用重启清空。页面重连后在通道初始化应答里
    // 读到现值（与 dark/title 同款属性同步）
    Q_PROPERTY(QString pageState READ pageState WRITE setPageState NOTIFY pageStateChanged)

public:
    explicit SheetBridge(QObject *parent = nullptr);

    bool dark() const { return m_dark; }
    void setDark(bool dark);
    QString title() const { return m_title; }
    void setTitle(const QString &title);
    bool attached() const { return m_attached; }
    void setAttached(bool attached);
    QString pageState() const { return m_pageState; }
    void setPageState(const QString &pageState);

    // 页面 → 宿主：页面接上通道后调一次，attached = true
    Q_INVOKABLE void attach();

    // 宿主 → 页面的通知：name 是框架级词汇（宿主定，如 steer.attention、
    // steer.jumpToPending），data 不透明原样投递。实现就是发 noticed(name, data)
    // ——信号是页面订阅的面，方法让 QML 侧（sheet）与 C++ 侧同一个入口
    Q_INVOKABLE void notice(const QString &name, const QVariantMap &data);

signals:
    void darkChanged();
    void titleChanged();
    void attachedChanged();
    void pageStateChanged();
    // 宿主 → 页面：notice() 的投递面（name 框架级词汇，data 不透明）
    void noticed(const QString &name, const QVariantMap &data);

private:
    bool m_dark = false;
    QString m_title;
    bool m_attached = false;
    QString m_pageState;
};

} // namespace steer::host
