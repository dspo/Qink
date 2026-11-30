#include "Pty.h"

#if defined(Q_OS_WIN) // 平台分册：Windows 11 ConPTY（macOS/Linux 上是空编译单元）

#include <QDir>

#include <windows.h>

#include <string>
#include <vector>

namespace {

// 单参数加引号：按 Windows 命令行解析规则转义——引号前补一个反斜杠，
// 反斜杠串只在「后随引号」或「行尾（收引号）」时翻倍，其余原样。
// 空参数写成 ""。
std::wstring quoteArg(const QString &raw)
{
    const std::wstring s = raw.toStdWString();
    if (s.empty())
        return L"\"\"";
    if (s.find_first_of(L" \t\"") == std::wstring::npos)
        return s;
    std::wstring out;
    out.reserve(s.size() + 2);
    out.push_back(L'"');
    size_t i = 0;
    while (i < s.size()) {
        size_t run = 0;
        while (i < s.size() && s[i] == L'\\') {
            ++run;
            ++i;
        }
        if (i == s.size()) {
            out.append(run * 2, L'\\');
            break;
        }
        if (s[i] == L'"') {
            out.append(run * 2, L'\\');
            out.append(L"\\\"");
            ++i;
        } else {
            out.append(run, L'\\');
            out.push_back(s[i]);
            ++i;
        }
    }
    out.push_back(L'"');
    return out;
}

// lpApplicationName 置空，整行命令按 Windows 解析规则拼出
std::wstring buildCommandLine(const QString &shellPath, const QStringList &args)
{
    std::wstring cmd = quoteArg(shellPath);
    for (const QString &a : args) {
        cmd.push_back(L' ');
        cmd += quoteArg(a);
    }
    return cmd;
}

// §4.7：显式环境块——NAME=VALUE 串接、按名不区分大小写排序、双 NUL 收尾。
// TERM/COLORTERM 已由 Pty::start 统一注入
std::vector<wchar_t> buildEnvironmentBlock(const QVariantMap &env)
{
    QStringList lines;
    lines.reserve(env.size());
    for (auto it = env.cbegin(); it != env.cend(); ++it)
        lines.append(it.key() + QLatin1Char('=') + it.value().toString());
    lines.sort(Qt::CaseInsensitive);
    std::vector<wchar_t> block;
    for (const QString &line : lines) {
        const std::wstring w = line.toStdWString();
        block.insert(block.end(), w.begin(), w.end());
        block.push_back(L'\0');
    }
    block.push_back(L'\0');
    return block;
}

QString lastError(const char *what)
{
    return QStringLiteral("%1 失败：GetLastError=%2")
        .arg(QLatin1String(what))
        .arg(ulong(GetLastError()));
}

} // namespace

// ---------------------------------------------------------------------------
// 启动（§4.3）：CreatePipe×2 → CreatePseudoConsole → 关 ConPTY 已持有的
// in_read 副本 → STARTUPINFOEX + 属性表挂 PSEUDOCONSOLE → CreateProcessW。
// out_write 的应用副本刻意留到销毁第③步显式关（见 teardownConPty 注释）。
// 子进程绑 Job Object（KILL_ON_JOB_CLOSE）：终端关闭连带清理孙进程
// （构建脚本、dev server）；CREATE_SUSPENDED 下先绑 job 再 resume，防止
// 子进程抢在绑定前派生逃逸的孙进程。
// ---------------------------------------------------------------------------
QString Pty::spawnProcess(const QString &shellPath, const QStringList &args,
                          const QString &cwd, const QVariantMap &env,
                          int cols, int rows)
{
    HANDLE inRead = nullptr;
    HANDLE inWrite = nullptr;
    HANDLE outRead = nullptr;
    HANDLE outWrite = nullptr;
    HPCON pcon = nullptr;
    LPPROC_THREAD_ATTRIBUTE_LIST attrList = nullptr;

    // 失败清理（成功路径不经过）
    auto failWith = [&](const QString &why) {
        if (attrList) {
            DeleteProcThreadAttributeList(attrList);
            HeapFree(GetProcessHeap(), 0, attrList);
            attrList = nullptr;
        }
        if (pcon)
            ClosePseudoConsole(pcon);
        if (inRead)
            CloseHandle(inRead);
        if (inWrite)
            CloseHandle(inWrite);
        if (outRead)
            CloseHandle(outRead);
        if (outWrite)
            CloseHandle(outWrite);
        return why;
    };

    // 两根匿名管道：应用写 in_write → ConPTY 读 in_read；ConPTY 写 out_write → 应用读 out_read
    if (!CreatePipe(&inRead, &inWrite, nullptr, 0))
        return failWith(lastError("CreatePipe(输入)"));
    if (!CreatePipe(&outRead, &outWrite, nullptr, 0))
        return failWith(lastError("CreatePipe(输出)"));

    const COORD size = {static_cast<SHORT>(cols), static_cast<SHORT>(rows)};
    const HRESULT hr = CreatePseudoConsole(size, inRead, outWrite, 0, &pcon);
    if (FAILED(hr))
        return failWith(QStringLiteral("CreatePseudoConsole 失败：0x%1")
                            .arg(ulong(hr), 8, 16, QLatin1Char('0')));
    // ConPTY 已复制持有 in_read/out_write：应用侧的 in_read 立即关（§4.3）
    CloseHandle(inRead);
    inRead = nullptr;

    // STARTUPINFOEX + 属性表（1 个属性：PSEUDOCONSOLE）
    STARTUPINFOEXW si;
    ZeroMemory(&si, sizeof(si));
    si.StartupInfo.cb = sizeof(si);
    SIZE_T attrSize = 0;
    // 先探属性表大小（这次调用必然返回 FALSE，只为取 attrSize）
    InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
    attrList = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(
        HeapAlloc(GetProcessHeap(), 0, attrSize));
    if (!attrList)
        return failWith(QStringLiteral("HeapAlloc(属性表) 失败"));
    if (!InitializeProcThreadAttributeList(attrList, 1, 0, &attrSize))
        return failWith(lastError("InitializeProcThreadAttributeList"));
    if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                                   pcon, sizeof(pcon), nullptr, nullptr))
        return failWith(lastError("UpdateProcThreadAttribute"));

    const std::wstring cmd = buildCommandLine(shellPath, args);
    const std::vector<wchar_t> envBlock = buildEnvironmentBlock(env);
    const bool hasCwd = !cwd.isEmpty();
    const std::wstring cwdW =
        hasCwd ? QDir::toNativeSeparators(cwd).toStdWString() : std::wstring();

    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    const BOOL ok = CreateProcessW(
        nullptr, cmd.data(), nullptr, nullptr, FALSE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,
        envBlock.empty() ? nullptr : static_cast<LPVOID>(envBlock.data()),
        hasCwd ? cwdW.c_str() : nullptr, &si.StartupInfo, &pi);
    if (!ok)
        return failWith(lastError("CreateProcessW"));

    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info;
        ZeroMemory(&info, sizeof(info));
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info,
                                     sizeof(info))
            || !AssignProcessToJobObject(pi.hProcess, job)) {
            TerminateProcess(pi.hProcess, 1);
            CloseHandle(pi.hProcess);
            CloseHandle(pi.hThread);
            return failWith(lastError("Job Object 绑定"));
        }
    }
    ResumeThread(pi.hThread);

    m_pcon = pcon;
    m_inWrite = inWrite;
    m_outRead = outRead;
    m_outWrite = outWrite; // 应用副本：销毁第③步显式关，读端才见 EOF
    m_process = pi.hProcess;
    m_thread = pi.hThread;
    m_job = job;
    m_attrList = attrList;
    m_pid = pi.dwProcessId;
    return {};
}

bool Pty::writePlatform(const QByteArray &data)
{
    const char *p = data.constData();
    qint64 left = data.size();
    while (left > 0) {
        DWORD n = 0;
        const DWORD chunk = static_cast<DWORD>(qMin<qint64>(left, 1 << 20));
        if (!WriteFile(static_cast<HANDLE>(m_inWrite), p, chunk, &n, nullptr)
            || n == 0)
            return false;
        p += n;
        left -= n;
    }
    return true;
}

void Pty::resizePlatform(int cols, int rows)
{
    if (m_pcon == nullptr)
        return;
    // ResizePseudoConsole 会从输出管道注入 VT 重绘序列——预期行为（§4.6），
    // vt 层正常消化，渲染器对「resize 后画面重排」有预期
    const COORD size = {static_cast<SHORT>(cols), static_cast<SHORT>(rows)};
    ResizePseudoConsole(static_cast<HPCON>(m_pcon), size);
}

// 读线程主体：匿名管道阻塞 ReadFile，不用 OVERLAPPED/IOCP——ConPTY 官方
// 示例与 Windows Terminal 都是专用阻塞读线程。退出靠 ERROR_BROKEN_PIPE：
// teardown 第③步显式关 out_write 应用副本后才触发。
void Pty::readerLoop()
{
    char buf[65536];
    DWORD n = 0;
    for (;;) {
        if (m_stop.load(std::memory_order_relaxed))
            break;
        if (!ReadFile(static_cast<HANDLE>(m_outRead), buf, sizeof(buf), &n, nullptr)) {
            const DWORD err = GetLastError();
            Q_UNUSED(err);
            break; // ERROR_BROKEN_PIPE/ERROR_NO_DATA = 正常收尾；其他错误也退出
        }
        if (n == 0)
            break;
        appendOutput(buf, qint64(n));
    }
    reapAndPostExit();
}

// 读线程收尾兜底：正常路径 teardownConPty 已在 GUI 线程收码并 deliverExit，
// 这里只接「读线程没经 teardown 就醒了」的错误路径。有界轮询，绝不无限等。
void Pty::reapAndPostExit()
{
    if (m_exitPosted.load(std::memory_order_relaxed))
        return;
    if (m_process == nullptr)
        return;
    int code = 1;
    for (int i = 0; i < 1000; ++i) { // ≤10s
        if (WaitForSingleObject(static_cast<HANDLE>(m_process), 10) == WAIT_OBJECT_0) {
            DWORD ec = 1;
            GetExitCodeProcess(static_cast<HANDLE>(m_process), &ec);
            code = static_cast<int>(ec);
            break;
        }
        if (m_stop.load(std::memory_order_relaxed))
            break;
    }
    QMetaObject::invokeMethod(
        this, [this, code] { deliverExit(code); }, Qt::QueuedConnection);
}

// §4.4 ConPTY 五步销毁，顺序写反会死锁（ClosePseudoConsole 阻塞等 drain）：
//   ① CloseHandle(in_write)——关应用持有的写端，子进程输入侧见 EOF；
//   ② ClosePseudoConsole(hPC)——内部副本关闭，阻塞等 drain；此刻读线程
//      仍在消费 out_read，drain 有界不卡死；
//   ③ CloseHandle(out_write)——应用自己的写端副本必须显式关，否则读端
//      永远等不到 EOF（ClosePseudoConsole 不替你关）；
//   ④ 读线程见 ERROR_BROKEN_PIPE 退出 → 宽限内等进程退出，到点
//      TerminateProcess；
//   ⑤ 关 hProcess/hThread → DeleteProcThreadAttributeList → 关 job
//      （KILL_ON_JOB_CLOSE 触发杀树兜底）。
void Pty::teardownConPty(int graceMs)
{
    if (m_inWrite) { // ①
        CloseHandle(static_cast<HANDLE>(m_inWrite));
        m_inWrite = nullptr;
    }
    if (m_pcon) { // ②
        ClosePseudoConsole(static_cast<HPCON>(m_pcon));
        m_pcon = nullptr;
    }
    if (m_outWrite) { // ③
        CloseHandle(static_cast<HANDLE>(m_outWrite));
        m_outWrite = nullptr;
    }
    { // ④（前半）前置：读线程可能睡在「缓冲超软上限」的条件变量上（appendOutput
      // 的背压等待），锁内置停旗 + 唤醒后才能 join——否则 join 等一个睡着的人
        std::lock_guard<std::mutex> lock(m_mutex);
        m_stop.store(true);
    }
    m_spaceCondition.notify_all();
    if (m_reader.joinable()) // ④（前半）：读线程退场后才动它的句柄
        m_reader.join();
    int code = 1;
    if (m_process) { // ④（后半）：宽限内等退出，到点强杀
        const HANDLE h = static_cast<HANDLE>(m_process);
        if (WaitForSingleObject(h, static_cast<DWORD>(graceMs)) == WAIT_TIMEOUT) {
            TerminateProcess(h, 1);
            WaitForSingleObject(h, 10000); // TerminateProcess 后必落，给足余量
        }
        DWORD ec = 1;
        GetExitCodeProcess(h, &ec);
        code = static_cast<int>(ec);
    }
    if (m_process) { // ⑤
        CloseHandle(static_cast<HANDLE>(m_process));
        m_process = nullptr;
    }
    if (m_thread) {
        CloseHandle(static_cast<HANDLE>(m_thread));
        m_thread = nullptr;
    }
    if (m_attrList) {
        DeleteProcThreadAttributeList(m_attrList);
        HeapFree(GetProcessHeap(), 0, m_attrList);
        m_attrList = nullptr;
    }
    if (m_job) { // 关 job 句柄即杀树兜底
        CloseHandle(static_cast<HANDLE>(m_job));
        m_job = nullptr;
    }
    if (m_outRead) { // 读线程已 join，读端副本现在才能关
        CloseHandle(static_cast<HANDLE>(m_outRead));
        m_outRead = nullptr;
    }
    m_pid = -1;
    deliverExit(code);
}

// 自然退出轮询（GUI 线程 50ms 一拍）：ConPTY 的输出管道不因子进程退出而
// EOF（conhost 还活着），读线程收不到信号，只能由这里发现进程已退，
// 再走五步收尾（进程已死，宽限取 0）。
void Pty::pollProcessExit()
{
    if (!m_running || m_terminating || m_exitPosted.load(std::memory_order_relaxed)
        || m_process == nullptr)
        return;
    if (WaitForSingleObject(static_cast<HANDLE>(m_process), 0) == WAIT_OBJECT_0)
        teardownConPty(0);
}

void Pty::escalate(int)
{
    // Unix 专用升级链；Windows 的宽限语义在 teardown 第④步兑现
}

void Pty::pollForegroundCommand()
{
    // 前台命令追踪（#5）Unix 专用：Windows 无 tcgetpgrp 对等物（ConPTY
    // 下前台进程组概念不外露，GetConsoleProcessList 廉价语义也不同），
    // 不建轮询表、不发 foregroundChanged——TerminalSession 标题合成自动
    // 回退纯 OSC，平台不对称是显式决策（§7.2 同款）
}

void Pty::closeMaster()
{
    // master 概念归 Unix；Windows 句柄统一在 teardownConPty 释放
}

// 析构兜底（同步，不 emit）：五步一次走完，grace=0 即宽限内立即强杀；
// 已自然收尾的对象只剩 join 读线程。
void Pty::shutdownSync()
{
    if (m_running) {
        teardownConPty(0);
        return;
    }
    { // 读线程可能仍睡在缓冲软上限的条件变量上（GUI 久堵后的兜底路径），先唤醒再 join
        std::lock_guard<std::mutex> lock(m_mutex);
        m_stop.store(true);
    }
    m_spaceCondition.notify_all();
    if (m_reader.joinable())
        m_reader.join();
}

#endif // Q_OS_WIN
