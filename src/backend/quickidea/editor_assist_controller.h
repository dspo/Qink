// 编辑器辅助控制器（QI-014）：code action / quick fix、rename（prepare + apply
// workspace edit）、document format、inlay hints、inline completion。
// 文本编辑落到编辑器由 WorkbenchController 执行；后端应用类操作经 LspClient。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QJsonArray>
#include <QJsonObject>
#include <QObject>
#include <QString>
#include <QTimer>
#include <QVariantList>
#include <QVector>

namespace quickidea {

class LspClient;

class EditorAssistController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("EditorAssistController 由 WorkbenchController 持有")
    Q_PROPERTY(QVariantList codeActions READ codeActions NOTIFY codeActionsChanged)
    Q_PROPERTY(bool codeActionsVisible READ codeActionsVisible NOTIFY codeActionsChanged)
    Q_PROPERTY(bool quickFixAvailable READ quickFixAvailable NOTIFY codeActionsChanged)
    Q_PROPERTY(bool inlayHintsEnabled READ inlayHintsEnabled WRITE setInlayHintsEnabled NOTIFY
                   inlayHintsEnabledChanged)
    Q_PROPERTY(
        bool inlineCompletionVisible READ inlineCompletionVisible NOTIFY inlineCompletionChanged)
    Q_PROPERTY(
        QString inlineCompletionText READ inlineCompletionText NOTIFY inlineCompletionChanged)
    Q_PROPERTY(QString statusText READ statusText NOTIFY statusTextChanged)

public:
    struct InlayHint {
        int pos = 0;
        QString label;
        QString kind;
        bool paddingLeft = false;
        bool paddingRight = false;
    };

    explicit EditorAssistController(LspClient *lsp, QObject *parent = nullptr);

    [[nodiscard]] QVariantList codeActions() const;
    [[nodiscard]] bool codeActionsVisible() const { return m_codeActionsVisible; }
    [[nodiscard]] bool quickFixAvailable() const { return !m_actions.isEmpty(); }
    [[nodiscard]] bool inlayHintsEnabled() const { return m_inlayHintsEnabled; }
    void setInlayHintsEnabled(bool enabled);
    [[nodiscard]] bool inlineCompletionVisible() const { return m_inlineVisible; }
    [[nodiscard]] QString inlineCompletionText() const { return m_inlineText; }
    [[nodiscard]] QString statusText() const { return m_statusText; }
    [[nodiscard]] const QVector<InlayHint> &inlayHints() const { return m_inlayHints; }

    void setContext(int docId, const QString &path, const QString &text, int cursor);
    void clearContext();
    void handleEdit(const QString &text, int cursor, const QString &insertedText);

    Q_INVOKABLE void requestCodeActions();
    Q_INVOKABLE void closeCodeActions();
    Q_INVOKABLE void applyCodeAction(int index);
    Q_INVOKABLE void formatDocument();
    Q_INVOKABLE void refreshInlayHints();
    Q_INVOKABLE void requestInlineCompletion(bool automatic = false);
    Q_INVOKABLE void acceptInlineCompletion();
    Q_INVOKABLE void dismissInlineCompletion();

    // 测试探针。
    [[nodiscard]] int codeActionRequestCount() const { return m_codeActionRequestCount; }
    [[nodiscard]] int formatRequestCount() const { return m_formatRequestCount; }
    [[nodiscard]] int inlayRequestCount() const { return m_inlayRequestCount; }
    [[nodiscard]] int inlineRequestCount() const { return m_inlineRequestCount; }

signals:
    void codeActionsChanged();
    void inlayHintsEnabledChanged();
    void inlayHintsChanged();
    void inlineCompletionChanged();
    void statusTextChanged();
    void applyEditsRequested(const QString &path, const QJsonArray &edits);
    void inlineAcceptRequested(const QString &insertText, int from, int to);
    void errorOccurred(const QString &message);

private:
    void refreshCodeActions(bool openMenu);
    void setStatus(const QString &status);
    void setCodeActions(QVector<QJsonObject> actions);
    void clearInline();

    LspClient *m_lsp = nullptr;
    int m_docId = -1;
    QString m_path;
    QString m_text;
    int m_cursor = 0;

    QVector<QJsonObject> m_actions;
    bool m_codeActionsVisible = false;

    bool m_inlayHintsEnabled = true;
    QVector<InlayHint> m_inlayHints;
    QTimer m_inlayTimer;

    bool m_inlineVisible = false;
    QString m_inlineText;
    int m_inlineFrom = 0;
    int m_inlineTo = 0;
    quint64 m_inlineGeneration = 0;
    quint64 m_codeActionGeneration = 0;
    quint64 m_inlayGeneration = 0;
    quint64 m_formatGeneration = 0;
    QTimer m_inlineTimer;

    QString m_statusText;
    int m_codeActionRequestCount = 0;
    int m_formatRequestCount = 0;
    int m_inlayRequestCount = 0;
    int m_inlineRequestCount = 0;
};

}  // namespace quickidea
