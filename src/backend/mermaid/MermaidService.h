#ifndef STEER_BACKEND_MERMAID_MERMAIDSERVICE_H
#define STEER_BACKEND_MERMAID_MERMAIDSERVICE_H

#include <QHash>
#include <QObject>
#include <QQueue>
#include <QString>
#include <QThread>
#include <QUrl>
#include <QtQml/qqmlregistration.h>

class QQmlEngine;
class QJSEngine;
class QQuickItem;

namespace steer::mermaid {

// 图类型识别：mermaid 源首行首个非空词（跳过 %% 注释与 --- 配置块）。
// flowchart/graph 走自研 Shapes；其余交给服务（mermaid 全语法）。
QString diagramKind(const QString &source);

// ---- 服务（P2 wave2 泳道 Q）----
//
// 进程内独立 quickjs-ng 实例跑 mermaid 全语法（happy-dom + 宿主
// QFontMetricsF 度量注入 + htmlLabels:false/look:classic + tspan/
// foreignObject 扁平化 + 节点标签 dy 居中补偿），与 thinking 的
// QuickJS（thinkingjs::harness）零共享——只复用同名第三方库目标 qjs
// 的静态库代码，JSRuntime/JSContext 全部由本服务自建（边界守卫，
// script/check-thinking-boundary.sh 断言不 reach thinking 内部）。
//
// 生命周期：lazy init——首个 render() 请求才起 worker 线程并装载
// happy-dom + mermaid（首载约 0.6s，不进启动路径）；SVG 产物按
// sha256(source|dark) 落 CacheLocation/mermaid/<hash>.svg 供 Image 复用。
class MermaidService : public QObject
{
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // 最近一次初始化耗时（首载 happy-dom + mermaid，ms；诊断用）
    Q_PROPERTY(double initMs READ initMs NOTIFY initMsChanged FINAL)

public:
    static MermaidService *create(QQmlEngine *engine, QJSEngine *jsEngine);
    ~MermaidService() override;

    double initMs() const;

    // 图类型识别（QML 分派用；与自由函数 diagramKind 同义）
    Q_INVOKABLE QString kind(const QString &source) const;

    // 请求渲染：返回请求 id（>0）。结果经 rendered() 异步送达；
    // 命中磁盘缓存时 rendered() 仍在事件循环下一拍发出（cached=true）。
    Q_INVOKABLE int render(const QString &source, bool dark);

signals:
    void initMsChanged();

    // svgPath 为本地文件 URL；error 非空即失败（QML 降级徽标 + 原文）。
    void rendered(int requestId, const QUrl &svgPath, int width, int height,
                  bool cached, double renderMs, double flattenMs,
                  const QString &error);

private:
    explicit MermaidService(QObject *parent = nullptr);
    void ensureWorker();

    struct Request
    {
        int id = 0;
        QString source;
        bool dark = false;
    };

    QThread m_workerThread;
    QObject *m_worker = nullptr;   // MermaidWorker，运行在 m_workerThread
    QQueue<Request> m_pending;     // worker 就绪前暂存
    int m_nextId = 1;
    double m_initMs = -1;
};

} // namespace steer::mermaid

#endif // STEER_BACKEND_MERMAID_MERMAIDSERVICE_H
