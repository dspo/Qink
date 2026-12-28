#pragma once

#include <QObject>
#include <QString>

#include "PianoConversation.h"

namespace steer::plugin {
class SidecarProcess;
}

namespace steer::piano {

// PianoConversation 的真实传输（docs/piano-protocol.md §2 分帧路由的宿主半边）：
// 控制器把单行 JSON 请求帧交给本类，本类经 SidecarProcess 写到铸造好的频道地址
// 上（帧体 = address + ' ' + payload；分帧与地址前缀归通用层）。非拥有注入：
// 进程句柄与地址归 PianoLink 管，本对象 parent 到会话上随会话析构。
class PianoSidecarTransport : public QObject, public PianoChannelTransport {
    Q_OBJECT

public:
    PianoSidecarTransport(plugin::SidecarProcess *process, QString address, QObject *parent);

    // PianoChannelTransport：payload 原样写到固定频道地址（不解码、不改形）。
    void sendChannelRequest(const QByteArray &payload) override;

    [[nodiscard]] QString address() const;

private:
    plugin::SidecarProcess *const m_process;
    const QString m_address;
};

}  // namespace steer::piano
