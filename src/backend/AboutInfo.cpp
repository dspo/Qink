// AboutInfo 实现。架构注释主册在头文件，此处只留接线细节。
#include "AboutInfo.h"

#include <QClipboard>
#include <QGuiApplication>
#include <QSysInfo>
#include <QtWebEngineCore/qtwebenginecoreglobal.h>

AboutInfo::AboutInfo(QObject *parent) : QObject(parent) {}

QString AboutInfo::appVersion() const
{
    return QStringLiteral(STEER_APP_VERSION);
}

QString AboutInfo::gitCommit() const
{
    return QStringLiteral(STEER_GIT_COMMIT);
}

QString AboutInfo::gitCommitFull() const
{
    return QStringLiteral(STEER_GIT_COMMIT_FULL);
}

QString AboutInfo::piSdkVersion() const
{
    return QStringLiteral(STEER_PI_SDK_VERSION);
}

QString AboutInfo::qtVersion() const
{
    return QString::fromLatin1(qVersion());
}

QString AboutInfo::webEngineVersion() const
{
    return QString::fromLatin1(qWebEngineVersion());
}

QString AboutInfo::chromiumVersion() const
{
    return QString::fromLatin1(qWebEngineChromiumVersion());
}

QString AboutInfo::osName() const
{
    return QSysInfo::prettyProductName();
}

QString AboutInfo::cpuArchitecture() const
{
    return QSysInfo::currentCpuArchitecture();
}

void AboutInfo::copyToClipboard(const QString &text)
{
    if (QClipboard *clip = QGuiApplication::clipboard())
        clip->setText(text, QClipboard::Clipboard);
}
