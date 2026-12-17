#pragma once

// WebEngineInit（P3 泳道 J，首帧尾刺杠杆）：QtWebEngine 懒初始化的 QML 单例面。
//
// 原状：main.cpp 在 QGuiApplication 构造前 eager 调 QtWebEngineQuick::initialize()
// ——Chromium 早期引导（QtWebEngineCore 装载 + 共享 GL 上下文准备）全数压在首帧
// 之前，即使用户从不打开 web/web-app sheet。
// 现状：main.cpp 只保留文档契约的廉价半边（AA_ShareOpenGLContexts 必须先于
// QGuiApplication/首个 QPlatformOpenGLContext 落定，Qt 文档明言 initialize()
// 与该 attribute 同效），Chromium 引导推迟到首个 web sheet 实例化时由
// ensureInitialized() 触发（WebAppSheet 的 Component.onCompleted 接线、浏览器
// 经 BrowserProfile 单例；视图本体在 Loader 内，本调用先于 WebEngineView 构造成立）。
//
// A/B 纪律（方案 §6 真机数据驱动）：懒化是否采纳由 firstframe-probe 真机采样
//（ttf / max / p95）对照表决定；web sheet 功能回归（selftest CODESPACE/TERMINAL
// 组）是采纳的一票否决前置。若数据无优势或 web 功能受损 → 回退到 eager。

#include <QtQml/qqml.h>
#include <QtQmlIntegration/qqmlintegration.h>

#include <QObject>

class WebEngineInit : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    // QML 单例入口（ThinkingLink 同款惯例：所有权归 QML 引擎，C++ 侧勿自行 new）。
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit WebEngineInit(QObject *parent = nullptr);
    ~WebEngineInit() override;

    WebEngineInit(const WebEngineInit &) = delete;
    WebEngineInit &operator=(const WebEngineInit &) = delete;

    // 懒初始化（幂等）：首次调用走 QtWebEngineQuick::initialize()（Chromium 早期
    // 引导），之后立即返回。返回值 = 本次是否实际执行了初始化（诊断面）。
    Q_INVOKABLE bool ensureInitialized();
    // 诊断面：是否已完成懒初始化。
    Q_INVOKABLE bool initialized() const { return m_initialized; }

private:
    bool m_initialized = false;
};
