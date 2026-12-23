#pragma once

#include <QtQml/qqmlregistration.h>

#include <QFont>
#include <QObject>
#include <QString>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>
#include <optional>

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
// displayLabel：模型触发钮标签「provider · model」——provider 段与 groups() 分组标
// 同口径（providerName 缺省回落 provider），模型段 name 缺省回落 id；缺 provider
// 段只显模型段。
// widestLabelWidth：清单内最宽标签的实测宽（QFontMetricsF），工具条模型钮定宽用——
// 钮宽随清单内容变、不随所选模型变。
// currentModelLabel / currentModelName：当前模型两个名字各归其位，共用三段兜底定位
//（findCurrentModel）——命中行前者 displayLabel（provider · model，触发钮标签），
// 后者纯模型段（name || id，用量气泡回落文案契约）；均未命中回落 routeKey（自带
// provider），routeKey 亦空则空串（QML 侧补「模型」）。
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
    Q_INVOKABLE QStringList capabilityTags(const QVariantMap &model) const;
    Q_INVOKABLE QString metaLine(const QVariantMap &model) const;
    Q_INVOKABLE QString displayLabel(const QVariantMap &model) const;
    Q_INVOKABLE qreal widestLabelWidth(const QVariantList &models, const QFont &font) const;
    Q_INVOKABLE QString currentModelLabel(const QVariantList &thinking, const QVariantList &pi,
                                          const QString &source, const QString &routeKey) const;
    Q_INVOKABLE QString currentModelName(const QVariantList &thinking, const QVariantList &pi,
                                         const QString &source, const QString &routeKey) const;
    // 图片输入门控（issues-1222 #3 段二）：当前模型行 input **定义且不含 "image"** → false
    //（不允许粘贴挂附件）；input 缺失 / 为空（Pi 源目录无此元数据）→ true（不拦）。
    // 与 currentModelName 共用 findCurrentModel 三段兜底定位——门控单源，QML 不重写
    // 查找。只作用于「粘贴那一刻」；已挂附件不随模型切换清除（User 裁定后门）。
    Q_INVOKABLE bool modelAcceptsImages(const QVariantList &thinking, const QVariantList &pi,
                                        const QString &source, const QString &routeKey) const;
    Q_INVOKABLE QVariantList groups(const QVariantList &models, const QString &filter) const;

private:
    // 三段兜底定位当前模型行：① source 清单 current 标记行 → ② source 清单路由键
    //（provider/id）命中行 → ③ 另一 source 清单满足①或②的行；均未命中 → nullopt
    std::optional<QVariantMap> findCurrentModel(const QVariantList &thinking,
                                                const QVariantList &pi, const QString &source,
                                                const QString &routeKey) const;
};
