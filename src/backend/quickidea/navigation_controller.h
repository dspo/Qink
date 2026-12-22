// 导航控制器（QI-013）：goto definition/declaration/implementation、references、
// document/workspace symbols、call/type hierarchy；结果列表通过 LocationModel
// 暴露给 QML 面板，跳转统一发 navigateRequested 给 Workbench 打开并定位。
#pragma once

#include <QtQmlIntegration/qqmlintegration.h>

#include <QJsonObject>
#include <QObject>
#include <QString>
#include <functional>

#include "location_model.h"
#include "text_positions.h"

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
    // 就地用法弹窗（鼠标导航落在定义本身时按 IDEA 语义改为显示用法）。
    Q_PROPERTY(bool usagesPopupVisible READ usagesPopupVisible NOTIFY usagesPopupChanged)
    Q_PROPERTY(QString usagesTitle READ usagesTitle NOTIFY usagesPopupChanged)
    Q_PROPERTY(int usagesCurrentRow READ usagesCurrentRow NOTIFY usagesPopupChanged)
    // 就地用法弹窗的独立模型（不复用侧栏 references 模型，避免鼠标/键盘查询互相覆盖）。
    Q_PROPERTY(quickidea::LocationModel *usages READ usages CONSTANT)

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
    [[nodiscard]] bool usagesPopupVisible() const { return m_usagesPopupVisible; }
    [[nodiscard]] QString usagesTitle() const { return m_usagesTitle; }
    [[nodiscard]] int usagesCurrentRow() const { return m_usagesCurrentRow; }
    [[nodiscard]] LocationModel *usages() const { return m_usages; }

    // 鼠标导航手势判定（对标 OpenIDEA navigation.ts:517-539，QML 只透传事件字段）。
    // 返回 true 表示该按下事件应被编辑器消费（导航已发起）；button 为 Qt::MouseButton，
    // modifiers 为 Qt::KeyboardModifiers。
    Q_INVOKABLE bool shouldNavigateOnMousePress(int button, int modifiers) const;

    void setProjectRoot(const QString &root);
    void setContext(int docId, const QString &path, const QString &text, int cursor);
    void clearContext();

    Q_INVOKABLE void gotoDefinition();
    // 鼠标导航：在指定文本偏移处跳转定义（中键 / 主修饰键+左键）；若服务器返回
    // 的唯一定义就是该位置本身（IDEA ⌘B 语义），改为就地显示用法。
    Q_INVOKABLE void gotoAt(int offset);
    Q_INVOKABLE void dismissUsagesPopup();
    // 就地用法弹窗的行跳转：直接取 usages 模型第 row 项（不依赖侧栏 mode）。
    Q_INVOKABLE void openUsageItem(int row);
    // 用法弹窗键盘导航：delta 为 +1/-1；返回新的当前行（-1 表示弹窗未打开/列表为空）。
    Q_INVOKABLE int moveUsageSelection(int delta);
    Q_INVOKABLE void activateUsageItem();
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
    void usagesPopupChanged();
    void navigateRequested(const QString &path, int line, int colStart, int colEnd, int textOffset);
    void errorOccurred(const QString &message);

private:
    void gotoActive(const QString &kind);
    // 在文本偏移 offset 处发起 lsp_goto(kind)；仅 kind == "definition" 且服务器返回的
    // 唯一定义就是该位置本身时，改走就地用法弹窗（IDEA ⌘B 语义）。
    void gotoPosition(int offset, const QString &kind);
    void showUsagesPopup(int offset);
    void closeUsagesPopup();
    void setMode(const QString &mode, const QString &title);
    void setStatus(const QString &status);
    [[nodiscard]] static bool rangeContains(const LocationModel::Item &range, int line, int col);
    [[nodiscard]] QString relativePath(const QString &path) const;
    [[nodiscard]] LocationModel::Item locationItem(const QJsonObject &location,
                                                   const QString &fallbackName,
                                                   const QString &fallbackKind,
                                                   const QString &fallbackDetail) const;
    [[nodiscard]] QVector<LocationModel::Item> parseLocations(const QJsonValue &value,
                                                              bool flattenResults) const;
    void handleGotoResult(const RpcResult &result, int offset, const QString &kind,
                          const TextPosition &position);
    // 在 offset 处发起 lsp_references，结果以 RpcResult 回调（已通过 m_generation 过期过滤）。
    using UsagesCallback = std::function<void(const RpcResult &result)>;
    // requestIdOut 非空时写入服务端请求 id，供调用方取消在途请求（就地用法弹窗用）。
    void findReferencesAt(int offset, qint64 *requestIdOut, UsagesCallback callback);
    void openItem(const LocationModel::Item &item);

    LspClient *m_lsp = nullptr;
    LocationModel *m_references = nullptr;
    // 就地用法弹窗的独立模型与请求代次（dismiss 时自增，丢弃晚到的响应）。
    LocationModel *m_usages = nullptr;
    quint64 m_usagesGeneration = 0;
    qint64 m_usagesRequestId = 0;
    int m_usagesCurrentRow = 0;
    LocationModel *m_symbols = nullptr;
    LocationModel *m_hierarchy = nullptr;
    QString m_projectRoot;
    QString m_mode;
    QString m_title;
    QString m_symbolQuery;
    QString m_hierarchyKind = QStringLiteral("call");
    bool m_hierarchyIncoming = true;
    QString m_statusText;
    bool m_usagesPopupVisible = false;
    QString m_usagesTitle;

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
