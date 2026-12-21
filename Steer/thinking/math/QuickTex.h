#pragma once

#include <QtQml/qqmlregistration.h>

#include <QJSValue>
#include <QObject>
#include <QString>

class QQmlEngine;
class QJSEngine;

// QuickTeX 的 QML 面：TeX 源 → 现有布局树（{tag, attrs, children}），取代
// vendored katex-qml.js 的 V4 执行与 MathMl.parseMathML 的「MathML 字符串→
// 再解析」往返。内核见 src/backend/quicktex（KaTeX 0.19.1 TeX→MathML 路径的
// C++ 实现，输出与上游逐字节一致）。解析在调用线程同步完成。
class QuickTex : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit QuickTex(QObject *parent = nullptr);

    // 返回 { ok, tree, error }：成功时 tree 为规范化布局树（根恒为 mrow，
    // 形态同 MathMl 的树后处理约定）；失败时 ok=false、error 为解析错误消息
    // （流式期间未闭合的 TeX 属常态失败，调用方降级显示原文）。拿不到 JS
    // 引擎时返回 null（实际不可达：QML 单例恒有引擎），调用方同样按失败处理。
    Q_INVOKABLE QJSValue parse(const QString &tex, bool displayMode) const;

private:
    QJSEngine *m_engine = nullptr;
};
