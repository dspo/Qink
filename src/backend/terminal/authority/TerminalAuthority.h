#pragma once

// 进程内终端权威层（对齐 OpenCode `packages/process-daemon` + `packages/server`
// persistent-pty 语义；无 IPC/HTTP/WS/ticket/CORS/handoff）。
//
// 每终端一个 actor 线程（QThread + event loop，串行处理命令、PTY readyRead、
// 权威 VT feed、replay 追加、订阅者分发、checkpoint 生成与查询应答）。权威 VT
// 是唯一「终端状态」事实源：canonical size、查询应答（DA/XTWINOPS/XT checksum/
// CSI 8t/DECCOLM）、checkpoint/text/rows、exit/title/pwd/foreground。视图层
// 只渲染与输入（write_pty 应答丢弃；剪贴板读走显式 replyToPty）。

#include <QThread>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

#include "../Types.h"
#include "ReplayBuffer.h"

// 常量（可写进 TerminalAuthority.h 便于测试断言，值与 OpenCode 对齐）
inline constexpr size_t kReplayCapacity = size_t{2} * 1024 * 1024;
inline constexpr size_t kOutputBatchBytes = size_t{8} * 1024;
inline constexpr int kOutputBatchDelayMs = 1;
inline constexpr size_t kMaxInputBytes = size_t{1} * 1024 * 1024;
inline constexpr size_t kMaxRowsBytes = size_t{1} * 1024 * 1024;
inline constexpr uint16_t kDefaultCols = 100;
inline constexpr uint16_t kDefaultRows = 30;
inline constexpr uint32_t kDefaultCellWidthPx = 8;
inline constexpr uint32_t kDefaultCellHeightPx = 18;
inline constexpr size_t kSubscriberQueueCap = 1024;

struct AuthorityEvent {
    enum class Kind : uint8_t {
        Attached,
        Output,
        ReplayComplete,
        Resized,
        ControllerChanged,
        Exited,
        TitleChanged,
        PwdChanged,
        ForegroundProcessChanged,
        Failed,
        Closed,
        Started,  // 内部：PTY spawn 成功（view 转成 started 信号）
    };

    Kind kind = Kind::Closed;
    ProcessInfo info;
    Role role = Role::Observer;
    uint64_t generation = 0;
    ReplayWindow replay;
    uint64_t start = 0;
    uint64_t end = 0;
    std::vector<uint8_t> bytes;
    ProcessSize size;
    std::vector<uint8_t> checkpoint;
    std::optional<std::string> attachmentId;
    std::optional<int> exitCode;
    int64_t exitedAtMs = 0;
    std::string title;
    bool ours = false;
    bool hasForeground = false;
    std::string foreground;
    std::string message;
};

// 每个附件一个订阅队列（有界 + 阻塞等待）。
class AuthoritySubscription {
public:
    bool wait(AuthorityEvent *out, int timeoutMs);
    bool tryPop(AuthorityEvent *out);
    void close();
    bool closed() const;
    size_t pending() const;
    void setWakeCallback(std::function<void()> cb);
    bool hasPending() const;

    // actor 内部投递
    void push(AuthorityEvent event);

private:
    mutable std::mutex m_mutex;
    std::condition_variable m_cv;
    std::deque<AuthorityEvent> m_queue;
    bool m_closed = false;
    std::function<void()> m_wake;
};

class TerminalAuthority : public std::enable_shared_from_this<TerminalAuthority> {
public:
    static std::shared_ptr<TerminalAuthority> create(TerminalId id, const TerminalCreate &create);
    ~TerminalAuthority();

    // Engine/Service 通过 create() 构造；公开仅为 std::make_shared 访问。
    TerminalAuthority(TerminalId id, const TerminalCreate &create);
    TerminalAuthority(const TerminalAuthority &) = delete;
    TerminalAuthority &operator=(const TerminalAuthority &) = delete;

    TerminalId id() const { return m_id; }

    // 附件与角色
    // attach 只按 offset 重放（服务端夹到 [head, tail]）；checkpoint/cursor
    // 由 snapshot() / Resized 事件提供，不存在独立 cursor 参数。
    AttachResult attach(const std::string &attachmentId, uint64_t offset, Role role, bool takeover);
    // TerminalId 参数校验等于自身（兼容 ref 命名）
    AttachResult attach(TerminalId terminalId, uint64_t offset, const std::string &attachmentId,
                        Role role, bool takeover);
    void detach(const std::string &attachmentId);

    // 输入 / 控制 / 显式回复通路
    void input(const std::string &attachmentId, uint16_t cols, uint16_t rows,
               const std::vector<uint8_t> &bytes, uint32_t cellWPx = 0, uint32_t cellHPx = 0);
    void control(const std::string &attachmentId, uint16_t cols, uint16_t rows,
                 uint32_t cellWPx = 0, uint32_t cellHPx = 0);
    void resizeFor(const std::string &attachmentId, uint16_t cols, uint16_t rows);
    void replyToPty(const std::string &attachmentId, const std::vector<uint8_t> &bytes);

    // 查询 / 管理
    TerminalSnapshotInfo snapshot() const;
    std::vector<std::string> readRows(std::optional<uint16_t> rows = std::nullopt) const;
    ProcessInfo info() const;
    void rename(std::optional<std::string> title);
    // 同步宿主主题到权威 VT：更新默认前景/背景/光标/调色板，使 OSC 10/11/12
    // 与 CSI ?996n 查询应答反映当前明暗主题；mode 2031 报告开启时补发方案更新。
    void setTheme(const TerminalTheme &theme);
    void terminate(int graceMs);
    uint64_t generation() const { return m_generation.load(std::memory_order_acquire); }

    // 测试/诊断
    bool waitForExit(int timeoutMs) const;
    uint64_t replayHead() const;
    uint64_t replayTail() const;

private:
    class Actor;

    void setMirror(const ProcessInfo &info);

    template <typename Fn>
    void runOnActor(Fn &&fn, bool blocking = true) const;

    TerminalId m_id = 0;
    QThread m_thread;
    Actor *m_actor = nullptr;

    mutable std::mutex m_infoMutex;
    ProcessInfo m_infoMirror;
    std::atomic<uint64_t> m_generation{1};
    std::atomic<bool> m_exitedFlag{false};
    std::atomic<uint64_t> m_replayHead{0};
    std::atomic<uint64_t> m_replayTail{0};
    mutable std::mutex m_exitMutex;
    mutable std::condition_variable m_exitCv;
};

// ---- TerminalService：sheet id ↔ terminal / 附件管理 / 应用生命周期 ----

struct TerminalHandle {
    TerminalId id = 0;
    std::shared_ptr<TerminalAuthority> authority;
    bool reused = false;
};

class TerminalSession;

class TerminalService {
public:
    static TerminalService &instance();

    TerminalHandle ensure(const std::string &owner, const TerminalCreate &create);
    std::shared_ptr<TerminalAuthority> get(TerminalId id) const;
    std::shared_ptr<TerminalAuthority> getByOwner(const std::string &owner) const;
    std::optional<TerminalId> idForOwner(const std::string &owner) const;

    std::vector<ProcessInfo> list() const;
    std::vector<ProcessInfo> listForOwner(const std::string &owner) const;
    std::optional<ProcessInfo> getInfo(TerminalId id) const;
    std::optional<TerminalSnapshotInfo> snapshot(TerminalId id) const;
    std::vector<std::string> readRows(TerminalId id,
                                      std::optional<uint16_t> rows = std::nullopt) const;
    void rename(TerminalId id, std::optional<std::string> title) const;

    // 生命周期：remove 幂等；按 owner 或 id 移除。shutdown 全部 remove(0)。
    bool remove(TerminalId id, int graceMs = 0);
    bool removeOwner(const std::string &owner, int graceMs = 0);
    void shutdown();
    void resetForTests();

    // 视图附件：由 TerminalSession 调用（返回新 view session；ownership 归调用方）。
    // observer=true 为只读观察者（D6）。
    std::shared_ptr<TerminalSession> attachView(const std::string &owner,
                                                const TerminalConfig &config = {},
                                                bool observer = false, bool takeover = false) const;

    // 便捷构造（测试/未来 harness）：指定 command/args/env 创建终端。
    TerminalHandle createForOwner(const std::string &owner, const std::string &command,
                                  const std::vector<std::string> &args = {},
                                  const std::vector<std::pair<std::string, std::string>> &env = {},
                                  const std::string &cwd = {}, uint16_t cols = kDefaultCols,
                                  uint16_t rows = kDefaultRows);

    size_t activeCount() const;

private:
    TerminalService() = default;
    ~TerminalService();

    mutable std::mutex m_mutex;
    TerminalId m_nextId = 1;
    std::unordered_map<TerminalId, std::shared_ptr<TerminalAuthority>> m_byId;
    std::unordered_map<std::string, TerminalId> m_byOwner;
};
