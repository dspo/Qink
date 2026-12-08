#include <QGuiApplication>
#include <QQmlApplicationEngine>
#include <QQmlComponent>
#include <QTimer>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonArray>
#include <QStringList>
#include <QScopedPointer>
#include <cstdio>

#include <QtWebChannelQuick/qqmlwebchannel.h>

#include "bridges.h"

int main(int argc, char **argv)
{
    QGuiApplication app(argc, argv);
    QQmlApplicationEngine engine;
    engine.loadFromModule("SpikeBridge", "Main");
    if (engine.rootObjects().isEmpty())
        return 2;
    QObject *root = engine.rootObjects().constFirst();
    QObject *sess = root->findChild<QObject *>("sess");
    auto *transport = root->findChild<FakeTransport *>();
    auto *channel = root->findChild<QQmlWebChannel *>();
    if (!sess || !transport || !channel) {
        std::fprintf(stderr, "FIND FAILED sess=%p transport=%p channel=%p\n", sess, transport, channel);
        return 3;
    }

    // 命题 1：QML_UNCREATABLE 基类不可在 QML 创建，QML_ELEMENT 子类可创建
    QQmlComponent bad(&engine);
    bad.setData("import QtQuick\nimport SpikeBridge\nItem { SheetBridgeBase {} }", QUrl());
    qInfo().noquote() << "BASE-UNCREATABLE isError=" << bad.isError() << "error=" << bad.errorString();
    QQmlComponent good(&engine);
    good.setData("import QtQuick\nimport SpikeBridge\nItem { SessionBridge { objectName: \"s2\" } }", QUrl());
    QScopedPointer<QObject> extra(good.create());
    qInfo().noquote() << "SUBCLASS-CREATABLE isError=" << good.isError()
                      << "created=" << !extra.isNull()
                      << "inherits(SheetBridgeBase)=" << (extra->findChild<QObject *>("s2") && extra->findChild<QObject *>("s2")->inherits("SheetBridgeBase"));
    QObject *extraBridge = extra ? extra->findChild<QObject *>("s2") : nullptr;
    const bool creatableOk = bad.isError() && !good.isError() && extraBridge
                             && extraBridge->inherits("SheetBridgeBase");

    QTimer::singleShot(200, [channel, transport] {
        QMetaObject::invokeMethod(channel, "connectTo", Q_ARG(QObject *, transport));
        transport->poke(QString::fromLatin1(R"({"id":1,"type":3,"data":[]})"));
    });
    QTimer::singleShot(500, [transport, &app, creatableOk] {
        bool ok = false;
        for (const QString &m : transport->messages()) {
            qInfo().noquote() << "MSG" << m;
            const QJsonObject top = QJsonDocument::fromJson(m.toUtf8()).object();
            if (!top.value("data").isObject())
                continue;
            const QJsonObject objects = top.value("data").toObject();
            if (!objects.contains("piSession"))
                continue;
            const QJsonObject published = objects.value("piSession").toObject();
            QStringList propNames;
            for (const auto &v : published.value("properties").toArray()) {
                const QJsonArray tuple = v.toArray();
                if (tuple.size() >= 2)
                    propNames << tuple.at(1).toString();
            }
            QStringList methodNames;
            for (const auto &v : published.value("methods").toArray()) {
                const QJsonArray tuple = v.toArray();
                if (!tuple.isEmpty())
                    methodNames << tuple.at(0).toString();
            }
            const bool inheritedProps = propNames.contains("dark") && propNames.contains("title");
            const bool uiStateAbsent = !propNames.contains("uiState");
            const bool ownProp = propNames.contains("sessionId");
            const bool ownMethods = methodNames.contains("pageLoaded")
                                    && methodNames.contains("pageUnloaded")
                                    && methodNames.contains("send");
            qInfo().noquote() << "VERDICT id=piSession"
                              << "inheritedProps(dark/title)=" << inheritedProps
                              << "uiStateAbsent=" << uiStateAbsent
                              << "ownProp(sessionId)=" << ownProp
                              << "ownMethods(pageLoaded/pageUnloaded/send)=" << ownMethods
                              << "properties=" << propNames << "methods=" << methodNames;
            ok = inheritedProps && uiStateAbsent && ownProp && ownMethods;
        }
        qInfo() << "RESULT" << ((ok && creatableOk) ? "PASS" : "FAIL")
                << "channel=" << ok << "creatable=" << creatableOk;
        app.exit((ok && creatableOk) ? 0 : 1);
    });
    return app.exec();
}
