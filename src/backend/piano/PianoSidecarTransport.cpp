#include "PianoSidecarTransport.h"

#include "plugins/shell/SidecarProcess.h"

// 真实传输：进程句柄按地址写（sendToChannel 组帧体并触发懒启动/排队）。
// 进程未跑时帧被 SidecarRuntime 排队，hello 之后按序 flush——本类无状态。

namespace steer::piano {

PianoSidecarTransport::PianoSidecarTransport(plugin::SidecarProcess *process, QString address,
                                             QObject *parent)
    : QObject(parent), m_process(process), m_address(std::move(address)) {}

void PianoSidecarTransport::sendChannelRequest(const QByteArray &payload) {
    if (m_process == nullptr) return;
    m_process->sendToChannel(m_address, payload);
}

QString PianoSidecarTransport::address() const { return m_address; }

}  // namespace steer::piano
