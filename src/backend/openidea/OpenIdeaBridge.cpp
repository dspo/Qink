#include "OpenIdeaBridge.h"

#include "OpenIdeaLink.h"

#include <QJsonDocument>
#include <QDesktopServices>
#include <QDir>
#include <QFileDialog>
#include <QFileInfo>
#include <QMessageBox>
#include <QProcess>
#include <QStandardPaths>
#include <QPushButton>
#include <QQmlEngine>
#include <QUrl>

namespace {

// ~/x → 家目录绝对路径（页面递来的路径可能带 ~，同 ShellBridge 先例）
QString expandTilde(const QString &path)
{
    if (path == QLatin1String("~"))
        return QStandardPaths::writableLocation(QStandardPaths::HomeLocation);
    if (path.startsWith(QLatin1String("~/"))) {
        return QStandardPaths::writableLocation(QStandardPaths::HomeLocation)
            + QStringView(path).mid(1);
    }
    return path;
}

// plugin-dialog 的 filters（[{name, extensions}]）→ Qt 名称过滤器「name (*.a *.b)」
QStringList qtFilters(const QVariantList &filters)
{
    QStringList out;
    for (const QVariant &f : filters) {
        const QVariantMap m = f.toMap();
        const QString name = m.value(QLatin1String("name")).toString();
        QStringList patterns;
        for (const QVariant &e : m.value(QLatin1String("extensions")).toList())
            patterns << QStringLiteral("*.") + e.toString();
        if (patterns.isEmpty())
            continue;
        out << (name.isEmpty() ? patterns.join(u' ')
                               : name + QStringLiteral(" (") + patterns.join(u' ') + u')');
    }
    return out;
}

} // namespace

OpenIdeaBridge::OpenIdeaBridge(QObject *parent)
    : QObject(parent)
{
}

OpenIdeaBridge::~OpenIdeaBridge()
{
    if (m_attached && m_link)
        m_link->detachBridge(this);
}

OpenIdeaLink *OpenIdeaBridge::ensureLink()
{
    if (!m_link && qmlEngine(this)) {
        m_link = qmlEngine(this)->singletonInstance<OpenIdeaLink *>(
            QStringLiteral("Steer"), QStringLiteral("OpenIdeaLink"));
        connect(m_link, &OpenIdeaLink::backendExited,
                this, &OpenIdeaBridge::handleBackendExited);
    }
    return m_link;
}

void OpenIdeaBridge::setLabel(const QString &label)
{
    if (m_label == label)
        return;
    OpenIdeaLink *link = ensureLink();
    if (!link)
        return;
    // 先附着后发消息（登记时机早于任何出站，应答/事件不可能早于映射到达）
    if (m_attached && !m_label.isEmpty())
        link->detachBridge(this);
    m_label = label;
    m_slot = link->attachBridge(m_label, this);
    m_attached = m_slot >= 0;
    emit windowSlotChanged();
    emit labelChanged();
}

void OpenIdeaBridge::setTitle(const QString &title)
{
    if (m_title == title)
        return;
    m_title = title;
    emit titleChanged();
}

void OpenIdeaBridge::setDark(bool dark)
{
    if (m_dark == dark)
        return;
    m_dark = dark;
    emit darkChanged();
}

void OpenIdeaBridge::send(const QString &jsonLine)
{
    OpenIdeaLink *link = ensureLink();
    if (!link || m_label.isEmpty() || jsonLine.isEmpty())
        return;
    link->send(m_label, jsonLine);
}

void OpenIdeaBridge::registerChannel(double channelId)
{
    if (OpenIdeaLink *link = ensureLink())
        link->registerChannel(m_label, channelId);
}

QString OpenIdeaBridge::takeLaunch()
{
    OpenIdeaLink *link = ensureLink();
    const QVariantMap launch = link ? link->takeLaunch(m_label) : QVariantMap();
    return QString::fromUtf8(QJsonDocument::fromVariant(launch).toJson(QJsonDocument::Compact));
}

void OpenIdeaBridge::completeLaunch()
{
    // 载荷取即清，宿主侧无后续动作
}

void OpenIdeaBridge::handleBackendExited(int exitCode)
{
    emit backendExited(exitCode);
}

// ---- 对话框（非模态异步：open() 不嵌套事件循环，finished 经信号结算）----

void OpenIdeaBridge::openFolderDialog(double req, const QString &title, const QString &defaultPath)
{
    auto *dlg = new QFileDialog(nullptr, title, defaultPath);
    dlg->setFileMode(QFileDialog::Directory);
    dlg->setOption(QFileDialog::DontUseNativeDialog);
    dlg->setWindowFlag(Qt::Tool);
    dlg->setAttribute(Qt::WA_DeleteOnClose);
    connect(dlg, &QFileDialog::finished, this, [this, req, dlg](int result) {
        emit dialogFinished(req, result == QDialog::Accepted ? dlg->selectedFiles().value(0) : QString());
    });
    dlg->open();
    dlg->raise();
    dlg->activateWindow();
}

void OpenIdeaBridge::openFileDialog(double req, const QString &title, const QString &defaultPath,
                                    const QVariantList &filters, bool multiple)
{
    auto *dlg = new QFileDialog(nullptr, title, defaultPath);
    dlg->setFileMode(multiple ? QFileDialog::ExistingFiles : QFileDialog::ExistingFile);
    dlg->setNameFilters(qtFilters(filters));
    dlg->setOption(QFileDialog::DontUseNativeDialog);
    dlg->setWindowFlag(Qt::Tool);
    dlg->setAttribute(Qt::WA_DeleteOnClose);
    connect(dlg, &QFileDialog::finished, this, [this, req, dlg](int result) {
        QVariantList out;
        if (result == QDialog::Accepted) {
            for (const QString &f : dlg->selectedFiles())
                out.append(f);
        }
        emit dialogFinished(req, out);
    });
    dlg->open();
    dlg->raise();
    dlg->activateWindow();
}

void OpenIdeaBridge::saveFileDialog(double req, const QString &title, const QString &defaultPath,
                                    const QVariantList &filters)
{
    auto *dlg = new QFileDialog(nullptr, title, defaultPath);
    dlg->setAcceptMode(QFileDialog::AcceptSave);
    dlg->setFileMode(QFileDialog::AnyFile);
    dlg->setNameFilters(qtFilters(filters));
    dlg->setOption(QFileDialog::DontUseNativeDialog);
    dlg->setWindowFlag(Qt::Tool);
    dlg->setAttribute(Qt::WA_DeleteOnClose);
    connect(dlg, &QFileDialog::finished, this, [this, req, dlg](int result) {
        emit dialogFinished(req, result == QDialog::Accepted ? dlg->selectedFiles().value(0) : QString());
    });
    dlg->open();
    dlg->raise();
    dlg->activateWindow();
}

void OpenIdeaBridge::messageBox(double req, const QString &title, const QString &message,
                                const QString &kind, const QString &okLabel,
                                const QString &cancelLabel)
{
    auto *box = new QMessageBox(nullptr);
    box->setWindowTitle(title);
    box->setText(message);
    box->setIcon(kind == QLatin1String("error") ? QMessageBox::Critical
                 : kind == QLatin1String("warning") ? QMessageBox::Warning
                 : kind == QLatin1String("question") ? QMessageBox::Question
                                                     : QMessageBox::Information);
    QAbstractButton *ok = box->addButton(okLabel.isEmpty() ? QStringLiteral("OK") : okLabel,
                                         QMessageBox::AcceptRole);
    if (!cancelLabel.isEmpty())
        box->addButton(cancelLabel, QMessageBox::RejectRole);
    box->setWindowFlag(Qt::Tool);
    box->setAttribute(Qt::WA_DeleteOnClose);
    connect(box, &QMessageBox::finished, this, [this, req, box, ok](int) {
        emit dialogFinished(req, box->clickedButton() == ok);
    });
    box->open();
    box->raise();
    box->activateWindow();
}

// ---- opener / path ----

void OpenIdeaBridge::openExternal(const QString &url)
{
    const QUrl parsed(url);
    const QString scheme = parsed.scheme();
    if (scheme != QLatin1String("http") && scheme != QLatin1String("https")
        && scheme != QLatin1String("mailto")) {
        qWarning().noquote() << "OpenIdeaBridge: 拒绝打开非白名单 scheme：" << scheme;
        return;
    }
    QDesktopServices::openUrl(parsed);
}

void OpenIdeaBridge::openFile(const QString &path)
{
    QDesktopServices::openUrl(QUrl::fromLocalFile(expandTilde(QDir::cleanPath(path))));
}

void OpenIdeaBridge::revealInFolder(const QString &path)
{
    const QString clean = expandTilde(QDir::cleanPath(path));
#if defined(Q_OS_MACOS)
    QProcess::startDetached(QStringLiteral("open"), {QStringLiteral("-R"), clean});
#elif defined(Q_OS_WIN)
    QProcess::startDetached(QStringLiteral("explorer"),
                            {QStringLiteral("/select,") + QDir::toNativeSeparators(clean)});
#else
    // Linux：没有统一的「定位文件」接口，打开所在目录
    QDesktopServices::openUrl(QUrl::fromLocalFile(QFileInfo(clean).absolutePath()));
#endif
}

QString OpenIdeaBridge::homeDir()
{
    return QDir::homePath();
}

// ---- 窗口操作（信号给 QML 窗口执行）----

void OpenIdeaBridge::windowMoveBy(int dx, int dy)
{
    emit moveByRequested(dx, dy);
}

void OpenIdeaBridge::windowResizeBy(int edges, int dx, int dy)
{
    emit resizeByRequested(edges, dx, dy);
}

void OpenIdeaBridge::windowMinimize()
{
    emit minimizeRequested();
}

void OpenIdeaBridge::windowToggleMaximize()
{
    emit toggleMaximizeRequested();
}

void OpenIdeaBridge::windowFocus()
{
    emit focusRequested();
}

void OpenIdeaBridge::windowClose()
{
    emit closeRequested();
}

void OpenIdeaBridge::windowDestroy()
{
    emit destroyRequested();
}

void OpenIdeaBridge::openProjectWindow(const QString &path)
{
    emit openProjectRequested(path);
}

void OpenIdeaBridge::quitApp()
{
    emit quitRequested();
}

bool OpenIdeaBridge::alignedMarkerTaken()
{
    OpenIdeaLink *link = ensureLink();
    return link ? link->alignedMarkerTaken() : false;
}

void OpenIdeaBridge::setAlignedMarker()
{
    if (OpenIdeaLink *link = ensureLink())
        link->setAlignedMarker();
}

QVariantMap OpenIdeaBridge::closeContext()
{
    OpenIdeaLink *link = ensureLink();
    return QVariantMap{
        {QStringLiteral("quitting"), link ? link->quitting() : false},
        {QStringLiteral("windows"), link ? link->openWindowCount() : 1},
        {QStringLiteral("hasDocumentWindows"), false},
        {QStringLiteral("batch"), false},
    };
}

void OpenIdeaBridge::runAction(const QString &id)
{
    emit actionRequested(id);
}