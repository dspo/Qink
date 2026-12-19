// Markdown 文档解析（QI-020）：把 Markdown 源文本解析为块级列表（标题/段落/
// 列表/代码块/表格/图片/引用/分隔线），供 QML 预览面板渲染；代码块由只读
// EditorView 渲染以复用 quickmirror 语法高亮。参考 Steer.app 的块级 QML 预览
// 思路（本项目独立实现，仅借鉴「源文本 → 块列表 → QML 逐块渲染」分层）。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QObject>
#include <QString>
#include <QVariantList>

namespace quickidea {

class MarkdownDocument : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("MarkdownDocument 由 WorkbenchController 持有")
    Q_PROPERTY(QVariantList blocks READ blocks NOTIFY changed)
    Q_PROPERTY(QString baseDir READ baseDir NOTIFY changed)
    Q_PROPERTY(QString source READ source NOTIFY changed)
    Q_PROPERTY(
        bool allowRemoteImages READ allowRemoteImages WRITE setAllowRemoteImages NOTIFY changed)

public:
    explicit MarkdownDocument(QObject *parent = nullptr);

    [[nodiscard]] QVariantList blocks() const { return m_blocks; }
    [[nodiscard]] QString baseDir() const { return m_baseDir; }
    [[nodiscard]] QString source() const { return m_source; }
    [[nodiscard]] bool allowRemoteImages() const { return m_allowRemoteImages; }
    void setAllowRemoteImages(bool allow);

    void setSource(const QString &text, const QString &baseDir);
    void clear();
    void setProjectRoot(const QString &root);

    Q_INVOKABLE [[nodiscard]] QString resolveUrl(const QString &url) const;
    Q_INVOKABLE void openLink(const QString &url);

signals:
    void changed();
    void openLinkRequested(const QString &url);

private:
    QString m_source;
    QString m_baseDir;
    QString m_projectRoot;
    bool m_allowRemoteImages = false;
    QVariantList m_blocks;
};

}  // namespace quickidea
