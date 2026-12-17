#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariantList>

class QQmlEngine;
class QJSEngine;

// mock 会话时间线（原 Steer/thinking/MockAgent.js 迁入 C++，QML API 保持）：
// lab 四场景（tour/stream/stress/long）+ P3 验收场景（wave3h/todo-restore）的
// Pi 事件词汇重放脚本。ThinkingPort mock 模式按 {at, ev} 墙钟时间线发行。
class MockAgent : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit MockAgent(QObject *parent = nullptr);

    Q_INVOKABLE QVariantList timeline(const QString &scenario) const;
    Q_INVOKABLE QVariantList entries(const QString &scenario) const;
    Q_INVOKABLE QVariantList replyTurn(const QString &text) const;
};
