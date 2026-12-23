#include "ThinkingSession.h"

// ThinkingSession 契约缺省实现：全部 no-op（纯声明式 QML 侧不实例化本类；mock 期
// 未实现的运维面走这里，子件不必按 mockMode 分叉）。有语义的实现见
// ThinkingPort（mock）与 ThinkingLink.cpp 的每会话端点（real）。
void ThinkingSession::sendUser(const QVariant &, const QVariant &) {}
void ThinkingSession::steer(const QString &) {}
void ThinkingSession::followUp(const QString &) {}
void ThinkingSession::sendWithMode(const QString &, const QString &, const QVariant &) {}
// 带图发送缺省：委托无图版本（子类未覆写 = 丢弃图片、按纯文本发送——mock 期可接受；
// real 端点必须覆写以携图，thinking_link_test 锁定 JSON 形状）。
void ThinkingSession::sendUserWithImages(const QVariant &text, const QVariant &quotes,
                                         const QVariant &) {
    sendUser(text, quotes);
}
void ThinkingSession::steerWithImages(const QString &text, const QVariant &) { steer(text); }
void ThinkingSession::followUpWithImages(const QString &text, const QVariant &) { followUp(text); }
void ThinkingSession::sendWithModeWithImages(const QString &text, const QString &mode,
                                             const QVariant &quotes, const QVariant &) {
    sendWithMode(text, mode, quotes);
}
void ThinkingSession::abort(const QString &) {}
void ThinkingSession::approve(const QString &, const QString &) {}
void ThinkingSession::requestCommands() {}
void ThinkingSession::requestFiles(const QString &) {}
void ThinkingSession::close() {}
void ThinkingSession::requestSnapshot() {}
void ThinkingSession::forceClose() {}
void ThinkingSession::notifyShown(bool) {}

void ThinkingSession::requestQueue() {}
void ThinkingSession::queueRemove(const QString &) {}
void ThinkingSession::queueSetMode(const QString &, const QString &) {}
void ThinkingSession::queueReorder(const QString &, const QString &) {}
void ThinkingSession::queueClear() {}
void ThinkingSession::queueSendNow(const QString &) {}

void ThinkingSession::editUserRow(const QString &, const QString &) {}
void ThinkingSession::retryTurn(const QString &) {}
void ThinkingSession::forkFromRow(const QString &) {}
void ThinkingSession::rewindFiles(const QString &, const QVariant &) {}

void ThinkingSession::copyToClipboard(const QString &) {}
void ThinkingSession::requestModelsFor(const QString &) {}
void ThinkingSession::requestLogin() {}
void ThinkingSession::loginSelect(const QString &) {}
void ThinkingSession::loginCancel() {}
void ThinkingSession::loginApiKey(const QString &, const QString &) {}
void ThinkingSession::requestUsage() {}
void ThinkingSession::setModel(const QString &, const QString &) {}
void ThinkingSession::setApprovalMode(const QString &) {}
void ThinkingSession::setAccessMode(const QString &) {}
void ThinkingSession::setEffort(const QString &) {}
