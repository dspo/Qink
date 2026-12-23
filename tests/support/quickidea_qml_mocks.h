#pragma once

// QuickIdea 弹层（QuickIdeaHoverPopup / QuickIdeaSignaturePopup /
// QuickIdeaMarkdownPreview）用例的 QML 类型替身：steer_qmltest_runner 注不了真
// QuickIdeaController（构造即建 IDE 会话与 LSP/VCS 客户端），生产
// HoverController 的文案由 LSP 回包私有写入——此处以生产类型名注册最小替身，
// 只覆盖三个弹层消费的面（hover.* / markdown）。MarkdownDocument 用真解析器
// （纯解析无 I/O），块级布局与 openLink/openLinkRequested 路径照真。
// 实现与注册在 quickidea_qml_mocks.cpp（真类型头只在该 .cpp 引入）。

#include <QtQml/qqml.h>

#include <QObject>
#include <QString>

namespace quickidea {
class MarkdownDocument;
}

namespace steer::test {

class MockHoverController : public QObject {
    Q_OBJECT
    Q_PROPERTY(bool hoverVisible READ hoverVisible WRITE setHoverVisible NOTIFY hoverChanged)
    Q_PROPERTY(QString hoverText READ hoverText WRITE setHoverText NOTIFY hoverChanged)
    Q_PROPERTY(bool signatureVisible READ signatureVisible WRITE setSignatureVisible NOTIFY
                   signatureChanged)
    Q_PROPERTY(
        QString signatureHtml READ signatureHtml WRITE setSignatureHtml NOTIFY signatureChanged)
    Q_PROPERTY(QString signatureDocumentation READ signatureDocumentation WRITE
                   setSignatureDocumentation NOTIFY signatureChanged)

public:
    explicit MockHoverController(QObject *parent = nullptr);

    [[nodiscard]] bool hoverVisible() const { return m_hoverVisible; }
    [[nodiscard]] QString hoverText() const { return m_hoverText; }
    [[nodiscard]] bool signatureVisible() const { return m_signatureVisible; }
    [[nodiscard]] QString signatureHtml() const { return m_signatureHtml; }
    [[nodiscard]] QString signatureDocumentation() const { return m_signatureDocumentation; }

    void setHoverVisible(bool visible);
    void setHoverText(const QString &text);
    void setSignatureVisible(bool visible);
    void setSignatureHtml(const QString &html);
    void setSignatureDocumentation(const QString &text);

signals:
    void hoverChanged();
    void signatureChanged();

private:
    bool m_hoverVisible = false;
    QString m_hoverText;
    bool m_signatureVisible = false;
    QString m_signatureHtml;
    QString m_signatureDocumentation;
};

class MockQuickIdeaController : public QObject {
    Q_OBJECT
    Q_PROPERTY(steer::test::MockHoverController *hover READ hover CONSTANT)
    Q_PROPERTY(quickidea::MarkdownDocument *markdown READ markdown CONSTANT)

public:
    explicit MockQuickIdeaController(QObject *parent = nullptr);
    ~MockQuickIdeaController() override = default;

    [[nodiscard]] MockHoverController *hover() const { return m_hover; }
    [[nodiscard]] quickidea::MarkdownDocument *markdown() const { return m_markdown; }

    // 生产路径由 QuickIdeaController.updateMarkdownPreview 调 MarkdownDocument::setSource；
    // 替身直接装载（baseDir 空，链接解析走相对路径）
    Q_INVOKABLE void loadMarkdown(const QString &text);

private:
    MockHoverController *m_hover = nullptr;
    quickidea::MarkdownDocument *m_markdown = nullptr;
};

// 以生产类型名注册到 URI "Steer" 1.0（与 steer_qml_runner_types.h 的注册并存）：
// 用例经 QuickIdeaController {} 装载 markdown、写 hover/signature 文案；
// MarkdownDocument 用真解析器，但与生产同样不可由 QML 创建（由 controller 持有）。
void registerQuickIdeaQmlMockTypes();

}  // namespace steer::test
