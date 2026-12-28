#include "terminal/TerminalSheetApi.h"

#include <algorithm>

namespace {

constexpr int kMaxScreenChars = 16384;
constexpr int kMaxOutputChars = 16384;
constexpr int kMaxSelectionChars = 8192;

QVariantMap methodDecl(const QString &name, const QString &summary, const QString &description,
                       const QVariantMap &paramsSchema, const QVariantMap &resultSchema,
                       const QString &sideEffect, const QString &risk) {
    return QVariantMap{
        {QStringLiteral("name"), name},
        {QStringLiteral("summary"), summary},
        {QStringLiteral("description"), description},
        {QStringLiteral("paramsSchema"), paramsSchema},
        {QStringLiteral("resultSchema"), resultSchema},
        {QStringLiteral("sideEffect"), sideEffect},
        {QStringLiteral("risk"), risk},
    };
}

QVariantMap schemaObject(const QVariantMap &properties = {}) {
    QVariantMap schema{{QStringLiteral("type"), QStringLiteral("object")}};
    if (!properties.isEmpty()) schema.insert(QStringLiteral("properties"), properties);
    return schema;
}

QVariantMap typeMap(const QString &type) { return QVariantMap{{QStringLiteral("type"), type}}; }

QString statusKindName(SessionStatusKind kind) {
    switch (kind) {
        case SessionStatusKind::Connecting:
            return QStringLiteral("connecting");
        case SessionStatusKind::Connected:
            return QStringLiteral("connected");
        case SessionStatusKind::Exited:
            return QStringLiteral("exited");
        case SessionStatusKind::Failed:
            return QStringLiteral("failed");
    }
    return QStringLiteral("failed");
}

QString boundedTail(const QString &text, int maxChars, bool *truncated) {
    const auto limit = static_cast<qsizetype>(maxChars);
    if (text.size() <= limit) {
        if (truncated) *truncated = false;
        return text;
    }
    if (truncated) *truncated = true;
    return text.right(limit);
}

}  // namespace

TerminalSheetApi::TerminalSheetApi(QObject *parent) : QObject(parent) {}

void TerminalSheetApi::setExposure(SheetExposure *exposure) {
    if (m_exposure.data() == exposure) return;
    if (m_exposure) QObject::disconnect(m_exposure.data(), nullptr, this, nullptr);
    m_exposure = exposure;
    if (m_exposure) {
        connect(m_exposure, &SheetExposure::invokeRequested, this, &TerminalSheetApi::handleInvoke);
        declareApi();
        reportStatus();
        m_exposure->setAvailable(true);
    }
    emit exposureChanged();
}

void TerminalSheetApi::setTerminalItem(TerminalItem *item) {
    if (m_terminalItem.data() == item) return;
    if (m_session) QObject::disconnect(m_session, nullptr, this, nullptr);
    m_terminalItem = item;
    m_session = item ? item->session() : nullptr;
    if (m_session) {
        const auto notify = [this]() { reportStatus(); };
        connect(m_session, &TerminalSession::started, this, notify);
        connect(m_session, &TerminalSession::failed, this,
                [this](const QString &) { reportStatus(); });
        connect(m_session, &TerminalSession::exited, this, [this](int) { reportStatus(); });
        connect(m_session, &TerminalSession::titleChanged, this,
                [this](const QString &) { reportStatus(); });
        connect(m_session, &TerminalSession::pwdChanged, this,
                [this](const QString &) { reportStatus(); });
        connect(m_session, &TerminalSession::foregroundChanged, this,
                [this](const QString &) { reportStatus(); });
        connect(m_session, &TerminalSession::progressChanged, this, notify);
    }
    reportStatus();
    emit terminalItemChanged();
}

void TerminalSheetApi::setShellPath(const QString &shellPath) {
    if (m_shellPath == shellPath) return;
    m_shellPath = shellPath;
    reportStatus();
    emit shellPathChanged();
}

void TerminalSheetApi::setFallbackCwd(const QString &fallbackCwd) {
    if (m_fallbackCwd == fallbackCwd) return;
    m_fallbackCwd = fallbackCwd;
    reportStatus();
    emit fallbackCwdChanged();
}

void TerminalSheetApi::shutdown() {
    if (m_exposure) m_exposure->shutdown();
}

void TerminalSheetApi::declareApi() {
    if (!m_exposure) return;
    QVariantList methods;
    methods.append(methodDecl(
        QStringLiteral("get_state"), QStringLiteral("读取终端会话状态"),
        QStringLiteral("返回 state/exitCode/shell/cwd/title/foreground/size/progress 等。"),
        schemaObject(),
        schemaObject({
            {QStringLiteral("state"), typeMap(QStringLiteral("string"))},
            {QStringLiteral("cwd"), typeMap(QStringLiteral("string"))},
            {QStringLiteral("title"), typeMap(QStringLiteral("string"))},
            {QStringLiteral("size"), typeMap(QStringLiteral("object"))},
            {QStringLiteral("progress"), typeMap(QStringLiteral("object"))},
        }),
        QStringLiteral("none"), QStringLiteral("read")));
    methods.append(methodDecl(
        QStringLiteral("read_screen"), QStringLiteral("读取当前终端屏幕（有界纯文本）"),
        QStringLiteral("默认读当前视口，可用 lines 取最后 N 行；返回纯文本/光标/滚动条/marks。"),
        schemaObject({{QStringLiteral("lines"),
                       QVariantMap{{QStringLiteral("type"), QStringLiteral("integer")},
                                   {QStringLiteral("minimum"), 1},
                                   {QStringLiteral("maximum"), 200}}}}),
        schemaObject({
            {QStringLiteral("text"), typeMap(QStringLiteral("string"))},
            {QStringLiteral("lines"), typeMap(QStringLiteral("array"))},
            {QStringLiteral("truncated"), typeMap(QStringLiteral("boolean"))},
        }),
        QStringLiteral("none"), QStringLiteral("read")));
    methods.append(methodDecl(
        QStringLiteral("get_recent_output"), QStringLiteral("读取近期终端输出尾部（有界）"),
        QStringLiteral("从权威层读取最近若干行纯文本，默认 40 行/8KiB 上限。"),
        schemaObject({
            {QStringLiteral("lines"),
             QVariantMap{{QStringLiteral("type"), QStringLiteral("integer")},
                         {QStringLiteral("minimum"), 1},
                         {QStringLiteral("maximum"), 200}}},
            {QStringLiteral("max_chars"),
             QVariantMap{{QStringLiteral("type"), QStringLiteral("integer")},
                         {QStringLiteral("minimum"), 256},
                         {QStringLiteral("maximum"), 16384}}},
        }),
        schemaObject({
            {QStringLiteral("text"), typeMap(QStringLiteral("string"))},
            {QStringLiteral("lines"), typeMap(QStringLiteral("integer"))},
            {QStringLiteral("truncated"), typeMap(QStringLiteral("boolean"))},
        }),
        QStringLiteral("none"), QStringLiteral("read")));
    methods.append(methodDecl(
        QStringLiteral("get_selection"), QStringLiteral("读取当前终端选区"),
        QStringLiteral("返回 hasSelection/text/html（有界截断），不修改选区。"), schemaObject(),
        schemaObject({
            {QStringLiteral("hasSelection"), typeMap(QStringLiteral("boolean"))},
            {QStringLiteral("text"), typeMap(QStringLiteral("string"))},
        }),
        QStringLiteral("none"), QStringLiteral("read")));
    methods.append(methodDecl(
        QStringLiteral("list_command_marks"), QStringLiteral("列出当前屏幕的 OSC 133 命令标记"),
        QStringLiteral("仅在启用 shell integration 且当前 viewport 有 mark 时返回 exit/ms。"),
        schemaObject({{QStringLiteral("limit"),
                       QVariantMap{{QStringLiteral("type"), QStringLiteral("integer")},
                                   {QStringLiteral("minimum"), 1},
                                   {QStringLiteral("maximum"), 100}}}}),
        schemaObject({
            {QStringLiteral("marks"), typeMap(QStringLiteral("array"))},
            {QStringLiteral("truncated"), typeMap(QStringLiteral("boolean"))},
        }),
        QStringLiteral("none"), QStringLiteral("read")));
    const QVariantMap declaration{
        {QStringLiteral("protocol"), 1},
        {QStringLiteral("api"),
         QVariantMap{
             {QStringLiteral("name"), QStringLiteral("terminal")},
             {QStringLiteral("version"), QStringLiteral("terminal.v1")},
             {QStringLiteral("revision"), 1},
             {QStringLiteral("summary"), QStringLiteral("集成终端会话能力")},
             {QStringLiteral("guide"),
              QStringLiteral("Terminal sheet API（只读面）：get_state 读会话状态；read_screen 读"
                             "视口纯文本；get_recent_output 读近期输出尾部；get_selection 读选区；"
                             "list_command_marks 读 OSC 133 标记。写面开放需同时满足三层递进防线："
                             "(1) 宿主确认门是必须的前置条件（broker 强制，provider 无法豁免）；"
                             "(2) 有界 run_command（经 shell integration/OSC 133）是写面的形态，"
                             "替代原始字节输入；(3) 执行隔离是纵深防御（限制爆炸半径），"
                             "不替代前两者。")},
             {QStringLiteral("methods"), methods},
         }},
    };
    m_exposure->declareApi(declaration);
}

QVariantMap TerminalSheetApi::stateData() const {
    const TerminalSession *session = m_session.data();
    const std::shared_ptr<const TerminalSnapshot> snapshot = session ? session->peek() : nullptr;
    const SessionStatus status =
        session ? session->status()
                : SessionStatus{SessionStatusKind::Failed, std::nullopt, "not attached"};
    const QString cwd = session && !session->pwd().isEmpty() ? session->pwd() : m_fallbackCwd;
    QVariantMap data{
        {QStringLiteral("state"), statusKindName(status.kind)},
        {QStringLiteral("shell"), m_shellPath},
        {QStringLiteral("cwd"), cwd},
        {QStringLiteral("title"), session ? session->title() : QString()},
        {QStringLiteral("foreground"), session ? session->foreground() : QString()},
        {QStringLiteral("altScreen"), snapshot ? snapshot->alt_screen : false},
        {QStringLiteral("size"),
         QVariantMap{{QStringLiteral("cols"), snapshot ? snapshot->cols : 0},
                     {QStringLiteral("rows"), snapshot ? snapshot->rows : 0}}},
        {QStringLiteral("progress"),
         QVariantMap{{QStringLiteral("state"), session ? session->progressState() : 0},
                     {QStringLiteral("percent"), session ? session->progressPercent() : -1}}},
        {QStringLiteral("pid"), session ? session->pid() : -1},
        {QStringLiteral("exitCode"), status.exitCode ? QVariant(*status.exitCode) : QVariant()},
        {QStringLiteral("reason"), QString::fromStdString(status.reason)},
    };
    return data;
}

void TerminalSheetApi::reportStatus() {
    if (!m_exposure) return;
    const QVariantMap data = stateData();
    QString summary = data.value(QStringLiteral("title")).toString();
    if (summary.isEmpty()) summary = data.value(QStringLiteral("shell")).toString();
    const QString cwd = data.value(QStringLiteral("cwd")).toString();
    if (!cwd.isEmpty()) summary = summary.isEmpty() ? cwd : summary + QStringLiteral(" · ") + cwd;
    const QString state = data.value(QStringLiteral("state")).toString();
    if (!state.isEmpty())
        summary = summary.isEmpty() ? state : summary + QStringLiteral(" · ") + state;
    m_exposure->reportStatus(
        QVariantMap{{QStringLiteral("summary"), summary}, {QStringLiteral("data"), data}});
}

void TerminalSheetApi::respondOk(const QString &requestId, const QVariantMap &result) {
    if (!m_exposure) return;
    m_exposure->respond(requestId, QVariantMap{
                                       {QStringLiteral("ok"), true},
                                       {QStringLiteral("apiRevision"), m_exposure->apiRevision()},
                                       {QStringLiteral("result"), result},
                                   });
}

void TerminalSheetApi::respondError(const QString &requestId, const QString &code,
                                    const QString &message) {
    if (!m_exposure) return;
    m_exposure->respond(
        requestId, QVariantMap{
                       {QStringLiteral("ok"), false},
                       {QStringLiteral("apiRevision"), m_exposure->apiRevision()},
                       {QStringLiteral("error"), QVariantMap{{QStringLiteral("code"), code},
                                                             {QStringLiteral("message"), message}}},
                   });
}

void TerminalSheetApi::handleInvoke(const QString &requestId, const QString &method,
                                    const QVariantMap &params) {
    if (method == QLatin1String("get_state")) {
        respondOk(requestId, stateData());
        return;
    }
    if (method == QLatin1String("read_screen")) {
        const QVariantMap result = readScreenResult(params);
        if (result.isEmpty()) {
            respondError(requestId, QStringLiteral("execution_error"),
                         QStringLiteral("terminal screen snapshot unavailable"));
        } else {
            respondOk(requestId, result);
        }
        return;
    }
    if (method == QLatin1String("get_recent_output")) {
        respondOk(requestId, recentOutputResult(params));
        return;
    }
    if (method == QLatin1String("get_selection")) {
        if (!m_session) {
            respondError(requestId, QStringLiteral("sheet_unavailable"),
                         QStringLiteral("terminal session is not attached"));
            return;
        }
        respondOk(requestId, selectionResult());
        return;
    }
    if (method == QLatin1String("list_command_marks")) {
        respondOk(requestId, commandMarksResult(params));
        return;
    }
    respondError(requestId, QStringLiteral("method_not_found"),
                 QStringLiteral("method is not implemented by terminal sheet"));
}

QVariantMap TerminalSheetApi::readScreenResult(const QVariantMap &params) const {
    const TerminalSession *session = m_session.data();
    if (!session) return {};
    const std::shared_ptr<const TerminalSnapshot> snapshot = session->peek();
    if (!snapshot) return {};
    int want = snapshot->rows > 0 ? snapshot->rows : 24;
    if (params.contains(QStringLiteral("lines")))
        want = qBound(1, params.value(QStringLiteral("lines")).toInt(), 200);

    QStringList sourceLines;
    for (const auto &row : snapshot->screen_rows) {
        sourceLines.append(row ? QString::fromStdString(row->trimmedText()) : QString());
    }
    // 终端屏幕底部通常是大片空行；先裁掉尾部空行，避免 lines=N 的尾部
    // 窗口只取到空白而漏掉顶部的真实输出。
    while (!sourceLines.isEmpty() && sourceLines.last().trimmed().isEmpty())
        sourceLines.removeLast();
    // software 后备/offscreen 下渲染快照可能尚未产出有效 screen_rows（空行占位）；
    // 回退到权威层 plain text 尾部，保证 read_screen 仍能给调用方有界可读文本。
    if (sourceLines.isEmpty()) {
        const int fetchLines = std::max(want, static_cast<int>(snapshot->rows));
        sourceLines = session->recentOutput(fetchLines).split(QLatin1Char('\n'));
        while (!sourceLines.isEmpty() && sourceLines.last().trimmed().isEmpty())
            sourceLines.removeLast();
    }

    const int totalRows = static_cast<int>(sourceLines.size());
    const int start = std::max(0, totalRows - want);
    QVariantList lines;
    QString text;
    bool truncated = start > 0;
    for (int i = start; i < totalRows; ++i) {
        const QString &line = sourceLines.at(i);
        lines.append(line);
        if (text.size() + line.size() + 1 > static_cast<qsizetype>(kMaxScreenChars)) {
            truncated = true;
            break;
        }
        if (!text.isEmpty()) text += QLatin1Char('\n');
        text += line;
    }
    QVariantList marks;
    for (const auto &entry : snapshot->marks) {
        QVariantMap mark{
            {QStringLiteral("row"), static_cast<int>(entry.first)},
            {QStringLiteral("exit"), entry.second.exit ? QVariant(*entry.second.exit) : QVariant()},
            {QStringLiteral("ms"), static_cast<qint64>(entry.second.ms)},
        };
        marks.append(mark);
    }
    return QVariantMap{
        {QStringLiteral("cols"), static_cast<int>(snapshot->cols)},
        {QStringLiteral("rows"), static_cast<int>(snapshot->rows)},
        {QStringLiteral("lines"), lines},
        {QStringLiteral("text"), text},
        {QStringLiteral("truncated"), truncated},
        {QStringLiteral("altScreen"), snapshot->alt_screen},
        {QStringLiteral("cursor"),
         QVariantMap{
             {QStringLiteral("col"), static_cast<int>(snapshot->cursor.col)},
             {QStringLiteral("row"), static_cast<int>(snapshot->cursor.row)},
             {QStringLiteral("visible"), snapshot->cursor.visible},
             {QStringLiteral("passwordInput"), snapshot->cursor.password_input},
         }},
        {QStringLiteral("scrollbar"),
         QVariantMap{
             {QStringLiteral("total"), static_cast<qint64>(snapshot->scrollbar.total)},
             {QStringLiteral("offset"), static_cast<qint64>(snapshot->scrollbar.offset)},
             {QStringLiteral("len"), static_cast<qint64>(snapshot->scrollbar.len)},
             {QStringLiteral("atBottom"), snapshot->scrollbar.at_bottom},
         }},
        {QStringLiteral("marks"), marks},
    };
}

QVariantMap TerminalSheetApi::recentOutputResult(const QVariantMap &params) const {
    const TerminalSession *session = m_session.data();
    if (!session)
        return QVariantMap{{QStringLiteral("text"), QString()},
                           {QStringLiteral("lines"), 0},
                           {QStringLiteral("truncated"), false}};
    int lines = 40;
    if (params.contains(QStringLiteral("lines")))
        lines = qBound(1, params.value(QStringLiteral("lines")).toInt(), 200);
    int maxChars = 8192;
    if (params.contains(QStringLiteral("max_chars")))
        maxChars = qBound(256, params.value(QStringLiteral("max_chars")).toInt(), kMaxOutputChars);
    QStringList rawLines = session->recentOutput(lines).split(QLatin1Char('\n'));
    while (!rawLines.isEmpty() && rawLines.last().trimmed().isEmpty()) rawLines.removeLast();
    bool truncated = false;
    const QString text = boundedTail(rawLines.join(QLatin1Char('\n')), maxChars, &truncated);
    const int lineCount = text.isEmpty() ? 0 : static_cast<int>(text.count(QLatin1Char('\n')) + 1);
    return QVariantMap{
        {QStringLiteral("text"), text},
        {QStringLiteral("lines"), lineCount},
        {QStringLiteral("truncated"), truncated},
    };
}

QVariantMap TerminalSheetApi::selectionResult() const {
    const TerminalSession *session = m_session.data();
    if (!session) return {};
    const bool hasSelection = session->hasSelection();
    QString text;
    QString html;
    bool textTruncated = false;
    bool htmlTruncated = false;
    if (hasSelection) {
        text = boundedTail(session->selectionText(), kMaxSelectionChars, &textTruncated);
        html = boundedTail(session->selectionHtml(), kMaxOutputChars, &htmlTruncated);
    }
    QVariantMap result{
        {QStringLiteral("hasSelection"), hasSelection},
        {QStringLiteral("text"), text},
        {QStringLiteral("textTruncated"), textTruncated},
        {QStringLiteral("htmlTruncated"), htmlTruncated},
    };
    if (!html.isEmpty()) result.insert(QStringLiteral("html"), html);
    return result;
}

QVariantMap TerminalSheetApi::commandMarksResult(const QVariantMap &params) const {
    const TerminalSession *session = m_session.data();
    if (!session)
        return QVariantMap{{QStringLiteral("marks"), QVariantList{}},
                           {QStringLiteral("truncated"), false}};
    const std::shared_ptr<const TerminalSnapshot> snapshot = session->peek();
    if (!snapshot)
        return QVariantMap{{QStringLiteral("marks"), QVariantList{}},
                           {QStringLiteral("truncated"), false}};
    int limit = 20;
    if (params.contains(QStringLiteral("limit")))
        limit = qBound(1, params.value(QStringLiteral("limit")).toInt(), 100);
    const int total = static_cast<int>(snapshot->marks.size());
    const int start = std::max(0, total - limit);
    QVariantList marks;
    for (int i = start; i < total; ++i) {
        const auto &entry = snapshot->marks.at(static_cast<size_t>(i));
        QVariantMap mark{
            {QStringLiteral("row"), static_cast<int>(entry.first)},
            {QStringLiteral("exit"), entry.second.exit ? QVariant(*entry.second.exit) : QVariant()},
            {QStringLiteral("ms"), static_cast<qint64>(entry.second.ms)},
        };
        const int rowIndex = static_cast<int>(entry.first);
        if (rowIndex >= 0 && static_cast<size_t>(rowIndex) < snapshot->screen_rows.size()) {
            const auto &row = snapshot->screen_rows.at(static_cast<size_t>(rowIndex));
            if (row)
                mark.insert(QStringLiteral("text"),
                            QString::fromStdString(row->trimmedText()).left(200));
        }
        marks.append(mark);
    }
    return QVariantMap{{QStringLiteral("marks"), marks},
                       {QStringLiteral("truncated"), total > limit}};
}
