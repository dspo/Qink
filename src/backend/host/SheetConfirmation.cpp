#include "host/SheetConfirmation.h"

#include <QTimer>
#include <algorithm>

#include "boundary/qt_ownership.h"

SheetConfirmationGate::SheetConfirmationGate(QObject *parent) : QObject(parent) {}

void SheetConfirmationGate::setUiReady(bool ready) { m_uiReady = ready; }

SheetConfirmationGate::RequestResult SheetConfirmationGate::request(const QString &requestId,
                                                                    const QString &key,
                                                                    int timeoutMs) {
    if (!m_uiReady) {
        return RequestResult{false, QStringLiteral("not_granted"),
                             QStringLiteral("dangerous methods require host confirmation; "
                                            "confirmation UI unavailable")};
    }
    if (!key.isEmpty() && m_byKey.contains(key)) {
        return RequestResult{false, QStringLiteral("confirmation_in_progress"),
                             QStringLiteral("duplicate dangerous call awaiting confirmation")};
    }
    if (m_pending.contains(requestId)) {
        return RequestResult{false, QStringLiteral("duplicate_request_id"),
                             QStringLiteral("request already awaiting confirmation")};
    }
    auto *timer = steer::boundary::qt::createQt<QTimer>(this);
    timer->setSingleShot(true);
    timer->setInterval(std::max(1, timeoutMs));
    connect(timer, &QTimer::timeout, this, [this, requestId]() {
        if (!m_pending.contains(requestId)) return;
        removePending(requestId);
        emit denied(requestId, QStringLiteral("denied_by_user"),
                    QStringLiteral("confirmation timed out; denied by default"));
    });
    m_pending.insert(requestId, Entry{key, timer});
    if (!key.isEmpty()) m_byKey.insert(key, requestId);
    timer->start();
    return RequestResult{true, {}, {}};
}

bool SheetConfirmationGate::resolve(const QString &requestId, bool allowed) {
    if (!m_pending.contains(requestId)) return false;
    removePending(requestId);
    if (allowed)
        emit approved(requestId);
    else
        emit denied(requestId, QStringLiteral("denied_by_user"),
                    QStringLiteral("dangerous method denied by user"));
    return true;
}

bool SheetConfirmationGate::forget(const QString &requestId) {
    if (!m_pending.contains(requestId)) return false;
    removePending(requestId);
    return true;
}

bool SheetConfirmationGate::isPending(const QString &requestId) const {
    return m_pending.contains(requestId);
}

void SheetConfirmationGate::removePending(const QString &requestId) {
    const auto it = m_pending.find(requestId);
    if (it == m_pending.end()) return;
    const QString key = it.value().key;
    QTimer *timer = it.value().timer;
    m_pending.erase(it);
    if (!key.isEmpty()) m_byKey.remove(key);
    if (timer) {
        timer->stop();
        timer->deleteLater();
    }
}
