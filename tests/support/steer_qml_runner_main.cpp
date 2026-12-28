// steer_qml_runner：台架 QML 直跑运行器（替代 qml CLI 的 $QML_BIN 默认）。
// 先注册迁入 C++ 的 QML 单例，再以 QQmlApplicationEngine 加载台架 QML 文件。
#include <QFileInfo>
#include <QGuiApplication>
#include <QQmlApplicationEngine>
#include <QStringList>
#include <QUrl>

#include "piano_qml_runner_types.h"
#include "steer_qml_runner_types.h"

int main(int argc, char *argv[]) {
    QGuiApplication app(argc, argv);
    registerSteerQmlRunnerTypes();
    registerPianoConversationQmlTypes();

    QStringList importPaths;
    QString fileName;
    const QStringList args = QCoreApplication::arguments();
    for (int i = 1; i < args.size(); ++i) {
        if (args.at(i) == QLatin1String("-I") && i + 1 < args.size()) {
            importPaths.append(args.at(++i));
        } else if (!args.at(i).startsWith(QLatin1Char('-')) && fileName.isEmpty()) {
            fileName = args.at(i);
        }
    }
    if (fileName.isEmpty()) return 2;

    QQmlApplicationEngine engine;
    for (const QString &path : importPaths) engine.addImportPath(path);
    engine.load(QUrl::fromLocalFile(QFileInfo(fileName).absoluteFilePath()));
    if (engine.rootObjects().isEmpty()) return 1;
    return QGuiApplication::exec();
}
