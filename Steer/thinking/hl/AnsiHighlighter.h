#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariantMap>

// 工具输出泳道的 ANSI → 彩色 span HTML（P2 升级，thinking sheet UI 方案 §3.5
// AnsiGrid 语义；AnsiOutput.qml 消费）。SGR 属性经 vendored ghostty-vt 解析器
//（third_party/ghostty-vt，MIT）求值：8/16/256 色走 ghostty 默认 256 色调色板、
// truecolor 直通；粗体/斜体/下划线/删除线/暗淡/反显/背景色全支持。非 SGR
// 的 CSI/OSC/DCS 等控制序列剔除，不落入正文。覆盖面比 P1 手写子集（6 色 +
// 粗体）完整；无样式正文由 Text 默认色兜底，span 只在确有属性时输出。
class AnsiHighlighter : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    explicit AnsiHighlighter(QObject *parent = nullptr);

    // tokens.defaultFg：反显（无既定前景）时作底色用的默认前景（Theme.code）。
    Q_INVOKABLE QString toHtml(const QString &text, bool dark,
                               const QVariantMap &tokens = QVariantMap()) const;

    // 增量流式着色（I-707 行级缓存）：text 为单行切片，state 为上一行出口
    // SGR 态（空 map = 初始态）——跨行样式（如整段红色 diff）经态串接保真。
    // 返回 { html, state }；state 可直接作下一行 toHtmlSegment 的 state 入参。
    Q_INVOKABLE QVariantMap toHtmlSegment(const QString &text, const QVariantMap &state,
                                          const QVariantMap &tokens = QVariantMap()) const;
};
