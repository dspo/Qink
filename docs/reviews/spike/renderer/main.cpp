#include <QGuiApplication>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QTimer>
#include <QProcess>
#include <QRegularExpression>
#include <QDir>
#include <QtWebEngineQuick/qtwebenginequickglobal.h>
#include <signal.h>
#include <unistd.h>
#include <cstdio>

#include "probe.h"

// 列出本进程直接子进程里的 QtWebEngineProcess（pid + --type= / --utility-sub-type= 参数）
static QStringList helpers()
{
    QProcess pgrep;
    pgrep.start("pgrep", {"-P", QString::number(getpid())});
    pgrep.waitForFinished(2000);
    const QStringList pids = QString::fromLocal8Bit(pgrep.readAllStandardOutput())
                                 .split('\n', Qt::SkipEmptyParts);
    QStringList rows;
    for (const QString &pid : pids) {
        QProcess ps;
        ps.start("ps", {"-o", "ppid=,command=", "-p", pid.trimmed()});
        ps.waitForFinished(2000);
        const QString cmd = QString::fromLocal8Bit(ps.readAllStandardOutput()).simplified();
        if (!cmd.contains("QtWebEngineProcess"))
            continue;
        QString type = "unclassified";
        const auto t = QRegularExpression("--type=([^\\s]+)").match(cmd);
        if (t.hasMatch())
            type = t.captured(1);
        const auto u = QRegularExpression("--utility-sub-type=([^\\s]+)").match(cmd);
        if (u.hasMatch())
            type += "/" + u.captured(1);
        rows << (pid.trimmed() + "(" + type + ")");
    }
    return rows;
}

int main(int argc, char **argv)
{
    QGuiApplication app(argc, argv);
    QtWebEngineQuick::initialize();
    Probe probe;
    QQmlApplicationEngine engine;
    engine.rootContext()->setContextProperty("probe", &probe);
    engine.loadFromModule("RendererSpike", "Main");
    if (engine.rootObjects().isEmpty())
        return 2;
    QObject *root = engine.rootObjects().constFirst();

    auto viewPid = [root]() -> qint64 {
        QObject *view = root->findChild<QObject *>("webView");
        return view ? view->property("renderProcessPid").toLongLong() : 0;
    };
    auto log = [](const char *tag, const QString &detail) {
        qInfo().noquote() << tag << detail;
    };

    qint64 pid1 = 0;
    int ticks = 0;
    QTimer poll;
    poll.setInterval(250);
    QObject::connect(&poll, &QTimer::timeout, [&] {
        ++ticks;
        const qint64 pid = viewPid();
        log("POLL", QString("t=%1 shown=%2 view=%3 pid=%4 alive1=%5 helpers=%6")
                        .arg(ticks * 250).arg(probe.shown()).arg(root->findChild<QObject *>("webView") != nullptr)
                        .arg(pid).arg(pid1 > 0 && ::kill(static_cast<pid_t>(pid1), 0) == 0)
                        .arg(helpers().join(' ')));
        if (pid > 0 && pid1 == 0) {
            pid1 = pid;
            log("RECORD", QString("first renderer pid=%1").arg(pid1));
            // 再看 1s，然后隐藏（卸载视图）
            QTimer::singleShot(1000, [&] {
                probe.setShown(false);
                log("HIDE", "viewLoader.active=false（视图卸载）");
            });
        }
    });
    poll.start();

    // 隐藏后 4s：逐 500ms 探测旧 renderer 是否仍存活
    QTimer::singleShot(6500, [&] {
        int n = 0;
        QTimer *after = new QTimer(&app);
        after->setInterval(500);
        QObject::connect(after, &QTimer::timeout, [&, after, n]() mutable {
            ++n;
            log("AFTER-HIDE", QString("n=%1 oldPid=%2 alive=%3 view=%4 helpers=%5")
                                 .arg(n).arg(pid1).arg(::kill(static_cast<pid_t>(pid1), 0) == 0)
                                 .arg(root->findChild<QObject *>("webView") != nullptr)
                                 .arg(helpers().join(' ')));
            if (n >= 8)
                after->stop();
        });
        after->start();
    });

    // 11s：重新显示，看新 renderer 的 pid 是否变化
    QTimer::singleShot(11000, [&] {
        probe.setShown(true);
        log("SHOW", "viewLoader.active=true（视图重建）");
    });

    // 15s：收尾
    QTimer::singleShot(15000, [&] {
        const qint64 pid2 = viewPid();
        log("FINAL", QString("pid1=%1 alive1=%2 pid2=%3 samePid=%4 helpers=%5")
                         .arg(pid1).arg(::kill(static_cast<pid_t>(pid1), 0) == 0).arg(pid2)
                         .arg(pid1 == pid2).arg(helpers().join(' ')));
        app.exit(0);
    });
    return app.exec();
}
