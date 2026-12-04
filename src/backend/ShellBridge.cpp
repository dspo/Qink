#include "ShellBridge.h"

#include <QDesktopServices>
#include <QDir>
#include <QFileInfo>
#include <QUrl>

namespace {

// 外部链接的白名单：只放行浏览器与通信客户端（邮件/电话/短信）能安全消费的 scheme
bool isAllowedExternalUrl(const QUrl &url)
{
    if (!url.isValid())
        return false;
    const QString scheme = url.scheme().toLower();
    if (scheme == QLatin1String("http") || scheme == QLatin1String("https"))
        return !url.host().isEmpty();
    if (scheme == QLatin1String("mailto"))
        return !url.path().isEmpty();
    // tel/sms：与 mailto 同类的标准通信 scheme，用户拍板扩入（2026-12-04，
    // issue_3 边界）；同款要求非空 path，其余 scheme 维持一律拒绝
    if (scheme == QLatin1String("tel") || scheme == QLatin1String("sms"))
        return !url.path().isEmpty();
    return false;
}

// 浏览器 sheet 的白名单：网页与本地文件
bool isAllowedSheetUrl(const QUrl &url)
{
    const QString scheme = url.scheme().toLower();
    if (scheme == QLatin1String("http") || scheme == QLatin1String("https"))
        return url.isValid() && !url.host().isEmpty();
    if (scheme == QLatin1String("file"))
        return url.isLocalFile() && !url.path().isEmpty();
    return false;
}

// 把会话里的文件路径解析成绝对路径：path 与 cwd 的前导 `~` 都展开（页面侧
// cwd 可能是 `~/…` 形式，工具参数也常带 `~`）。绝对路径清理后收下；相对路径
// 必须有 cwd 可拼。返回空串表示解析不出，由调用方记日志拒绝。
QString resolveWorkspaceFile(const QString &path, const QString &cwd)
{
    const QString trimmed = path.trimmed();
    if (trimmed.isEmpty())
        return {};
    const auto expand = [](const QString &p) {
        if (p == QLatin1String("~"))
            return QDir::homePath();
        if (p.startsWith(QLatin1String("~/")))
            return QDir::homePath() + p.mid(1);
        return p;
    };
    const QString expanded = expand(trimmed);
    if (QDir::isAbsolutePath(expanded))
        return QDir::cleanPath(expanded);
    if (cwd.isEmpty())
        return {};
    return QDir(expand(cwd)).absoluteFilePath(expanded);
}

// 子代理页签标题的长度封顶（字符）：来源是模型写的任务文本，不是信任边界，但
// 不能无界（SheetHandle 写入口另做控制字符卫生与 200 截断，这里先按更宽口径收）
constexpr int kMaxSubagentTitleChars = 400;

// 镜像地址段的合法性：与 pi-harness/src/subagent-mirror.ts 的
// parseSubagentMirrorAddress 同套纪律——非空、不含 ':' '/' 与空白（前两者是地址
// 分隔符，空白破「按第一个空格切路由」），也不是 '.'/'..'（会让数据源把别处的
// 目录当成某个 captain 的子代理根）。路径里绝不能让页面递进分隔符
bool isMirrorAddressSegment(const QString &segment)
{
    const QString part = segment.trimmed();
    if (part.isEmpty() || part == QLatin1String(".") || part == QLatin1String(".."))
        return false;
    for (const QChar c : part) {
        if (c == QLatin1Char(':') || c == QLatin1Char('/') || c.isSpace())
            return false;
    }
    return true;
}

} // namespace

ShellBridge::ShellBridge(QObject *parent)
    : QObject(parent)
{
}

void ShellBridge::setCwd(const QString &cwd)
{
    if (m_cwd == cwd)
        return;
    m_cwd = cwd;
    emit cwdChanged();
}

bool ShellBridge::openExternal(const QString &url)
{
    const QUrl target(url.trimmed(), QUrl::StrictMode);
    if (!isAllowedExternalUrl(target)) {
        qWarning().noquote() << "ShellBridge: 拒绝打开非白名单链接" << url.left(200);
        return false;
    }
    return QDesktopServices::openUrl(target);
}

bool ShellBridge::openFile(const QString &path)
{
    const QString absolute = resolveWorkspaceFile(path, m_cwd);
    if (absolute.isEmpty()) {
        qWarning().noquote() << "ShellBridge: openFile 解析不出路径（空路径或相对路径无 cwd）" << path.left(200);
        return false;
    }
    if (!QFileInfo::exists(absolute)) {
        qWarning().noquote() << "ShellBridge: openFile 解析不到文件" << absolute;
        return false;
    }
    return QDesktopServices::openUrl(QUrl::fromLocalFile(absolute));
}

bool ShellBridge::openBrowserSheet(const QString &url)
{
    const QUrl target(url.trimmed());
    if (!isAllowedSheetUrl(target)) {
        qWarning().noquote() << "ShellBridge: 拒绝新开浏览器 sheet" << url.left(200);
        return false;
    }
    emit browserSheetRequested(target.toString());
    return true;
}

bool ShellBridge::closeSheet()
{
    // 无参可校验：关哪个 sheet 由外壳侧处理器决定（桥所属的那个），页面
    // 递不出 id。关 sheet 会销毁桥自己（body 是 SheetHost Repeater 的委托）：
    // 信号延迟一拍发，让本次 Q_INVOKABLE 先返回——QWebChannel 的应答路径
    // 不踩已释放的对象。桥若先被别的路径销毁（同拍点了页签 X），排队调用
    // 随 QObject 销毁自动取消
    QMetaObject::invokeMethod(this, [this] { emit closeSheetRequested(); }, Qt::QueuedConnection);
    return true;
}

bool ShellBridge::openSubagentSheet(const QString &captainId, const QString &runId,
                                    const QString &title)
{
    if (!isMirrorAddressSegment(captainId) || !isMirrorAddressSegment(runId)) {
        qWarning().noquote() << "ShellBridge: 拒绝开子代理页签（id 段非法：空、含 : / 空白，或 ./..）"
                             << "captainId =" << captainId.left(80)
                             << "runId =" << runId.left(80);
        return false;
    }
    // 标题只封顶长度，不校验语义
    QString caption = title.trimmed();
    if (caption.size() > kMaxSubagentTitleChars)
        caption = caption.left(kMaxSubagentTitleChars);
    // 直连而不延后一拍：本动作不销毁桥自己（页签创建在 QML 侧），同步交给外壳
    // 处理器即可——closeSheet 需要队列连接的理由（关掉本 sheet 会销毁桥）在这不成立
    emit subagentSheetRequested(captainId.trimmed(), runId.trimmed(), caption);
    return true;
}

bool ShellBridge::focusSession(const QString &sessionId)
{
    // 会话 uuid 的纪律照镜像地址段（isMirrorAddressSegment）：分隔符与空白
    // 绝不递进路由；前缀 session: 由宿主自己拼，页面说不出别的 sheet 地址
    if (!isMirrorAddressSegment(sessionId)) {
        qWarning().noquote() << "ShellBridge: 拒绝聚焦会话页签（id 非法：空、含 : / 空白，或 ./..）"
                             << sessionId.left(80);
        return false;
    }
    // 直连而不延后一拍：聚焦别的页签不销毁桥自己（同 openSubagentSheet 的理由）
    emit sessionFocusRequested(sessionId.trimmed());
    return true;
}

bool ShellBridge::openFileInBrowser(const QString &path)
{
    // 解析规则与 openFile 一致（含前导 ~ 展开）
    const QString absolute = resolveWorkspaceFile(path, m_cwd);
    if (absolute.isEmpty()) {
        qWarning().noquote() << "ShellBridge: openFileInBrowser 解析不出路径（空路径或相对路径无 cwd）" << path.left(200);
        return false;
    }
    if (!QFileInfo::exists(absolute)) {
        qWarning().noquote() << "ShellBridge: openFileInBrowser 解析不到文件" << absolute;
        return false;
    }
    return openBrowserSheet(QUrl::fromLocalFile(absolute).toString());
}
