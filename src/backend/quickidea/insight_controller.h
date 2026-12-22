// 代码洞察控制器（QI-009/QI-010）：LSP 客户端封装入口 + Diagnostics 事件
// 聚合（问题面板模型、状态栏计数、按 source 管理编辑器装饰映射）。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>
#include <quickmirror/view/decorations.h>

#include <QHash>
#include <QJsonObject>
#include <QObject>
#include <QString>
#include <QVector>
#include <vector>

#include "diagnostics_model.h"
#include "document_context.h"

namespace quickidea {

class IdeWindowSession;
class LspClient;

class InsightController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("InsightController 由 WorkbenchController 持有")
    Q_PROPERTY(quickidea::DiagnosticsModel *diagnostics READ diagnostics CONSTANT)
    Q_PROPERTY(int errorCount READ errorCount NOTIFY diagnosticsChanged)
    Q_PROPERTY(int warningCount READ warningCount NOTIFY diagnosticsChanged)
    Q_PROPERTY(int infoCount READ infoCount NOTIFY diagnosticsChanged)
    Q_PROPERTY(int totalCount READ totalCount NOTIFY diagnosticsChanged)

public:
    explicit InsightController(IdeWindowSession *client, QObject *parent = nullptr);

    [[nodiscard]] DiagnosticsModel *diagnostics() const { return m_diagnosticsModel; }
    [[nodiscard]] LspClient *lsp() const { return m_lsp; }
    [[nodiscard]] IdeWindowSession *client() const { return m_client; }
    [[nodiscard]] int errorCount() const { return m_errorCount; }
    [[nodiscard]] int warningCount() const { return m_warningCount; }
    [[nodiscard]] int infoCount() const { return m_infoCount; }
    [[nodiscard]] int totalCount() const { return static_cast<int>(m_items.size()); }

    void setProjectRoot(const QString &root);
    // 活动文档上下文（位置转换/后续补全/悬浮等的坐标依据）；不持有整篇文本，
    // 诊断装饰按需经轻量查询回调换算偏移。
    void setActiveDocument(const DocumentContext &context);
    void clearActiveDocument();

    void handleDiagnosticsEvent(const QJsonObject &event);
    void clearDiagnostics();

    // 活动文档的装饰映射（诊断波浪线 + gutter 标记）；无 doc 时为空。
    [[nodiscard]] std::vector<quickmirror::view::MarkDecoration> marksForActiveDoc() const;
    [[nodiscard]] std::vector<quickmirror::view::GutterDecoration> gutterForActiveDoc() const;
    [[nodiscard]] bool hasDiagnosticsForActivePath() const;

    Q_INVOKABLE void openDiagnostic(int row);

signals:
    void diagnosticsChanged();
    void diagnosticsUpdated(const QString &path);
    void navigateRequested(const QString &path, int line, int colStart, int colEnd, int textOffset);
    void errorOccurred(const QString &message);

private:
    struct SourceDiagnostic {
        QString path;
        QString severity;
        QString message;
        QString source;
        QString code;
        int line = 0;
        int col = 0;
        int endLine = 0;
        int endCol = 0;
    };

    [[nodiscard]] QString relativePath(const QString &path) const;
    void rebuildItems();

    IdeWindowSession *m_client = nullptr;
    LspClient *m_lsp = nullptr;
    DiagnosticsModel *m_diagnosticsModel = nullptr;
    QString m_projectRoot;
    QHash<QString, QHash<QString, QVector<SourceDiagnostic>>>
        m_bySource;  // path -> source -> items
    QVector<DiagnosticsModel::Item> m_items;
    int m_errorCount = 0;
    int m_warningCount = 0;
    int m_infoCount = 0;

    QString m_activePath;
    int m_activeDocId = -1;
    std::shared_ptr<const DocumentQueries> m_activeQueries;
};

}  // namespace quickidea
