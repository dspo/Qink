#pragma once

#include <QtQml/qqmlregistration.h>

#include <QJSValue>
#include <QObject>
#include <QSet>
#include <QString>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>
#include <functional>

class QQmlEngine;
class QJSEngine;

// ShellStore 派生/同步纯计算（原 ShellStore.qml 内嵌 tree 聚合迁 C++）：
// collectSheets、syncOpenSheets 目标集合规划、updateCounts 计数与
// updateStatusCounts 容器活态桶聚合；不修改 QML 状态/模型。
class ShellDeriveLogic : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON
    Q_PROPERTY(QVariantMap kindSpecs READ kindSpecs CONSTANT)

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit ShellDeriveLogic(QObject *parent = nullptr);

    QVariantMap kindSpecs() const;
    Q_INVOKABLE QVariantList collectSheets(const QVariant &tree) const;
    Q_INVOKABLE QVariantMap planOpenSheets(const QString &activeContainerId,
                                           const QVariant &activeLayout,
                                           const QVariant &parkedOrder, const QVariant &layouts,
                                           const QVariantList &openIds) const;
    QVariantMap computeCountsWith(const QVariantList &containers, const QVariantList &projects,
                                  const QString &activeContainerId, const QVariant &activeLayout,
                                  const QVariant &layouts,
                                  const std::function<QString(const QString &)> &titleFor) const;
    Q_INVOKABLE QVariantMap computeCounts(const QVariantList &containers,
                                          const QVariantList &projects,
                                          const QString &activeContainerId,
                                          const QVariant &activeLayout, const QVariant &layouts,
                                          const QJSValue &titleFor) const;
    QVariantMap computeStatusCountsWith(
        const QVariantList &containers, const QString &activeContainerId,
        const QVariant &activeLayout, const QVariant &layouts,
        const std::function<QVariantMap(const QString &)> &statusFor) const;
    Q_INVOKABLE QVariantMap computeStatusCounts(const QVariantList &containers,
                                                const QString &activeContainerId,
                                                const QVariant &activeLayout,
                                                const QVariant &layouts,
                                                const QJSValue &statusFor) const;
    Q_INVOKABLE bool sheetShownInActiveCanvas(const QString &sheetId,
                                              const QVariant &sheetContainer,
                                              const QString &activeContainerId,
                                              const QString &zoomedNid, const QVariant &layout,
                                              const QVariant &activeMap) const;
    Q_INVOKABLE int attentionBadgeCount(const QVariant &entries, bool windowActive,
                                        const QVariant &sheetContainer,
                                        const QString &activeContainerId, const QString &zoomedNid,
                                        const QVariant &layout, const QVariant &activeMap) const;

    Q_INVOKABLE QVariantMap normalizeHostToast(const QVariant &options, int currentSeq) const;
    Q_INVOKABLE QVariantMap reconcileAttention(const QVariant &entries,
                                               const QVariant &channelSourceMap,
                                               const QJSValue &missingOrFailed) const;

    Q_INVOKABLE QString sheetIdForEvent(const QVariant &ev, const QVariant &channelSourceMap) const;
    Q_INVOKABLE QVariantMap queueNoticeMap(const QVariant &pending, const QString &sheetId,
                                           const QString &name, const QVariant &data) const;
    Q_INVOKABLE QVariantMap takeNotices(const QVariant &pending, const QString &sheetId) const;
    Q_INVOKABLE QVariantMap locateSheetTab(const QVariant &layout, const QString &sheetId) const;

    Q_INVOKABLE QVariantMap splitNodeIn(const QVariant &tree, const QString &nid,
                                        const QString &side, const QJSValue &newNid) const;
    Q_INVOKABLE QVariantMap takeTabIn(const QVariant &tree, const QString &nid, int idx,
                                      int activeIndex) const;

    Q_INVOKABLE QVariantMap appendSheet(const QVariant &tree, const QString &nid,
                                        const QString &sheetId) const;
    Q_INVOKABLE QVariantMap insertSheetAt(const QVariant &tree, const QString &nid, int index,
                                          const QString &sheetId) const;
    Q_INVOKABLE QVariantMap removeEmptyGroupIn(const QVariant &tree, const QString &nid) const;

    Q_INVOKABLE QVariantMap retainTabOnly(const QVariant &tree, const QString &nid,
                                          const QString &sheetId) const;
    Q_INVOKABLE QVariantMap setSplitSizes(const QVariant &tree, const QString &nid,
                                          const QVariant &sizes) const;

    Q_INVOKABLE QString firstTabNid(const QVariant &tree) const;
    Q_INVOKABLE QVariantList parkedWithOrder(const QVariant &order, const QString &cid) const;
    Q_INVOKABLE QVariantList projectContainerIds(const QVariantList &containers,
                                                 const QString &pid) const;
    Q_INVOKABLE bool subsessionSegmentOk(const QVariant &segment) const;

    Q_INVOKABLE void dispatchFrameworkEvent(const QVariant &ev,
                                            const QVariant &channelSourceMap) const;

    Q_INVOKABLE QVariantMap locateNode(const QVariant &tree, const QString &nid) const;
    Q_INVOKABLE QVariant cloneTree(const QVariant &tree) const;

    Q_INVOKABLE QVariantMap normalizeDescriptor(const QVariant &descriptor,
                                                const QString &id) const;
    Q_INVOKABLE QVariantMap synthesizeDescriptor(const QString &id,
                                                 const QString &fallbackTitle) const;
    Q_INVOKABLE QVariantMap descriptorFor(const QVariant &layouts, const QVariant &sheetContainer,
                                          const QString &id) const;
    Q_INVOKABLE QVariantMap addSheetDescriptor(const QVariant &layouts, const QString &cid,
                                               const QString &id, const QString &kind,
                                               const QString &title, const QVariant &params) const;
    Q_INVOKABLE QVariantMap setDescriptorTitle(const QVariant &layouts, const QString &cid,
                                               const QString &id, const QString &title) const;
    Q_INVOKABLE QVariantMap patchSheetParams(const QVariant &layouts, const QString &cid,
                                             const QString &id, const QVariant &patch) const;
    Q_INVOKABLE QVariantList planRegisterSheets(const QVariant &layout,
                                                const QVariant &entry) const;

    Q_INVOKABLE QVariantMap planStateRows(const QVariant &state, const QVariantList &projectIds,
                                          const QVariantList &containerIds,
                                          const QVariantList &archivedIds) const;
    Q_INVOKABLE QVariantMap planProjectRemoval(const QVariant &layouts,
                                               const QVariant &restoredGates,
                                               const QVariant &sheetContainer,
                                               const QVariant &parkedOrder,
                                               const QVariantList &containerIds) const;
    Q_INVOKABLE QVariantList prepareQuitIds(const QString &activeContainerId,
                                            const QVariant &activeLayout,
                                            const QVariant &parkedOrder,
                                            const QVariant &layouts) const;
    QVariantMap planStatusUpdateWith(const QVariantList &containers,
                                     const QString &activeContainerId, const QVariant &activeLayout,
                                     const QVariant &layouts,
                                     const std::function<QVariantMap(const QString &)> &statusFor,
                                     qreal now, const QVariant &activityTouchAt,
                                     const QVariant &activityTouchStamp) const;
    Q_INVOKABLE QVariantMap planStatusUpdate(const QVariantList &containers,
                                             const QString &activeContainerId,
                                             const QVariant &activeLayout, const QVariant &layouts,
                                             const QJSValue &statusFor, qreal now,
                                             const QVariant &activityTouchAt,
                                             const QVariant &activityTouchStamp) const;

    Q_INVOKABLE QVariantMap archiveRow(const QString &cid, const QVariant &container,
                                       qreal now) const;
    Q_INVOKABLE QVariantMap unarchivedContainerRow(const QString &cid, const QVariant &archivedRow,
                                                   qreal now) const;
    Q_INVOKABLE QVariantList collectSheetsFor(const QVariant &layouts,
                                              const QString &activeContainerId,
                                              const QVariant &activeLayout,
                                              const QVariantList &containerIds) const;
    Q_INVOKABLE QVariantList trimAttentionToastKeys(const QVariantList &keys, const QString &newKey,
                                                    int max) const;

    Q_INVOKABLE QVariantMap appendSheetOrRoot(const QVariant &layout, const QString &nid,
                                              const QString &sheetId, const QJSValue &newNid) const;
    Q_INVOKABLE QVariantMap newContainerLayout(const QVariant &layouts, const QString &cid,
                                               const QString &kind, const QString &sid,
                                               const QString &cwd, const QJSValue &newNid) const;
    Q_INVOKABLE QVariantMap loadLayoutSnapshot(const QVariant &layouts, const QString &cid) const;
    Q_INVOKABLE QVariantMap legacyPanelsLayout(const QVariant &panels, int layoutActive,
                                               const QJSValue &newNid) const;
    Q_INVOKABLE QVariantMap liftGateMap(const QVariant &gates, const QString &id) const;

    Q_INVOKABLE QVariantMap sheetKindMeta(const QString &kind) const;
    Q_INVOKABLE QString nextSheetId(const QJSValue &sheetHandles, const QString &kind,
                                    const QString &cid) const;
    Q_INVOKABLE int countSheetsInContainer(const QJSValue &sheetHandles,
                                           const QJSValue &sheetContainer, const QString &kind,
                                           const QString &cid) const;

    Q_INVOKABLE QVariantMap persistContainerInput(const QString &cid,
                                                  const QString &activeContainerId,
                                                  const QVariant &activeLayout,
                                                  const QVariant &layouts,
                                                  const QString &zoomedNid) const;
    Q_INVOKABLE QVariantMap saveLayoutSnapshot(const QVariant &layouts, const QString &cid,
                                               const QString &zoom, const QVariant &root) const;
    Q_INVOKABLE QVariantMap applyAdoptedLayout(const QString &cid, const QVariant &layouts,
                                               const QVariant &activeMap,
                                               const QVariant &adoptResult) const;

    Q_INVOKABLE QVariantMap registerChannelSourceMap(const QVariant &sourceMap,
                                                     const QString &address, const QString &sheetId,
                                                     const QJSValue &token) const;
    Q_INVOKABLE QVariantMap unregisterChannelSourceMap(const QVariant &sourceMap,
                                                       const QString &address,
                                                       const QJSValue &token) const;

    Q_INVOKABLE QVariantMap performDropPlan(const QString &fromNid, int fromIdx,
                                            const QVariant &spec, const QVariant &layout,
                                            const QVariant &activeMap, const QString &activeNodeNid,
                                            const QString &zoomedNid, const QJSValue &newNid) const;

    Q_INVOKABLE QVariantMap attentionToastPlan(const QJSValue &sheetHandles,
                                               const QString &sheetId) const;
    Q_INVOKABLE QVariantMap setHostToastAction(const QVariant &actions, const QString &key,
                                               const QJSValue &action) const;
    Q_INVOKABLE QVariantMap removeHostToastAction(const QVariant &actions,
                                                  const QString &key) const;

    Q_INVOKABLE void reconcileHostToasts(const QVariant &channelSourceMap,
                                         const QJSValue &sheetHandles) const;

    Q_INVOKABLE QVariantMap setSheetTitleState(const QJSValue &sheetHandles,
                                               const QJSValue &sheetContainer,
                                               const QVariant &layouts, const QString &id,
                                               const QJSValue &title) const;
    Q_INVOKABLE QVariantMap updateSheetParamsState(const QJSValue &sheetContainer,
                                                   const QVariant &layouts, const QString &id,
                                                   const QVariant &patch) const;

    Q_INVOKABLE bool loadLayoutState(const QString &cid, const QJSValue &newNid) const;

    Q_INVOKABLE QString instantiateSheet(const QString &kind, const QString &nodeNid,
                                         const QVariant &extraParams, const QJSValue &sheetHandles,
                                         const QJSValue &sheetContainer,
                                         const QJSValue &newNid) const;
    // 显式 sheetId 的 focus-or-create（历史重开不变量 sheetId == piano.meta.key）：
    // 同 id 页签已在场则聚焦，否则以该 id 在当前活动容器实例化。
    Q_INVOKABLE QString instantiateSheetWithId(const QString &kind, const QString &nodeNid,
                                               const QString &sheetId, const QVariant &extraParams,
                                               const QJSValue &sheetHandles,
                                               const QJSValue &sheetContainer,
                                               const QJSValue &newNid) const;

    Q_INVOKABLE QString openSubsessionSheet(const QVariant &captainId, const QVariant &runId,
                                            const QVariant &title, const QJSValue &sheetHandles,
                                            const QJSValue &sheetContainer,
                                            const QJSValue &newNid) const;

    // Piano 子代理只读页签（focus-or-create）：页签 id 确定 = piano:<容器>-child-
    // <conversationId>，同一子会话恒一个页签；落点 = 父页签（parentSheetId）所在
    // 容器的那一组 tabs（查不到归属容器返回 ""，不猜活动容器）。params 为描述符
    // 种子（workspaceRoot / conversationId / readOnly，PianoSheet.subagentSeed 同形）
    Q_INVOKABLE QString openPianoChildSheet(const QVariant &parentSheetId,
                                            const QVariant &conversationId, const QVariant &title,
                                            const QVariant &params, const QJSValue &sheetHandles,
                                            const QJSValue &sheetContainer,
                                            const QJSValue &newNid) const;

    Q_INVOKABLE void splitWithNewSheet(const QString &nid, const QString &side, const QString &kind,
                                       const QJSValue &sheetHandles, const QJSValue &sheetContainer,
                                       const QJSValue &newNid) const;

    Q_INVOKABLE void openContainerState(const QVariant &cid,
                                        const QJSValue &updateRowCallback) const;

    Q_INVOKABLE void finalizeArchiveState(const QString &cid, const QJSValue &archivedModel,
                                          const QJSValue &containersModel) const;

    Q_INVOKABLE void finalizeProjectRemovalState(const QVariant &req, const QJSValue &archivedModel,
                                                 const QJSValue &containersModel,
                                                 const QJSValue &projectsModel) const;

    Q_INVOKABLE void createContainerWithPageState(const QVariant &projectId, const QString &kind,
                                                  const QString &sheetIdOverride,
                                                  const QJSValue &projectsModel,
                                                  const QJSValue &newNid,
                                                  const QJSValue &appendRowCallback) const;

    Q_INVOKABLE void persistContainerState(const QVariant &cid, const QJSValue &sheetHandles,
                                           const QJSValue &sheetContainer) const;

    Q_INVOKABLE QString focusSheetState(const QString &sheetId, const QJSValue &sheetHandles,
                                        const QJSValue &sheetContainer) const;
    Q_INVOKABLE QString findOpenSheetState(const QVariant &layouts, const QVariant &sheetContainer,
                                           const QJSValue &openSheetsModel, const QString &kind,
                                           const QString &root) const;

    Q_INVOKABLE QVariantMap showHostToastState(const QJSValue &hostToasts, const QVariant &options,
                                               int currentSeq, const QVariant &actions,
                                               const QJSValue &action) const;
    Q_INVOKABLE QVariantMap dismissHostToastState(const QJSValue &hostToasts, const QString &key,
                                                  const QVariant &actions) const;
    Q_INVOKABLE bool hasHostToastRow(const QJSValue &hostToasts, const QString &key) const;

    Q_INVOKABLE void syncOpenSheetsState(const QJSValue &openSheetsModel,
                                         const QJSValue &sheetHandles,
                                         const QJSValue &sheetLifecycles) const;

    Q_INVOKABLE void onAttentionRaisedState(const QVariant &entry) const;
    Q_INVOKABLE void onAttentionClearedState(const QVariant &entry) const;
    Q_INVOKABLE void flushNoticesState(const QString &sheetId, const QJSValue &sheetHandles) const;

    Q_INVOKABLE void unarchiveContainerState(const QString &cid, const QJSValue &archivedModel,
                                             const QJSValue &containersModel) const;

    Q_INVOKABLE void updateCountsState(const QJSValue &containersModel,
                                       const QJSValue &projectsModel,
                                       const QJSValue &sheetHandles) const;
    Q_INVOKABLE void updateStatusCountsState(const QJSValue &containersModel,
                                             const QJSValue &sheetHandles) const;

    Q_INVOKABLE void applyStoreState(const QVariant &state, const QJSValue &projectsModel,
                                     const QJSValue &containersModel,
                                     const QJSValue &archivedModel) const;
    Q_INVOKABLE void removeProjectState(const QString &pid, const QJSValue &containersModel,
                                        const QJSValue &projectsModel) const;

    Q_INVOKABLE void spliceTabState(const QString &nid, int idx) const;
    Q_INVOKABLE void performDropState(const QString &fromNid, int fromIdx, const QVariant &spec,
                                      const QJSValue &newNid) const;

    Q_INVOKABLE void adoptLayoutState(const QString &cid, const QVariant &payload) const;
    Q_INVOKABLE QVariantMap closeOtherTabsPlan(const QVariant &layout, const QString &nid,
                                               int idx) const;
    Q_INVOKABLE void closeOtherTabsCommit(const QString &keep) const;

private:
    QVariantList modelRows(const QJSValue &model) const;
    int hostToastIndexIn(const QJSValue &hostToasts, const QString &key) const;
    QObject *engineSingleton(const char *name) const;
    QVariantMap surfaceSpec(const QString &kind) const;
    QString restoreForKind(const QString &kind) const;
    QString kindBase(const QString &kind, const QString &fallbackPrefix) const;
    QString kindGlyph(const QString &kind) const;
    QString defaultTitle(const QString &base, const QString &id) const;
    QJSEngine *engine() const;
    QVariantMap treeFor(const QString &cid, const QString &activeContainerId,
                        const QVariantMap &activeLayout, const QVariant &layouts) const;

    QJSEngine *m_engine = nullptr;
    // 本引擎生命周期内已发放的 sheet id（永不复用；关闭后 handle 摘除仍记住）。
    mutable QSet<QString> m_issuedSheetIds;
};
