#include "TerminalSession.h"

#include <QClipboard>
#include <QCoreApplication>
#include <QGuiApplication>
#include <QMetaObject>
#include <QMimeData>
#include <QUrl>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <future>
#include <mutex>
#include <thread>

#include "../Compress.h"
#include "../Theme.h"
#include "../VtCore.h"
#include "../authority/TerminalAuthority.h"
#include "ConnectionState.h"
#include "LoginShellEnv.h"
#include "PublishState.h"
#include "boundary/ffi.h"
#include "boundary/qt_ownership.h"

namespace {

int64_t monoNowMs() {
    using std::chrono::duration_cast;
    using std::chrono::milliseconds;
    using std::chrono::steady_clock;
    return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

uint64_t monoNowNs() {
    using std::chrono::duration_cast;
    using std::chrono::nanoseconds;
    using std::chrono::steady_clock;
    return static_cast<uint64_t>(
        duration_cast<nanoseconds>(steady_clock::now().time_since_epoch()).count());
}

QString cwdTitleFromPath(const QString &path) {
    if (path.isEmpty()) return {};
    QString local = path;
    if (local.startsWith(QLatin1String("file:"))) {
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
    return name.isEmpty() ? local : name;
}

QString sanitizeNotification(const std::string &raw, int maxLen) {
    QString text = QString::fromUtf8(raw.data(), static_cast<qsizetype>(raw.size()));
    QString out;
    out.reserve(text.size());
    for (const QChar &ch : text) {
        const QChar::Category category = ch.category();
        if (category == QChar::Other_Control || category == QChar::Other_Format) continue;
        out.append(ch);
    }
    out = out.trimmed();
    if (out.size() > maxLen) out = out.left(maxLen) + QStringLiteral("…");
    return out;
}

MouseBtn toMouseBtn(GhosttyMouseButton b) {
    switch (b) {
        case GHOSTTY_MOUSE_BUTTON_LEFT:
            return MouseBtn::Left;
        case GHOSTTY_MOUSE_BUTTON_RIGHT:
            return MouseBtn::Right;
        case GHOSTTY_MOUSE_BUTTON_MIDDLE:
            return MouseBtn::Middle;
        case GHOSTTY_MOUSE_BUTTON_FOUR:
            return MouseBtn::WheelUp;
        case GHOSTTY_MOUSE_BUTTON_FIVE:
            return MouseBtn::WheelDown;
        case GHOSTTY_MOUSE_BUTTON_SIX:
            return MouseBtn::WheelLeft;
        case GHOSTTY_MOUSE_BUTTON_SEVEN:
            return MouseBtn::WheelRight;
        case GHOSTTY_MOUSE_BUTTON_EIGHT:
            return MouseBtn::Back;
        case GHOSTTY_MOUSE_BUTTON_NINE:
            return MouseBtn::Forward;
        default:
            return MouseBtn::None;
    }
}

MouseKind toMouseKind(GhosttyMouseAction a) {
    switch (a) {
        case GHOSTTY_MOUSE_ACTION_PRESS:
            return MouseKind::Press;
        case GHOSTTY_MOUSE_ACTION_RELEASE:
            return MouseKind::Release;
        default:
            return MouseKind::Move;
    }
}

void addMouseMods(MouseInput *in, GhosttyMods mods) {
    in->shift = (mods & GHOSTTY_MODS_SHIFT) != 0;
    in->ctrl = (mods & GHOSTTY_MODS_CTRL) != 0;
    in->alt = (mods & GHOSTTY_MODS_ALT) != 0;
    in->cmd = (mods & GHOSTTY_MODS_SUPER) != 0;
}

}  // namespace

// ======================= Worker =======================

class TerminalSession::Worker {
public:
    explicit Worker(TerminalSession *owner)
        : m_owner(owner),
          m_attachmentId(QStringLiteral("view-%1")
                             .arg(steer::boundary::ffi::pointerValue(owner), 0, 16)
                             .toStdString()) {}

    ~Worker() { shutdown(); }

    // ---- setup / start ----

    void startAuthority(std::shared_ptr<TerminalAuthority> authority, TerminalId serviceId,
                        const TerminalConfig &config, bool observer, bool takeover,
                        bool ownsServiceEntry, const QString &attachmentId, bool waitInit) {
        m_authority = std::move(authority);
        m_serviceId = serviceId;
        m_config = config;
        m_observer = observer;
        m_takeover = takeover;
        m_ownsService = ownsServiceEntry;
        if (!attachmentId.isEmpty()) m_attachmentId = attachmentId.toStdString();
        startThread();
        if (waitInit) waitInitialized();
    }

    void startStream(const TerminalConfig &config, const RestoreState &restore, bool waitInit) {
        m_stream = true;
        m_config = config;
        m_restore = restore;
        m_ownsService = false;
        startThread();
        if (waitInit) waitInitialized();
    }

    void waitInitialized() {
        std::unique_lock<std::mutex> lock(m_initMutex);
        m_initCv.wait_for(lock, std::chrono::milliseconds(3000), [this] { return m_initDone; });
    }

    // ---- command posting (thread-safe, called from GUI or any thread) ----

    void setCellPixelSize(int w, int h) {
        Command c;
        c.kind = Kind::SetCellPx;
        c.i1 = w;
        c.i2 = h;
        push(std::move(c));
    }

    void resizeView(int cols, int rows, uint32_t cellW, uint32_t cellH) {
        Command c;
        c.kind = Kind::ResizeView;
        c.i1 = cols;
        c.i2 = rows;
        c.i3 = static_cast<int>(cellW);
        c.i4 = static_cast<int>(cellH);
        push(std::move(c));
    }

    void sendKeyEvent(const TerminalKeyEvent &ev) {
        if (ev.composing) return;
        Command c;
        c.kind = Kind::KeyLegacy;
        c.keyEvent = ev;
        push(std::move(c));
    }

    void sendKeyInput(const KeyInput &input) {
        Command c;
        c.kind = Kind::KeyInput;
        c.keyInput = input;
        push(std::move(c));
    }

    void sendMouseInput(const MouseInput &input) {
        Command c;
        c.kind = Kind::MouseInput;
        c.mouseInput = input;
        push(std::move(c));
    }

    void sendFocus(bool gained) {
        Command c;
        c.kind = Kind::Focus;
        c.flag = gained;
        push(std::move(c));
    }

    void sendMouseLegacy(GhosttyMouseAction action, GhosttyMouseButton button, GhosttyMods mods,
                         const QPointF &surfacePos, const QSizeF &surfaceSize,
                         const QSizeF &cellSize) {
        Command c;
        c.kind = Kind::MouseLegacy;
        c.mouseAction = action;
        c.mouseButton = button;
        c.mods = mods;
        c.p1 = surfacePos;
        c.s1 = surfaceSize;
        c.s2 = cellSize;
        push(std::move(c));
    }

    bool sendMouseWheelSync(MouseWheelFlow flow, GhosttyMods mods, const QPointF &surfacePos,
                            const QSizeF &surfaceSize, const QSizeF &cellSize) {
        Command c;
        c.kind = Kind::WheelSync;
        c.wheelFlow = flow;
        c.mods = mods;
        c.p1 = surfacePos;
        c.s1 = surfaceSize;
        c.s2 = cellSize;
        c.boolP = std::make_shared<std::promise<bool>>();
        auto future = c.boolP->get_future();
        push(std::move(c));
        if (future.wait_for(std::chrono::milliseconds(1500)) != std::future_status::ready)
            return false;
        return future.get();
    }

    void inputRaw(const std::vector<uint8_t> &bytes) {
        Command c;
        c.kind = Kind::InputRaw;
        c.bytes = QByteArray(steer::boundary::ffi::charsOf(bytes.data()),
                             static_cast<qsizetype>(bytes.size()));
        push(std::move(c));
    }

    void pasteText(const QString &text, const QString &clipboardSnapshot) {
        Command c;
        c.kind = Kind::Paste;
        c.text = text;
        c.text2 = clipboardSnapshot;
        push(std::move(c));
    }

    void selectOp(const SelectionOp &op, bool copyOnSelect = false) {
        Command c;
        c.kind = Kind::SelectOp;
        c.selectionOp = op;
        c.flag = copyOnSelect;
        push(std::move(c));
    }

    void selectWordAt(int col, int row) {
        Command c;
        c.kind = Kind::SelectWordAt;
        c.i1 = col;
        c.i2 = row;
        push(std::move(c));
    }

    void selectLineAt(int col, int row) {
        Command c;
        c.kind = Kind::SelectLineAt;
        c.i1 = col;
        c.i2 = row;
        push(std::move(c));
    }

    void selectAll() {
        Command c;
        c.kind = Kind::SelectAll;
        push(std::move(c));
    }

    void clearSelection() {
        Command c;
        c.kind = Kind::ClearSelection;
        push(std::move(c));
    }

    void gesturePress(int col, int row, qint64 timeMs, const QPointF &posPx) {
        Command c;
        c.kind = Kind::GesturePress;
        c.i1 = col;
        c.i2 = row;
        c.i64 = timeMs;
        c.p1 = posPx;
        push(std::move(c));
    }

    void gestureDrag(int col, int row, qint64 timeMs, const QPointF &posPx, qreal surfaceW,
                     qreal surfaceH) {
        Command c;
        c.kind = Kind::GestureDrag;
        c.i1 = col;
        c.i2 = row;
        c.i64 = timeMs;
        c.p1 = posPx;
        c.s1 = QSizeF(surfaceW, surfaceH);
        push(std::move(c));
    }

    void gestureRelease(int col, int row) {
        Command c;
        c.kind = Kind::GestureRelease;
        c.i1 = col;
        c.i2 = row;
        push(std::move(c));
    }

    void scrollOp(const ScrollOp &op) {
        Command c;
        c.kind = Kind::Scroll;
        c.scrollOp = op;
        push(std::move(c));
    }

    void find(std::optional<std::string> needle) {
        Command c;
        c.kind = Kind::Find;
        c.flag = needle.has_value();
        if (needle) c.text = QString::fromStdString(*needle);
        push(std::move(c));
    }

    void findStep(bool older) {
        Command c;
        c.kind = Kind::FindStep;
        c.flag = older;
        push(std::move(c));
    }

    void clearScrollback() {
        Command c;
        c.kind = Kind::ClearScrollback;
        push(std::move(c));
    }

    void setTheme(TerminalTheme theme) {
        Command c;
        c.kind = Kind::SetTheme;
        c.theme = theme;
        push(std::move(c));
    }

    void feedStream(const QByteArray &bytes) {
        Command c;
        c.kind = Kind::FeedStream;
        c.bytes = bytes;
        push(std::move(c));
    }

    void terminate(int graceMs) {
        Command c;
        c.kind = Kind::Terminate;
        c.i1 = graceMs;
        push(std::move(c));
    }

    void interact() {
        Command c;
        c.kind = Kind::Interact;
        push(std::move(c));
    }

    void sendBreak() { writeBytes(std::vector<uint8_t>{0x03}); }

    void writeBytes(const std::vector<uint8_t> &bytes) { inputRaw(bytes); }

    void updateClipboard(const QString &text) {
        Command c;
        c.kind = Kind::UpdateClipboard;
        c.text = text;
        push(std::move(c));
    }

    // ---- snapshot / status (GUI thread) ----

    std::shared_ptr<const TerminalSnapshot> snapshot() {
        std::shared_ptr<const TerminalSnapshot> snap;
        {
            std::scoped_lock lock(m_snapshotMutex);
            snap = m_currentSnapshot;
        }
        if (!m_stream) {
            const bool wanted = m_handoff.read(monoNowNs());
            m_revealed.store(true, std::memory_order_release);
            if (wanted) {
                {
                    std::scoped_lock lock(m_mutex);
                    m_handoffWake = true;
                }
                m_cv.notify_one();
            }
        }
        return snap;
    }

    std::shared_ptr<const TerminalSnapshot> peek() const {
        std::scoped_lock lock(m_snapshotMutex);
        return m_currentSnapshot;
    }

    uint64_t generation() const { return m_generationAtomic.load(std::memory_order_acquire); }
    bool revealed() const { return m_revealed.load(std::memory_order_acquire); }
    int64_t cursorOffset() const { return m_cursorOffset.load(std::memory_order_acquire); }

    SessionStatus status() const {
        std::scoped_lock lock(m_statusMutex);
        return m_status;
    }

    qint64 pid() const { return m_authority ? static_cast<qint64>(m_authority->info().pid) : -1; }

    QString connectionStateName() const {
        std::scoped_lock lock(m_connectionNameMutex);
        return m_connectionName;
    }

    std::optional<std::string> selectedTextSync() {
        Command c;
        c.kind = Kind::QuerySelectionText;
        c.strOptP = std::make_shared<std::promise<std::optional<std::string>>>();
        auto f = c.strOptP->get_future();
        push(std::move(c));
        if (f.wait_for(std::chrono::milliseconds(1500)) != std::future_status::ready)
            return std::nullopt;
        return f.get();
    }

    std::optional<std::string> selectedHtmlSync() {
        Command c;
        c.kind = Kind::QuerySelectionHtml;
        c.strOptP = std::make_shared<std::promise<std::optional<std::string>>>();
        auto f = c.strOptP->get_future();
        push(std::move(c));
        if (f.wait_for(std::chrono::milliseconds(1500)) != std::future_status::ready)
            return std::nullopt;
        return f.get();
    }

    std::optional<std::string> recentOutputSync(int maxLines) {
        Command c;
        c.kind = Kind::RecentOutput;
        c.i1 = maxLines;
        c.strOptP = std::make_shared<std::promise<std::optional<std::string>>>();
        auto f = c.strOptP->get_future();
        push(std::move(c));
        if (f.wait_for(std::chrono::milliseconds(1500)) != std::future_status::ready)
            return std::nullopt;
        return f.get();
    }

    bool hasSelectionSync() {
        Command c;
        c.kind = Kind::QueryHasSelection;
        c.boolP = std::make_shared<std::promise<bool>>();
        auto f = c.boolP->get_future();
        push(std::move(c));
        if (f.wait_for(std::chrono::milliseconds(1500)) != std::future_status::ready) return false;
        return f.get();
    }

    std::optional<std::string> hyperlinkAtSync(int col, int row) {
        Command c;
        c.kind = Kind::QueryHyperlink;
        c.i1 = col;
        c.i2 = row;
        c.strOptP = std::make_shared<std::promise<std::optional<std::string>>>();
        auto f = c.strOptP->get_future();
        push(std::move(c));
        if (f.wait_for(std::chrono::milliseconds(1500)) != std::future_status::ready)
            return std::nullopt;
        return f.get();
    }

    std::vector<VtEvent> drainEvents() {
        std::scoped_lock lock(m_eventMutex);
        std::vector<VtEvent> out;
        out.swap(m_drainedEvents);
        return out;
    }

    void shutdown() {
        if (!m_thread.joinable()) return;
        {
            std::scoped_lock lock(m_mutex);
            m_stop = true;
        }
        m_cv.notify_all();
        if (m_sub) {
            // 唤醒可能阻塞在 wait 的 worker（worker 不直接 wait sub->wait，而用 cv）
            m_cv.notify_all();
        }
        m_thread.join();
    }

private:
    enum class Kind {
        SetCellPx,
        ResizeView,
        KeyLegacy,
        KeyInput,
        MouseLegacy,
        MouseInput,
        WheelSync,
        Focus,
        InputRaw,
        Paste,
        SelectOp,
        SelectWordAt,
        SelectLineAt,
        SelectAll,
        ClearSelection,
        GesturePress,
        GestureDrag,
        GestureRelease,
        Scroll,
        Find,
        FindStep,
        ClearScrollback,
        SetTheme,
        FeedStream,
        Terminate,
        Interact,
        UpdateClipboard,
        RecentOutput,
        QuerySelectionText,
        QuerySelectionHtml,
        QueryHasSelection,
        QueryHyperlink,
    };

    struct Command {
        Kind kind = Kind::SetCellPx;
        int i1 = 0;
        int i2 = 0;
        int i3 = 0;
        int i4 = 0;
        qint64 i64 = 0;
        bool flag = false;
        GhosttyMods mods = 0;
        GhosttyMouseAction mouseAction = GHOSTTY_MOUSE_ACTION_PRESS;
        GhosttyMouseButton mouseButton = GHOSTTY_MOUSE_BUTTON_UNKNOWN;
        MouseWheelFlow wheelFlow = MouseWheelFlow::Up;
        QPointF p1;
        QPointF p2;
        QSizeF s1;
        QSizeF s2;
        TerminalKeyEvent keyEvent;
        KeyInput keyInput;
        MouseInput mouseInput;
        ScrollOp scrollOp;
        SelectionOp selectionOp;
        TerminalTheme theme;
        QString text;
        QString text2;
        QByteArray bytes;
        std::shared_ptr<std::promise<bool>> boolP;
        std::shared_ptr<std::promise<std::optional<std::string>>> strOptP;
    };

    void push(Command command) {
        {
            std::scoped_lock lock(m_mutex);
            if (m_stop) return;
            m_commands.push_back(std::move(command));
        }
        m_cv.notify_one();
    }

    void startThread() {
        if (m_thread.joinable()) return;
        m_thread = std::thread([this] { run(); });
    }

    bool hasCommands() const { return !m_commands.empty(); }

    void post(std::function<void()> fn) {
        if (m_owner) QMetaObject::invokeMethod(m_owner, std::move(fn), Qt::QueuedConnection);
    }

    void setStatus(SessionStatus status) {
        {
            std::scoped_lock lock(m_statusMutex);
            m_status = std::move(status);
        }
    }

    void setConnectionName(const char *name) {
        {
            std::scoped_lock lock(m_connectionNameMutex);
            m_connectionName = QString::fromLatin1(name);
        }
        const QString q = QString::fromLatin1(name);
        post([owner = m_owner, q] { owner->deliverConnection(q); });
    }

    // ---- thread main ----
    void run() {
        if (!setup()) {
            cleanup();
            {
                std::scoped_lock lock(m_initMutex);
                m_initDone = true;
            }
            m_initCv.notify_all();
            return;
        }
        {
            std::scoped_lock lock(m_initMutex);
            m_initDone = true;
        }
        m_initCv.notify_all();

        while (true) {
            {
                std::scoped_lock lock(m_mutex);
                if (m_stop) break;
            }
            const int64_t now = monoNowMs();
            processCommands();
            processAuthorityEvents(now);
            processTimers(now);
            drainVtEvents();
            drainCoreReplies();
            maybePublish(now);
            compressTick(now);
            waitForWork();
        }
        cleanup();
    }

    bool setup() {
        const uint16_t cols = m_config.cols > 0 ? m_config.cols : 80;
        const uint16_t rows = m_config.rows > 0 ? m_config.rows : 24;
        m_cellWPx = m_config.cell_w_px > 0 ? m_config.cell_w_px : kDefaultCellWidthPx;
        m_cellHPx = m_config.cell_h_px > 0 ? m_config.cell_h_px : kDefaultCellHeightPx;
        m_core = std::make_unique<VtCore>();

        if (m_stream) {
            std::string err;
            if (!m_core->init(cols, rows, m_config.scrollback_lines, m_config.theme, &err)) {
                markFailed(QString::fromStdString(err));
                return false;
            }
            if (!m_restore.buffer.empty())
                m_core->feed(m_restore.buffer.data(), m_restore.buffer.size());
            m_viewCols = cols;
            m_viewRows = rows;
            setStatus({SessionStatusKind::Connected, std::nullopt, {}});
            setConnectionName("Live");
            setProgress(0, -1);
            drainVtEvents();
            m_dirty = true;
            m_dirtyUrgency = session::Urgency::Immediate;
            publishSnapshot(true, false);
            m_compress = std::make_unique<Compress>(m_core->compressionActivity(), monoNowMs());
            return true;
        }

        if (!m_authority) {
            markFailed(QStringLiteral("缺少 authority"));
            return false;
        }
        // 视图/权威共用宿主主题事实源（attach 既有 authority 或复用时也校正一次）：
        // 权威 VT 的 OSC 10/11/12 与 CSI ?996n 应答依赖它。
        m_authority->setTheme(m_config.theme);

        // 初始快照：head==0 整段 replay；否则 checkpoint + cursor 之后 replay。
        TerminalSnapshotInfo snap = m_authority->snapshot();
        if (snap.info.status == ProcessStatusKind::Failed) {
            markFailed(QString::fromStdString(snap.info.failed_message));
            return false;
        }
        const uint16_t ccols = snap.info.size.cols > 0 ? snap.info.size.cols : cols;
        const uint16_t crows = snap.info.size.rows > 0 ? snap.info.size.rows : rows;
        m_viewCols = ccols;
        m_viewRows = crows;
        std::string err;
        if (!m_core->init(ccols, crows, m_config.scrollback_lines, m_config.theme, &err)) {
            markFailed(QString::fromStdString(err));
            return false;
        }
        m_core->setCellPixelSize(m_cellWPx, m_cellHPx);
        uint64_t attachOffset = 0;
        if (snap.info.output.head != 0 && !snap.checkpoint.empty()) {
            m_core->feed(snap.checkpoint.data(), snap.checkpoint.size());
            attachOffset = snap.info.output.tail;
        }
        m_core->setClipboardReader([this](bool granted, bool, std::string *out) {
            if (!granted || !out) return false;
            *out = m_clipboardText;
            return true;
        });

        const Role requested = m_observer ? Role::Observer : Role::Controller;
        AttachResult res = m_authority->attach(m_attachmentId, attachOffset, requested, m_takeover);
        m_sub = res.subscription;
        if (!m_sub) {
            markFailed(QStringLiteral("终端附加失败"));
            return false;
        }
        m_sub->setWakeCallback([this]() { m_cv.notify_one(); });
        m_role = res.role;
        m_controller = res.role == Role::Controller;
        m_info = res.info;
        m_generation = res.generation;
        m_generationAtomic.store(res.generation, std::memory_order_release);
        m_sizing.kind = session::SizingKind::Sized;
        m_sizing.size = {ccols, crows};
        m_connection = session::Connection::initial();
        // 初始 pane 尺寸先声张为 canonical size：ReplayComplete 后 controller
        // 会发一帧 control，保证 Live 即 Sized（用户不 resize 也能立刻输入）。
        m_connection.desired = session::Size{ccols, crows};
        m_compress = std::make_unique<Compress>(m_core->compressionActivity(), monoNowMs());

        if (!res.info.title.empty()) postTitle(QString::fromStdString(res.info.title));
        if (!res.info.cwd.empty() && res.info.cwd.starts_with("file:"))
            postPwd(QString::fromStdString(res.info.cwd));

        if (res.failed || res.info.status == ProcessStatusKind::Failed) {
            markFailed(QString::fromStdString(res.failed ? res.error : res.info.failed_message));
            return false;
        }
        if (res.info.status == ProcessStatusKind::Running && res.info.pid >= 0)
            deliverStartedOnce();
        if (res.info.status == ProcessStatusKind::Exited)
            handleExited(res.info.exit_code.value_or(-1));

        // 先给恢复后的画面一张快照（handoff 标记未读；UI 读走后继续发布）。
        m_dirty = true;
        m_dirtyUrgency = session::Urgency::Immediate;
        publishSnapshot(true, false);
        return true;
    }

    void cleanup() {
        if (m_sub) {
            if (m_authority) m_authority->detach(m_attachmentId);
            m_sub->close();
            m_sub.reset();
        }
        if (m_ownsService && !m_serviceRemoved && m_serviceId != 0) {
            m_serviceRemoved = true;
            TerminalService::instance().remove(m_serviceId, 0);
        }
        m_authority.reset();
        m_core.reset();
        m_compress.reset();
    }

    // ---- commands ----

    void processCommands() {
        std::deque<Command> local;
        {
            std::scoped_lock lock(m_mutex);
            local.swap(m_commands);
            m_handoffWake = false;
        }
        for (Command &cmd : local) executeCommand(&cmd);
    }

    void executeCommand(Command *cmdPtr) {
        Command &cmd = *cmdPtr;
        if (!m_core) return;
        const int64_t now = monoNowMs();
        switch (cmd.kind) {
            case Kind::SetCellPx: {
                if (cmd.i1 > 0) m_cellWPx = static_cast<uint32_t>(cmd.i1);
                if (cmd.i2 > 0) m_cellHPx = static_cast<uint32_t>(cmd.i2);
                m_core->setCellPixelSize(m_cellWPx, m_cellHPx);
                if (m_stream) {
                    m_core->resize(m_core->cols(), m_core->rows(), m_cellWPx, m_cellHPx);
                    markDirty(session::Urgency::Immediate);
                } else if (m_authority && m_controller && m_haveViewSize) {
                    m_authority->control(m_attachmentId, m_viewCols, m_viewRows, m_cellWPx,
                                         m_cellHPx);
                }
                break;
            }
            case Kind::ResizeView: {
                if (cmd.i3 > 0) m_cellWPx = static_cast<uint32_t>(cmd.i3);
                if (cmd.i4 > 0) m_cellHPx = static_cast<uint32_t>(cmd.i4);
                const uint16_t cols = static_cast<uint16_t>(std::max(cmd.i1, 1));
                const uint16_t rows = static_cast<uint16_t>(std::max(cmd.i2, 1));
                m_viewCols = cols;
                m_viewRows = rows;
                m_haveViewSize = true;
                m_core->setCellPixelSize(m_cellWPx, m_cellHPx);
                if (m_stream) {
                    m_core->resize(cols, rows, m_cellWPx, m_cellHPx);
                    markDirty(session::Urgency::Immediate);
                } else {
                    auto immediate = m_sizing.sampled({cols, rows}, now);
                    if (immediate) applyViewSize(*immediate);
                }
                break;
            }
            case Kind::KeyLegacy: {
                const auto &ev = cmd.keyEvent;
                const KeyAction action =
                    ev.action == GHOSTTY_KEY_ACTION_RELEASE  ? KeyAction::Release
                    : ev.action == GHOSTTY_KEY_ACTION_REPEAT ? KeyAction::Repeat
                                                             : KeyAction::Press;
                const uint8_t effective = static_cast<uint8_t>(ev.mods & ~ev.consumedMods);
                const std::string text = ev.utf8.toStdString();
                const std::string bytes = m_core->encodeKeyRaw(
                    action, ev.key, effective, static_cast<uint8_t>(ev.consumedMods), text,
                    ev.unshiftedCodepoint, true);
                submitInput(bytes, true);
                break;
            }
            case Kind::KeyInput: {
                const std::string bytes = m_core->encodeKey(cmd.keyInput);
                submitInput(bytes, true);
                break;
            }
            case Kind::MouseInput: {
                const std::string bytes = m_core->encodeMouse(cmd.mouseInput);
                if (!bytes.empty()) submitInput(bytes, true);
                break;
            }
            case Kind::MouseLegacy: {
                MouseInput in;
                in.kind = toMouseKind(cmd.mouseAction);
                in.button = toMouseBtn(cmd.mouseButton);
                addMouseMods(&in, cmd.mods);
                in.x_px = static_cast<float>(cmd.p1.x());
                in.y_px = static_cast<float>(cmd.p1.y());
                const uint32_t cw = static_cast<uint32_t>(std::max(cmd.s2.width(), 1.0));
                const uint32_t ch = static_cast<uint32_t>(std::max(cmd.s2.height(), 1.0));
                const uint16_t cols = static_cast<uint16_t>(
                    std::max(cmd.s1.width() / std::max(cmd.s2.width(), 1.0), 1.0));
                const uint16_t rows = static_cast<uint16_t>(
                    std::max(cmd.s1.height() / std::max(cmd.s2.height(), 1.0), 1.0));
                const std::string bytes = m_core->encodeMouseAt(in, cols, rows, cw, ch);
                if (!bytes.empty()) submitInput(bytes, true);
                break;
            }
            case Kind::WheelSync: {
                GhosttyMouseButton btn = GHOSTTY_MOUSE_BUTTON_FOUR;
                switch (cmd.wheelFlow) {
                    case MouseWheelFlow::Up:
                        btn = GHOSTTY_MOUSE_BUTTON_FOUR;
                        break;
                    case MouseWheelFlow::Down:
                        btn = GHOSTTY_MOUSE_BUTTON_FIVE;
                        break;
                    case MouseWheelFlow::Left:
                        btn = GHOSTTY_MOUSE_BUTTON_SIX;
                        break;
                    case MouseWheelFlow::Right:
                        btn = GHOSTTY_MOUSE_BUTTON_SEVEN;
                        break;
                }
                const uint32_t cw = static_cast<uint32_t>(std::max(cmd.s2.width(), 1.0));
                const uint32_t ch = static_cast<uint32_t>(std::max(cmd.s2.height(), 1.0));
                const uint16_t cols = static_cast<uint16_t>(
                    std::max(cmd.s1.width() / std::max(cmd.s2.width(), 1.0), 1.0));
                const uint16_t rows = static_cast<uint16_t>(
                    std::max(cmd.s1.height() / std::max(cmd.s2.height(), 1.0), 1.0));
                auto makeInput = [&](GhosttyMouseAction action) {
                    MouseInput in;
                    in.kind = toMouseKind(action);
                    in.button = toMouseBtn(btn);
                    addMouseMods(&in, cmd.mods);
                    in.x_px = static_cast<float>(cmd.p1.x());
                    in.y_px = static_cast<float>(cmd.p1.y());
                    return in;
                };
                const std::string press = m_core->encodeMouseAt(
                    makeInput(GHOSTTY_MOUSE_ACTION_PRESS), cols, rows, cw, ch);
                const std::string release = m_core->encodeMouseAt(
                    makeInput(GHOSTTY_MOUSE_ACTION_RELEASE), cols, rows, cw, ch);
                bool produced = !press.empty();
                if (produced) {
                    std::string combined = press;
                    combined += release;
                    submitInput(combined, true);
                }
                if (cmd.boolP) cmd.boolP->set_value(produced);
                break;
            }
            case Kind::Focus: {
                const std::string bytes = m_core->encodeFocus(cmd.flag);
                if (!bytes.empty()) submitInput(bytes, true);
                break;
            }
            case Kind::InputRaw: {
                submitInput(cmd.bytes.toStdString(), true);
                break;
            }
            case Kind::Paste: {
                if (!cmd.text2.isNull()) m_clipboardText = cmd.text2.toStdString();
                const std::string bytes = m_core->encodePaste(cmd.text.toStdString());
                if (!bytes.empty()) submitInput(bytes, true);
                break;
            }
            case Kind::SelectOp: {
                m_core->select(cmd.selectionOp);
                if (cmd.flag) copySelection(true);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::SelectWordAt: {
                m_core->select(SelectionOp::word(GridPoint::viewport(
                    static_cast<uint16_t>(cmd.i1), static_cast<uint16_t>(cmd.i2))));
                copySelection(true);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::SelectLineAt: {
                m_core->select(SelectionOp::line(GridPoint::viewport(
                    static_cast<uint16_t>(cmd.i1), static_cast<uint16_t>(cmd.i2))));
                copySelection(true);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::SelectAll: {
                m_core->select(SelectionOp::all());
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::ClearSelection: {
                m_core->select(SelectionOp::clear());
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::GesturePress: {
                handleGesturePress(cmd.i1, cmd.i2, cmd.i64);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::GestureDrag: {
                handleGestureDrag(cmd.i1, cmd.i2);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::GestureRelease: {
                handleGestureRelease(cmd.i1, cmd.i2);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::Scroll: {
                m_core->scroll(cmd.scrollOp);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::Find: {
                m_core->find(cmd.flag ? std::optional<std::string>(cmd.text.toStdString())
                                      : std::nullopt);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::FindStep: {
                m_core->findStep(cmd.flag);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::ClearScrollback: {
                m_core->clearScrollback();
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::SetTheme: {
                m_core->setTheme(cmd.theme);
                if (m_authority) m_authority->setTheme(cmd.theme);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case Kind::FeedStream: {
                if (m_stream) {
                    const QByteArray b = cmd.bytes;
                    m_core->feed(steer::boundary::ffi::bytesOf(b.constData()),
                                 static_cast<size_t>(b.size()));
                    drainVtEvents();
                    markDirty(session::Urgency::Replaceable);
                }
                break;
            }
            case Kind::Terminate: {
                if (m_stream) {
                    if (m_status.kind != SessionStatusKind::Exited) {
                        setStatus({SessionStatusKind::Exited, 0, {}});
                        handleExited(0);
                    }
                } else if (m_authority) {
                    if (m_ownsService && m_serviceId != 0) {
                        m_serviceRemoved = true;
                        TerminalService::instance().remove(m_serviceId, cmd.i1);
                    } else {
                        m_authority->terminate(cmd.i1);
                    }
                }
                break;
            }
            case Kind::Interact: {
                if (!m_stream && m_authority) {
                    auto effects = m_connection.step(session::ConnectionEvent::interacted());
                    executeEffects(effects);
                }
                break;
            }
            case Kind::UpdateClipboard: {
                m_clipboardText = cmd.text.toStdString();
                break;
            }
            case Kind::RecentOutput: {
                std::string out;
                if (m_authority) {
                    const int want = std::clamp(cmd.i1, 1, 1000);
                    const std::vector<std::string> rows =
                        m_authority->readRows(static_cast<uint16_t>(want));
                    for (const std::string &row : rows) {
                        if (!out.empty()) out += '\n';
                        out += row;
                    }
                }
                if (cmd.strOptP) cmd.strOptP->set_value(out);
                break;
            }
            case Kind::QuerySelectionText: {
                // 选区类同步查询是调用方判断「刚做的选区变更已生效」的栅栏：
                // 先把已标 Immediate 的帧快照发布出去再兑现 promise，避免调用方
                // 醒来后 polish 读到旧快照（渲染/复制与查询结果不一致）。
                if (m_dirty && m_dirtyUrgency == session::Urgency::Immediate)
                    maybePublish(monoNowMs());
                if (cmd.strOptP)
                    cmd.strOptP->set_value(m_core ? m_core->selectedText() : std::nullopt);
                break;
            }
            case Kind::QuerySelectionHtml: {
                if (m_dirty && m_dirtyUrgency == session::Urgency::Immediate)
                    maybePublish(monoNowMs());
                if (cmd.strOptP)
                    cmd.strOptP->set_value(m_core ? m_core->selectedHtml() : std::nullopt);
                break;
            }
            case Kind::QueryHasSelection: {
                if (m_dirty && m_dirtyUrgency == session::Urgency::Immediate)
                    maybePublish(monoNowMs());
                if (cmd.boolP) cmd.boolP->set_value(m_core && m_core->hasSelection());
                break;
            }
            case Kind::QueryHyperlink: {
                if (cmd.strOptP)
                    cmd.strOptP->set_value(
                        m_core ? m_core->hyperlinkAt(static_cast<uint16_t>(std::max(cmd.i1, 0)),
                                                     static_cast<uint16_t>(std::max(cmd.i2, 0)))
                               : std::nullopt);
                break;
            }
        }
        (void)now;
    }

    void handleGesturePress(int col, int row, qint64 timeMs) {
        if (col == m_lastClickCol && row == m_lastClickRow && timeMs - m_lastClickTime <= 400 &&
            timeMs >= m_lastClickTime) {
            ++m_clickCount;
            m_clickCount = std::min(m_clickCount, 3);
        } else {
            m_clickCount = 1;
        }
        m_lastClickTime = timeMs;
        m_lastClickCol = col;
        m_lastClickRow = row;
        m_anchorViewport =
            GridPoint::viewport(static_cast<uint16_t>(col), static_cast<uint16_t>(row));
        m_dragging = false;
        if (m_clickCount == 2) {
            m_core->select(SelectionOp::word(m_anchorViewport));
            m_gestureMode = GestureMode::Word;
            m_core->selectionScreenBounds(&m_anchorSC, &m_anchorSR, &m_anchorEC, &m_anchorER,
                                          &m_anchorRect);
        } else if (m_clickCount >= 3) {
            m_core->select(SelectionOp::line(m_anchorViewport));
            m_gestureMode = GestureMode::Line;
            m_core->selectionScreenBounds(&m_anchorSC, &m_anchorSR, &m_anchorEC, &m_anchorER,
                                          &m_anchorRect);
        } else {
            m_core->select(SelectionOp::clear());
            m_gestureMode = GestureMode::Cell;
        }
    }

    void handleGestureDrag(int col, int row) {
        if (m_gestureMode == GestureMode::None) return;
        const GridPoint current =
            GridPoint::viewport(static_cast<uint16_t>(col), static_cast<uint16_t>(row));
        if (m_gestureMode == GestureMode::Cell) {
            m_core->select(SelectionOp::range(m_anchorViewport, current, false));
            m_dragging = true;
            return;
        }
        if (m_gestureMode == GestureMode::Word) {
            m_core->select(SelectionOp::word(current));
            uint16_t sc = 0, ec = 0;
            uint32_t sr = 0, er = 0;
            bool rect = false;
            if (m_core->selectionScreenBounds(&sc, &sr, &ec, &er, &rect)) {
                auto at = [](uint16_t c, uint32_t r) {
                    return std::pair<uint32_t, uint16_t>(r, c);
                };
                const auto a1 = at(m_anchorSC, m_anchorSR);
                const auto a2 = at(m_anchorEC, m_anchorER);
                const auto c1 = at(sc, sr);
                const auto c2 = at(ec, er);
                const bool anchorFirst = a1 <= a2;
                const bool curFirst = c1 <= c2;
                const auto first = anchorFirst ? a1 : a2;
                const auto firstCur = curFirst ? c1 : c2;
                const auto last = anchorFirst ? a2 : a1;
                const auto lastCur = curFirst ? c2 : c1;
                const auto start = std::min(first, firstCur);
                const auto end = std::max(last, lastCur);
                m_core->select(SelectionOp::range(GridPoint::screen(start.second, start.first),
                                                  GridPoint::screen(end.second, end.first), false));
                m_dragging = true;
            }
            return;
        }
        if (m_gestureMode == GestureMode::Line) {
            m_core->select(SelectionOp::line(current));
            uint16_t sc = 0, ec = 0;
            uint32_t sr = 0, er = 0;
            bool rect = false;
            if (m_core->selectionScreenBounds(&sc, &sr, &ec, &er, &rect)) {
                auto at = [](uint16_t c, uint32_t r) {
                    return std::pair<uint32_t, uint16_t>(r, c);
                };
                const auto a1 = at(m_anchorSC, m_anchorSR);
                const auto a2 = at(m_anchorEC, m_anchorER);
                const auto c1 = at(sc, sr);
                const auto c2 = at(ec, er);
                const auto first = std::min(std::min(a1, a2), std::min(c1, c2));
                const auto last = std::max(std::max(a1, a2), std::max(c1, c2));
                m_core->select(SelectionOp::range(GridPoint::screen(first.second, first.first),
                                                  GridPoint::screen(last.second, last.first),
                                                  false));
                m_dragging = true;
            }
            return;
        }
    }

    void handleGestureRelease(int, int) {
        if (m_gestureMode == GestureMode::None) return;
        const bool shouldCopy =
            m_dragging || m_gestureMode == GestureMode::Word || m_gestureMode == GestureMode::Line;
        if (shouldCopy) copySelection(true);
        m_gestureMode = GestureMode::None;
        m_dragging = false;
    }

    void applyViewSize(session::Size size) {
        if (!m_core) return;
        if (m_stream) {
            m_core->resize(size.cols, size.rows, m_cellWPx, m_cellHPx);
            markDirty(session::Urgency::Immediate);
            return;
        }
        if (!m_authority) return;
        auto effects = m_connection.step(session::ConnectionEvent::sizeChanged(size));
        executeEffects(effects);
    }

    void submitInput(std::string bytes, bool userInput) {
        if (bytes.empty() || !m_core) return;
        if (userInput) m_lastInputNs = monoNowNs();
        if (m_stream) return;
        std::vector<uint8_t> data(bytes.begin(), bytes.end());
        auto effects = m_connection.step(session::ConnectionEvent::input(std::move(data)));
        executeEffects(effects);
    }

    void executeEffects(const std::vector<session::ConnectionEffect> &effects) {
        for (const auto &e : effects) {
            switch (e.kind) {
                case session::ConnectionEffect::Kind::Resize: {
                    if (!m_core) break;
                    if (e.reset) m_core->resetTerminal();
                    m_core->resize(e.size.cols, e.size.rows, m_cellWPx, m_cellHPx);
                    if (e.checkpoint && !e.checkpoint->empty())
                        m_core->feed(e.checkpoint->data(), e.checkpoint->size());
                    m_sizing.kind = session::SizingKind::Sized;
                    m_sizing.size = e.size;
                    m_sizing.pendingSize.reset();
                    m_sizing.pendingSinceMs.reset();
                    markDirty(session::Urgency::Immediate);
                    break;
                }
                case session::ConnectionEffect::Kind::Send: {
                    if (!m_authority) break;
                    if (e.input) {
                        if (!m_controller)
                            m_authority->control(m_attachmentId, e.size.cols, e.size.rows,
                                                 m_cellWPx, m_cellHPx);
                        m_authority->input(m_attachmentId, e.size.cols, e.size.rows, *e.input,
                                           m_cellWPx, m_cellHPx);
                    } else {
                        m_authority->control(m_attachmentId, e.size.cols, e.size.rows, m_cellWPx,
                                             m_cellHPx);
                    }
                    break;
                }
                case session::ConnectionEffect::Kind::Fail: {
                    QString reason;
                    switch (e.failure) {
                        case session::Failure::Disconnected:
                            reason = QStringLiteral("终端连接已关闭");
                            break;
                        case session::Failure::Outdated:
                            reason = QStringLiteral("终端协议版本不匹配");
                            break;
                        default:
                            reason = QStringLiteral("终端连接失败");
                            break;
                    }
                    markFailed(reason);
                    break;
                }
            }
        }
    }

    // ---- authority events ----

    void processAuthorityEvents(int64_t nowMs) {
        (void)nowMs;
        if (!m_sub) return;
        const int64_t start = monoNowMs();
        size_t bytesBudget = 0;
        AuthorityEvent ev;
        while (m_sub->tryPop(&ev)) {
            if (ev.kind == AuthorityEvent::Kind::Output) {
                bytesBudget += ev.bytes.size();
                if (m_owner && !ev.bytes.empty() &&
                    m_owner->m_rawOutputTap.load(std::memory_order_relaxed)) {
                    const QByteArray tapBytes(steer::boundary::ffi::charsOf(ev.bytes.data()),
                                              static_cast<qsizetype>(ev.bytes.size()));
                    post([owner = m_owner, tapBytes] { emit owner->rawOutput(tapBytes); });
                }
                if (m_core && !ev.bytes.empty()) {
                    m_core->feed(ev.bytes.data(), ev.bytes.size());
                    drainVtEvents();
                }
                m_lastOutputOffset = static_cast<int64_t>(ev.end);
                m_cursorOffset.store(static_cast<int64_t>(ev.end), std::memory_order_release);
                markDirty(session::Urgency::Replaceable);
                if (bytesBudget >= session::kCoalesceMaxBytes ||
                    monoNowMs() - start >= session::kCoalesceBudgetMs)
                    break;
                continue;
            }
            handleAuthorityEvent(ev);
        }
    }

    void handleAuthorityEvent(const AuthorityEvent &ev) {
        switch (ev.kind) {
            case AuthorityEvent::Kind::Attached: {
                m_info = ev.info;
                m_role = ev.role;
                m_controller = ev.role == Role::Controller;
                if (!ev.info.title.empty()) postTitle(QString::fromStdString(ev.info.title));
                auto effects = m_connection.step(session::ConnectionEvent::attached(
                    m_controller, session::Size{ev.info.size.cols, ev.info.size.rows}, 1));
                executeEffects(effects);
                setConnectionName("Replaying");
                setStatus({SessionStatusKind::Connecting, std::nullopt, {}});
                if (ev.info.status == ProcessStatusKind::Running && ev.info.pid >= 0)
                    deliverStartedOnce();
                if (ev.info.status == ProcessStatusKind::Failed)
                    markFailed(QString::fromStdString(ev.info.failed_message));
                else if (ev.info.status == ProcessStatusKind::Exited)
                    handleExited(ev.info.exit_code.value_or(-1));
                markDirty(session::Urgency::Immediate);
                break;
            }
            case AuthorityEvent::Kind::Output:
                // 已由外层处理
                break;
            case AuthorityEvent::Kind::ReplayComplete: {
                auto effects = m_connection.step(session::ConnectionEvent::replayComplete());
                executeEffects(effects);
                if (m_status.kind == SessionStatusKind::Connecting) {
                    setStatus({SessionStatusKind::Connected, std::nullopt, {}});
                    setConnectionName("Live");
                }
                markDirty(session::Urgency::Immediate);
                break;
            }
            case AuthorityEvent::Kind::Resized: {
                m_info.size = ev.size;
                auto effects = m_connection.step(
                    session::ConnectionEvent::resized(session::Size{ev.size.cols, ev.size.rows},
                                                      ev.checkpoint, !ev.checkpoint.empty()));
                executeEffects(effects);
                markDirty(session::Urgency::Immediate);
                break;
            }
            case AuthorityEvent::Kind::ControllerChanged: {
                m_controller = ev.ours;
                auto effects =
                    m_connection.step(session::ConnectionEvent::controllerChanged(ev.ours));
                executeEffects(effects);
                break;
            }
            case AuthorityEvent::Kind::Exited: {
                m_info = ev.info;
                auto effects =
                    m_connection.step(session::ConnectionEvent::exited(ev.exitCode.value_or(-1)));
                executeEffects(effects);
                handleExited(ev.exitCode.value_or(-1));
                break;
            }
            case AuthorityEvent::Kind::Failed: {
                markFailed(QString::fromStdString(ev.message));
                break;
            }
            case AuthorityEvent::Kind::TitleChanged: {
                postTitle(QString::fromStdString(ev.title));
                break;
            }
            case AuthorityEvent::Kind::PwdChanged: {
                postPwd(QString::fromStdString(ev.title));
                break;
            }
            case AuthorityEvent::Kind::ForegroundProcessChanged: {
                if (m_lastHadForeground && !ev.hasForeground) {
                    setProgress(0, -1);
                }
                m_lastHadForeground = ev.hasForeground;
                const QString fg = QString::fromStdString(ev.foreground);
                post([owner = m_owner, fg] { owner->deliverForeground(fg); });
                break;
            }
            case AuthorityEvent::Kind::Started: {
                m_info.pid = ev.info.pid;
                deliverStartedOnce();
                break;
            }
            case AuthorityEvent::Kind::Closed:
                break;
        }
    }

    void handleExited(int exitCode) {
        if (m_exitedEmitted) return;
        m_exitedEmitted = true;
        setStatus({SessionStatusKind::Exited, exitCode, {}});
        setConnectionName("Exited");
        m_sizing.pendingSize.reset();
        markDirty(session::Urgency::Immediate);
        if (m_core) {
            // 最终快照强制发布（即使 handoff 未读）
            publishSnapshot(true, true);
        }
        post([owner = m_owner, exitCode] { owner->deliverExited(exitCode); });
    }

    // ---- VtCore events ----

    void drainVtEvents() {
        if (!m_core) return;
        auto events = m_core->takeEvents();
        if (events.empty()) return;
        {
            std::scoped_lock lock(m_eventMutex);
            for (const auto &ev : events) {
                if (m_drainedEvents.size() >= 256) m_drainedEvents.erase(m_drainedEvents.begin());
                m_drainedEvents.push_back(ev);
            }
        }
        for (const auto &ev : events) handleVtEvent(ev);
    }

    void handleVtEvent(const VtEvent &ev) {
        switch (ev.kind) {
            case VtEventKind::Bell:
                post([owner = m_owner] { owner->deliverBell(); });
                break;
            case VtEventKind::TitleChanged:
                if (m_stream) postTitle(QString::fromStdString(ev.text));
                break;
            case VtEventKind::PwdChanged:
                if (m_stream) postPwd(QString::fromStdString(ev.text));
                break;
            case VtEventKind::RenderHold: {
                m_renderHold = ev.flag;
                if (ev.flag) {
                    m_renderHoldSinceMs = monoNowMs();
                }
                m_forceHoldRelease = false;
                markDirty(session::Urgency::Immediate);
                break;
            }
            case VtEventKind::ClipboardWrite: {
                const int loc = ev.value;
                const bool clear = ev.flag;
                const QString text = QString::fromStdString(ev.text);
                post([loc, clear, text] {
#if defined(Q_OS_MACOS) || defined(Q_OS_WIN)
                    if (loc != static_cast<int>(GHOSTTY_CLIPBOARD_LOCATION_STANDARD)) return;
#endif
                    auto *app = qobject_cast<QGuiApplication *>(QCoreApplication::instance());
                    if (!app || !QGuiApplication::clipboard()) return;
                    QClipboard *cb = QGuiApplication::clipboard();
                    QClipboard::Mode mode =
                        loc == static_cast<int>(GHOSTTY_CLIPBOARD_LOCATION_STANDARD)
                            ? QClipboard::Clipboard
                            : QClipboard::Selection;
                    if (clear)
                        cb->clear(mode);
                    else
                        cb->setText(text, mode);
                });
                break;
            }
            case VtEventKind::ClipboardRead:
                break;
            case VtEventKind::DesktopNotification: {
                const QString title = sanitizeNotification(ev.text, 120);
                const QString body = sanitizeNotification(ev.aux, 400);
                post([owner = m_owner, title, body] { owner->deliverNotification(title, body); });
                break;
            }
            case VtEventKind::ProgressReport: {
                setProgress(ev.value, ev.extra);
                break;
            }
            case VtEventKind::Reset: {
                if (m_stream) {
                    setProgress(0, -1);
                    postTitle(QString());
                    postPwd(QString());
                }
                markDirty(session::Urgency::Immediate);
                break;
            }
        }
    }

    void setProgress(int state, int percent) {
        if (m_lastProgressState == state && m_lastProgressPercent == percent) return;
        m_lastProgressState = state;
        m_lastProgressPercent = percent;
        post([owner = m_owner, state, percent] { owner->deliverProgress(state, percent); });
    }

    void postTitle(const QString &title) {
        if (title.isEmpty() && m_lastTitle.isEmpty()) return;
        if (m_lastTitle == title) return;
        m_lastTitle = title;
        post([owner = m_owner, title] { owner->deliverTitle(title); });
    }

    void postPwd(const QString &pwd) {
        if (m_lastPwd == pwd) return;
        m_lastPwd = pwd;
        post([owner = m_owner, pwd] { owner->deliverPwd(pwd); });
    }

    void deliverStartedOnce() {
        if (m_startedEmitted) return;
        m_startedEmitted = true;
        post([owner = m_owner] { owner->deliverStarted(); });
    }

    void markFailed(const QString &reason) {
        if (m_failedEmitted) {
            setStatus({SessionStatusKind::Failed, std::nullopt, reason.toStdString()});
            return;
        }
        m_failedEmitted = true;
        setStatus({SessionStatusKind::Failed, std::nullopt, reason.toStdString()});
        setConnectionName("Failed");
        post([owner = m_owner, reason] { owner->deliverFailed(reason); });
    }

    void copySelection(bool html) {
        if (!m_core || !m_core->hasSelection()) return;
        auto textOpt = m_core->selectedText();
        if (!textOpt || textOpt->empty()) return;
        const QString text = QString::fromStdString(*textOpt);
        QString htmlText;
        if (html) {
            auto htmlOpt = m_core->selectedHtml();
            if (htmlOpt) htmlText = QString::fromStdString(*htmlOpt);
        }
        post([owner = m_owner, text, htmlText] { owner->copyToClipboard(text, htmlText); });
    }

    void drainCoreReplies() {
        if (!m_core) return;
        auto replies = m_core->takePtyWrites();
        if (replies.empty()) return;
        if (m_stream || !m_authority) return;
        if (!m_controller) return;
        for (const auto &r : replies) {
            m_authority->replyToPty(m_attachmentId, std::vector<uint8_t>(r.begin(), r.end()));
        }
    }

    // ---- timers / publish / compress ----

    void markDirty(session::Urgency urgency) {
        if (!m_dirty) {
            m_dirty = true;
            m_dirtyUrgency = urgency;
        } else {
            m_dirtyUrgency = session::mergeUrgency(m_dirtyUrgency, urgency);
        }
    }

    void processTimers(int64_t nowMs) {
        if (!m_core) return;
        if (!m_stream) {
            if (auto due = m_sizing.due(nowMs)) {
                applyViewSize(*due);
            }
        }
        (void)nowMs;
    }

    void compressTick(int64_t nowMs) {
        if (!m_core || !m_compress) return;
        m_compressDeadline =
            Compress::runOnce(m_core.get(), m_compress.get(), static_cast<uint64_t>(nowMs));
    }

    void maybePublish(int64_t nowMs) {
        if (!m_core || !m_dirty) return;
        if (m_stream) {
            publishSnapshot(true, false);
            return;
        }
        if (!m_authority) return;
        if (m_renderHold && !m_forceHoldRelease) {
            if (nowMs - m_renderHoldSinceMs < kRenderHoldTimeoutMs) return;
            // 超时释放：强制出帧
            m_forceHoldRelease = true;
            m_renderHold = false;
        }
        const uint64_t nowNs = monoNowNs();
        const bool foregroundEcho =
            m_lastInputNs != 0 && nowNs >= m_lastInputNs &&
            nowNs - m_lastInputNs <= static_cast<uint64_t>(kForegroundEchoWindowMs) * 1'000'000ull;
        if (m_dirtyUrgency == session::Urgency::Replaceable && !foregroundEcho) {
            m_pressureMode = session::updatePressureMode(m_pressureMode, m_handoff.lagEmaUs());
            const uint64_t paceUs = session::paceWindowUs(m_pressureMode, m_handoff.lagEmaUs());
            if (paceUs > 0) {
                if (m_coalesceUntilNs == 0) m_coalesceUntilNs = nowNs + paceUs * 1000ull;
                if (nowNs < m_coalesceUntilNs) return;
                m_coalesceUntilNs = 0;
            }
        }
        if (m_handoff.claim() == session::Handoff::Claim::Wait) return;
        publishSnapshot(false, false);
    }

    void publishSnapshot(bool force, bool final) {
        if (!m_core) return;
        TerminalSnapshot snap;
        if (!m_core->buildSnapshot(&snap)) return;
        auto ptr = std::make_shared<const TerminalSnapshot>(std::move(snap));
        {
            std::scoped_lock lock(m_snapshotMutex);
            m_currentSnapshot = ptr;
        }
        m_generationAtomic.fetch_add(1, std::memory_order_acq_rel);
        m_handoff.notePublished(monoNowNs());
        if (force || final || m_stream) m_handoff.published();
        m_dirty = false;
        m_dirtyUrgency = session::Urgency::Replaceable;
        m_coalesceUntilNs = 0;
        wakeFrameReady();
    }

    void wakeFrameReady() {
        if (m_owner && m_owner->m_externalWake) {
            auto wake = m_owner->m_externalWake;
            wake();
            return;
        }
        post([owner = m_owner] { owner->deliverFrameReady(); });
    }

    int64_t nextDeadlineMs() const {
        std::optional<int64_t> best;
        auto consider = [&](std::optional<int64_t> t) {
            if (t && (!best || *t < *best)) best = t;
        };
        if (!m_stream && m_core) {
            consider(m_sizing.deadlineMs());
            if (m_renderHold && !m_forceHoldRelease)
                consider(m_renderHoldSinceMs + kRenderHoldTimeoutMs);
            if (m_dirty && m_coalesceUntilNs != 0) {
                const int64_t ns = static_cast<int64_t>(m_coalesceUntilNs);
                consider(ns / 1000000);
            }
        }
        if (m_compressDeadline) consider(static_cast<int64_t>(*m_compressDeadline));
        return best.value_or(0);
    }

    void waitForWork() {
        std::unique_lock<std::mutex> lock(m_mutex);
        while (true) {
            if (m_stop) return;
            if (m_handoffWake || !m_commands.empty()) {
                m_handoffWake = false;
                return;
            }
            if (m_sub && m_sub->hasPending()) return;
            const int64_t now = monoNowMs();
            const int64_t deadline = nextDeadlineMs();
            if (deadline != 0 && deadline <= now) return;
            if (deadline != 0) {
                const auto dur = std::chrono::milliseconds(std::max<int64_t>(deadline - now, 0));
                m_cv.wait_for(lock, dur);
            } else {
                m_cv.wait(lock);
            }
        }
    }

    // ---- fields ----
    TerminalSession *m_owner = nullptr;
    std::thread m_thread;
    mutable std::mutex m_mutex;
    std::condition_variable m_cv;
    std::deque<Command> m_commands;
    bool m_stop = false;
    bool m_handoffWake = false;

    std::mutex m_initMutex;
    std::condition_variable m_initCv;
    bool m_initDone = false;

    bool m_stream = false;
    TerminalConfig m_config;
    RestoreState m_restore;
    std::shared_ptr<TerminalAuthority> m_authority;
    TerminalId m_serviceId = 0;
    bool m_ownsService = false;
    bool m_serviceRemoved = false;
    bool m_observer = false;
    bool m_takeover = false;
    std::string m_attachmentId;
    std::shared_ptr<AuthoritySubscription> m_sub;
    ProcessInfo m_info;
    Role m_role = Role::Observer;
    bool m_controller = false;

    std::unique_ptr<VtCore> m_core;
    std::unique_ptr<Compress> m_compress;
    std::optional<uint64_t> m_compressDeadline;
    session::Connection m_connection;
    session::PaneSizing m_sizing;
    session::Handoff m_handoff;
    session::PressureMode m_pressureMode = session::PressureMode::Normal;

    mutable std::mutex m_snapshotMutex;
    std::shared_ptr<const TerminalSnapshot> m_currentSnapshot;
    std::atomic<uint64_t> m_generationAtomic{0};
    std::atomic<bool> m_revealed{false};
    std::atomic<int64_t> m_cursorOffset{0};
    mutable std::mutex m_statusMutex;
    SessionStatus m_status;
    mutable std::mutex m_connectionNameMutex;
    QString m_connectionName = QStringLiteral("Restoring");
    std::atomic<bool> m_exitedEmitted{false};
    bool m_startedEmitted = false;
    bool m_failedEmitted = false;
    uint64_t m_generation = 0;
    int64_t m_lastOutputOffset = 0;

    uint32_t m_cellWPx = kDefaultCellWidthPx;
    uint32_t m_cellHPx = kDefaultCellHeightPx;
    uint16_t m_viewCols = 80;
    uint16_t m_viewRows = 24;
    bool m_haveViewSize = false;

    bool m_dirty = false;
    session::Urgency m_dirtyUrgency = session::Urgency::Replaceable;
    uint64_t m_coalesceUntilNs = 0;
    uint64_t m_lastInputNs = 0;
    bool m_renderHold = false;
    bool m_forceHoldRelease = false;
    int64_t m_renderHoldSinceMs = 0;

    QString m_lastTitle;
    QString m_lastPwd;
    int m_lastProgressState = 0;
    int m_lastProgressPercent = -1;
    bool m_lastHadForeground = false;
    std::string m_clipboardText;

    // gesture state
    enum class GestureMode { None, Cell, Word, Line };
    GestureMode m_gestureMode = GestureMode::None;
    int m_clickCount = 0;
    qint64 m_lastClickTime = 0;
    int m_lastClickCol = -1;
    int m_lastClickRow = -1;
    GridPoint m_anchorViewport;
    bool m_dragging = false;
    uint16_t m_anchorSC = 0, m_anchorEC = 0;
    uint32_t m_anchorSR = 0, m_anchorER = 0;
    bool m_anchorRect = false;

    mutable std::mutex m_eventMutex;
    std::vector<VtEvent> m_drainedEvents;
};

// ======================= TerminalSession =======================

TerminalSession::TerminalSession(QObject *parent) : QObject(parent) {
    m_connectionState = QStringLiteral("Restoring");
}

TerminalSession::~TerminalSession() {
    if (m_worker) {
        m_worker->shutdown();
        m_worker.reset();
    }
}

void TerminalSession::setOwnerKey(const QString &key) { m_ownerKey = key; }

void TerminalSession::setRawOutputTap(bool enabled) {
    m_rawOutputTap.store(enabled, std::memory_order_release);
}

void TerminalSession::start(const QString &shellPath, const QString &cwd, const QVariantMap &env,
                            int cols, int rows, const QStringList &args) {
    if (m_worker) return;
    if (cols <= 0 || rows <= 0 || rows > static_cast<int>(static_cast<uint16_t>(-1)) / 2 ||
        cols > static_cast<int>(static_cast<uint16_t>(-1)) / 2) {
        emit failed(QStringLiteral("非法格子尺寸 %1x%2").arg(cols).arg(rows));
        return;
    }
    if (m_ownerKey.isEmpty()) {
        m_ownerKey =
            QStringLiteral("session-%1").arg(steer::boundary::ffi::pointerValue(this), 0, 16);
    }
    QString program = shellPath;
    if (program.isEmpty()) {
        program = LoginShellEnv::loginShellPath();
#if defined(Q_OS_WIN)
        if (program.isEmpty()) program = QStringLiteral("cmd.exe");
#else
        if (program.isEmpty()) program = QStringLiteral("/bin/sh");
#endif
    }
    const TerminalTheme initialTheme = m_pendingTheme.value_or(TerminalTheme::opencodeDark());
    TerminalCreate create;
    create.owner = m_ownerKey.toStdString();
    create.command = program.toStdString();
    create.cwd = cwd.toStdString();
    create.cols = static_cast<uint16_t>(cols);
    create.rows = static_cast<uint16_t>(rows);
    create.loginShell = env.isEmpty() && args.isEmpty();
    create.theme = initialTheme;
    for (auto it = env.cbegin(); it != env.cend(); ++it)
        create.env.emplace_back(it.key().toStdString(), it.value().toString().toStdString());
    for (const QString &a : args) create.args.push_back(a.toStdString());

    TerminalHandle handle = TerminalService::instance().ensure(m_ownerKey.toStdString(), create);
    m_connectionState = QStringLiteral("Restoring");
    const QString initialCwdTitle = cwdTitleFromPath(cwd);
    if (!initialCwdTitle.isEmpty()) deliverTitle(initialCwdTitle);

    TerminalConfig config;
    config.cols = static_cast<uint16_t>(cols);
    config.rows = static_cast<uint16_t>(rows);
    config.scrollback_lines = 10000;
    config.theme = initialTheme;

    m_worker = std::make_unique<Worker>(this);
    m_worker->startAuthority(handle.authority, handle.id, config, false, false, true, QString(),
                             true);
}

void TerminalSession::attachToAuthority(std::shared_ptr<TerminalAuthority> authority,
                                        TerminalId terminalId, const TerminalConfig &config,
                                        bool observer, bool takeover, bool ownsServiceEntry,
                                        const QString &attachmentId) {
    if (m_worker) return;
    if (m_ownerKey.isEmpty()) {
        m_ownerKey =
            QStringLiteral("session-%1").arg(steer::boundary::ffi::pointerValue(this), 0, 16);
    }
    TerminalConfig cfg = config;
    if (m_pendingTheme) cfg.theme = *m_pendingTheme;
    m_worker = std::make_unique<Worker>(this);
    m_worker->startAuthority(std::move(authority), terminalId, cfg, observer, takeover,
                             ownsServiceEntry, attachmentId, false);
}

void TerminalSession::startStream(const TerminalConfig &config, const RestoreState &restore) {
    if (m_worker) return;
    TerminalConfig cfg = config;
    if (m_pendingTheme) cfg.theme = *m_pendingTheme;
    m_worker = std::make_unique<Worker>(this);
    m_worker->startStream(cfg, restore, true);
}

TerminalSession *TerminalSession::spawnStream(const TerminalConfig &config,
                                              const RestoreState &restore,
                                              std::function<void()> wake, QObject *parent) {
    auto *session = steer::boundary::qt::createQt<TerminalSession>(parent);
    session->m_externalWake = std::move(wake);
    session->startStream(config, restore);
    return session;
}

void TerminalSession::feedStream(const QByteArray &bytes) {
    if (m_worker) m_worker->feedStream(bytes);
}

std::shared_ptr<const TerminalSnapshot> TerminalSession::snapshot() {
    if (!m_worker) return nullptr;
    return m_worker->snapshot();
}

std::shared_ptr<const TerminalSnapshot> TerminalSession::peek() const {
    if (!m_worker) return nullptr;
    return m_worker->peek();
}

uint64_t TerminalSession::generation() const { return m_worker ? m_worker->generation() : 0; }

SessionStatus TerminalSession::status() const {
    if (!m_worker) return {SessionStatusKind::Failed, std::nullopt, "not started"};
    return m_worker->status();
}

bool TerminalSession::revealed() const { return m_worker && m_worker->revealed(); }

int64_t TerminalSession::cursorOffset() const { return m_worker ? m_worker->cursorOffset() : 0; }

void TerminalSession::write_bytes(const std::vector<uint8_t> &bytes) {
    if (m_worker) m_worker->inputRaw(bytes);
}

void TerminalSession::send_key(const KeyInput &input) {
    if (m_worker) m_worker->sendKeyInput(input);
}

void TerminalSession::send_mouse(const MouseInput &input) {
    if (m_worker) m_worker->sendMouseInput(input);
}

void TerminalSession::paste(const std::string &text) {
    if (!m_worker || text.empty()) return;
    QString clip;
#if defined(Q_OS_MACOS) || defined(Q_OS_LINUX)
    if (QGuiApplication::instance() && QGuiApplication::clipboard())
        clip = QGuiApplication::clipboard()->text();
#endif
    m_worker->pasteText(QString::fromStdString(text), clip);
}

void TerminalSession::scroll(const ScrollOp &op) {
    if (m_worker) m_worker->scrollOp(op);
}

void TerminalSession::select(const SelectionOp &op) {
    if (m_worker) m_worker->selectOp(op);
}

void TerminalSession::interact() {
    if (m_worker) m_worker->interact();
}

void TerminalSession::send_break() {
    if (m_worker) m_worker->sendBreak();
}

void TerminalSession::find(std::optional<std::string> needle) {
    if (m_worker) m_worker->find(needle);
}

void TerminalSession::find_step(bool older) {
    if (m_worker) m_worker->findStep(older);
}

std::optional<std::string> TerminalSession::hyperlink_at(int col, int row) const {
    if (!m_worker) return std::nullopt;
    return const_cast<Worker *>(m_worker.get())->hyperlinkAtSync(col, row);
}

std::optional<std::string> TerminalSession::selected_text() const {
    if (!m_worker) return std::nullopt;
    return const_cast<Worker *>(m_worker.get())->selectedTextSync();
}

std::optional<std::string> TerminalSession::selected_html() const {
    if (!m_worker) return std::nullopt;
    return const_cast<Worker *>(m_worker.get())->selectedHtmlSync();
}

void TerminalSession::clear_scrollback() {
    if (m_worker) m_worker->clearScrollback();
}

void TerminalSession::setTheme(TerminalTheme theme) {
    m_pendingTheme = theme;
    if (m_worker) m_worker->setTheme(theme);
}

std::vector<VtEvent> TerminalSession::drain_events() {
    return m_worker ? m_worker->drainEvents() : std::vector<VtEvent>{};
}

// ---- legacy facade ----

void TerminalSession::resize(int cols, int rows) {
    if (!m_worker) return;
    m_worker->resizeView(cols, rows, 0, 0);
}

void TerminalSession::sendKey(const TerminalKeyEvent &event) {
    if (m_worker) m_worker->sendKeyEvent(event);
}

void TerminalSession::sendFocus(bool gained) {
    if (m_worker) m_worker->sendFocus(gained);
}

void TerminalSession::sendMouse(GhosttyMouseAction action, GhosttyMouseButton button,
                                GhosttyMods mods, const QPointF &surfacePos,
                                const QSizeF &surfaceSize, const QSizeF &cellSize) {
    if (m_worker)
        m_worker->sendMouseLegacy(action, button, mods, surfacePos, surfaceSize, cellSize);
}

bool TerminalSession::sendMouseWheel(bool up, GhosttyMods mods, const QPointF &surfacePos,
                                     const QSizeF &surfaceSize, const QSizeF &cellSize) {
    return sendMouseWheel(up ? MouseWheelFlow::Up : MouseWheelFlow::Down, mods, surfacePos,
                          surfaceSize, cellSize);
}

bool TerminalSession::sendMouseWheel(MouseWheelFlow flow, GhosttyMods mods,
                                     const QPointF &surfacePos, const QSizeF &surfaceSize,
                                     const QSizeF &cellSize) {
    if (!m_worker) return false;
    return m_worker->sendMouseWheelSync(flow, mods, surfacePos, surfaceSize, cellSize);
}

void TerminalSession::scrollViewport(int delta) { scroll(ScrollOp::delta(delta)); }

bool TerminalSession::hasSelection() const {
    if (!m_worker) return false;
    return const_cast<Worker *>(m_worker.get())->hasSelectionSync();
}

QString TerminalSession::selectionText() const {
    auto s = selected_text();
    return s ? QString::fromStdString(*s) : QString();
}

QString TerminalSession::selectionHtml() const {
    auto s = selected_html();
    return s ? QString::fromStdString(*s) : QString();
}

QString TerminalSession::recentOutput(int maxLines) const {
    if (!m_worker) return {};
    auto s = const_cast<Worker *>(m_worker.get())->recentOutputSync(maxLines);
    return s ? QString::fromStdString(*s) : QString();
}

void TerminalSession::clearSelection() {
    if (m_worker) m_worker->clearSelection();
}

void TerminalSession::selectWordAt(int col, int row) {
    if (m_worker) m_worker->selectWordAt(col, row);
}

void TerminalSession::selectLineAt(int col, int row) {
    if (m_worker) m_worker->selectLineAt(col, row);
}

void TerminalSession::selectAll() {
    if (m_worker) m_worker->selectAll();
}

GhosttyCodepoints TerminalSession::wordBoundaryCodepoints() {
    static const auto &vec = VtCore::wordBoundaryCodepoints();
    GhosttyCodepoints cp{};
    cp.ptr = vec.data();
    cp.len = vec.size();
    return cp;
}

void TerminalSession::selectionPress(int col, int row, qint64 timeMs, const QPointF &posPx) {
    if (m_worker) m_worker->gesturePress(col, row, timeMs, posPx);
}

void TerminalSession::selectionDrag(int col, int row, qint64 timeMs, const QPointF &posPx,
                                    qreal surfaceWidthPx, qreal surfaceHeightPx) {
    if (m_worker) m_worker->gestureDrag(col, row, timeMs, posPx, surfaceWidthPx, surfaceHeightPx);
}

void TerminalSession::selectionRelease(int col, int row) {
    if (m_worker) m_worker->gestureRelease(col, row);
}

bool TerminalSession::pasteText(const QString &text) {
    if (!m_worker || text.isEmpty()) return false;
    paste(text.toStdString());
    return true;
}

void TerminalSession::setCellPixelSize(int widthPx, int heightPx) {
    if (m_worker) m_worker->setCellPixelSize(widthPx, heightPx);
}

void TerminalSession::terminate(int graceMs) {
    if (m_worker) m_worker->terminate(graceMs);
}

qint64 TerminalSession::pid() const { return m_worker ? m_worker->pid() : -1; }

void TerminalSession::write(const QByteArray &bytes) {
    if (!m_worker || bytes.isEmpty()) return;
    std::vector<uint8_t> data(bytes.begin(), bytes.end());
    m_worker->inputRaw(data);
}

void TerminalSession::setClipboardText(const QString &text) {
    if (m_worker) m_worker->updateClipboard(text);
}

QString TerminalSession::connectionStateName() const {
    return m_worker ? m_worker->connectionStateName() : m_connectionState;
}

void TerminalSession::deliverTitle(const QString &title) {
    if (m_title == title) return;
    m_title = title;
    emit titleChanged(title);
}

void TerminalSession::deliverPwd(const QString &pwd) {
    if (m_pwd == pwd) return;
    m_pwd = pwd;
    emit pwdChanged(pwd);
}

void TerminalSession::deliverForeground(const QString &command) {
    if (m_foreground == command) return;
    m_foreground = command;
    emit foregroundChanged(command);
}

void TerminalSession::deliverProgress(int state, int percent) {
    if (m_progressState == state && m_progressPercent == percent) return;
    m_progressState = state;
    m_progressPercent = percent;
    emit progressChanged();
}

void TerminalSession::deliverStarted() { emit started(); }

void TerminalSession::deliverFailed(const QString &reason) { emit failed(reason); }

void TerminalSession::deliverExited(int code) { emit exited(code); }

void TerminalSession::deliverBell() { emit bellReceived(); }

void TerminalSession::deliverNotification(const QString &title, const QString &body) {
    emit notificationReceived(title, body);
}

void TerminalSession::deliverFrameReady() { emit frameReady(); }

void TerminalSession::deliverConnection(const QString &name) { m_connectionState = name; }

void TerminalSession::copyToClipboard(const QString &text, const QString &html,
                                      bool selectionOnly) {
    Q_UNUSED(selectionOnly);
    auto *app = qobject_cast<QGuiApplication *>(QCoreApplication::instance());
    if (!app || !QGuiApplication::clipboard() || text.isEmpty()) return;
    QClipboard *cb = QGuiApplication::clipboard();
    if (!html.isEmpty()) {
        auto *mime = steer::boundary::qt::createQt<QMimeData>();
        mime->setText(text);
        mime->setHtml(html);
        cb->setMimeData(mime);
    } else {
        cb->setText(text);
    }
}

// ======================= TerminalService::attachView (defined here) =======================

std::shared_ptr<TerminalSession> TerminalService::attachView(const std::string &owner,
                                                             const TerminalConfig &config,
                                                             bool observer, bool takeover) const {
    auto auth = getByOwner(owner);
    if (!auth) return nullptr;
    auto idOpt = idForOwner(owner);
    auto session = std::make_shared<TerminalSession>();
    session->attachToAuthority(auth, idOpt.value_or(0), config, observer, takeover, false,
                               QString());
    return session;
}
