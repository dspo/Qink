// 导航控制器（QI-013）：goto definition/declaration/implementation、references、
// document/workspace symbols、call/type hierarchy；结果列表通过 LocationModel
// 暴露给 QML 面板，跳转统一发 navigateRequested 给 Workbench 打开并定位。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QJsonObject>
#include <QObject>
#include <QString>

#include "location_model.h"

namespace quickidea {

class LspClient;
struct RpcResult;

class NavigationController : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("NavigationController 由 WorkbenchController 持有")
    Q_PROPERTY(quickidea::LocationModel *references READ references CONSTANT)
    Q_PROPERTY(quickidea::LocationModel *symbols READ symbols CONSTANT)
    Q_PROPERTY(quickidea::LocationModel *hierarchy READ hierarchy CONSTANT)
    Q_PROPERTY(quickidea::LocationModel *activeModel READ activeModel NOTIFY modeChanged)
    Q_PROPERTY(QString mode READ mode NOTIFY modeChanged)
    Q_PROPERTY(QString title READ title NOTIFY modeChanged)
    Q_PROPERTY(bool visible READ visible NOTIFY modeChanged)
    Q_PROPERTY(bool symbolsMode READ symbolsMode NOTIFY modeChanged)
    Q_PROPERTY(QString symbolQuery READ symbolQuery WRITE setSymbolQuery NOTIFY symbolQueryChanged)
    Q_PROPERTY(QString hierarchyKind READ hierarchyKind NOTIFY modeChanged)
    Q_PROPERTY(bool hierarchyIncoming READ hierarchyIncoming NOTIFY modeChanged)
    Q_PROPERTY(QString statusText READ statusText NOTIFY statusTextChanged)

public:
    explicit NavigationController(LspClient *lsp, QObject *parent = nullptr);

    [[nodiscard]] LocationModel *references() const { return m_references; }
    [[nodiscard]] LocationModel *symbols() const { return m_symbols; }
    [[nodiscard]] LocationModel *hierarchy() const { return m_hierarchy; }
    [[nodiscard]] LocationModel *activeModel() const;
    [[nodiscard]] QString mode() const { return m_mode; }
    [[nodiscard]] QString title() const { return m_title; }
    [[nodiscard]] bool visible() const { return !m_mode.isEmpty(); }
    [[nodiscard]] bool symbolsMode() const { return m_mode == QLatin1String("symbols"); }
    [[nodiscard]] QString symbolQuery() const { return m_symbolQuery; }
    void setSymbolQuery(const QString &query);
    [[nodiscard]] QString hierarchyKind() const { return m_hierarchyKind; }
    [[nodiscard]] bool hierarchyIncoming() const { return m_hierarchyIncoming; }
    [[nodiscard]] QString statusText() const { return m_statusText; }

    void setProjectRoot(const QString &root);
    void setContext(int docId, const QString &path, const QString &text, int cursor);
    void clearContext();

    Q_INVOKABLE void gotoDefinition();
    Q_INVOKABLE void gotoDeclaration();
    Q_INVOKABLE void gotoImplementation();
    Q_INVOKABLE void gotoTypeDefinition();
    Q_INVOKABLE void findReferences();
    Q_INVOKABLE void findDocumentSymbols();
    Q_INVOKABLE void searchWorkspaceSymbols(const QString &query);
    Q_INVOKABLE void openSymbolSearch();
    Q_INVOKABLE void findCallHierarchy(bool incoming);
    Q_INVOKABLE void findTypeHierarchy(bool incoming);
    Q_INVOKABLE void requestHierarchy(bool incoming);
    Q_INVOKABLE void openActiveItem(int row);
    Q_INVOKABLE void close();

    // 测试探针。
    [[nodiscard]] int gotoRequestCount() const { return m_gotoRequestCount; }
    [[nodiscard]] int referenceRequestCount() const { return m_referenceRequestCount; }
    [[nodiscard]] int symbolRequestCount() const { return m_symbolRequestCount; }
    [[nodiscard]] int hierarchyRequestCount() const { return m_hierarchyRequestCount; }

signals:
    void modeChanged();
    void symbolQueryChanged();
    void statusTextChanged();
    void navigateRequested(const QString &path, int line, int colStart, int colEnd, int textOffset);
    void errorOccurred(const QString &message);

private:
    void gotoActive(const QString &kind);
    void setMode(const QString &mode, const QString &title);
    void setStatus(const QString &status);
    [[nodiscard]] QString relativePath(const QString &path) const;
    [[nodiscard]] LocationModel::Item locationItem(const QJsonObject &location,
                                                   const QString &fallbackName,
                                                   const QString &fallbackKind,
                                                   const QString &fallbackDetail) const;
    [[nodiscard]] QVector<LocationModel::Item> parseLocations(const QJsonValue &value,
                                                              bool flattenResults) const;
    void handleGotoResult(const RpcResult &result);
    void openItem(const LocationModel::Item &item);

    LspClient *m_lsp = nullptr;
    LocationModel *m_references = nullptr;
    LocationModel *m_symbols = nullptr;
    LocationModel *m_hierarchy = nullptr;
    QString m_projectRoot;
    QString m_mode;
    QString m_title;
    QString m_symbolQuery;
    QString m_hierarchyKind = QStringLiteral("call");
    bool m_hierarchyIncoming = true;
    QString m_statusText;

    int m_docId = -1;
    quint64 m_generation = 0;
    QString m_path;
    QString m_text;
    int m_cursor = 0;
    int m_gotoRequestCount = 0;
    int m_referenceRequestCount = 0;
    int m_symbolRequestCount = 0;
    int m_hierarchyRequestCount = 0;
};

}  // namespace quickidea
