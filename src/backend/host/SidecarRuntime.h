#pragma once

#include <QByteArray>
#include <QList>
#include <QMap>
#include <QObject>
#include <QProcess>
#include <QString>
#include <QStringList>
#include <QVariantMap>
#include <functional>
#include <memory>

#include "SidecarFraming.h"

namespace steer::host {

// 通用 Bun sidecar 的进程监管声明（docs/subapp-framework.md §5.2）。由应用
// Link 按 manifest 声明 + 编译期 dev 路径填充；通用层只认这里的候选与键名，
// 不知道任何应用的状态根/目录语义。
struct SidecarSpec {
    // 程序路径覆盖键（绝对路径原样用，不做存在性检查）："STEER_PI_HARNESS"
    QString envOverride;
    // bundle 候选（相对 applicationDirPath）：{"../Helpers/zu", "zu"}
    QStringList bundleCandidates;
    // 开发树路径（CMake 编译定义注入，Link 填进 spec；空 = 无此候选）
    QString devPath;
    // 显式 argv（不经 shell）；空 = 无参数
    QStringList argv;
    // hello 应答期望的线协议版本（不匹配按握手失败拉黑）
    int protocolVersion = 0;
    // 应用控制路由（hello 历史例外留在这里；框架新 op 走专用路由，PR2 增量）
    QString controlRoute = QStringLiteral("/process");
    // 宿主路由（框架路由，docs §5.2「新 op 走专用路由 /host」）：地址等于它的
    // 入站帧 JSON 解析后经 hostLine 转发，不进数据面。空 = 不设宿主路由（空
    // 地址是公共频道，不能拿它当路由）
    QString hostRoute = QStringLiteral("/host");
    // 分帧方式（manifest runtime.framing 声明）：缺省换行 = Pi 既有线协议
    //（负载不能含 \n）；LengthPrefix = 4 字节大端长度 + 帧体（负载可含 \n 与
    // 任意二进制）。出站、入站与握手帧一律按此分帧
    SidecarFraming framing = SidecarFraming::Newline;
    // 入站单帧上限（默认 32 MiB，协议 §5）；setMaxLineBytes 可临时调小（自检旋钮）
    int maxLineBytes = 32 * 1024 * 1024;
    // stderr 只留尾部供诊断（不读会堆内存，坑清单 §4）
    int stderrTailLines = 200;
    // 退出宽限：关 stdin 后最多等它，超时杀进程组
    int quitWaitMs = 2000;
    // 是否叠登录 shell 环境（机制在共享 helper LoginShellEnv；实际生效还要
    // loginEnvEnabled()——STEER_PI_NO_LOGIN_ENV=1 全局关掉）
    bool loginShellEnv = true;
    // 显式工作目录（空 = 不设置，沿用宿主当前目录）
    QString workingDir;
    // 宿主自定键：最后写、不被登录环境盖掉。值由应用 Link 算好填进来
    //（通用层不知道状态根）；随进程环境而变的值须在冷启前经 setHostEnv 刷新
    QMap<QString, QString> hostEnv;
};

// 通用 sidecar 进程监管（最初抽自 Pi 会话链路：主路径语义逐条保持，错误/边界
// 路径三处无害偏移，见 docs §5.2 迁移表；评审 th_1HQX9M）：懒启动 + 启动前
// 排队 + 登录环境一次性异步探针 + hello 握手版本校验（失败按程序路径拉黑）+
// 按声明分帧（SidecarFraming，缺省换行：整帧超限丢一帧/半帧超限丢到帧边界）+
// stderr 尾部持续读 + 统一收尾 + 关 stdin 宽限杀进程组。三处偏移：
//   1. hello 版本不匹配不再瞬时暴露应答版本（旧先写版本属性并发一次变更
//      再判不匹配，便于诊断）；新不写不发，版本信号由应用 Link 收尾统一发。
//   2. 收尾信号序：旧 pendingDropped → 版本变更 → runningChanged → exited；
//      新 pendingDropped → runningChanged → exited（版本变更移到 Link 的
//      onExited，在 exited 之后）。
//   3. 不带空格的裸行（如 /sessions/<id>）不再按 /sessions/ 前缀进会话分支，
//      一律 route="" 整行作信纸投 default 桥（仅后端违规输入才触发）。
// 分帧层泛化（字节面 + 可声明分帧 + 宿主路由）再添两处，同样只在违规输入下可见：
//   4. 裸的 /process（无空格无负载）按「无空格帧 address=""」归数据面，不再当
//      控制行解析失败丢弃；
//   5. 控制/宿主行 JSON 直接吃字节，非法 UTF-8 按解析失败丢弃（旧先经 QString
//      解码替换成 U+FFFD 后仍能解析；Bun 侧恒输出合法 UTF-8）。
// 普通 QObject，非 QML 暴露——应用 Link 组合它并解释应用语义（路由表/控制
// 面 op），宿主核心不解应用负载（宪法 §3.2）。入站帧体（address + ' ' +
// payload，按第一个空格切；无空格帧 address="" payload=整帧）：控制路由行
// JSON 解析后转发，宿主路由行同理，其余帧字节面盲转发（payload 永远 opaque），
// 文本面（lineReceived）只是它的 UTF-8 视图；出站同理（sendFrame 字节面，
// sendLine 文本面）
class SidecarRuntime : public QObject {
    Q_OBJECT
public:
    explicit SidecarRuntime(const SidecarSpec &spec, QObject *parent = nullptr);
    ~SidecarRuntime() override;

    // 出站帧体（address + ' ' + payload，不含分帧标记——分帧归分帧器；address
    // 可为空 = 公共频道，帧体以空格开头）：运行中直写；否则排队 + 懒启动，
    // 就绪后写在 hello 之后按序 flush
    void sendFrame(const QByteArray &frameBody);

    // 出站整行（路由前缀 + 空格 + 负载，不含换行）：= sendFrame(line.toUtf8())，
    // Pi 既有文本面，行为不变
    void sendLine(const QString &line);

    // 主动结束（关 stdin → quitWaitMs → 杀进程组 → kill 等 1000）。幂等；
    // aboutToQuit 与析构也走这里。主动停不算握手失败（标记另经
    // clearHandshakeBlacklist 清，应用「诊断停」语义）。
    // 未在跑时也不空转：探针在途则取消这次拉起（探针回调不再起进程）、启动中
    //（started 未到）则直接拟断；两条路径都只作废排队帧并通知、不发 exited（进程
    // 从未在消费者眼前跑起来，exited 的语义是「进程终止」）。否则「首条命令已发、
    // 进程尚未起跑」的窗口里 stop 等于没停，进程会在探针回调后起跑并跑到下一次
    // stop（qink-plugin-shell 的 spawn 句柄随 sheet 销毁即 stop，这是产品路径）。
    // 下一条新帧到达才重新启动
    void stop();

    // 清「握手失败不再自动重启」标记（stopBackend 语义：之后允许再拉起）
    void clearHandshakeBlacklist();

    // 入站单帧上限旋钮（仅自检/诊断调小用）。名字保留（既有调用面
    // 不变），内部转给分帧器
    void setMaxLineBytes(int bytes) { m_framer->setMaxFrameBytes(bytes); }

    // 宿主自定键刷新（值随进程环境而变的应用在冷启前调用；最后写不被登录环境盖掉）
    void setHostEnv(const QMap<QString, QString> &env) { m_spec.hostEnv = env; }

    // 从启动队列摘掉满足谓词的帧（应用语义归 Link：如 close 取消尚未发出的
    // open）。帧对通用层 opaque，谓词由应用提供
    void removeQueuedFrames(const std::function<bool(const QByteArray &)> &match);

    // 已包装帧 → 帧体（转调分帧器，分帧方式按 spec 声明）：pendingFramesDropped
    // 交出的是已包装帧，消费方按帧体里的地址分发（qink-plugin-shell 的频道级
    // pendingDropped）时用它还原，不在消费方复制分帧知识
    QByteArray unwrapFrame(const QByteArray &wrapped) const { return m_framer->unwrap(wrapped); }

    bool running() const { return m_running; }
    qint64 pid() const { return m_proc ? m_proc->processId() : 0; }
    QString stderrTail() const { return m_stderrTail.join(u'\n'); }

signals:
    // hello 应答版本匹配（进程就绪）：负载是 hello 应答 JSON 的 QVariantMap
    void ready(const QVariantMap &helloReply);
    // 数据面字节面盲转发（非控制路由、非宿主路由的帧）：按第一个空格切
    // address/payload；无空格帧 address="" payload=整帧。负载对通用层 opaque，
    // 可为任意二进制（含 \n、空格、非 UTF-8 字节）
    void frameReceived(const QString &address, const QByteArray &payload);
    // 数据面文本面：frameReceived 的 UTF-8 视图（route=address、letter=payload；
    // 无空格帧 route="" letter=整行，default 会话兜底语义归应用 Link）。只在
    // 本信号有连接时才解码发出——字节面消费者不付解码代价
    void lineReceived(const QString &route, const QString &letter);
    // 控制路由的非 hello 行（JSON 解析成功）：应用控制 op 归 Link 解释
    void appControlLine(const QVariantMap &payload);
    // 宿主路由行（spec.hostRoute，JSON 解析成功；解析失败告警丢弃）：框架 op
    //（频道建立/关闭等）归插件解释，不进数据面
    void hostLine(const QVariantMap &payload);
    // 进程退出（exitCode 约定：0 正常；大于 0 是退出码或终止它的信号号；
    // -1 启动失败/握手失败）。统一收尾的最后一步
    void exited(int exitCode);
    // 启动不可用（找不到程序/握手失败拉黑中）：队列已作废，应用映射失败通知
    void startFailed(const QString &reason);
    void runningChanged();
    void stderrTailChanged();
    // 统一收尾/启动失败时被作废的原始出站帧（已包装：含分帧标记——换行分帧下
    // 即路由前缀与换行；信封 opaque，路由解析归应用 Link）。仅队列非空时发
    void pendingFramesDropped(const QList<QByteArray> &frames);

private:
    void ensureProcess();
    void startEnvProbe();
    void startBackend(const QString &program);
    void dispatchFrame(const QByteArray &frame);
    void handleHello(const QVariantMap &reply);
    void finishProcess(int exitCode, bool notifyExited = true);
    void failStartup(const QString &reason);
    // 未启动时的 stop 半边：取消在途探针拉起 + 作废排队帧并通知
    void cancelPendingStart();
    QByteArray helloFrame() const;
    QString resolveBackendPath() const;
    [[nodiscard]] QString missingBackendReason() const;

    SidecarSpec m_spec;
    QProcess *m_proc = nullptr;
    bool m_running = false;
    // 入站分帧器（含未到齐的半帧与超限丢弃状态；上限经 setMaxLineBytes 同步）
    std::unique_ptr<SidecarFramer> m_framer;
    // 控制路由/宿主路由的 UTF-8 形态：每帧切分后按字节比对，省去逐帧转码
    const QByteArray m_controlRouteBytes;
    const QByteArray m_hostRouteBytes;
    QList<QByteArray> m_outQueue;  // 启动完成前到达的待写帧（已包装，含分帧标记）
    QStringList m_stderrTail;
    // 握手版本不匹配的后端程序路径：本次运行不再对它自动重启（避免每条
    // 命令重启一次）；换了程序路径（env 指向别的后端）则允许再试
    QString m_handshakeFailedPath;
    // 登录 shell 环境只异步解析一次：探测在途挡住重复启动，结果回来再拉起。
    // 变量值可能带凭据，不要打印它
    bool m_envProbePending = false;
    bool m_envProbed = false;
    // 探针在途时 stop 置位：回调到达不再拉起（下一条新帧清掉它）
    bool m_startCancelled = false;
    QMap<QString, QString> m_probedEnv;
};

}  // namespace steer::host