#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariantList>

class QQmlEngine;
class QJSEngine;

// 模型选择器纯逻辑（原 Steer/thinking/ModelPicker.qml 内嵌 JS 迁入 C++）。
//
// formatTokens：上下文窗口千分位格式化（避免原生 toLocaleString 的 1e+06 形态）。
// groups：按 provider 保序分组，filter 为大小写不敏感子串（provider 展示名 /
// provider id / model id / model name 四字段并集）；模型项原样透传，供 QML
// delegate 消费。
class ModelPickerLogic : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit ModelPickerLogic(QObject *parent = nullptr);

    Q_INVOKABLE QString formatTokens(double n) const;
    Q_INVOKABLE QVariantList groups(const QVariantList &models, const QString &filter) const;
};
