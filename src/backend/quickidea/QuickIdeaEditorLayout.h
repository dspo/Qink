#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>
#include <memory>

// QuickIdea 编辑器分屏/页签布局：递归二分树（tabs / split），QML 按 panes 的
// 归一化矩形渲染，拖拽落点走 dropOnPane（组内排序/移组）与 dropOnEdge（四向
// 拆分）。docId 在正式实现中是规范化后的项目文件路径；本类只维护布局结构，
// 不触碰文件系统与业务后端。
class QuickIdeaEditorLayout : public QObject {
    Q_OBJECT
    QML_ELEMENT
    Q_PROPERTY(QVariantList panes READ panes NOTIFY changed)
    Q_PROPERTY(QVariantList paneIds READ paneIds NOTIFY structureChanged)
    Q_PROPERTY(QVariantList splitIds READ splitIds NOTIFY structureChanged)
    Q_PROPERTY(int revision READ revision NOTIFY changed)
    Q_PROPERTY(int geometryRevision READ geometryRevision NOTIFY geometryChanged)
    Q_PROPERTY(QVariantList paneRects READ paneRects NOTIFY geometryChanged)
    Q_PROPERTY(QVariantList splits READ splits NOTIFY geometryChanged)
    Q_PROPERTY(QString activePaneId READ activePaneId NOTIFY changed)
    Q_PROPERTY(QString activeDocId READ activeDocId NOTIFY changed)

public:
    explicit QuickIdeaEditorLayout(QObject *parent = nullptr);
    ~QuickIdeaEditorLayout() override;

    [[nodiscard]] QVariantList panes() const;
    [[nodiscard]] QVariantList paneIds() const;
    [[nodiscard]] QVariantList splitIds() const;
    [[nodiscard]] int revision() const { return m_revision; }
    [[nodiscard]] int geometryRevision() const { return m_geometryRevision; }
    [[nodiscard]] Q_INVOKABLE QVariantMap paneData(const QString &paneId) const;
    [[nodiscard]] Q_INVOKABLE QVariantMap splitGeometry(const QString &splitId) const;
    [[nodiscard]] QVariantList paneRects() const;
    [[nodiscard]] QVariantList splits() const;
    [[nodiscard]] QString activePaneId() const { return m_activePaneId; }
    [[nodiscard]] QString activeDocId() const;

    Q_INVOKABLE void activatePane(const QString &paneId);
    Q_INVOKABLE void activateTab(const QString &paneId, const QString &docId);
    Q_INVOKABLE void openDoc(const QString &docId);
    Q_INVOKABLE bool dropOnPane(const QString &docId, const QString &fromPaneId,
                                const QString &targetPaneId, int insertIndex);
    Q_INVOKABLE bool dropOnEdge(const QString &docId, const QString &fromPaneId,
                                const QString &targetPaneId, const QString &zone);
    Q_INVOKABLE bool duplicateOnEdge(const QString &docId, const QString &paneId,
                                     const QString &zone);
    Q_INVOKABLE bool moveTab(const QString &docId, const QString &fromPaneId,
                             const QString &targetPaneId, int insertIndex);
    Q_INVOKABLE bool reorderTab(const QString &docId, const QString &paneId, int insertIndex);
    Q_INVOKABLE void closeTab(const QString &paneId, const QString &docId);
    Q_INVOKABLE void closeOtherTabs(const QString &paneId, const QString &keepDocId);
    Q_INVOKABLE void closeTabsToRight(const QString &paneId, const QString &docId);
    Q_INVOKABLE void closeAllTabs(const QString &paneId);
    Q_INVOKABLE void removeDoc(const QString &docId);
    Q_INVOKABLE void clear();
    Q_INVOKABLE bool setSplitRatio(const QString &splitId, double ratio);
    Q_INVOKABLE bool resetSplitRatio(const QString &splitId);
    Q_INVOKABLE bool resetSplit(const QString &splitId);

    [[nodiscard]] Q_INVOKABLE bool containsDoc(const QString &docId) const;
    [[nodiscard]] Q_INVOKABLE QString paneActiveDoc(const QString &paneId) const;
    [[nodiscard]] Q_INVOKABLE QString paneOfDoc(const QString &docId) const;
    [[nodiscard]] Q_INVOKABLE QVariantMap serialize() const;
    Q_INVOKABLE bool restore(const QVariantMap &data);

signals:
    void changed();
    void structureChanged();
    void geometryChanged();

private:
    struct Node {
        enum class Kind { Tabs, Split };
        Kind kind = Kind::Tabs;
        QString id;
        bool horizontal = true;
        double ratio = 0.5;
        std::unique_ptr<Node> first;
        std::unique_ptr<Node> second;
        QStringList tabs;
        QString activeDoc;
    };

    static std::unique_ptr<Node> makeTabs(const QString &id, const QStringList &tabs,
                                          const QString &activeDoc);
    Node *findTabs(Node *node, const QString &paneId) const;
    Node *findSplit(Node *node, const QString &splitId) const;
    std::unique_ptr<Node> &slotFor(std::unique_ptr<Node> &node, const QString &paneId);
    void collapseEmpty(std::unique_ptr<Node> &node, const QString &paneId);
    void notifyLayoutChanged();
    void collectPanes(const Node *node, QVariantList &out) const;
    [[nodiscard]] QStringList collectPaneIds(const Node *node) const;
    [[nodiscard]] QStringList collectSplitIds(const Node *node) const;
    void collectPaneRects(const Node *node, double x, double y, double w, double h,
                          QVariantList &out) const;
    void collectSplits(const Node *node, double x, double y, double w, double h,
                       QVariantList &out) const;
    void ensureActivePane();
    QString nextId(const char *prefix);
    [[nodiscard]] QVariantMap serializeNode(const Node *node) const;

    std::unique_ptr<Node> m_root;
    QString m_activePaneId;
    QStringList m_paneIdsCache;
    QStringList m_splitIdsCache;
    int m_revision = 0;
    int m_geometryRevision = 0;
    int m_nextId = 2;
};
