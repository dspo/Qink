#include "TerminalAuthority.h"

#include <LoginShellEnv.h>

#include <QByteArray>
#include <QCoreApplication>
#include <QDir>
#include <QFileInfo>
#include <QMetaObject>
#include <QProcessEnvironment>
#include <QTimer>
#include <QUrl>
#include <QVariantMap>
#include <algorithm>
#include <chrono>
#include <cstring>
#include <future>
#include <mutex>
#include <unordered_map>
#include <utility>

#include "../GhosttyTerminal.h"
#include "../GhosttyVt.h"
#include "../Pty.h"
#include "../ShellIntegration.h"
#include "../TermProfile.h"
#include "../Theme.h"
#include "../Types.h"
#include "boundary/ffi.h"
#include "boundary/qt_ownership.h"

namespace {

int64_t nowMs() {
    using std::chrono::duration_cast;
    using std::chrono::milliseconds;
    using std::chrono::system_clock;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

size_t scrollbackMaxBytes(size_t lines, uint16_t cols, uint16_t rows) {
    if (lines == 0) return 0;
    const size_t c = std::clamp<size_t>(cols, 80, 240);
    const size_t rowBytes = 8 + 8 * c;
    const size_t total = lines + std::max<size_t>(rows, 1);
    const size_t grid = total * rowBytes;
    return grid + grid / 24 + (size_t{392} * 1024) * 2;
}

std::string cwdTitleFromPath(const QString &path) {
    if (path.isEmpty()) return {};
    QString local = path;
    if (local.startsWith(QLatin1String("file:"))) {
        // 简单 OSC 7 file:// URI 解析：去 scheme/host，% 解码
        QString rest = local.mid(5);
        if (rest.startsWith(QLatin1String("//"))) {
            rest = rest.mid(2);
            const qsizetype slash = rest.indexOf(QLatin1Char('/'));
            rest = slash >= 0 ? rest.mid(slash) : QString();
        }
        local = QUrl::fromPercentEncoding(rest.toUtf8());
    }
    while (local.size() > 1 && local.endsWith(QLatin1Char('/'))) local.chop(1);
    const qsizetype slash = local.lastIndexOf(QLatin1Char('/'));
    const QString name = slash >= 0 ? local.mid(slash + 1) : local;
    return (name.isEmpty() ? local : name).toStdString();
}

std::string normalizeForegroundCommand(QString cmd) {
    // Pty 已做归一化；这里保持空/非空。
    return cmd.toStdString();
}

}  // namespace

// ======================= AuthoritySubscription =======================

bool AuthoritySubscription::wait(AuthorityEvent *out, int timeoutMs) {
    std::unique_lock<std::mutex> lock(m_mutex);
    if (!m_cv.wait_for(lock, std::chrono::milliseconds(std::max(timeoutMs, 0)),
                       [this] { return !m_queue.empty() || m_closed; }))
        return false;
    if (m_queue.empty()) return false;
    *out = std::move(m_queue.front());
    m_queue.pop_front();
    return true;
}

bool AuthoritySubscription::tryPop(AuthorityEvent *out) {
    std::scoped_lock lock(m_mutex);
    if (m_queue.empty()) return false;
    *out = std::move(m_queue.front());
    m_queue.pop_front();
    return true;
}

void AuthoritySubscription::close() {
    std::function<void()> wake;
    {
        std::scoped_lock lock(m_mutex);
        m_closed = true;
        wake = m_wake;
    }
    m_cv.notify_all();
    if (wake) wake();
}

void AuthoritySubscription::setWakeCallback(std::function<void()> cb) {
    std::scoped_lock lock(m_mutex);
    m_wake = std::move(cb);
}

bool AuthoritySubscription::hasPending() const {
    std::scoped_lock lock(m_mutex);
    return !m_queue.empty() || m_closed;
}

bool AuthoritySubscription::closed() const {
    std::scoped_lock lock(m_mutex);
    return m_closed;
}

size_t AuthoritySubscription::pending() const {
    std::scoped_lock lock(m_mutex);
    return m_queue.size();
}

void AuthoritySubscription::push(AuthorityEvent event) {
    std::function<void()> wake;
    {
        std::scoped_lock lock(m_mutex);
        if (m_closed) return;
        wake = m_wake;
        // 背压：慢观察者不拖慢 controller/PTY。输出事件可在队尾合并/丢弃，
        // 非输出事件保留；队列满时丢弃最旧的可丢弃事件（Output/Title）。
        if (event.kind == AuthorityEvent::Kind::Output && !m_queue.empty()) {
            AuthorityEvent &last = m_queue.back();
            if (last.kind == AuthorityEvent::Kind::Output && last.end == event.start &&
                last.bytes.size() + event.bytes.size() <= size_t{256} * 1024) {
                last.bytes.insert(last.bytes.end(), event.bytes.begin(), event.bytes.end());
                last.end = event.end;
                m_cv.notify_one();
                if (wake) wake();
                return;
            }
        }
        // 队列满：只丢/合并 Output，关键非输出事件（Attached/Resized/
        // ReplayComplete/Exited/ControllerChanged 等）一律保留。
        if (m_queue.size() >= kSubscriberQueueCap && event.kind == AuthorityEvent::Kind::Output) {
            auto it = std::find_if(m_queue.begin(), m_queue.end(), [](const AuthorityEvent &e) {
                return e.kind == AuthorityEvent::Kind::Output;
            });
            if (it != m_queue.end()) m_queue.erase(it);
        }
        m_queue.push_back(std::move(event));
    }
    m_cv.notify_one();
    if (wake) wake();
}

// ======================= Actor =======================

class TerminalAuthority::Actor : public QObject {
public:
    Actor(TerminalAuthority *owner, TerminalId id, TerminalCreate create)
        : m_owner(owner), m_id(id), m_create(std::move(create)) {}

    ~Actor() override {
        if (m_pty) {
            m_pty->terminate(0);
        }
    }

    void start() {
        m_startedAt = nowMs();
        m_theme = m_create.theme;
        m_info.id = m_id;
        m_info.command = m_create.command;
        m_info.args = m_create.args;
        m_info.cwd = m_create.cwd;
        m_info.group_id = m_create.owner;
        m_info.size.cols = m_create.cols > 0 ? m_create.cols : kDefaultCols;
        m_info.size.rows = m_create.rows > 0 ? m_create.rows : kDefaultRows;
        m_info.status = ProcessStatusKind::Running;
        m_info.started_at_ms = m_startedAt;
        m_cellWPx = m_create.cell_w_px > 0 ? m_create.cell_w_px : kDefaultCellWidthPx;
        m_cellHPx = m_create.cell_h_px > 0 ? m_create.cell_h_px : kDefaultCellHeightPx;
        m_cwdTitle = cwdTitleFromPath(QString::fromStdString(m_create.cwd));
        m_userTitle =
            m_create.title.empty() ? std::nullopt : std::optional<std::string>(m_create.title);
        m_info.title = m_userTitle ? *m_userTitle : m_cwdTitle;

        GhosttyCallbacks cb;
        cb.writePty = true;
        cb.titleChanged = [this]() {
            m_oscTitle = m_term.title();
            publishTitleIfChanged();
        };
        cb.pwdChanged = [this]() {
            const std::string pwd = m_term.pwd();
            m_pwd = pwd;
            m_info.cwd = pwd;
            m_cwdTitle = cwdTitleFromPath(QString::fromStdString(pwd));
            publishTitleIfChanged();
            publishInfo();
            AuthorityEvent pv;
            pv.kind = AuthorityEvent::Kind::PwdChanged;
            pv.title = pwd;
            pv.generation = m_generation;
            broadcast(pv);
        };
        cb.size = [this](GhosttySizeReportSize *out) {
            if (!out) return false;
            // 网格读内核当前值（DECCOLM 等内核内 resize 必须如实反映）
            const uint16_t cols = m_term.cols() > 0 ? m_term.cols() : m_info.size.cols;
            const uint16_t rows = m_term.rows() > 0 ? m_term.rows() : m_info.size.rows;
            out->rows = rows;
            out->columns = cols;
            out->cell_width = m_cellWPx;
            out->cell_height = m_cellHPx;
            return true;
        };
        cb.deviceAttributes = [](GhosttyDeviceAttributes *out) {
            if (!out) return false;
            out->primary.conformance_level = GHOSTTY_DA_CONFORMANCE_VT520;
            out->primary.features[0] = GHOSTTY_DA_FEATURE_ANSI_COLOR;
            out->primary.num_features = 1;
            out->secondary.device_type = GHOSTTY_DA_DEVICE_TYPE_VT520;
            out->secondary.firmware_version = 0;
            out->secondary.rom_cartridge = 0;
            out->tertiary.unit_id = 0;
            return true;
        };
        cb.resizeWindow = [this](const GhosttyTerminalResizeWindow *request) {
            if (!request || request->tag != GHOSTTY_TERMINAL_RESIZE_WINDOW_GRID) return;
            m_hasPendingResize = true;
            m_pendingCols = static_cast<int>(request->value.grid.columns);
            m_pendingRows = static_cast<int>(request->value.grid.rows);
        };
        cb.semanticPrompt = [this](GhosttySemanticPromptKind kind,
                                   GhosttySemanticPromptPromptKind promptKind) {
            if (kind == GHOSTTY_SEMANTIC_PROMPT_PROMPT_START) {
                if (promptKind == GHOSTTY_SEMANTIC_PROMPT_PROMPT_PRIMARY ||
                    (!m_promptActive && promptKind == GHOSTTY_SEMANTIC_PROMPT_PROMPT_RIGHT)) {
                    m_promptActive = true;
                } else if (promptKind == GHOSTTY_SEMANTIC_PROMPT_PROMPT_CONTINUATION ||
                           promptKind == GHOSTTY_SEMANTIC_PROMPT_PROMPT_SECONDARY) {
                    // PS2/续行不得按主 prompt 起清屏（zsh 续行重绘只重画当前续行）
                    m_promptActive = false;
                }
            } else if (kind == GHOSTTY_SEMANTIC_PROMPT_OUTPUT_START ||
                       kind == GHOSTTY_SEMANTIC_PROMPT_COMMAND_END) {
                m_promptActive = false;
            }
        };
        cb.reset = [this]() {
            m_oscTitle.clear();
            m_pwd.clear();
            m_colorSchemeReportEnabled = false;
            m_promptActive = false;
            publishTitleIfChanged();
            publishInfo();
        };
        cb.colorScheme = [this](GhosttyColorScheme *out) {
            if (!out) return false;
            *out = m_theme.dark ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT;
            return true;
        };
        // 权威侧不接：BELL / 剪贴板 / 桌面通知 / 进度
        // （颜色方案查询归权威：与 OSC 10/11/12 一样依赖宿主主题配色）。

        std::string error;
        if (!m_term.init(m_info.size.cols, m_info.size.rows, std::move(cb), &error)) {
            markFailed(QString::fromStdString(error).isEmpty() ? QStringLiteral("VT 初始化失败")
                                                               : QString::fromStdString(error));
            return;
        }
        m_term.setScrollbackMaxBytes(scrollbackMaxBytes(10000, m_info.size.cols, m_info.size.rows));
        m_term.setColors(m_theme);
        m_term.setDefaultCursor(true);
        const char decscusr[] = "\x1b[0 q";
        m_term.feed(steer::boundary::ffi::bytesOf(decscusr), sizeof(decscusr) - 1);
        m_term.takePtyWrites();
        for (GhosttyMode mode : {GHOSTTY_MODE_CURSOR_BLINKING, GHOSTTY_MODE_GRAPHEME_CLUSTER}) {
            GhosttyTerminalModeConfig cfg{};
            cfg.mode = mode;
            cfg.value = true;
            m_term.setOption(GHOSTTY_TERMINAL_OPT_MODE_DEFAULT, &cfg);
            m_term.setOption(GHOSTTY_TERMINAL_OPT_MODE, &cfg);
        }
        // Steer 超集：XT checksum 默认开（扩展位 23）、TERMINFO_NAME 与 TERM 一致。
        const bool xtChecksum = true;
        m_term.setOption(GHOSTTY_TERMINAL_OPT_XT_CHECKSUM_REPORT, &xtChecksum);
        const uint8_t xtExt = 23;
        m_term.setOption(GHOSTTY_TERMINAL_OPT_XT_CHECKSUM_EXTENSION, &xtExt);
#if defined(Q_OS_WIN) || defined(_WIN32)
        const bool pull = false;
        m_term.setOption(GHOSTTY_TERMINAL_OPT_RESIZE_PULL_SCROLLBACK, &pull);
#endif
        m_term.setTerminfoName(TermProfile::term().toStdString());
        publishInfo();

        m_pty = steer::boundary::qt::createQt<Pty>(this);
        connect(m_pty, &Pty::started, this, [this]() { onPtyStarted(); });
        connect(m_pty, &Pty::failed, this, [this](const QString &reason) { onPtyFailed(reason); });
        connect(m_pty, &Pty::readyRead, this,
                [this](const QByteArray &data) { onPtyReadyRead(data); });
        connect(m_pty, &Pty::exited, this, [this](int code) { onPtyExited(code); });
        connect(m_pty, &Pty::foregroundChanged, this,
                [this](const QString &cmd) { onForegroundChanged(cmd); });

        // 显式命令/脚手架或真实登录 shell 路径
        if (m_create.args.empty() && m_create.env.empty() && m_create.loginShell) {
            LoginShellEnv::requestEnvironment(this, [this](const QMap<QString, QString> &probed) {
                if (m_cancelLaunch) return;
                TermProfile::ensureResolved(this, [this, probed]() {
                    if (m_cancelLaunch) return;
                    finishTerminfoAndLaunch(probed);
                });
            });
        } else {
            launchShell({}, true);
        }
    }

    void shutdown() {
        m_cancelLaunch = true;
        if (m_pty) {
            m_pty->terminate(0);
        }
    }

    // ---- attach / detach ----

    AttachResult attach(const std::string &attachmentId, uint64_t offset, Role role,
                        bool takeover) {
        AttachResult result;
        result.info = m_info;
        result.generation = m_generation;

        if (m_info.status == ProcessStatusKind::Failed) {
            result.failed = true;
            result.error = m_info.failed_message;
            result.role = Role::Observer;
            result.subscription = makeSubscription(attachmentId, Role::Observer);
            AuthorityEvent ev;
            ev.kind = AuthorityEvent::Kind::Attached;
            ev.info = m_info;
            ev.role = Role::Observer;
            ev.generation = m_generation;
            result.subscription->push(ev);
            AuthorityEvent fail;
            fail.kind = AuthorityEvent::Kind::Failed;
            fail.message = m_info.failed_message;
            result.subscription->push(fail);
            return result;
        }

        Role assigned = role;
        if (role == Role::Controller) {
            if (m_controllerId.empty() || m_controllerId == attachmentId) {
                assigned = Role::Controller;
            } else if (takeover) {
                assigned = Role::Controller;
                auto old = m_attachments.find(m_controllerId);
                if (old != m_attachments.end()) {
                    old->second.role = Role::Observer;
                    AuthorityEvent ch;
                    ch.kind = AuthorityEvent::Kind::ControllerChanged;
                    ch.ours = false;
                    ch.attachmentId = attachmentId;
                    ch.generation = ++m_generation;
                    old->second.subscription->push(ch);
                }
            } else {
                assigned = Role::Observer;
            }
        }
        if (assigned == Role::Controller) {
            m_controllerId = attachmentId;
        }
        result.role = assigned;

        // 快照前先落定在线批：readyRead 时字节已进 replay 缓冲，在线 Output 却是
        // 延后批量广播的（queueOutput）。此刻若直接取快照，新附件会先从缓冲回放
        // 这批字节，随后延迟广播的同一区间再送达一次——双投递（osc_wiring 的 bell
        // 偶发 bells=2：dash 起 printf '\a' 快，正落在窗口里）。先广播给既有附件
        // （新订阅尚未登记，收不到），新附件只经回放拿到这批字节，恰好一次。
        flushOutput();

        auto sub = makeSubscription(attachmentId, assigned);
        result.subscription = sub;

        const ReplayBuffer::ReadResult replay = m_replay.readFrom(offset);
        result.replay = {replay.requestedOffset, replay.availableOffset, replay.endOffset,
                         replay.truncated};
        result.info = m_info;
        result.generation = m_generation;

        AuthorityEvent att;
        att.kind = AuthorityEvent::Kind::Attached;
        att.info = m_info;
        att.role = assigned;
        att.generation = m_generation;
        att.replay = result.replay;
        sub->push(att);

        // replay 字节拆成 ≤8 KiB 的 Output 事件（偏移单调）
        uint64_t off = replay.availableOffset;
        size_t pos = 0;
        while (pos < replay.bytes.size()) {
            const size_t chunk = std::min(kOutputBatchBytes, replay.bytes.size() - pos);
            AuthorityEvent out;
            out.kind = AuthorityEvent::Kind::Output;
            out.start = off;
            out.end = off + chunk;
            out.bytes.assign(replay.bytes.begin() + static_cast<ptrdiff_t>(pos),
                             replay.bytes.begin() + static_cast<ptrdiff_t>(pos + chunk));
            sub->push(std::move(out));
            off += chunk;
            pos += chunk;
        }
        AuthorityEvent done;
        done.kind = AuthorityEvent::Kind::ReplayComplete;
        done.end = replay.endOffset;
        done.generation = m_generation;
        sub->push(done);
        // 已退出的终端：新附件在 replay 之后补发 Exited（带最终状态，语义同
        // 在线时收到 Exited；控制器/观察者都能据它收尾）。
        if (m_info.status == ProcessStatusKind::Exited) {
            AuthorityEvent ex;
            ex.kind = AuthorityEvent::Kind::Exited;
            ex.info = m_info;
            ex.exitCode = m_info.exit_code;
            ex.exitedAtMs = m_info.exited_at_ms.value_or(nowMs());
            ex.end = m_replay.tail();
            ex.generation = m_generation;
            sub->push(ex);
        }
        m_owner->m_generation.store(m_generation, std::memory_order_release);
        return result;
    }

    void detach(const std::string &attachmentId) {
        auto it = m_attachments.find(attachmentId);
        if (it == m_attachments.end()) return;
        const bool wasController = m_controllerId == attachmentId;
        it->second.subscription->close();
        m_attachments.erase(it);
        if (wasController) {
            m_controllerId.clear();
            ++m_generation;
            AuthorityEvent ch;
            ch.kind = AuthorityEvent::Kind::ControllerChanged;
            ch.ours = false;
            ch.attachmentId = attachmentId;
            ch.generation = m_generation;
            broadcast(ch);
            m_owner->m_generation.store(m_generation, std::memory_order_release);
        }
    }

    // ---- input / control / reply ----

    void input(const std::string &attachmentId, uint16_t cols, uint16_t rows,
               const std::vector<uint8_t> &bytes, uint32_t cellWPx, uint32_t cellHPx) {
        auto it = m_attachments.find(attachmentId);
        if (it == m_attachments.end() || it->second.role != Role::Controller) return;
        if (m_info.status != ProcessStatusKind::Running) return;
        if (cellWPx > 0) m_cellWPx = cellWPx;
        if (cellHPx > 0) m_cellHPx = cellHPx;
        if (cols > 0 && rows > 0) applyCanonicalResize(cols, rows);
        if (bytes.empty() || bytes.size() > kMaxInputBytes) return;
        if (m_pty)
            m_pty->write(QByteArray(steer::boundary::ffi::charsOf(bytes.data()),
                                    static_cast<qsizetype>(bytes.size())));
    }

    void control(const std::string &attachmentId, uint16_t cols, uint16_t rows, uint32_t cellWPx,
                 uint32_t cellHPx) {
        auto it = m_attachments.find(attachmentId);
        if (it == m_attachments.end()) return;
        if (m_info.status != ProcessStatusKind::Running) return;
        if (it->second.role != Role::Controller) {
            if (!m_controllerId.empty()) return;
            // 无 controller 时 observer 发 control 取得控制（Interact）
            it->second.role = Role::Controller;
            m_controllerId = attachmentId;
            ++m_generation;
            AuthorityEvent ch;
            ch.kind = AuthorityEvent::Kind::ControllerChanged;
            ch.ours = true;
            ch.generation = m_generation;
            it->second.subscription->push(ch);
            for (auto &[id, att] : m_attachments) {
                if (id == attachmentId) continue;
                AuthorityEvent other;
                other.kind = AuthorityEvent::Kind::ControllerChanged;
                other.ours = false;
                other.generation = m_generation;
                att.subscription->push(other);
            }
        }
        if (cellWPx > 0) m_cellWPx = cellWPx;
        if (cellHPx > 0) m_cellHPx = cellHPx;
        if (cols > 0 && rows > 0) applyCanonicalResize(cols, rows);
    }

    void replyToPty(const std::string &attachmentId, const std::vector<uint8_t> &bytes) {
        auto it = m_attachments.find(attachmentId);
        if (it == m_attachments.end() || it->second.role != Role::Controller) return;
        if (m_info.status != ProcessStatusKind::Running) return;
        if (bytes.empty() || bytes.size() > kMaxInputBytes) return;
        if (m_pty)
            m_pty->write(QByteArray(steer::boundary::ffi::charsOf(bytes.data()),
                                    static_cast<qsizetype>(bytes.size())));
    }

    void rename(std::optional<std::string> title) {
        m_userTitle = title && !title->empty() ? title : std::nullopt;
        publishTitleIfChanged();
    }

    void applyTheme(const TerminalTheme &theme) {
        const bool darkChanged = m_theme.dark != theme.dark;
        m_theme = theme;
        if (!m_term.valid()) return;
        m_term.setColors(m_theme);
        drainAuthorityWrites();
        // mode 2031（颜色方案报告）：只有明暗方案真正翻转才主动告知订阅方，
        // 同方案同步（attach/幂等 setTheme）不制造伪变化事件。
        if (darkChanged && m_term.modeEnabled(GHOSTTY_MODE_COLOR_SCHEME_REPORT))
            reportColorScheme();
    }

    void terminate(int graceMs) {
        if (m_info.status == ProcessStatusKind::Running) {
            if (m_pty && m_pty->running()) {
                m_pty->terminate(std::max(graceMs, 0));
            } else if (!m_pty || !m_pty->running()) {
                // 还没 spawn（异步探针在途）或已不在运行：取消并直接收尾
                m_cancelLaunch = true;
                finishExited(0, QString());
            }
        }
    }

    TerminalSnapshotInfo snapshot() const {
        TerminalSnapshotInfo snap;
        snap.info = m_info;
        snap.text = m_term.formatPlain();
        snap.checkpoint = m_term.formatVtBytes();
        uint16_t cx = 0;
        uint16_t cy = 0;
        if (m_term.raw()) {
            ghostty_terminal_get(m_term.raw(), GHOSTTY_TERMINAL_DATA_CURSOR_X, &cx);
            ghostty_terminal_get(m_term.raw(), GHOSTTY_TERMINAL_DATA_CURSOR_Y, &cy);
        }
        snap.cursor_x = cx;
        snap.cursor_y = cy;
        return snap;
    }

    std::vector<std::string> readRows(std::optional<uint16_t> rows) const {
        const std::string text = m_term.formatPlain();
        std::vector<std::string> lines;
        size_t start = 0;
        while (start <= text.size()) {
            const size_t nl = text.find('\n', start);
            const size_t end = nl == std::string::npos ? text.size() : nl;
            std::string line = text.substr(start, end - start);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            lines.push_back(std::move(line));
            if (nl == std::string::npos) break;
            start = nl + 1;
        }
        // 去掉末尾空行（formatter 通常带一个）
        while (!lines.empty() && lines.back().empty()) lines.pop_back();
        if (rows) {
            const size_t want = *rows;
            if (lines.size() > want)
                lines.erase(lines.begin(), lines.end() - static_cast<ptrdiff_t>(want));
        }
        size_t total = 0;
        for (const auto &l : lines) total += l.size() + 1;
        while (lines.size() > 1 && total > kMaxRowsBytes) {
            total -= lines.front().size() + 1;
            lines.erase(lines.begin());
        }
        if (lines.size() == 1 && lines.front().size() > kMaxRowsBytes)
            lines.front().resize(kMaxRowsBytes);
        return lines;
    }

private:
    struct Attachment {
        std::string id;
        Role role = Role::Observer;
        std::shared_ptr<AuthoritySubscription> subscription;
    };

    std::shared_ptr<AuthoritySubscription> makeSubscription(const std::string &id, Role role) {
        auto sub = std::make_shared<AuthoritySubscription>();
        auto it = m_attachments.find(id);
        if (it != m_attachments.end()) {
            if (m_controllerId == id) {
                m_controllerId.clear();
                ++m_generation;
            }
            it->second.subscription->close();
            m_attachments.erase(it);
        }
        m_attachments[id] = Attachment{id, role, sub};
        return sub;
    }

    void broadcast(const AuthorityEvent &event) {
        for (auto &[id, att] : m_attachments) att.subscription->push(event);
    }

    void publishInfo() {
        m_info.output.head = m_replay.head();
        m_info.output.tail = m_replay.tail();
        m_owner->setMirror(m_info);
        m_owner->m_generation.store(m_generation, std::memory_order_release);
        m_owner->m_replayHead.store(m_replay.head(), std::memory_order_release);
        m_owner->m_replayTail.store(m_replay.tail(), std::memory_order_release);
    }

    void publishTitleIfChanged() {
        std::string effective = m_cwdTitle;
        if (!m_foreground.empty()) effective = m_foreground;
        if (!m_oscTitle.empty()) effective = m_oscTitle;
        if (m_userTitle && !m_userTitle->empty()) effective = *m_userTitle;
        if (effective == m_info.title) return;
        m_info.title = effective;
        ++m_generation;
        publishInfo();
        AuthorityEvent ev;
        ev.kind = AuthorityEvent::Kind::TitleChanged;
        ev.title = effective;
        ev.generation = m_generation;
        ev.info = m_info;
        broadcast(ev);
    }

    void onPtyStarted() {
        m_info.pid = m_pty ? m_pty->pid() : -1;
        m_info.status = ProcessStatusKind::Running;
        publishInfo();
        AuthorityEvent ev;
        ev.kind = AuthorityEvent::Kind::Started;
        ev.info = m_info;
        ev.generation = m_generation;
        broadcast(ev);
    }

    void onPtyFailed(const QString &reason) {
        if (m_cancelLaunch) return;
        markFailed(reason);
    }

    void markFailed(const QString &reason) {
        m_info.status = ProcessStatusKind::Failed;
        m_info.failed_message = reason.toStdString();
        ++m_generation;
        publishInfo();
        m_owner->m_exitedFlag.store(true, std::memory_order_release);
        m_owner->m_exitCv.notify_all();
        AuthorityEvent ev;
        ev.kind = AuthorityEvent::Kind::Failed;
        ev.message = m_info.failed_message;
        ev.generation = m_generation;
        ev.info = m_info;
        broadcast(ev);
    }

    void onPtyReadyRead(const QByteArray &data) {
        if (data.isEmpty()) return;
        const uint64_t startOffset = m_replay.tail();
        const auto *raw = steer::boundary::ffi::bytesOf(data.constData());
        const size_t len = static_cast<size_t>(data.size());
        m_replay.append(raw, len);

        // 权威 VT feed（块序：每块 vt_write 后应用暂存 resize）
        size_t pos = 0;
        while (pos < len) {
            const size_t chunk = std::min<size_t>(size_t{64} * 1024, len - pos);
            m_term.feed(raw + pos, chunk);
            drainAuthorityWrites();
            // mode 2031 由应用置位后库不会自发首报，块边界检测上升沿补发。
            syncColorSchemeReportMode();
            // 块内可能触发了程序化 resize（CSI 8t/DECCOLM 等）：必须先把
            // 本块已 feed 的输出排在 Resized checkpoint 之前发出，否则视图
            // 会先喂 checkpoint（已含本块内容）再喂同一批 Output 字节而重复。
            // 没有尺寸变化时保持输出批合并（不逐块 flush）。
            const bool terminalResized =
                m_term.valid() && m_term.cols() > 0 && m_term.rows() > 0 &&
                (m_term.cols() != m_info.size.cols || m_term.rows() != m_info.size.rows);
            queueOutput(raw + pos, chunk, startOffset + pos);
            if (m_hasPendingResize || terminalResized) {
                flushOutput();
                if (m_hasPendingResize) applyPendingProgramResize();
                // 内核内 resize（DECCOLM 等）后同步 canonical size/PTY/视图
                reconcileTerminalSize();
            }
            if (m_deferredResize && terminalAtGround()) maybeApplyDeferredResize();
            pos += chunk;
        }
        maybeApplyDeferredResize();
        publishInfo();
    }

    void queueOutput(const uint8_t *bytes, size_t len, uint64_t startOffset) {
        if (len == 0) return;
        if (m_pendingOutput.empty()) m_pendingStart = startOffset;
        m_pendingOutput.insert(m_pendingOutput.end(), bytes, bytes + len);
        if (m_pendingOutput.size() >= kOutputBatchBytes) {
            flushOutput();
            return;
        }
        if (!m_pendingScheduled) {
            m_pendingScheduled = true;
            QTimer::singleShot(kOutputBatchDelayMs, this, [this]() {
                m_pendingScheduled = false;
                flushOutput();
            });
        }
    }

    void flushOutput() {
        if (m_pendingOutput.empty()) return;
        AuthorityEvent ev;
        ev.kind = AuthorityEvent::Kind::Output;
        ev.start = m_pendingStart;
        ev.end = m_pendingStart + m_pendingOutput.size();
        ev.bytes = std::move(m_pendingOutput);
        m_pendingOutput.clear();
        broadcast(ev);
    }

    void onPtyExited(int code) { finishExited(code, QString()); }

    void finishExited(int code, const QString &) {
        if (m_info.status == ProcessStatusKind::Exited ||
            m_info.status == ProcessStatusKind::Failed)
            return;
        flushOutput();
        if (m_hasPendingResize) {
            // 退出前落定暂存的程序化 resize？
            m_hasPendingResize = false;
        }
        m_info.status = ProcessStatusKind::Exited;
        m_info.exit_code = code;
        m_info.exited_at_ms = nowMs();
        if (!m_foreground.empty()) {
            const bool wasRunning = !m_foreground.empty();
            m_foreground.clear();
            m_info.foreground.reset();
            if (wasRunning) m_oscTitle.clear();
            publishTitleIfChanged();
        }
        ++m_generation;
        publishInfo();
        m_owner->m_exitedFlag.store(true, std::memory_order_release);
        m_owner->m_exitCv.notify_all();
        AuthorityEvent ev;
        ev.kind = AuthorityEvent::Kind::Exited;
        ev.info = m_info;
        ev.exitCode = code;
        ev.exitedAtMs = m_info.exited_at_ms.value_or(nowMs());
        ev.end = m_replay.tail();
        ev.generation = m_generation;
        broadcast(ev);
    }

    void onForegroundChanged(const QString &command) {
        const bool wasRunning = !m_foreground.empty();
        m_foreground = normalizeForegroundCommand(command);
        if (wasRunning == m_foreground.empty()) m_oscTitle.clear();
        if (m_foreground.empty())
            m_info.foreground.reset();
        else
            m_info.foreground = m_foreground;
        publishTitleIfChanged();
        ++m_generation;
        publishInfo();
        AuthorityEvent ev;
        ev.kind = AuthorityEvent::Kind::ForegroundProcessChanged;
        ev.hasForeground = !m_foreground.empty();
        ev.foreground = m_foreground;
        ev.generation = m_generation;
        ev.info = m_info;
        broadcast(ev);
    }

    void drainAuthorityWrites() {
        auto writes = m_term.takePtyWrites();
        if (!m_pty || !m_pty->running()) return;
        for (const auto &w : writes)
            m_pty->write(QByteArray(w.data(), static_cast<qsizetype>(w.size())));
    }

    void reportColorScheme() {
        if (!m_pty || !m_pty->running()) return;
        char buf[32];
        size_t written = 0;
        const GhosttyColorScheme scheme =
            m_theme.dark ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT;
        if (ghostty_color_scheme_report_encode(scheme, buf, sizeof(buf), &written) !=
                GHOSTTY_SUCCESS ||
            written == 0)
            return;
        m_pty->write(QByteArray(buf, static_cast<qsizetype>(written)));
    }

    void syncColorSchemeReportMode() {
        const bool enabled = m_term.modeEnabled(GHOSTTY_MODE_COLOR_SCHEME_REPORT);
        if (enabled && !m_colorSchemeReportEnabled) reportColorScheme();
        m_colorSchemeReportEnabled = enabled;
    }

    bool terminalAtGround() const {
        if (!m_term.valid()) return false;
        bool ground = false;
        return ghostty_terminal_get(m_term.raw(), GHOSTTY_TERMINAL_DATA_VT_GROUND, &ground) ==
                   GHOSTTY_SUCCESS &&
               ground;
    }

    void maybeApplyDeferredResize() {
        if (!m_deferredResize || !terminalAtGround()) return;
        const uint16_t cols = m_deferredCols;
        const uint16_t rows = m_deferredRows;
        m_deferredResize = false;
        applyCanonicalResize(cols, rows);
    }

    void reconcileTerminalSize() {
        if (!m_term.valid() || !m_pty || !m_pty->running()) return;
        const uint16_t cols = m_term.cols();
        const uint16_t rows = m_term.rows();
        if (cols == 0 || rows == 0 || (cols == m_info.size.cols && rows == m_info.size.rows))
            return;
        if (!terminalAtGround()) {
            m_deferredResize = true;
            m_deferredCols = cols;
            m_deferredRows = rows;
            return;
        }
        flushOutput();
        m_info.size.cols = cols;
        m_info.size.rows = rows;
        ++m_generation;
        m_pty->resize(cols, rows);
        std::string checkpoint = m_term.formatVt();
        publishInfo();
        AuthorityEvent ev;
        ev.kind = AuthorityEvent::Kind::Resized;
        ev.size = m_info.size;
        ev.generation = m_generation;
        ev.checkpoint.assign(checkpoint.begin(), checkpoint.end());
        ev.info = m_info;
        broadcast(ev);
    }

    void applyPendingProgramResize() {
        m_hasPendingResize = false;
        uint16_t cols = m_pendingCols > 0 ? static_cast<uint16_t>(m_pendingCols) : m_info.size.cols;
        uint16_t rows = m_pendingRows > 0 ? static_cast<uint16_t>(m_pendingRows) : m_info.size.rows;
        applyCanonicalResize(cols, rows);
    }

    // 在宽度变更 reflow 前把当前 prompt/输入区清空：libghostty-vt 1.4.0 的
    // prompt 清理在 PageList.resize 之后才执行，reflow 已把宽 prompt 的尾部
    // 空格折出额外行，zsh 收到 SIGWINCH 按固定行数上移重绘就会在 prompt 上方
    // 留白并逐次累积。提前逐行清空 startRow..cursorRow 后 reflow 无内容可折，
    // shell 重绘回到原行数；不用 ED 0 以免误擦 prompt 下方的既有可见内容。
    // 仅 zsh 集成、VT 处于 ground、光标仍在语义 prompt/输入区且非 alt screen 时启用。
    bool clearPromptBeforeResize(uint16_t newCols) {
        if (!m_promptRedraw || !m_promptActive || !m_term.valid()) return false;
        bool ground = false;
        if (ghostty_terminal_get(m_term.raw(), GHOSTTY_TERMINAL_DATA_VT_GROUND, &ground) !=
                GHOSTTY_SUCCESS ||
            !ground)
            return false;
        bool atPrompt = false;
        if (ghostty_terminal_get(m_term.raw(), GHOSTTY_TERMINAL_DATA_CURSOR_AT_PROMPT, &atPrompt) !=
                GHOSTTY_SUCCESS ||
            !atPrompt)
            return false;
        if (m_term.meta().altScreen) return false;
        uint16_t cx = 0;
        uint16_t cy = 0;
        if (ghostty_terminal_get(m_term.raw(), GHOSTTY_TERMINAL_DATA_CURSOR_X, &cx) !=
                GHOSTTY_SUCCESS ||
            ghostty_terminal_get(m_term.raw(), GHOSTTY_TERMINAL_DATA_CURSOR_Y, &cy) !=
                GHOSTTY_SUCCESS)
            return false;
        const int cursorRow = std::clamp<int>(
            static_cast<int>(cy), 0, std::max<int>(static_cast<int>(m_term.rows()) - 1, 0));
        // 按屏幕行语义找当前主 prompt 首行：输入折行/滚动后锚点仍准确
        // （折行输入行是 PROMPT_CONTINUATION，向上直到最近的 PROMPT 行）。
        int startRow = -1;
        for (int row = cursorRow; row >= 0; --row) {
            const auto semantic = m_term.rowSemanticPrompt(static_cast<uint32_t>(row));
            if (semantic && *semantic == GHOSTTY_ROW_SEMANTIC_PROMPT) {
                startRow = row;
                break;
            }
        }
        if (startRow < 0) return false;
        // 缩窄后恢复列必须钳到新宽度内，否则 libghostty resize 会把光标折到下一行。
        const int maxCol = std::max<int>(static_cast<int>(newCols) - 1, 0);
        const int restoreCol = std::clamp<int>(static_cast<int>(cx), 0, maxCol);
        std::string seq;
        for (int row = startRow; row <= cursorRow; ++row) {
            seq += "\x1b[" + std::to_string(row + 1) + ";1H\x1b[2K";
        }
        seq += "\x1b[" + std::to_string(cursorRow + 1) + ";" + std::to_string(restoreCol + 1) + "H";
        feedInternalSequence(seq);
        return true;
    }

    // 权威 VT 的内部写入（非 PTY 输入）：调用方必须保证 VT 处于 ground，
    // 避免截断流中的半个转义/UTF-8 序列。
    void feedInternalSequence(const std::string &seq) {
        const auto *bytes = steer::boundary::ffi::bytesOf(seq.data());
        m_term.feed(bytes, seq.size());
        drainAuthorityWrites();
    }

    void applyCanonicalResize(uint16_t cols, uint16_t rows) {
        cols = std::max<uint16_t>(cols, 1);
        rows = std::max<uint16_t>(rows, 1);
        if (cols == m_info.size.cols && rows == m_info.size.rows) {
            m_deferredResize = false;
            return;
        }
        // 解析器停在半个转义/UTF-8 序列时不能 resize/checkpoint：view 会
        // reset+feed checkpoint 丢掉未完成序列的解析态，后续字节会变可见乱码
        // （注入 pre-clear 也会破坏流）。等下一次输出回到 ground 再落。
        if (!terminalAtGround()) {
            m_deferredResize = true;
            m_deferredCols = cols;
            m_deferredRows = rows;
            return;
        }
        m_deferredResize = false;
        // 已 feed 进权威 VT 但还在输出批合并缓冲里的字节先于 checkpoint 发出：
        // 若晚于 Resized 事件送达，视图会重复喂入（checkpoint 已含它们）。
        flushOutput();
        const bool clearedPrompt = cols != m_info.size.cols && clearPromptBeforeResize(cols);
        m_info.size.cols = cols;
        m_info.size.rows = rows;
        ++m_generation;
        m_term.resize(cols, rows, m_cellWPx, m_cellHPx);
        drainAuthorityWrites();
        if (clearedPrompt) {
            // prompt 已清空，等 shell 在 SIGWINCH 后重绘并重新发 A 锚点；期间
            // 再次 resize 跳过 pre-clear（空行 reflow 不再增长）。
            m_promptActive = false;
        }
        if (m_pty && m_pty->running()) m_pty->resize(cols, rows);
        std::string checkpoint = m_term.formatVt();
        publishInfo();
        AuthorityEvent ev;
        ev.kind = AuthorityEvent::Kind::Resized;
        ev.size = m_info.size;
        ev.generation = m_generation;
        ev.checkpoint.assign(checkpoint.begin(), checkpoint.end());
        ev.info = m_info;
        broadcast(ev);
    }

    void finishTerminfoAndLaunch(const QMap<QString, QString> &probed) {
        m_term.setTerminfoName(TermProfile::term().toStdString());
        launchShell(probed, false);
    }

    void launchShell(const QMap<QString, QString> &base, bool syncExplicit) {
        if (m_cancelLaunch) return;
        QString program = QString::fromStdString(m_create.command);
        if (program.isEmpty()) {
            program = m_create.command.empty() ? LoginShellEnv::loginShellPath() : program;
#if defined(Q_OS_WIN)
            if (program.isEmpty()) program = QStringLiteral("cmd.exe");
#else
            if (program.isEmpty()) program = QStringLiteral("/bin/sh");
#endif
        }
        QStringList args;
        for (const auto &a : m_create.args) args << QString::fromStdString(a);
        const QString cwd = QString::fromStdString(m_create.cwd);
        bool marked = false;
        std::vector<ShellIntegration::Shell> marks;
        if (args.isEmpty() && m_create.loginShell) {
            marks = ShellIntegration::configuredMarks();
            marked = ShellIntegration::applyToLaunch(
                &program, &args, ShellIntegration::shellIntegrationDir(), marks);
            if (!marked) {
#ifdef Q_OS_UNIX
                const QString baseName = QFileInfo(program).fileName();
                if (baseName == QLatin1String("csh") || baseName == QLatin1String("tcsh"))
                    args << QStringLiteral("-i");
                else
                    args << QStringLiteral("-l");
#endif
            }
        }
        m_info.command = program.toStdString();
        m_info.args.clear();
        for (const QString &a : args) m_info.args.push_back(a.toStdString());
        m_info.cwd = m_create.cwd;
        publishInfo();

        // 环境：应用继承 ⊕ 登录探针/显式 env；locale 兜底。
        QProcessEnvironment inherited = QProcessEnvironment::systemEnvironment();
        QMap<QString, QString> merged;
        for (const QString &k : inherited.keys()) merged.insert(k, inherited.value(k));
        for (auto it = base.cbegin(); it != base.cend(); ++it) merged.insert(it.key(), it.value());
        for (const auto &[k, v] : m_create.env)
            merged.insert(QString::fromStdString(k), QString::fromStdString(v));
        LoginShellEnv::ensureLocale(&merged);
        if (marked) {
            const auto shell = ShellIntegration::of(program);
            if (shell && *shell == ShellIntegration::Shell::Zsh) {
                const bool commandMarks = std::find(marks.begin(), marks.end(),
                                                    ShellIntegration::Shell::Zsh) != marks.end();
                ShellIntegration::applyZshEnv(&merged, ShellIntegration::shellIntegrationDir(),
                                              commandMarks);
                m_promptRedraw = true;
            }
        }
#if defined(Q_OS_WIN)
        if (marked) {
            const QString existing = merged.value(QStringLiteral("WSLENV"));
            merged.insert(QStringLiteral("WSLENV"), ShellIntegration::wslenv(existing));
        }
#endif
        QVariantMap env;
        for (auto it = merged.cbegin(); it != merged.cend(); ++it) env.insert(it.key(), it.value());

        if (m_cancelLaunch) return;
        m_pty->start(program, cwd, env, static_cast<int>(m_info.size.cols),
                     static_cast<int>(m_info.size.rows), args);
        (void)syncExplicit;
    }

    TerminalAuthority *m_owner = nullptr;
    TerminalId m_id = 0;
    TerminalCreate m_create;
    TerminalTheme m_theme = TerminalTheme::opencodeDark();
    ProcessInfo m_info;
    GhosttyTerminal m_term;
    ReplayBuffer m_replay;
    Pty *m_pty = nullptr;

    std::unordered_map<std::string, Attachment> m_attachments;
    std::string m_controllerId;
    uint64_t m_generation = 1;
    int64_t m_startedAt = 0;
    uint32_t m_cellWPx = kDefaultCellWidthPx;
    uint32_t m_cellHPx = kDefaultCellHeightPx;
    bool m_colorSchemeReportEnabled = false;
    bool m_hasPendingResize = false;
    int m_pendingCols = 0;
    int m_pendingRows = 0;
    bool m_deferredResize = false;
    uint16_t m_deferredCols = 0;
    uint16_t m_deferredRows = 0;
    // zsh prompt-redraw 工作区（libghostty-vt 1.4.0 的 prompt 清理在 reflow 之后，
    // 见 clearPromptBeforeResize 注释）
    bool m_promptRedraw = false;
    bool m_promptActive = false;

    std::string m_oscTitle;
    std::string m_pwd;
    std::string m_cwdTitle;
    std::string m_foreground;
    std::optional<std::string> m_userTitle;

    std::vector<uint8_t> m_pendingOutput;
    uint64_t m_pendingStart = 0;
    bool m_pendingScheduled = false;
    bool m_cancelLaunch = false;
};

// ======================= TerminalAuthority =======================

std::shared_ptr<TerminalAuthority> TerminalAuthority::create(TerminalId id,
                                                             const TerminalCreate &create) {
    auto auth = std::make_shared<TerminalAuthority>(id, create);
    auto actor = std::make_unique<Actor>(auth.get(), id, create);
    auth->m_actor = actor.release();
    auth->m_actor->moveToThread(&auth->m_thread);
    auth->m_thread.start();
    QMetaObject::invokeMethod(
        auth->m_actor, [a = auth->m_actor]() { a->start(); }, Qt::BlockingQueuedConnection);
    return auth;
}

TerminalAuthority::TerminalAuthority(TerminalId id, const TerminalCreate &create) : m_id(id) {
    ProcessInfo info;
    info.id = id;
    info.command = create.command;
    info.args = create.args;
    info.cwd = create.cwd;
    info.group_id = create.owner;
    info.size.cols = create.cols > 0 ? create.cols : kDefaultCols;
    info.size.rows = create.rows > 0 ? create.rows : kDefaultRows;
    info.title = create.title;
    m_infoMirror = info;
    m_generation.store(1, std::memory_order_release);
}

TerminalAuthority::~TerminalAuthority() {
    Actor *actor = m_actor;
    m_actor = nullptr;
    if (m_thread.isRunning()) {
        if (QThread::currentThread() == &m_thread) {
            // 极少数从 actor 自身线程释放：不能阻塞等自己
            if (actor) {
                actor->shutdown();
                actor->deleteLater();
            }
            m_thread.quit();
            return;
        }
        if (actor) {
            // 标准 Qt worker 收尾：actor 线程内 shutdown，finished 时在所属
            // 线程 deleteLater（禁止在 BlockingQueued 回调里直接 delete 自己，
            // 派发结束后 Qt 仍会访问 receiver/QMetaCallEvent）。
            QObject::connect(&m_thread, &QThread::finished, actor, &QObject::deleteLater);
            QMetaObject::invokeMethod(
                actor, [actor]() { actor->shutdown(); }, Qt::BlockingQueuedConnection);
        }
        m_thread.quit();
        m_thread.wait();
    } else if (actor) {
        static_cast<void>(std::unique_ptr<Actor>(actor));
    }
}

template <typename Fn>
void TerminalAuthority::runOnActor(Fn &&fn, bool blocking) const {
    Actor *actor = m_actor;
    if (!actor) return;
    if (QThread::currentThread() == &m_thread) {
        fn(actor);
        return;
    }
    QMetaObject::invokeMethod(
        actor, [actor, f = std::forward<Fn>(fn)]() mutable { f(actor); },
        blocking ? Qt::BlockingQueuedConnection : Qt::QueuedConnection);
}

void TerminalAuthority::setMirror(const ProcessInfo &info) {
    {
        std::scoped_lock lock(m_infoMutex);
        m_infoMirror = info;
    }
}

ProcessInfo TerminalAuthority::info() const {
    std::scoped_lock lock(m_infoMutex);
    return m_infoMirror;
}

AttachResult TerminalAuthority::attach(const std::string &attachmentId, uint64_t offset, Role role,
                                       bool takeover) {
    std::promise<AttachResult> promise;
    auto future = promise.get_future();
    runOnActor([&](Actor *actor) {
        promise.set_value(actor->attach(attachmentId, offset, role, takeover));
    });
    return future.get();
}

AttachResult TerminalAuthority::attach(TerminalId terminalId, uint64_t offset,
                                       const std::string &attachmentId, Role role, bool takeover) {
    if (terminalId != m_id) {
        AttachResult r;
        r.failed = true;
        r.error = "terminal id mismatch";
        return r;
    }
    return attach(attachmentId, offset, role, takeover);
}

void TerminalAuthority::detach(const std::string &attachmentId) {
    runOnActor([&](Actor *actor) { actor->detach(attachmentId); });
}

void TerminalAuthority::input(const std::string &attachmentId, uint16_t cols, uint16_t rows,
                              const std::vector<uint8_t> &bytes, uint32_t cellWPx,
                              uint32_t cellHPx) {
    runOnActor(
        [attachmentId, cols, rows, bytes, cellWPx, cellHPx](Actor *actor) {
            actor->input(attachmentId, cols, rows, bytes, cellWPx, cellHPx);
        },
        false);
}

void TerminalAuthority::control(const std::string &attachmentId, uint16_t cols, uint16_t rows,
                                uint32_t cellWPx, uint32_t cellHPx) {
    runOnActor([attachmentId, cols, rows, cellWPx, cellHPx](
                   Actor *actor) { actor->control(attachmentId, cols, rows, cellWPx, cellHPx); },
               false);
}

void TerminalAuthority::resizeFor(const std::string &attachmentId, uint16_t cols, uint16_t rows) {
    control(attachmentId, cols, rows);
}

void TerminalAuthority::replyToPty(const std::string &attachmentId,
                                   const std::vector<uint8_t> &bytes) {
    runOnActor([attachmentId, bytes](Actor *actor) { actor->replyToPty(attachmentId, bytes); },
               false);
}

TerminalSnapshotInfo TerminalAuthority::snapshot() const {
    std::promise<TerminalSnapshotInfo> promise;
    auto future = promise.get_future();
    runOnActor([&](Actor *actor) { promise.set_value(actor->snapshot()); });
    return future.get();
}

std::vector<std::string> TerminalAuthority::readRows(std::optional<uint16_t> rows) const {
    std::promise<std::vector<std::string>> promise;
    auto future = promise.get_future();
    runOnActor([&](Actor *actor) { promise.set_value(actor->readRows(rows)); });
    return future.get();
}

void TerminalAuthority::rename(std::optional<std::string> title) {
    runOnActor([&](Actor *actor) { actor->rename(std::move(title)); });
}

void TerminalAuthority::setTheme(const TerminalTheme &theme) {
    // 异步入队（actor FIFO）：后续 snapshot/input 同队列，顺序不丢；避免
    // GUI 线程为一次幂等主题同步阻塞等待 authority actor。
    runOnActor([theme](Actor *actor) { actor->applyTheme(theme); }, false);
}

void TerminalAuthority::terminate(int graceMs) {
    runOnActor([graceMs](Actor *actor) { actor->terminate(graceMs); }, false);
}

bool TerminalAuthority::waitForExit(int timeoutMs) const {
    std::unique_lock<std::mutex> lock(m_exitMutex);
    return m_exitCv.wait_for(lock, std::chrono::milliseconds(std::max(timeoutMs, 0)),
                             [this] { return m_exitedFlag.load(std::memory_order_acquire); });
}

uint64_t TerminalAuthority::replayHead() const {
    return m_replayHead.load(std::memory_order_acquire);
}

uint64_t TerminalAuthority::replayTail() const {
    return m_replayTail.load(std::memory_order_acquire);
}

// ======================= TerminalService =======================

TerminalService::~TerminalService() { shutdown(); }

TerminalService &TerminalService::instance() {
    static TerminalService service;
    return service;
}

TerminalHandle TerminalService::ensure(const std::string &owner, const TerminalCreate &create) {
    std::scoped_lock lock(m_mutex);
    auto it = m_byOwner.find(owner);
    if (it != m_byOwner.end()) {
        auto idIt = m_byId.find(it->second);
        if (idIt != m_byId.end() && idIt->second) return {idIt->first, idIt->second, true};
    }
    TerminalCreate cfg = create;
    if (cfg.owner.empty()) cfg.owner = owner;
    const TerminalId id = m_nextId++;
    auto auth = TerminalAuthority::create(id, cfg);
    m_byId[id] = auth;
    m_byOwner[owner] = id;
    return {id, auth, false};
}

std::shared_ptr<TerminalAuthority> TerminalService::get(TerminalId id) const {
    std::scoped_lock lock(m_mutex);
    auto it = m_byId.find(id);
    return it == m_byId.end() ? nullptr : it->second;
}

std::shared_ptr<TerminalAuthority> TerminalService::getByOwner(const std::string &owner) const {
    std::scoped_lock lock(m_mutex);
    auto it = m_byOwner.find(owner);
    if (it == m_byOwner.end()) return nullptr;
    auto idIt = m_byId.find(it->second);
    return idIt == m_byId.end() ? nullptr : idIt->second;
}

std::optional<TerminalId> TerminalService::idForOwner(const std::string &owner) const {
    std::scoped_lock lock(m_mutex);
    auto it = m_byOwner.find(owner);
    if (it == m_byOwner.end()) return std::nullopt;
    return it->second;
}

std::vector<ProcessInfo> TerminalService::list() const {
    std::vector<std::shared_ptr<TerminalAuthority>> auths;
    {
        std::scoped_lock lock(m_mutex);
        for (const auto &[id, auth] : m_byId)
            if (auth) auths.push_back(auth);
    }
    std::vector<ProcessInfo> out;
    out.reserve(auths.size());
    for (const auto &auth : auths) out.push_back(auth->info());
    return out;
}

std::vector<ProcessInfo> TerminalService::listForOwner(const std::string &owner) const {
    auto auth = getByOwner(owner);
    if (!auth) return {};
    return {auth->info()};
}

std::optional<ProcessInfo> TerminalService::getInfo(TerminalId id) const {
    auto auth = get(id);
    if (!auth) return std::nullopt;
    return auth->info();
}

std::optional<TerminalSnapshotInfo> TerminalService::snapshot(TerminalId id) const {
    auto auth = get(id);
    if (!auth) return std::nullopt;
    return auth->snapshot();
}

std::vector<std::string> TerminalService::readRows(TerminalId id,
                                                   std::optional<uint16_t> rows) const {
    auto auth = get(id);
    if (!auth) return {};
    return auth->readRows(rows);
}

void TerminalService::rename(TerminalId id, std::optional<std::string> title) const {
    if (auto auth = get(id)) auth->rename(std::move(title));
}

bool TerminalService::remove(TerminalId id, int graceMs) {
    std::shared_ptr<TerminalAuthority> auth;
    {
        std::scoped_lock lock(m_mutex);
        auto it = m_byId.find(id);
        if (it == m_byId.end()) return false;
        auth = it->second;
        std::erase_if(m_byOwner, [&](const auto &entry) { return entry.second == id; });
        m_byId.erase(it);
    }
    if (auth) auth->terminate(graceMs);
    return true;
}

bool TerminalService::removeOwner(const std::string &owner, int graceMs) {
    std::optional<TerminalId> id;
    {
        std::scoped_lock lock(m_mutex);
        auto it = m_byOwner.find(owner);
        if (it == m_byOwner.end()) return false;
        id = it->second;
    }
    return remove(*id, graceMs);
}

void TerminalService::shutdown() {
    std::vector<std::shared_ptr<TerminalAuthority>> auths;
    {
        std::scoped_lock lock(m_mutex);
        for (const auto &[id, auth] : m_byId)
            if (auth) auths.push_back(auth);
        m_byOwner.clear();
        m_byId.clear();
    }
    for (const auto &auth : auths) auth->terminate(0);
}

void TerminalService::resetForTests() { shutdown(); }

TerminalHandle TerminalService::createForOwner(
    const std::string &owner, const std::string &command, const std::vector<std::string> &args,
    const std::vector<std::pair<std::string, std::string>> &env, const std::string &cwd,
    uint16_t cols, uint16_t rows) {
    TerminalCreate create;
    create.owner = owner;
    create.command = command;
    create.args = args;
    create.env = env;
    create.cwd = cwd;
    create.cols = cols;
    create.rows = rows;
    create.loginShell = false;
    return ensure(owner, create);
}

size_t TerminalService::activeCount() const {
    std::scoped_lock lock(m_mutex);
    return m_byId.size();
}
