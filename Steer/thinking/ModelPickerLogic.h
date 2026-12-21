#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 模型选择器纯逻辑（原 Steer/thinking/ModelPicker.qml 内嵌 JS 迁入 C++）。
//
// formatTokens：上下文用量千分位格式化（用量气泡；避免原生 toLocaleString 的 1e+06 形态）。
// formatContext：上下文窗口缩写，只用 K / M 两档（128000 → 128K，1500000 → 1.5M，
// K 档进位到 1000K 并入 M；非正 / 非有限值不出文案）。
// capabilityTags：清单行第二行的能力标签——reasoning（支持思考）/ text / image
//（输入模态，input 缺失或为空视为纯文本；缺的属性不出）。
// metaLine：能力标签 + 上下文窗口（+ 无凭据尾缀 no key）拼成第二行，一律英文不 i18n。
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
    Q_INVOKABLE QString formatContext(double tokens) const;
    Q_INVOKABLE QStringList capabilityTags(const QVariantMap &model) const;
    Q_INVOKABLE QString metaLine(const QVariantMap &model) const;
    Q_INVOKABLE QVariantList groups(const QVariantList &models, const QString &filter) const;
};
