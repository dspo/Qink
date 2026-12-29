#ifndef STEER_PIANO_MATH_MATHDOC_H
#define STEER_PIANO_MATH_MATHDOC_H

#include <QtQml/qqmlregistration.h>
#include <QtQuick/qquicktextdocument.h>

#include <QHash>
#include <QList>
#include <QObject>
#include <QPointer>
#include <QSet>
#include <QString>
#include <QTextObjectInterface>

class QTextDocument;

// 行内数学机制 B（P2 wave2 泳道 Q）：TeX 经 QuickTeX 解析出的 MathML 布局
// 树由递归 QML 组件离屏 grab 产 PNG，再以 QTextObjectInterface 自定义对象嵌入
// TextEdit 富文本。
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
class MathObjectHandler : public QObject, public QTextObjectInterface {
    Q_OBJECT
    Q_INTERFACES(QTextObjectInterface)

public:
    enum class Property : int {
        PropTex = QTextFormat::UserProperty + 1,
        PropPng,
        PropBaseline,
        PropAxis,
        PropWidth,
        PropHeight,
        PropDisplay,
        PropFontSize,
        PropDark
    };

    // 0x4D = 'M'（math）；UserObject 空间的稳定自留段
    static constexpr int ObjectType = QTextFormat::UserObject + 0x4D;

    explicit MathObjectHandler(QObject *parent = nullptr);

    QSizeF intrinsicSize(QTextDocument *doc, int posInDocument, const QTextFormat &format) override;
    void drawObject(QPainter *painter, const QRectF &rect, QTextDocument *doc, int posInDocument,
                    const QTextFormat &format) override;

private:
    QImage imageFor(const QString &path);

    // 进程内位图缓存 LRU（残差②同口径收口）：MathCache 载体 64 上限的
    // 键级同款——超限淘汰最久未用位图，drawObject 再绘按盘重载（PNG 键级
    // 哈希固定文件名，同键内容确定，重载零风险）
    static constexpr int kMaxImages = 64;

    QHash<QString, QImage> m_images;
    QHash<QString, quint64> m_imageTouch;
    quint64 m_imageClock = 0;
};

// 暴露给 QML 的文档控制器单例
class MathDoc : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // 行字号（px）。任意浮点值按 0.5px 量化入档；缓存键用量化值。
    Q_PROPERTY(double fontPixels READ fontPixels WRITE setFontPixels NOTIFY fontPixelsChanged)
    // 富文本默认样式表（QTextDocument::setDefaultStyleSheet；每次 setHtml 前应用）。
    // 宿主以 Theme 色拼 CSS 注入——streamdown 的表格只发结构类（sd-table / sd-th /
    // sd-td），表现全部归这里，深浅色由宿主切换。空 = 不设（Qt 内建默认）。
    Q_PROPERTY(QString styleSheet READ styleSheet WRITE setStyleSheet NOTIFY styleSheetChanged)
    // 离屏渲染组件 qrc URL（MathCache 创建载体用）
    Q_PROPERTY(QUrl renderItemUrl READ renderItemUrl CONSTANT)
    // PNG 缓存根目录（绝对路径，MathCache grabToImage 落盘用）
    Q_PROPERTY(QUrl cacheRootUrl READ cacheRootUrl CONSTANT)
    // 唯一离屏 renderer（MathCache 首个完成注册的实例；多实例其余全部闲置）
    // QML_ELEMENT 叶子类型新属性 FINAL（防 QML 侧遮蔽；M-4 / C2-I-003）
    Q_PROPERTY(QObject *renderer READ renderer NOTIFY rendererChanged FINAL)

public:
    explicit MathDoc(QObject *parent = nullptr);

    double fontPixels() const;
    void setFontPixels(double pixels);
    QString styleSheet() const;
    void setStyleSheet(const QString &css);
    QUrl renderItemUrl() const;
    QUrl cacheRootUrl() const;
    QObject *renderer() const;

    // 注册 handler 到文档布局（幂等）
    Q_INVOKABLE void attach(QQuickTextDocument *textDocument);
    // HTML 中 data-tex span → 数学对象；dark 选字形色档（false=黑字形浅色
    // 语义）；返回写入的对象数
    Q_INVOKABLE int setHtml(QQuickTextDocument *textDocument, const QString &html, bool dark);
    // markdown 源 + 数学段清单 → Qt 原生 setMarkdown 解析后按令牌嵌对象；
    // spans 每项 {tex, display}，返回写入的对象数。历史行内数学文本路径已退役
    // （生产走 setHtml：StreamDown AST→RichText 的 data-tex 占位），本入口保留给
    // headless 测试与直接面调用：Qt 解析 CommonMark/GFM 富文本，私有区令牌作纯
    // 文本穿过解析器不受实体化损伤。
    Q_INVOKABLE int setMarkdown(QQuickTextDocument *textDocument, const QString &markdown,
                                const QVariantList &spans, bool dark);
    // 基线探针（验收页）：多字号 H 对象 Hh 行
    Q_INVOKABLE void buildProbe(QQuickTextDocument *textDocument);
    // 选区 → Markdown（对象重建 $tex$/$$tex$$），写剪贴板
    Q_INVOKABLE void copySelection(QQuickTextDocument *textDocument, int start, int end);
    // 同上并删除选区（Cut 钩子）
    Q_INVOKABLE void cutSelection(QQuickTextDocument *textDocument, int start, int end);
    // 选区 → Markdown 纯函数（copy/cut 的重建内核；测试与校验用）
    Q_INVOKABLE QString selectionMarkdown(QQuickTextDocument *textDocument, int start,
                                          int end) const;
    // 文档内对象 fragment 计数（测试用）
    Q_INVOKABLE int objectCount(QQuickTextDocument *textDocument) const;

    // 渲染条目（缓存登记/占位共用值对象；公开供 headless 测试与直接面引用）
    struct Entry {
        QString tex;
        QString pngPath;
        double width = 0;
        double height = 0;
        double baseline = 0;
        double axis = 0;
        double fontSize = 0;
        bool display = false;
        bool dark = false;
        bool placeholder = false;
    };

    // QTextDocument 直接面（headless 测试与后续 C++ 接线；QML 面是薄包装）
    void attachDoc(QTextDocument *doc);
    int setHtmlDoc(QTextDocument *doc, const QString &html, bool dark);
    // markdown 源 + {tex, display} 段清单（QVariantMap 列表，与 QML 面同形）；
    // 令牌化 markdown 由调用方产出（QML 侧 inlineSegments）
    int setMarkdownDoc(QTextDocument *doc, const QString &markdown, const QVariantList &spanList,
                       bool dark);
    // 私有区令牌 → 数学对象（setHtml/setMarkdown 两路共用的放置内核）
    int placeTokens(QTextDocument *doc, const QVector<Entry> &spans);
    void buildProbeDoc(QTextDocument *doc);
    void copySelectionDoc(QTextDocument *doc, int start, int end);
    void cutSelectionDoc(QTextDocument *doc, int start, int end);
    QString selectionMarkdownDoc(QTextDocument *doc, int start, int end) const;
    int objectCountDoc(QTextDocument *doc) const;

    // MathCache 回注：登记渲染产物（含黑图检测回退），并回灌占位对象
    Q_INVOKABLE void registerRendered(const QString &tex, double fontSize, bool display, bool dark,
                                      const QString &pngPath, double width, double height,
                                      double baseline, double axis);

    // 重放当前 pending 的 renderRequested（晚接线的 MathCache 补收——
    // 页面先 setHtml、Cache 后创建时信号已错过）
    Q_INVOKABLE void replayPending();
    // 诊断：当前 pending 键数
    Q_INVOKABLE int pendingCount() const;
    // 诊断：当前缓存条目数（LRU 容量断言用，与 pendingCount 同构）
    Q_INVOKABLE int entryCount() const;
    // 唯一离屏 renderer 注册（D-601 消 N× 广播渲染）：首个完成的 MathCache
    // 获胜，重复注册拒绝返回 false；注册者析构自动让位并广播 rendererChanged，
    // 闲置实例可再竞争接管
    Q_INVOKABLE bool acquireRenderer(QObject *renderer);
    Q_INVOKABLE void releaseRenderer(QObject *renderer);
    // 渲染失败回执（I-603）：清 pending 键，占位保持原样；后续 setHtml
    // 可对该键重新发起请求，避免 pending 集合永久性堵死
    Q_INVOKABLE void rejectPending(const QString &tex, double fontSize, bool display, bool dark);
    // PNG 键级文件名主干（I-605 固定文件名复用）：entryKey 的 sha256 前 16 位，
    // 同键重渲染覆写同一文件，落盘文件数有界
    Q_INVOKABLE QString cacheFileKey(const QString &tex, double fontSize, bool display,
                                     bool dark) const;

signals:
    void fontPixelsChanged();
    void styleSheetChanged();
    // cache miss：MathCache 订阅后离屏渲染
    void renderRequested(const QString &tex, double fontSize, bool display, bool dark);
    // 唯一 renderer 注册/让位广播（闲置 MathCache 据此再竞争接管）
    void rendererChanged();

private:
    static double quantize(double px);
    static QString entryKey(const QString &tex, double fontSize, bool display, bool dark);
    // 缓存条目获取：miss 时先跨色借用（反色键已渲染条目同 tex@size 几何
    // 相同，先行顶上免闪烁）再回落占位；两路都会发 renderRequested 新键
    Entry entryFor(const QString &tex, double fontSize, bool display, bool dark);
    QString selectionToMarkdown(QTextDocument *doc, int start, int end) const;
    void relayoutPlaceholders();
    void pruneStalePngs();
    void touchEntry(const QString &key);
    void evictEntries();
    // 渲染产物不可用（黑图重试耗尽 / 残缺 PNG 重试耗尽）降级占位入 LRU（I-2）
    void degradeToPlaceholder(const QString &key, const QString &tex, double fontSize, bool display,
                              bool dark);

    QString m_cacheRoot;
    QHash<QString, Entry> m_entries;
    // 渲染条目 LRU（残差②）：条目容量 = 64 tex 口径 × 字号/display/dark
    // 键维度；超限淘汰最久未用键。活片段引用被淘汰键时，下一次
    // relayoutPlaceholders 按未命中重发 renderRequested 重渲回注（PNG 键级
    // 文件名固定，重渲产物确定），有界抖动换取进程内存有界
    static constexpr int kMaxEntries = 256;
    QHash<QString, quint64> m_entryTouch;
    quint64 m_entryClock = 0;
    QSet<QString> m_pending;
    // 渲染产物不可用键的重试计数（D-602 黑图无档可退 / I-2 残缺 PNG：有限重试
    // 再降级占位，共用同一键级计数器防坏产物永动重渲）
    QHash<QString, int> m_blackRetries;
    MathObjectHandler *m_handler = nullptr;
    // 已注册文档（I-1 防悬垂）：QQuickTextDocument 随 delegate 销毁（复用池
    // 回收/页面卸载），QPointer 析构自动置空——与 m_renderer 同构的自动清
    // 悬垂面；relayoutPlaceholders 跳过空引用，遍历即顺带压实
    QList<QPointer<QTextDocument>> m_docs;
    QPointer<QObject> m_renderer;
    QMetaObject::Connection m_rendererDeath;
    double m_fontPixels = 16.0;
    QString m_styleSheet;
};

#endif  // STEER_PIANO_MATH_MATHDOC_H
