#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariantMap>

// SheetExposure：Sheet 自描述能力协议（SheetHandle/SheetLifecycle 的第三份兄弟契约）。
// 每 sheet 一个端点对象，由 SheetBroker 创建并注入 body；body 用它声明 API 目录、
// 上报 kind-specific status，并通过 invokeRequested 响应宿主的方法调用。
// 宿主只校验统一外壳与大小上限，api/params/result 的语义归各 sheet kind 所有。
class SheetExposure : public QObject {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(QString sheetId READ sheetId CONSTANT)
    Q_PROPERTY(bool available READ available WRITE setAvailable NOTIFY availableChanged)
    Q_PROPERTY(QVariantMap declaration READ declaration NOTIFY declarationChanged)
    Q_PROPERTY(QVariantMap status READ status NOTIFY statusChanged)

public:
    explicit SheetExposure(QObject *parent = nullptr);
    explicit SheetExposure(QString sheetId, QObject *parent = nullptr);

    QString sheetId() const { return m_sheetId; }
    bool available() const { return m_available; }
    void setAvailable(bool available);

    QVariantMap declaration() const { return m_declaration; }
    QVariantMap status() const { return m_status; }
    int apiRevision() const { return m_apiRevision; }
    int statusRevision() const { return m_statusRevision; }

    Q_INVOKABLE void declareApi(const QVariantMap &declaration);
    Q_INVOKABLE void reportStatus(const QVariantMap &status);
    Q_INVOKABLE void respond(const QString &requestId, const QVariantMap &result);
    Q_INVOKABLE void shutdown();

    // 宿主 → body：发出一次统一信封调用；body 经 respond() 回传。
    void dispatchInvoke(const QString &requestId, const QString &method, const QVariantMap &params);

    bool hasMethod(const QString &method) const;
    QVariantMap methodDeclaration(const QString &method) const;

signals:
    void availableChanged();
    void declarationChanged();
    void statusChanged();
    void invokeRequested(const QString &requestId, const QString &method,
                         const QVariantMap &params);
    void responseReady(const QString &requestId, const QVariantMap &result);

private:
    void applyDeclaration(const QVariantMap &declaration);
    void applyStatus(const QVariantMap &status);

    QString m_sheetId;
    bool m_available = false;
    QVariantMap m_declaration;
    QVariantMap m_status;
    int m_apiRevision = 0;
    int m_statusRevision = 0;
};
