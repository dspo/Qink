#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 转录事件归约器（原 Steer/thinking/TranscriptStore.js 迁入 C++ QML 单例）。
//
// reduce(model, ev)：实时事件与回放快照同走此单出口，行模型为 C++
// TranscriptRowModel；覆盖轮头/用户/引用/assistant 流式合帧/工具/审批/
// 子代理下钻/workflow/note/todo 快照恢复等 Pi 事件词汇。
class TranscriptStore : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit TranscriptStore(QObject *parent = nullptr);

    Q_INVOKABLE void reduce(QObject *model, const QVariantMap &event) const;
};
