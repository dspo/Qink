#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 模型选择器纯逻辑（原 Steer/piano/ModelPicker.qml 内嵌 JS 迁入 C++）。
//
// formatTokens：上下文用量千分位格式化（用量气泡；避免原生 toLocaleString 的 1e+06 形态）。
// formatContext：上下文窗口缩写，只用 K / M 两档（128000 → 128K，1500000 → 1.5M，
// K 档进位到 1000K 并入 M；非正 / 非有限值不出文案）。
// contextUsageReadout：Composer 底部右侧用量读数（原型同款）——
// used/limit pct% · cache% cache；used/limit 走 formatContext，缓存率按 pi 口径
// cacheRead/(input+cacheRead+cacheWrite)；无上下文占用或窗口时为空。
// capabilityTags：清单行第二行的能力标签——reasoning（支持思考）/ text / image
//（输入模态，input 缺失或为空视为纯文本；缺的属性不出）。
// goUsageLines：OpenCode Go 用量面（usage.go 应答 { available, reason?, rolling?,
// weekly?, monthly? }，每窗 { percent, limited, resetsAt? }）→ 气泡行文案：
//   可用：三行「5 小时滚动 / 本周 / 本月：N% 已用 · Resets <相对时间>」
//   不可用：一行原因（无凭据 / 无 Go 套餐 / 服务不可用 / 响应异常）。相对时间
//   只做粗档（n 分钟 / 小时 / 天），本地时区。
// metaLine：能力标签 + 上下文窗口（+ 无凭据尾缀 no key）拼成第二行，一律英文不 i18n。
// displayLabel：模型触发钮标签「provider · model」——provider 段与 groups() 分组标
// 同口径（providerName 缺省回落 provider），模型段 name 缺省回落 id；缺 provider
// 段只显模型段。
// groups：按 provider 连续段保序分组，filter 走 suggest 同一模糊内核（FuzzyMatch.h：
// provider 展示名 / provider id / model id / model name 四字段并集 haystack 的顺序
// 子序列命中，大小写不敏感）；组按组内最高分降序、组内项按分降序，同分稳定
//（目录序）；空 filter 全零分即原序。模型项原样透传，供 QML delegate 消费。
// 标签投影（provider 段 / 模型段 / 路由键）与 SuggestSources::modelItemsFrom 同源
//（ModelRowLabel.h）。
class ModelPickerLogic : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit ModelPickerLogic(QObject *parent = nullptr);

    Q_INVOKABLE QString formatTokens(double n) const;
    Q_INVOKABLE QString formatContext(double tokens) const;
    Q_INVOKABLE QString contextUsageReadout(double contextTokens, double contextWindow,
                                            double inputTokens, double cacheReadTokens,
                                            double cacheWriteTokens) const;
    Q_INVOKABLE QStringList capabilityTags(const QVariantMap &model) const;
    Q_INVOKABLE QString metaLine(const QVariantMap &model) const;
    Q_INVOKABLE QString displayLabel(const QVariantMap &model) const;
    Q_INVOKABLE QStringList goUsageLines(const QVariantMap &goUsage) const;
    Q_INVOKABLE QVariantList groups(const QVariantList &models, const QString &filter) const;
};
