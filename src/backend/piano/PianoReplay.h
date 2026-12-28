#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QUrl>

#include "PianoConversation.h"

namespace steer::piano {

// 录制回放装配（docs/piano-host.md §12）：bench / qmltest 的 mock 路径入口，
// 不经 sidecar 进程。PianoConversation 本体 QML_UNCREATABLE——生产会话只能经
// PianoLink.attach 获取、随进程槽存活；回放会话是本地对象（传输为无操作汇），
// 与任何进程槽无关，所以这里单开一个 QML 单例作唯一装配口。load 一次装配
// （attach 视图就位 + 回放模式），后续 replayStep / replayAll 走会话自身方法。
class PianoReplay : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    explicit PianoReplay(QObject *parent = nullptr);

    // 装载 piano-harness/mock/<scenario>.json 并返回回放会话；parent 非空时
    // 所有权归调用方对象树（sheet 销毁即回收），空则移交 QML（JS 所有权）。
    // 装载失败（文件缺 / 形状非法）返回 nullptr，原因在 qWarning。
    Q_INVOKABLE steer::piano::PianoConversation *load(const QUrl &file, QObject *parent = nullptr);
};

}  // namespace steer::piano
