#include "PianoReplay.h"

#include <QLoggingCategory>

#include "boundary/qt_ownership.h"

namespace steer::piano {
namespace {
Q_LOGGING_CATEGORY(pianoReplayLog, "steer.piano.replay")
}

PianoReplay::PianoReplay(QObject *parent) : QObject(parent) {}

PianoConversation *PianoReplay::load(const QUrl &file, QObject *parent) {
    // BND-QT-OWNERSHIP：回放会话以裸指针移交调用方对象树 / QML
    PianoConversation *conversation = steer::boundary::qt::createQt<PianoConversation>(parent);
    if (!conversation->loadRecording(file)) {
        qCWarning(pianoReplayLog) << "录制装载失败：" << file.toString()
                                  << conversation->lastError();
        conversation->deleteLater();
        return nullptr;
    }
    return conversation;
}

}  // namespace steer::piano
