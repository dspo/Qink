#ifndef STEER_THINKING_MATH_MATHDOC_H
#define STEER_THINKING_MATH_MATHDOC_H

#include <QHash>
#include <QObject>
#include <QSet>
#include <QString>
#include <QTextObjectInterface>
#include <QtQml/qqmlregistration.h>
#include <QtQuick/qquicktextdocument.h>

class QTextDocument;

// 行内数学机制 B（P2 wave2 泳道 Q）：KaTeX→MathML 递归 QML 组件经离屏
// grab 产 PNG，再以 QTextObjectInterface 自定义对象嵌入 TextEdit 富文本。
//
// - 绘制端 MathObjectHandler：intrinsicSize = PNG 逻辑尺寸（宽×高），
//   drawObject 只画图（Quick 侧 rect 已归一化到对象坐标系，禁用
//   QTextDocument 坐标反推基线——lab 机制 A 证伪记录见方案 §3.3）；
//   竖排对齐用 QTextCharFormat::AlignBaseline。
// - 占位符管线：HTML 中 <span data-tex="…"> 占位 → 私有区令牌 → setHtml
//   后定位 ObjectReplacementCharacter 逐个换对象。
// - copy/Cut 钩子：选区遍历 fragment，遇对象按 display 态重建
//   $tex$ / $$tex$$ 写剪贴板（Keys 拦截 + 延迟覆盖，语义保留）。
// - 按需渲染：cache miss 发 renderRequested 占位，MathCache（QML）离屏
//   渲染回注 registerRendered；字号量化 0.5px 档（整数档是其子集）；
//   全不透明黑图（Quick 离屏 grab 在分式≥20px 的已知缺陷）回退为最近
//   小档等比缩放。
class MathObjectHandler : public QObject, public QTextObjectInterface
{
    Q_OBJECT
    Q_INTERFACES(QTextObjectInterface)

public:
    enum Property {
        PropTex = QTextFormat::UserProperty + 1,
        PropPng,
        PropBaseline,
        PropAxis,
        PropWidth,
        PropHeight,
        PropDisplay,
        PropFontSize
    };

    // 0x4D = 'M'（math）；UserObject 空间的稳定自留段
    static constexpr int ObjectType = QTextFormat::UserObject + 0x4D;

    explicit MathObjectHandler(QObject *parent = nullptr);

    QSizeF intrinsicSize(QTextDocument *doc, int posInDocument,
                         const QTextFormat &format) override;
    void drawObject(QPainter *painter, const QRectF &rect, QTextDocument *doc,
                    int posInDocument, const QTextFormat &format) override;

private:
    QImage imageFor(const QString &path);

    QHash<QString, QImage> m_images;
};

// 暴露给 QML 的文档控制器单例
class MathDoc : public QObject
{
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // 行字号（px）。任意浮点值按 0.5px 量化入档；缓存键用量化值。
    Q_PROPERTY(double fontPixels READ fontPixels WRITE setFontPixels NOTIFY fontPixelsChanged)
    // 离屏渲染组件 qrc URL（MathCache 创建载体用）
    Q_PROPERTY(QUrl renderItemUrl READ renderItemUrl CONSTANT)
    // PNG 缓存根目录（绝对路径，MathCache grabToImage 落盘用）
    Q_PROPERTY(QUrl cacheRootUrl READ cacheRootUrl CONSTANT)

public:
    explicit MathDoc(QObject *parent = nullptr);

    double fontPixels() const;
    void setFontPixels(double pixels);
    QUrl renderItemUrl() const;
    QUrl cacheRootUrl() const;

    // 注册 handler 到文档布局（幂等）
    Q_INVOKABLE void attach(QQuickTextDocument *textDocument);
    // HTML 中 data-tex span → 数学对象；返回写入的对象数
    Q_INVOKABLE int setHtml(QQuickTextDocument *textDocument, const QString &html);
    // 基线探针（验收页）：多字号 H 对象 Hh 行
    Q_INVOKABLE void buildProbe(QQuickTextDocument *textDocument);
    // 选区 → Markdown（对象重建 $tex$/$$tex$$），写剪贴板
    Q_INVOKABLE void copySelection(QQuickTextDocument *textDocument, int start, int end);
    // 同上并删除选区（Cut 钩子）
    Q_INVOKABLE void cutSelection(QQuickTextDocument *textDocument, int start, int end);
    // 选区 → Markdown 纯函数（copy/cut 的重建内核；测试与校验用）
    Q_INVOKABLE QString selectionMarkdown(QQuickTextDocument *textDocument, int start, int end);
    // 文档内对象 fragment 计数（测试用）
    Q_INVOKABLE int objectCount(QQuickTextDocument *textDocument);

    // QTextDocument 直接面（headless 测试与后续 C++ 接线；QML 面是薄包装）
    void attachDoc(QTextDocument *doc);
    int setHtmlDoc(QTextDocument *doc, const QString &html);
    void buildProbeDoc(QTextDocument *doc);
    void copySelectionDoc(QTextDocument *doc, int start, int end);
    void cutSelectionDoc(QTextDocument *doc, int start, int end);
    QString selectionMarkdownDoc(QTextDocument *doc, int start, int end) const;
    int objectCountDoc(QTextDocument *doc) const;

    // MathCache 回注：登记渲染产物（含黑图检测回退），并回灌占位对象
    Q_INVOKABLE void registerRendered(const QString &tex, double fontSize, bool display,
                                      const QString &pngPath, double width, double height,
                                      double baseline, double axis);

    // 重放当前 pending 的 renderRequested（晚接线的 MathCache 补收——
    // 页面先 setHtml、Cache 后创建时信号已错过）
    Q_INVOKABLE void replayPending();
    // 诊断：当前 pending 键数
    Q_INVOKABLE int pendingCount() const;

signals:
    void fontPixelsChanged();
    // cache miss：MathCache 订阅后离屏渲染
    void renderRequested(const QString &tex, double fontSize, bool display);

private:
    struct Entry
    {
        QString tex;
        QString pngPath;
        double width = 0;
        double height = 0;
        double baseline = 0;
        double axis = 0;
        double fontSize = 0;
        bool display = false;
        bool placeholder = false;
    };

    static double quantize(double px);
    static QString entryKey(const QString &tex, double fontSize, bool display);
    Entry entryFor(const QString &tex, bool display);
    QString selectionToMarkdown(QTextDocument *doc, int start, int end) const;
    void relayoutPlaceholders();

    QString m_cacheRoot;
    QHash<QString, Entry> m_entries;
    QSet<QString> m_pending;
    MathObjectHandler *m_handler = nullptr;
    QSet<QTextDocument *> m_docs;
    double m_fontPixels = 16.0;
};

#endif // STEER_THINKING_MATH_MATHDOC_H
