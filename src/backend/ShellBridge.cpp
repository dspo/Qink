#include "ShellBridge.h"

#include <QDesktopServices>
#include <QDir>
#include <QFileInfo>
#include <QUrl>

namespace {

// 外部链接的白名单：只放行浏览器与邮件客户端能安全消费的 scheme
bool isAllowedExternalUrl(const QUrl &url)
{
    if (!url.isValid())
        return false;
    const QString scheme = url.scheme().toLower();
    if (scheme == QLatin1String("http") || scheme == QLatin1String("https"))
        return !url.host().isEmpty();
    if (scheme == QLatin1String("mailto"))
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
