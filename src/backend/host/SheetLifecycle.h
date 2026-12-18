#pragma once

#include <QtQml/qqmlregistration.h>

#include <QJSValue>
#include <QObject>
#include <QString>

// SheetLifecycle：sheet 的终止契约对象（原 Steer/SheetLifecycle.qml 迁 C++）。
// 与 SheetHandle 分离的控制通道：宿主 → sheet requested/proceed/aborted；
// sheet → 宿主 ready/needsTime/askUser/done；forceHook 为宽限到点强制释放兜底。
class SheetLifecycle : public QObject {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(QString sheetId READ sheetId WRITE setSheetId NOTIFY sheetIdChanged)
    Q_PROPERTY(QJSValue forceHook READ forceHook WRITE setForceHook NOTIFY forceHookChanged)

public:
    explicit SheetLifecycle(QObject *parent = nullptr);

    QString sheetId() const;
    void setSheetId(const QString &sheetId);
    QJSValue forceHook() const;
    void setForceHook(const QJSValue &forceHook);

signals:
    void sheetIdChanged();
    void forceHookChanged();

    // ── 宿主 → sheet ──
    // reason: "close" | "archive" | "quit" | "project-removal"
    void requested(const QString &reason);
    // 裁决通过（或无人要问）：可以开始后事；graceMs 是宽限预算
    void proceed(int graceMs);
    // 用户取消：一切照旧，尚未开始的后事不要开始
    void aborted();

    // ── sheet → 宿主：收到 requested 后三选一表态 ──
    void ready();
    void needsTime();
    void askUser(const QString &reason);

    // ── sheet → 宿主：后事办完，资源已释放 ──
    void done();

private:
    QString m_sheetId;
    QJSValue m_forceHook;
};
