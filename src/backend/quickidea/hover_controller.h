// 悬浮与签名帮助控制器（QI-012）：鼠标悬停/快捷键触发 lsp_hover，
// 输入 '(' / ',' 触发并刷新 lsp_signature_help；结果以纯文本/Markdown/富文本
// 暴露给 QML 弹层，定位由 QML 按光标/悬停偏移映射。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QJsonObject>
#include <QObject>
#include <QString>

namespace quickidea {

class LspClient;

class HoverController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("HoverController 由 WorkbenchController 持有")
    Q_PROPERTY(bool hoverVisible READ hoverVisible NOTIFY hoverChanged)
    Q_PROPERTY(QString hoverText READ hoverText NOTIFY hoverChanged)
    Q_PROPERTY(int hoverOffset READ hoverOffset NOTIFY hoverChanged)
    Q_PROPERTY(bool signatureVisible READ signatureVisible NOTIFY signatureChanged)
    Q_PROPERTY(QString signatureLabel READ signatureLabel NOTIFY signatureChanged)
    Q_PROPERTY(QString signatureHtml READ signatureHtml NOTIFY signatureChanged)
    Q_PROPERTY(QString signatureDocumentation READ signatureDocumentation NOTIFY signatureChanged)
    Q_PROPERTY(int signatureActiveSignature READ signatureActiveSignature NOTIFY signatureChanged)
    Q_PROPERTY(int signatureActiveParameter READ signatureActiveParameter NOTIFY signatureChanged)
    Q_PROPERTY(QString statusText READ statusText NOTIFY statusTextChanged)

public:
    explicit HoverController(LspClient *lsp, QObject *parent = nullptr);

    [[nodiscard]] bool hoverVisible() const { return m_hoverVisible; }
    [[nodiscard]] QString hoverText() const { return m_hoverText; }
    [[nodiscard]] int hoverOffset() const { return m_hoverOffset; }
    [[nodiscard]] bool signatureVisible() const { return m_signatureVisible; }
    [[nodiscard]] QString signatureLabel() const { return m_signatureLabel; }
    [[nodiscard]] QString signatureHtml() const { return m_signatureHtml; }
    [[nodiscard]] QString signatureDocumentation() const { return m_signatureDocumentation; }
    [[nodiscard]] int signatureActiveSignature() const { return m_signatureActiveSignature; }
    [[nodiscard]] int signatureActiveParameter() const { return m_signatureActiveParameter; }
    [[nodiscard]] QString statusText() const { return m_statusText; }

    void setContext(int docId, const QString &text, int cursor);
    void clearContext();
    void handleEdit(const QString &text, int cursor, const QString &insertedText);

    Q_INVOKABLE void requestHoverAt(int offset);
    Q_INVOKABLE void requestHoverAtCursor();
    Q_INVOKABLE void clearHover();
    Q_INVOKABLE void requestSignature();
    Q_INVOKABLE void clearSignature();
    Q_INVOKABLE void dismiss();

    // 测试探针。
    [[nodiscard]] int hoverRequestCount() const { return m_hoverRequestCount; }
    [[nodiscard]] int signatureRequestCount() const { return m_signatureRequestCount; }

signals:
    void hoverChanged();
    void signatureChanged();
    void statusTextChanged();
    void errorOccurred(const QString &message);

private:
    void applySignatureResult(const QJsonObject &result);
    void setStatus(const QString &status);

    LspClient *m_lsp = nullptr;
    int m_docId = -1;
    QString m_text;
    int m_cursor = 0;

    bool m_hoverVisible = false;
    QString m_hoverText;
    int m_hoverOffset = 0;
    quint64 m_hoverGeneration = 0;

    bool m_signatureVisible = false;
    QString m_signatureLabel;
    QString m_signatureHtml;
    QString m_signatureDocumentation;
    int m_signatureActiveSignature = 0;
    int m_signatureActiveParameter = 0;
    quint64 m_signatureGeneration = 0;

    QString m_statusText;
    int m_hoverRequestCount = 0;
    int m_signatureRequestCount = 0;
};

}  // namespace quickidea
