#pragma once

#include <QHash>
#include <QObject>
#include <QString>

class QTimer;

// 危险方法宿主确认门（从 SheetBroker 抽出的可 headless 测试状态机）：
//   - 确认 UI 未就绪 → 立即拒绝 not_granted（fail-closed，默认放行被禁止）；
//   - 同一 key 并发确认 → confirmation_in_progress（限流，避免弹窗风暴）；
//   - 挂起期间有独立 timeout：超时按 denied_by_user 拒绝（未派发，无副作用）；
//   - resolve(approved=false) → denied_by_user；resolve(approved=true) → approved 信号。
class SheetConfirmationGate : public QObject {
    Q_OBJECT

public:
    struct RequestResult {
        bool pending = false;
        QString code;
        QString message;
    };

    explicit SheetConfirmationGate(QObject *parent = nullptr);

    void setUiReady(bool ready);
    bool uiReady() const { return m_uiReady; }

    RequestResult request(const QString &requestId, const QString &key, int timeoutMs);
    bool resolve(const QString &requestId, bool allowed);
    bool forget(const QString &requestId);
    bool isPending(const QString &requestId) const;

signals:
    void approved(const QString &requestId);
    void denied(const QString &requestId, const QString &code, const QString &message);

private:
    void removePending(const QString &requestId);

    struct Entry {
        QString key;
        QTimer *timer = nullptr;
    };

    QHash<QString, Entry> m_pending;
    QHash<QString, QString> m_byKey;
    bool m_uiReady = false;
};
