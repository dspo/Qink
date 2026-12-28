#pragma once

#include <QtQml/qqmlregistration.h>

#include <QHash>
#include <QImage>
#include <QObject>
#include <QPointer>
#include <QString>
#include <QStringList>
#include <QVariant>
#include <QVariantMap>

#include "host/SheetClient.h"

class QQmlEngine;
class QJSEngine;
class QQuickItem;
class QQuickWindow;
class SheetExposure;
class SheetConfirmationGate;

// SheetBroker：SessionContainer-Sheets 的 Sheet 能力目录与路由（宿主核心）。
//   - 按 sheetId 维护 SheetExposure；SheetHost 注入给 body。
//   - 以调用方 sheetId 反查当前 container；只允许同 container 发现/调用。
//   - 宿主权威字段（kind/标题/布局/位置/可见性/通用状态）由 broker 合并；
//     kind-specific status/API 来自 SheetExposure，宿主不解析其语义。
//   - 对消费方暴露通用 list/get/describe/call/screenshot；调用异步走 callFinished。
//   - 不 include 任何应用头（Browser/Terminal/...），保持 host 边界。
class SheetBroker : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit SheetBroker(QObject *parent = nullptr);

    // 每 sheet 的 exposure 端点（SheetHost 注入；body 通过它 declareApi/reportStatus）。
    Q_INVOKABLE SheetExposure *exposureFor(const QString &sheetId);
    Q_INVOKABLE void releaseExposure(const QString &sheetId);
    // SheetHost 在 Component.onCompleted 注册当前画布/窗口归属，避免多窗口下猜窗口。
    Q_INVOKABLE void registerCanvas(QObject *canvas);
    // 宿主确认门（dangerous 方法）：宿主 UI 就绪后置 true 并连接 confirmationRequested；
    // 未就绪时 dangerous 调用默认拒绝（fail-closed）。resolveConfirmation 由宿主 UI 回执。
    Q_INVOKABLE void setConfirmationUiReady(bool ready);
    Q_INVOKABLE void resolveConfirmation(const QString &requestId, bool approved);

    // 调用方作用域 facade（宿主按 caller sheetId 创建/注入；消费方不直接调用本对象路由面）。
    // 宿主内部接口（非 Q_INVOKABLE）；调用方身份只能由宿主注入，不允许 QML 自报。
    SheetClient *clientFor(const QString &callerSheetId);

    // 路由实现（经 SheetClient 调用；非 Q_INVOKABLE，避免消费方绕过 caller 绑定）。
    QVariantMap listSheets(const QString &callerSheetId) const;
    QVariantMap getSheet(const QString &callerSheetId, const QVariant &target) const;
    QVariantMap describeSheet(const QString &callerSheetId, const QString &targetSheetId) const;
    QVariantMap describeMethod(const QString &callerSheetId, const QString &targetSheetId,
                               const QString &method) const;
    QString callSheet(const QString &callerSheetId, const QString &targetSheetId,
                      const QString &method, const QVariantMap &params);
    QString callSheetWithTimeout(const QString &callerSheetId, const QString &targetSheetId,
                                 const QString &method, const QVariantMap &params, int timeoutMs);
    QVariantMap screenshotSheet(const QString &callerSheetId, const QString &targetSheetId);
    QVariantMap blobInfo(const QString &callerSheetId, const QString &blobId) const;

signals:
    void callFinished(const QString &requestId, const QVariantMap &result);
    // 宿主确认请求（仅 risk==dangerous 方法；UI 未就绪时不会发出，直接 fail-closed）
    void confirmationRequested(const QString &requestId, const QString &callerSheetId,
                               const QString &targetSheetId, const QString &method,
                               const QVariantMap &params);

private:
    struct PendingCall {
        QString callerSheetId;
        QString targetSheetId;
        QString method;
        int apiRevision = 0;
        bool sideEffecting = false;
        bool awaitingConfirmation = false;
        QVariantMap params;
    };

    struct BlobEntry {
        QImage image;
        QString ownerSheetId;
    };

    QObject *shellStore() const;
    QObject *singleton(const char *name) const;
    QQuickItem *registeredCanvas() const;
    QQuickWindow *hostWindow() const;
    QObject *handleFor(const QString &sheetId) const;
    QVariantMap surfaceSpec(const QString &kind) const;
    QString containerForSheet(const QString &sheetId) const;
    QStringList sheetIdsInContainer(const QString &containerId) const;
    QVariantMap layoutInfo(const QString &containerId, const QString &sheetId) const;
    QVariantMap genericStatusOf(const QString &sheetId) const;
    QVariantMap apiSummary(const SheetExposure *exposure) const;
    QVariantMap buildSheetRow(const QString &containerId, const QString &sheetId, int index) const;
    QVariantMap fullSheetDescriptor(const QString &containerId, const QString &sheetId,
                                    int index) const;
    QString resolveTargetSheet(const QString &callerSheetId, const QVariant &target,
                               QVariantMap *error) const;
    QString resolveTargetSheetId(const QString &callerSheetId, const QString &targetSheetId,
                                 QVariantMap *error) const;
    void onExposureResponse(const QString &sheetId, const QString &requestId,
                            const QVariantMap &result);
    void failLater(const QString &requestId, const QString &code, const QString &message);
    QVariantMap errorObject(const QString &code, const QString &message) const;
    QString storeBlob(const QImage &image, const QString &ownerSheetId);

    QHash<QString, SheetExposure *> m_exposures;
    QHash<QString, SheetClient *> m_clients;
    QPointer<QObject> m_canvas;
    QHash<QString, PendingCall> m_pending;
    QHash<QString, BlobEntry> m_blobs;
    SheetConfirmationGate *m_confirmationGate = nullptr;
    QStringList m_blobOrder;
    int m_requestSeq = 0;
    int m_blobSeq = 0;
};
