#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>

class QQmlEngine;
class QJSEngine;

namespace steer::browser {

// 浏览器页注入脚本单源（C++ 字符串/资源读取；QML 卫生禁止新增独立 .js）。
// 两个脚本都只挂 BrowserProfile（第三方页身份边界），不进第一方 WebAppProfile：
//   - webChannelClientSource(): Qt 自带 qwebchannel.js（:/qtwebchannel/qwebchannel.js），
//     让任意来源页面都能连上 WebEngineView.webChannel 的 transport；
//   - contextBridgeSource(): 选区监听（selectionchange 去抖上报空/文本）+ 元素拾取
//     器（window.__steerElementPicker.start/stop：hover 高亮 + click 采集 + Esc 取消）。
class BrowserScripts : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit BrowserScripts(QObject *parent = nullptr);

    Q_INVOKABLE QString webChannelClientSource() const;
    Q_INVOKABLE QString contextBridgeSource() const;
    Q_INVOKABLE QString webChannelScriptName() const;
    Q_INVOKABLE QString contextBridgeScriptName() const;
};

}  // namespace steer::browser
