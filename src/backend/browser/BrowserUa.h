#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>

class QQmlEngine;
class QJSEngine;

namespace steer::browser {

// 浏览器 sheet 的 Chrome 兼容 UA 派生单例（原 QML JS 迁入 C++，保持 QML API）。
//
// 现网 QtWebEngine 默认 UA 形如：
//   Mozilla/5.0 (...) AppleWebKit/537.36 (KHTML, like Gecko) QtWebEngine/6.12.0
//   Chrome/138.0.0.0 Safari/537.36
// chromeForm() 只剥 QtWebEngine/<版本> 令牌及前一个可选空格，保留平台段与引擎
// 真实 Chrome base 版本（truthful：不手写版本、不跨升级漂移、幂等）。
class BrowserUa : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit BrowserUa(QObject *parent = nullptr);

    // 剥离「QtWebEngine/<版本>」令牌及其前导空格；无令牌/令牌后为空原样返回。
    Q_INVOKABLE QString chromeForm(const QString &defaultUa) const;

    // window.chrome 最小存在性 shim 注入参数（BrowserProfile 薄 QML 装配消费）。
    Q_INVOKABLE QString chromeShimName() const;
    Q_INVOKABLE QString chromeShimSource() const;
};

}  // namespace steer::browser
