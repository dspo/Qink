#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QPointer>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

#include "host/SheetExposure.h"
#include "terminal/TerminalItem.h"

// 集成终端的 SheetExposure 实现（terminal.v1，只读面）：读状态/屏幕/近期输出/
// 选区/命令标记。写面（send_input/press_key/send_break）本 MR 不暴露——需先有
// 宿主确认门（broker）+ 有界 run_command（shell integration）+ 执行隔离三者一起。
// TerminalSheet.qml 创建并绑定 exposure/terminalItem；宿主 SheetBroker 路由调用。
class TerminalSheetApi : public QObject {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(SheetExposure *exposure READ exposure WRITE setExposure NOTIFY exposureChanged)
    Q_PROPERTY(TerminalItem *terminalItem READ terminalItem WRITE setTerminalItem NOTIFY
                   terminalItemChanged)
    Q_PROPERTY(QString shellPath READ shellPath WRITE setShellPath NOTIFY shellPathChanged)
    Q_PROPERTY(QString fallbackCwd READ fallbackCwd WRITE setFallbackCwd NOTIFY fallbackCwdChanged)

public:
    explicit TerminalSheetApi(QObject *parent = nullptr);

    SheetExposure *exposure() const { return m_exposure.data(); }
    void setExposure(SheetExposure *exposure);
    TerminalItem *terminalItem() const { return m_terminalItem.data(); }
    void setTerminalItem(TerminalItem *item);
    QString shellPath() const { return m_shellPath; }
    void setShellPath(const QString &shellPath);
    QString fallbackCwd() const { return m_fallbackCwd; }
    void setFallbackCwd(const QString &fallbackCwd);

    Q_INVOKABLE void shutdown();

signals:
    void exposureChanged();
    void terminalItemChanged();
    void shellPathChanged();
    void fallbackCwdChanged();

private:
    void handleInvoke(const QString &requestId, const QString &method, const QVariantMap &params);
    void declareApi();
    void reportStatus();
    void respondOk(const QString &requestId, const QVariantMap &result);
    void respondError(const QString &requestId, const QString &code, const QString &message);
    QVariantMap stateData() const;
    QVariantMap readScreenResult(const QVariantMap &params) const;
    QVariantMap recentOutputResult(const QVariantMap &params) const;
    QVariantMap selectionResult() const;
    QVariantMap commandMarksResult(const QVariantMap &params) const;

    QPointer<SheetExposure> m_exposure;
    QPointer<TerminalItem> m_terminalItem;
    QPointer<TerminalSession> m_session;
    QString m_shellPath;
    QString m_fallbackCwd;
};
