#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QStringList>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// Suggest 触发形状 + 模糊排序内核 + mock 源（原 Steer/piano/suggest/
// SuggestSources.js 迁入 C++，QML API 语义保持）。
//
// 每个触发符暴露「触发形状」与数据；matchSlash/matchFile 返回 {tokenStart,
// query[, replaceFrom]}，失配返回无效 QVariant（QML 侧 null/undefined 均可判空）。
// commandItemsFrom / fileItemsFrom / modelItemsFrom 与生产真源共用同一模糊排序内核
//（FuzzyMatch.h，ModelPickerLogic::groups 同源）；mock 表仅 bench 与 mock 模式使用。
// 参数领地（"/cmd arg" 形状）：modelItemsFrom 无状态——QML 每次传会话真清单 rows
//（PianoLink.models 同一份），每行 label = provider/id（/model 消费
// 的路由键）、detail = provider · name（ModelRowLabel.h，与 ModelPickerLogic::displayLabel
// 同源）；thinkingItems 列七档。空 query 列全表（目录序）。
class SuggestSources : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit SuggestSources(QObject *parent = nullptr);

    // 匹配高亮色随主题注入（Theme.info 等），供 richLabel 现取。
    Q_INVOKABLE void init(const QString &highlightColor);

    Q_INVOKABLE QVariantList commands() const;
    Q_INVOKABLE QVariantList commandItemsFrom(const QVariantList &table,
                                              const QString &query) const;
    Q_INVOKABLE QVariantList commandItems(const QString &query) const;
    Q_INVOKABLE QVariant argumentItems(const QString &query) const;
    // 斜杠命令三段补全（model route + 可选 effort / thinking level）与本地校验：
    // 命令表是单一事实源（commands() 含 usage/args 规格；helpLines() 同源生成）。
    // slashItems(query, rows)：query = 输入框里 `/` 之后的完整文本（含空白），
    // 自动按当前光标所在段派发候选；精确匹配/可选空段返回空（settled-empty）。
    Q_INVOKABLE QVariantList slashItems(const QString &query, const QVariantList &modelRows) const;
    // 本地校验（发送前/命令路由共用）：ok=true 时带 normalizedArgs 与解析结果
    // （model: provider/modelId/thinkingLevel；thinking: level；openPicker 布尔）。
    Q_INVOKABLE QVariantMap validateSlashCommand(const QString &name, const QString &args,
                                                 const QVariantList &modelRows) const;
    Q_INVOKABLE QStringList thinkingLevels() const;
    Q_INVOKABLE QStringList helpLines() const;
    // 参数领地真源（无状态：rows 由 QML 每次传入，同 fileItemsFrom 范式）
    Q_INVOKABLE QVariantList modelItemsFrom(const QVariantList &rows, const QString &query) const;
    Q_INVOKABLE QVariantList thinkingItems(const QString &query) const;
    Q_INVOKABLE QVariantList fileItemsFrom(const QVariantList &rows, const QString &query,
                                           int cap) const;
    Q_INVOKABLE QVariantList fileItems(const QString &query, int limit) const;

    // 触发形状：match(before) -> {tokenStart, query, replaceFrom, replaceTo,
    // command, segmentIndex, segmentQuery} | 无效（replaceTo 含当前 token 全区间，
    // 光标在 token 中间时由 widget 结合全文向后扩到 token 边界）
    Q_INVOKABLE QVariant matchSlash(const QString &before) const;
    Q_INVOKABLE QVariant matchFile(const QString &before) const;

private:
    QString m_hlOpen;
    QString m_hlClose;
};
